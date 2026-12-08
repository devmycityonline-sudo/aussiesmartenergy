import Payment from '../models/Payment.js';
import Enquiry from '../models/Enquiry.js';
import { isDatabaseConnectionError } from '../config/db.js';
import {
    getCredentials,
    createHostedCheckoutSession,
    derivePaymentState,
    extractGatewayAmountAndCurrency,
    extractPaymentTelemetry,
    mapWorldlineStatusToInternal,
    sanitizeGatewayResponseForStorage,
    verifyAndParseWebhook,
} from '../services/anzWorldlineService.js';
import {
    coalesceSync,
    serializePaymentWork,
    canTransitionStatus,
    recordPaymentOperation,
    syncPaymentWithGateway,
    syncPaymentWithGatewayUnlocked,
    verifyOrderAmountAndCurrency,
    verifyOrderReference,
} from '../services/paymentSyncService.js';
import { MIN_NO_SESSION_FAIL_AGE_MS, reconcilePendingPayments } from '../services/paymentReconciliationService.js';
import {
    notifyCustomerPaymentSuccess,
    notifyAdminPaymentAlert,
} from '../services/paymentNotificationService.js';

export { canTransitionStatus, syncPaymentWithGateway };

const pendingWebhookJobs = new Set();

export const __flushPendingWebhooksForTests = async () => {
    while (pendingWebhookJobs.size > 0) {
        await Promise.all(Array.from(pendingWebhookJobs));
    }
};

// Server-side Package Price Directory for Validation (fixed-price catalog)
export const PACKAGE_PRICES = {
    '24kwh': 2499,
    '32kwh': 3499,
    '40kwh': 4499,
    '6.6kw-24kwh': 4999,
    '10kw-32kwh': 6999,
    '13.3kw-40kwh': 8999,
    'goodwe-24kwh': 2499,
    'goodwe-32kwh': 3499,
    'goodwe-40kwh': 4499,
};

// Explicit allowlist of custom-amount flows and their business constraints
export const CUSTOM_PAYMENT_PACKAGE_IDS = new Set(['', 'custom', 'custom-invoice']);
export const CUSTOM_PAYMENT_RULES = {
    minAmount: 1,
    maxAmount: 100000,
    maxDecimalPlaces: 2,
};

export const validatePaymentAmountAndPackage = ({ amount, packageDetails = {}, projectNumber = '' }) => {
    const pkgId = String(packageDetails?.packageId || '').trim().toLowerCase();
    const rawAmount = amount !== undefined && amount !== null && amount !== '' ? amount : packageDetails?.price;
    const trimmedProjectNumber = String(projectNumber || '').trim();

    if (pkgId && Object.prototype.hasOwnProperty.call(PACKAGE_PRICES, pkgId)) {
        const expectedPrice = PACKAGE_PRICES[pkgId];
        if (rawAmount !== undefined && rawAmount !== null && rawAmount !== '') {
            const numericSubmitted = Number(rawAmount);
            if (!Number.isFinite(numericSubmitted) || Math.abs(numericSubmitted - expectedPrice) > 0.001) {
                return {
                    valid: false,
                    message: `Submitted amount does not match fixed server price for package '${pkgId}'.`,
                };
            }
        }
        return { valid: true, amount: expectedPrice, isCustom: false, pkgId };
    }

    if (!CUSTOM_PAYMENT_PACKAGE_IDS.has(pkgId)) {
        return {
            valid: false,
            message: `Unknown payment package identifier '${pkgId}'.`,
        };
    }

    if (rawAmount === undefined || rawAmount === null || String(rawAmount).trim() === '') {
        return { valid: false, message: 'A valid payment amount is required.' };
    }

    const amountStr = String(rawAmount).trim();
    if (!/^\d+(\.\d{1,2})?$/.test(amountStr)) {
        return {
            valid: false,
            message: 'Custom payment amount must be a positive number with at most 2 decimal places.',
        };
    }

    const numericAmount = Number(amountStr);
    if (!Number.isFinite(numericAmount) || numericAmount < CUSTOM_PAYMENT_RULES.minAmount) {
        return {
            valid: false,
            message: `Minimum payment amount is $${CUSTOM_PAYMENT_RULES.minAmount.toFixed(2)} AUD.`,
        };
    }
    if (numericAmount > CUSTOM_PAYMENT_RULES.maxAmount) {
        return {
            valid: false,
            message: `Payment amount cannot exceed $${CUSTOM_PAYMENT_RULES.maxAmount.toLocaleString('en-AU', { minimumFractionDigits: 2 })} AUD.`,
        };
    }

    if (pkgId === 'custom-invoice') {
        if (trimmedProjectNumber.length < 3 || trimmedProjectNumber.length > 50 || !/^[a-zA-Z0-9/_-]+$/.test(trimmedProjectNumber)) {
            return {
                valid: false,
                message: 'A valid project/invoice reference (3-50 alphanumeric, "-", "_", or "/" characters) is required for custom invoice payments.',
            };
        }
    }

    return { valid: true, amount: numericAmount, isCustom: true, pkgId: pkgId || 'custom' };
};

const formatPaymentResponse = (payment, extra = {}) => ({
    paymentId: payment._id,
    orderId: payment.orderId,
    projectNumber: payment.projectNumber || '',
    status: payment.status,
    paymentState: payment.paymentState || (payment.status === 'SUCCESS' ? 'CAPTURED' : payment.status),
    isCaptured: Boolean(payment.isCaptured ?? (payment.status === 'SUCCESS' && payment.paymentState !== 'AUTHORIZED' && payment.paymentState !== 'CAPTURE_REQUESTED')),
    requiresManualReview: Boolean(payment.requiresManualReview),
    manualReviewReason: payment.manualReviewReason || '',
    isMock: Boolean(payment.isMock || payment.rawResponse?.isMock),
    gatewayEnvironment: payment.gatewayEnvironment || 'production',
    gatewayStatus: payment.gatewayStatus || '',
    gatewayStatusCode: payment.gatewayStatusCode ?? null,
    threeDSecureStatus: payment.threeDSecureStatus || '',
    threeDSecureFlow: payment.threeDSecureFlow || '',
    paymentProductId: payment.paymentProductId ?? null,
    authorizationCode: payment.authorizationCode || '',
    acquiredAmountInCents: payment.acquiredAmountInCents ?? null,
    transactionId: payment.transactionId || '',
    relatedTransactionIds: Array.isArray(payment.relatedTransactionIds) ? payment.relatedTransactionIds : [],
    amount: payment.amount,
    currency: payment.currency,
    customer: {
        firstName: payment.customer?.firstName || '',
    },
    packageDetails: payment.packageDetails,
    lastVerifiedAt: payment.lastVerifiedAt || null,
    createdAt: payment.createdAt,
    updatedAt: payment.updatedAt,
    ...extra,
});

/**
 * Create a new Payment order and ANZ Worldline Hosted Checkout Session
 * @route POST /api/payments/create
 */
export const createPayment = async (req, res, next) => {
    try {
        const {
            firstName,
            lastName,
            email,
            phone,
            address,
            amount,
            projectNumber,
            currency = 'AUD',
            packageDetails = {},
        } = req.body;

        const idempotencyKey = String(req.body.idempotencyKey || req.get('x-idempotency-key') || '').trim();

        // Input validation
        if (!firstName || !lastName || !email || !phone) {
            return res.status(400).json({
                success: false,
                message: 'First name, last name, email, and phone number are required.',
            });
        }

        if (/\d/.test(firstName) || /\d/.test(lastName)) {
            return res.status(400).json({
                success: false,
                message: 'First name and last name cannot contain numeric digits.',
            });
        }

        if (/[a-zA-Z]/.test(phone)) {
            return res.status(400).json({
                success: false,
                message: 'Phone number cannot contain alphabetic letters.',
            });
        }

        const emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
        if (email.includes(',') || email.includes(';') || (email.match(/@/g) || []).length > 1 || !emailRegex.test(email.trim())) {
            return res.status(400).json({
                success: false,
                message: 'Only a single valid email address is allowed.',
            });
        }

        // Server-side package & amount validation (fixed catalog or explicit custom-amount rules)
        const amountCheck = validatePaymentAmountAndPackage({
            amount,
            packageDetails,
            projectNumber,
        });
        if (!amountCheck.valid) {
            return res.status(400).json({
                success: false,
                message: amountCheck.message,
            });
        }
        const validatedAmount = amountCheck.amount;

        const normalizedCurrency = String(currency || 'AUD').trim().toUpperCase();
        if (normalizedCurrency !== 'AUD') {
            return res.status(400).json({
                success: false,
                message: 'Only AUD currency is supported.',
            });
        }

        const amountInCents = Math.round(validatedAmount * 100);
        if (amountInCents < 100) {
            return res.status(400).json({
                success: false,
                message: 'Minimum payment amount is $1.00 AUD.',
            });
        }
        const normalizedEmail = email.trim().toLowerCase();
        const normalizedProjectNumber = (projectNumber || '').trim();

        const buildExistingKeyOutcome = (existing) => {
            if (!existing) return null;

            if (existing.status === 'SUCCESS') {
                return {
                    httpStatus: 409,
                    created: false,
                    body: {
                        success: false,
                        alreadyPaid: true,
                        message: 'This payment has already been completed.',
                        data: {
                            paymentId: existing._id,
                            orderId: existing.orderId,
                            status: existing.status,
                        },
                    },
                };
            }

            if (['PENDING', 'PENDING_AUTHENTICATION', 'AUTHORIZED', 'CAPTURE_REQUESTED', 'UNKNOWN'].includes(existing.status) && existing.redirectUrl) {
                return {
                    httpStatus: 200,
                    created: false,
                    body: {
                        success: true,
                        reusedSession: true,
                        message: 'Existing checkout session reused.',
                        data: {
                            paymentId: existing._id,
                            orderId: existing.orderId,
                            hostedCheckoutId: existing.hostedCheckoutId,
                            redirectUrl: existing.redirectUrl,
                            amount: existing.amount,
                            currency: existing.currency,
                            isMock: Boolean(existing.isMock || existing.rawResponse?.isMock),
                        },
                    },
                };
            }

            if (['PENDING', 'PENDING_AUTHENTICATION', 'AUTHORIZED', 'CAPTURE_REQUESTED', 'UNKNOWN'].includes(existing.status)) {
                return {
                    httpStatus: 409,
                    created: false,
                    body: {
                        success: false,
                        inProgress: true,
                        message: 'An unresolved payment already exists for this order. Please verify its status before paying again.',
                        data: {
                            paymentId: existing._id,
                            orderId: existing.orderId,
                            status: existing.status,
                            paymentState: existing.paymentState || existing.status,
                        },
                    },
                };
            }

            return null;
        };

        const resolveDuplicateKeyConflict = async (idempotencyKey) => {
            if (!idempotencyKey) return null;

            let existing = await Payment.findOne({ idempotencyKey });
            if (existing && existing.status === 'PENDING' && !existing.redirectUrl) {
                await new Promise((resolve) => setTimeout(resolve, 250));
                existing = await Payment.findOne({ idempotencyKey });
            }

            return buildExistingKeyOutcome(existing);
        };

        // Idempotency / duplicate payment guard coalesced across concurrent identical requests
        const lockKey = idempotencyKey
            ? `create:idem:${idempotencyKey}`
            : `create:anon:${normalizedEmail}:${amountInCents}:${normalizedProjectNumber}`;

        let isLeader = false;
        const outcome = await coalesceSync(lockKey, async () => {
            isLeader = true;

            // Check for an already-authorized / awaiting-capture / 3DS-pending / unknown order first (30m window)
            // so customers frozen on 3DS cannot accidentally trigger a second charge with a fresh idempotencyKey.
            const unresolvedRecentCutoff = new Date(Date.now() - 30 * 60 * 1000);
            const activeMidFlight = await Payment.findOne({
                'customer.email': normalizedEmail,
                amountInCents,
                projectNumber: normalizedProjectNumber,
                $or: [
                    { status: 'PENDING_AUTHENTICATION' },
                    { status: 'AUTHORIZED' },
                    { status: 'CAPTURE_REQUESTED' },
                    { status: 'UNKNOWN' },
                    { paymentState: 'PENDING_AUTHENTICATION' },
                    { paymentState: 'AUTHORIZED' },
                    { paymentState: 'CAPTURE_REQUESTED' },
                    { paymentState: 'UNKNOWN' },
                ],
                createdAt: { $gte: unresolvedRecentCutoff },
            }).sort({ createdAt: -1 });

            if (activeMidFlight) {
                let checkedOrder = activeMidFlight;
                if (activeMidFlight.hostedCheckoutId || activeMidFlight.transactionId) {
                    try {
                        const synced = await syncPaymentWithGateway(activeMidFlight);
                        checkedOrder = synced.payment || activeMidFlight;
                    } catch (_) { /* preserve unresolved guard even if gateway temporarily unreachable */ }
                }
                if (checkedOrder.status === 'SUCCESS') {
                    return buildExistingKeyOutcome(checkedOrder);
                }
                if (['PENDING', 'PENDING_AUTHENTICATION', 'AUTHORIZED', 'CAPTURE_REQUESTED', 'UNKNOWN'].includes(checkedOrder.status)) {
                    return {
                        httpStatus: 409,
                        created: false,
                        body: {
                            success: false,
                            inProgress: true,
                            message: 'A previous payment attempt is awaiting bank confirmation. Please verify its status before retrying.',
                            data: {
                                paymentId: checkedOrder._id,
                                orderId: checkedOrder.orderId,
                                status: checkedOrder.status,
                                paymentState: checkedOrder.paymentState || checkedOrder.status,
                            },
                        },
                    };
                }
            }

            if (idempotencyKey) {
                const existingByKey = await Payment.findOne({ idempotencyKey });
                if (existingByKey) {
                    const existingOutcome = buildExistingKeyOutcome(existingByKey);
                    if (existingOutcome) {
                        return existingOutcome;
                    }
                    // Previous attempt with this key failed or was cancelled; clear key so retry can create a fresh session
                    existingByKey.idempotencyKey = undefined;
                    await existingByKey.save();
                }
            } else {
                // Fallback guard against rapid accidental double-POSTs within 15 seconds
                const recentCutoff = new Date(Date.now() - 15000);
                const recentPending = await Payment.findOne({
                    'customer.email': normalizedEmail,
                    amountInCents,
                    projectNumber: normalizedProjectNumber,
                    status: 'PENDING',
                    redirectUrl: { $ne: '' },
                    createdAt: { $gte: recentCutoff },
                }).sort({ createdAt: -1 });

                if (recentPending) {
                    return buildExistingKeyOutcome(recentPending);
                }
            }

            const orderId = `ORD-ANZ-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
            const creds = getCredentials();

            // Step 1: Create PENDING payment record in database with active checkout-creation guard
            const paymentData = {
                orderId,
                projectNumber: normalizedProjectNumber,
                customer: {
                    firstName: firstName.trim(),
                    lastName: lastName.trim(),
                    email: normalizedEmail,
                    phone: phone.trim(),
                    address: (address || '').trim(),
                },
                amount: validatedAmount,
                amountInCents,
                currency: normalizedCurrency,
                status: 'PENDING',
                paymentState: 'PENDING',
                isCaptured: false,
                isMock: creds.isSimulation,
                gatewayEnvironment: creds.isProd ? 'production' : creds.isSimulation ? 'simulation' : 'sandbox',
                checkoutCreationInProgress: true,
                checkoutCreationStartedAt: new Date(),
                packageDetails: {
                    title: packageDetails.title || 'Solar / Battery Package',
                    packageId: packageDetails.packageId || 'custom',
                    formType: packageDetails.formType || 'general',
                    description: packageDetails.description || '',
                },
            };
            if (idempotencyKey) {
                paymentData.idempotencyKey = idempotencyKey;
            }

            const payment = new Payment(paymentData);
            try {
                await payment.save();
            } catch (saveErr) {
                const isDupKey =
                    saveErr?.code === 11000 ||
                    saveErr?.code === 11001 ||
                    String(saveErr?.message || '').includes('E11000');
                if (isDupKey && idempotencyKey) {
                    const conflictOutcome = await resolveDuplicateKeyConflict(idempotencyKey);
                    if (conflictOutcome) {
                        return conflictOutcome;
                    }
                }
                throw saveErr;
            }

            // Step 1b: Create matching Enquiry record for Admin Dashboard
            try {
                await Enquiry.create({
                    firstName: firstName.trim(),
                    lastName: lastName.trim(),
                    email: normalizedEmail,
                    phone: phone.trim(),
                    address: (address || '').trim(),
                    message: `Pay Online Payment: $${validatedAmount} AUD (Ref: ${normalizedProjectNumber || orderId})`,
                    formType: packageDetails.formType || 'finance-plan',
                    source: 'website',
                });
            } catch (eErr) {
                console.warn('⚠️ Could not save matching enquiry record:', eErr.message);
            }

            // Step 2: Build Return URL for ANZ Hosted Checkout
            const reqOrigin = req.get('origin') || req.get('referer');
            let frontendUrl = (process.env.FRONTEND_URL || '').trim();
            if (!frontendUrl && reqOrigin) {
                try {
                    const parsed = new URL(reqOrigin);
                    frontendUrl = `${parsed.protocol}//${parsed.host}`;
                } catch (_) { }
            }

            // Production safety guard: Normalize apex domain to www
            if (frontendUrl.includes('aussiesmartenergy.com.au') && !frontendUrl.includes('www.aussiesmartenergy.com.au')) {
                frontendUrl = frontendUrl.replace('://aussiesmartenergy.com.au', '://www.aussiesmartenergy.com.au');
            }

            if (!frontendUrl) {
                frontendUrl = process.env.NODE_ENV === 'production'
                    ? 'https://www.aussiesmartenergy.com.au'
                    : 'http://localhost:5173';
            }
            frontendUrl = frontendUrl.replace(/\/$/, '');
            const returnUrl = `${frontendUrl}/payment/result?paymentId=${payment._id}`;

            // Step 3: Create Hosted Checkout Session via ANZ Worldline Service
            // Always send unique immutable orderId for gateway merchantReference; keep projectNumber internal in MongoDB.
            let checkoutSession;
            try {
                checkoutSession = await createHostedCheckoutSession({
                    orderId: payment.orderId,
                    projectNumber: payment.orderId,
                    amountInCents,
                    currency: payment.currency,
                    returnUrl,
                    customer: payment.customer,
                    packageDetails: payment.packageDetails,
                });
            } catch (sessionErr) {
                // Prevent orphan PENDING records: mark FAILED immediately with error diagnostics if session init fails
                payment.status = 'FAILED';
                payment.paymentState = 'FAILED';
                payment.isCaptured = false;
                payment.checkoutCreationInProgress = false;
                payment.lastGatewayError = sessionErr.message || 'Session creation failed';
                payment.rawResponse = {
                    error: sessionErr.message || 'Session creation failed',
                    failedAt: new Date().toISOString(),
                };
                await payment.save();
                throw sessionErr;
            }

            // Step 4: Update payment record with checkout details
            payment.hostedCheckoutId = checkoutSession.hostedCheckoutId;
            payment.redirectUrl = checkoutSession.redirectUrl;
            payment.checkoutCreationInProgress = false;
            payment.isMock = Boolean(checkoutSession.isMock);
            payment.gatewayEnvironment = checkoutSession.isMock
                ? 'simulation'
                : creds.isProd
                    ? 'production'
                    : 'sandbox';
            payment.rawResponse = sanitizeGatewayResponseForStorage(checkoutSession.raw) || { isMock: checkoutSession.isMock };
            await payment.save();

            return {
                httpStatus: 201,
                created: true,
                body: {
                    success: true,
                    message: 'Hosted checkout session created successfully.',
                    data: {
                        paymentId: payment._id,
                        orderId: payment.orderId,
                        hostedCheckoutId: payment.hostedCheckoutId,
                        redirectUrl: payment.redirectUrl,
                        amount: payment.amount,
                        currency: payment.currency,
                        isMock: checkoutSession.isMock || false,
                    },
                },
            };
        });

        if (!isLeader && outcome.created && outcome.httpStatus === 201) {
            return res.status(200).json({
                ...outcome.body,
                reusedSession: true,
                message: 'Existing checkout session reused.',
            });
        }

        return res.status(outcome.httpStatus).json(outcome.body);
    } catch (error) {
        console.error('❌ Error creating payment:', error?.message || error);
        if (isDatabaseConnectionError(error)) {
            return res.status(503).json({
                success: false,
                retryable: true,
                message: 'Payment service temporarily lost database connection. Please retry shortly.',
            });
        }
        if (error?.code === 'GATEWAY_TIMEOUT') {
            return res.status(504).json({
                success: false,
                retryable: true,
                message: error.message || 'ANZ Worldline gateway timed out. Please try again.',
            });
        }
        return res.status(400).json({
            success: false,
            message: error.message || 'Payment initiation failed. Please verify gateway configuration.',
        });
    }
};

/**
 * Find a payment record by Mongo _id, hostedCheckoutId, orderId, or transactionId.
 * Excludes short user-supplied projectNumber on public lookups to prevent enumeration.
 */
const findPaymentByIdentifier = async (paymentId, queryCheckoutId = '') => {
    if (paymentId && paymentId !== 'undefined' && /^[0-9a-fA-F]{24}$/.test(paymentId)) {
        const byId = await Payment.findById(paymentId);
        if (byId) return byId;
    }

    const lookupId = queryCheckoutId || paymentId;
    if (!lookupId || lookupId === 'undefined') return null;

    return (
        (await Payment.findOne({ hostedCheckoutId: lookupId })) ||
        (await Payment.findOne({ orderId: lookupId })) ||
        (await Payment.findOne({ $or: [{ transactionId: lookupId }, { relatedTransactionIds: lookupId }] }))
    );
};

/**
 * Get current Payment Status and verify with ANZ Worldline
 * @route GET /api/payments/:paymentId/status
 */
export const getPaymentStatus = async (req, res, next) => {
    try {
        const { paymentId } = req.params;
        const { hostedCheckoutId: queryCheckoutId } = req.query;

        let payment = await findPaymentByIdentifier(paymentId, queryCheckoutId);

        if (!payment) {
            return res.status(404).json({
                success: false,
                message: 'Payment record not found.',
            });
        }

        let verificationDelayed = false;
        let verificationState = 'verified';
        let statusMessage;

        // Only query ANZ Worldline while payment is in a non-terminal / unresolved state
        const isUnresolvedState = ['PENDING', 'PENDING_AUTHENTICATION', 'AUTHORIZED', 'CAPTURE_REQUESTED', 'UNKNOWN'].includes(payment.status);
        if (isUnresolvedState && (payment.hostedCheckoutId || payment.transactionId)) {
            try {
                const syncResult = await syncPaymentWithGateway(payment, req.query);
                payment = syncResult.payment;
                verificationState = syncResult.verificationState || 'verified';
                verificationDelayed = Boolean(syncResult.verificationDelayed);
                if (verificationState === 'mismatch') {
                    statusMessage = 'Payment verification flagged an amount or currency mismatch. Please contact support.';
                }
            } catch (verr) {
                verificationDelayed = true;
                verificationState = 'unavailable';
                statusMessage = 'Verification temporarily unavailable. Please wait or check again shortly.';
                console.warn('⚠️ [PaymentStatus] Gateway unavailable, preserving last known status:', verr.message);
                const reloaded = await Payment.findById(payment._id).catch(() => null);
                if (reloaded) {
                    payment = reloaded;
                }
            }
        } else if (payment.status === 'SUCCESS' && !payment.confirmationEmailSent) {
            await notifyCustomerPaymentSuccess(payment).catch(() => { });
        }

        return res.json({
            success: true,
            message: statusMessage,
            data: formatPaymentResponse(payment, {
                verificationState,
                verificationDelayed,
                verified: payment.status === 'SUCCESS',
            }),
        });
    } catch (error) {
        console.error('❌ Error fetching payment status:', error?.message || error);
        if (isDatabaseConnectionError(error)) {
            return res.status(503).json({
                success: false,
                retryable: true,
                message: 'Payment verification temporarily unavailable due to a database connection interruption. Please retry shortly.',
            });
        }
        next(error);
    }
};

/**
 * Process a verified ANZ Worldline webhook event asynchronously after 200 ACK.
 */
export const processWebhookEvent = async (event) => {
    const eventId = event?.id ? String(event.id).trim() : '';
    const eventType = String(event?.type || '').trim();
    const hostedCheckoutId =
        event?.payment?.hostedCheckoutSpecificOutput?.hostedCheckoutId ||
        event?.hostedCheckoutId ||
        event?.payment?.hostedCheckoutId ||
        '';
    const paymentTransactionId = event?.payment?.id || '';
    const transactionId = paymentTransactionId || event?.refund?.id || '';
    const merchantReference =
        event?.payment?.paymentOutput?.references?.merchantReference ||
        event?.payment?.paymentOutput?.references?.merchantOrderId ||
        event?.refund?.refundOutput?.references?.merchantReference ||
        event?.refund?.refundOutput?.references?.merchantOrderId ||
        event?.merchantReference ||
        event?.merchantOrderId ||
        '';

    // Prioritized lookup: hostedCheckoutId -> transactionId (or relatedTransactionIds) -> unique orderId -> unique legacy projectNumber
    let payment = null;
    if (hostedCheckoutId) {
        payment = await Payment.findOne({ hostedCheckoutId });
    }
    if (!payment && transactionId) {
        payment = await Payment.findOne({
            $or: [{ transactionId }, { relatedTransactionIds: transactionId }],
        });
    }
    if (!payment && merchantReference) {
        payment = await Payment.findOne({ orderId: merchantReference });
        if (!payment) {
            const projMatches = await Payment.find({ projectNumber: merchantReference }).limit(2);
            if (projMatches.length === 1) {
                payment = projMatches[0];
            } else if (projMatches.length > 1) {
                console.error('🚨 [ANZ Webhook] Ambiguous merchantReference matched multiple projectNumber records:', {
                    eventId,
                    eventType,
                    merchantReference,
                    candidateCount: projMatches.length,
                });
                const reason = `Ambiguous webhook merchantReference '${merchantReference}' matched multiple payments sharing this project number; manual review required.`;
                for (const candidate of projMatches) {
                    candidate.requiresManualReview = true;
                    candidate.flaggedForReviewAt = candidate.flaggedForReviewAt || new Date();
                    candidate.manualReviewReason = reason;
                    await candidate.save().catch(() => { });
                    await notifyAdminPaymentAlert(candidate, 'AMBIGUOUS_REFERENCE').catch(() => { });
                }
                return { matched: false, ambiguous: true, reason };
            }
        }
    }

    if (!payment) {
        console.warn('⚠️ [ANZ Webhook] No matching payment record found:', {
            eventId,
            eventType,
            hostedCheckoutId,
            transactionId,
            merchantReference,
            signatureValid: true,
        });
        return { matched: false };
    }

    if (eventId && Array.isArray(payment.processedWebhookIds) && payment.processedWebhookIds.includes(eventId)) {
        console.log('ℹ️ [ANZ Webhook] Duplicate event ignored:', {
            eventId,
            eventType,
            merchantReference,
            hostedCheckoutId,
            matchedPaymentId: String(payment._id),
            signatureValid: true,
            duplicate: true,
        });
        return { matched: true, duplicate: true, status: payment.status };
    }

    return serializePaymentWork(String(payment._id), () =>
        coalesceSync(String(payment._id), async () => {
            const freshPayment = await Payment.findById(payment._id);
            if (!freshPayment) return { matched: false };

        if (eventId && freshPayment.processedWebhookIds?.includes(eventId)) {
            return { matched: true, duplicate: true, status: freshPayment.status };
        }

        const previousStatus = freshPayment.status;
        const eventTypeOrStatus = eventType || event.payment?.status || event.refund?.status || '';
        const webhookRawPaymentStatus = String(event.payment?.status || '').toUpperCase();

        if (
            webhookRawPaymentStatus === 'PENDING_CAPTURE' &&
            !freshPayment.capturedAt &&
            !freshPayment.captureRequested &&
            (freshPayment.hostedCheckoutId || paymentTransactionId || freshPayment.transactionId)
        ) {
            if (paymentTransactionId && !freshPayment.transactionId) {
                freshPayment.transactionId = paymentTransactionId;
                await freshPayment.save();
            }
            // Reconcile via unlocked sync (we already hold coalesceSync(String(payment._id)))
            const syncRes = await syncPaymentWithGatewayUnlocked(freshPayment);
            if (eventId) {
                const updatedIds = Array.from(new Set([...(syncRes.payment.processedWebhookIds || []), eventId])).slice(-50);
                syncRes.payment.processedWebhookIds = updatedIds;
                await syncRes.payment.save();
            }
            console.log('✅ [ANZ Webhook] Processed PENDING_CAPTURE via gateway sync:', {
                eventId,
                eventType,
                merchantReference,
                hostedCheckoutId,
                matchedPaymentId: String(freshPayment._id),
                signatureValid: true,
                previousStatus,
                updatedStatus: syncRes.payment.status,
            });
            return { matched: true, duplicate: false, status: syncRes.payment.status };
        }

        const mappedStatus = mapWorldlineStatusToInternal(eventTypeOrStatus, event);
        const rawGatewayStatus = event.payment?.status || event.refund?.status || eventType;
        const telemetry = extractPaymentTelemetry(event);
        const derived = derivePaymentState({
            mappedStatus,
            rawStatus: rawGatewayStatus,
            statusCode: telemetry.statusCode,
            isAuthorized: telemetry.isAuthorized,
            acquiredAmountInCents: telemetry.acquiredAmountInCents,
            expectedAmountInCents: freshPayment.amountInCents,
            threeDSecureStatus: telemetry.threeDSecureStatus,
        });
        const rawUpper = String(rawGatewayStatus || '').toUpperCase();
        const isReversalOrChargeback = ['REVERSED', 'CHARGEBACKED', 'CHARGEBACK'].includes(rawUpper);
        const knownTxIds = new Set(
            [
                freshPayment.transactionId,
                ...(Array.isArray(freshPayment.relatedTransactionIds) ? freshPayment.relatedTransactionIds : []),
            ]
                .map((id) => String(id || '').trim())
                .filter(Boolean)
        );
        const sameTransaction =
            knownTxIds.size === 0 ||
            !paymentTransactionId ||
            Array.from(knownTxIds).some(
                (knownId) =>
                    knownId === String(paymentTransactionId) ||
                    String(paymentTransactionId).startsWith(knownId) ||
                    knownId.startsWith(String(paymentTransactionId))
            );

        if (mappedStatus === 'REFUND_REJECTED') {
            console.warn('ℹ️ [ANZ Webhook] Refund rejected/cancelled event recorded without downgrading payment:', {
                eventId,
                eventType,
                matchedPaymentId: String(freshPayment._id),
                preservedStatus: freshPayment.status,
            });
            freshPayment.lastVerifiedAt = new Date();
        } else if (
            (freshPayment.status === 'SUCCESS' &&
                derived.status !== 'SUCCESS' &&
                derived.status !== 'REFUNDED' &&
                !(isReversalOrChargeback && sameTransaction)) ||
            (freshPayment.status === 'REFUNDED' && derived.status !== 'REFUNDED')
        ) {
            // Delayed / out-of-order lower-precedence webhook: preserve status, gatewayStatus, transactionId & rawResponse
            console.warn('ℹ️ [ANZ Webhook] Stale/lower-precedence event ignored for settled payment:', {
                eventId,
                eventType,
                mappedStatus,
                matchedPaymentId: String(freshPayment._id),
                preservedStatus: freshPayment.status,
            });
            freshPayment.lastVerifiedAt = new Date();
        } else {
            // Defense-in-depth: never allow SUCCESS without derived.isCaptured === true
            if (derived.status === 'SUCCESS' && !derived.isCaptured) {
                derived.status = 'PENDING';
            }

            // Verify order reference, amount & currency consistency before transitioning to SUCCESS
            if (derived.status === 'SUCCESS') {
                const refCheck = verifyOrderReference(freshPayment, telemetry.merchantReference || merchantReference);
                if (!refCheck.matched) {
                    console.error(`❌ [ANZ Webhook] ${refCheck.reason}`, {
                        eventId,
                        matchedPaymentId: String(freshPayment._id),
                    });
                    freshPayment.lastGatewayError = refCheck.reason;
                    freshPayment.lastVerifiedAt = new Date();
                    if (eventId) {
                        freshPayment.processedWebhookIds = Array.from(
                            new Set([...(freshPayment.processedWebhookIds || []), eventId])
                        ).slice(-50);
                    }
                    await freshPayment.save();
                    await notifyAdminPaymentAlert(freshPayment, 'REFERENCE_MISMATCH').catch(() => { });
                    return { matched: true, duplicate: false, status: freshPayment.status, mismatch: true };
                }

                const webhookMoney = extractGatewayAmountAndCurrency(event);
                const moneyCheck = verifyOrderAmountAndCurrency(
                    freshPayment,
                    webhookMoney?.amountInCents ?? null,
                    webhookMoney?.currencyCode || ''
                );
                if (!moneyCheck.matched) {
                    console.error(`❌ [ANZ Webhook] ${moneyCheck.reason}`, {
                        eventId,
                        matchedPaymentId: String(freshPayment._id),
                    });
                    freshPayment.lastGatewayError = moneyCheck.reason;
                    freshPayment.lastVerifiedAt = new Date();
                    if (eventId) {
                        freshPayment.processedWebhookIds = Array.from(
                            new Set([...(freshPayment.processedWebhookIds || []), eventId])
                        ).slice(-50);
                    }
                    await freshPayment.save();
                    await notifyAdminPaymentAlert(freshPayment, 'AMOUNT_MISMATCH').catch(() => { });
                    return { matched: true, duplicate: false, status: freshPayment.status, mismatch: true };
                }
            }

            if (freshPayment.status === 'SUCCESS' && isReversalOrChargeback && sameTransaction) {
                freshPayment.status = 'FAILED';
                freshPayment.paymentState = 'FAILED';
                freshPayment.isCaptured = false;
            } else {
                if (canTransitionStatus(freshPayment.status, derived.status)) {
                    freshPayment.status = derived.status;
                }
                freshPayment.paymentState = derived.paymentState;
                freshPayment.isCaptured = Boolean(derived.isCaptured);
            }
            if (derived.paymentState === 'CAPTURE_REQUESTED' || derived.isCaptured) {
                freshPayment.captureRequested = true;
            }
            if (derived.isCaptured) {
                freshPayment.capturedAt = freshPayment.capturedAt || new Date();
            }
            recordPaymentOperation(freshPayment, {
                operationId: paymentTransactionId || transactionId || freshPayment.transactionId || '',
                status: rawGatewayStatus || derived.paymentState || derived.status || '',
                statusCode: telemetry.statusCode ?? null,
                statusCategory: telemetry.statusCategory || '',
                amountInCents: telemetry.acquiredAmountInCents ?? null,
                source: `webhook:${eventType || 'event'}`,
            });
            if (
                paymentTransactionId &&
                (!freshPayment.transactionId ||
                    derived.status === 'SUCCESS' ||
                    derived.paymentState === 'CAPTURE_REQUESTED')
            ) {
                freshPayment.transactionId = paymentTransactionId;
            }
            if (rawGatewayStatus) {
                freshPayment.gatewayStatus = String(rawGatewayStatus);
            }
            if (telemetry.statusCode !== null && telemetry.statusCode !== undefined) {
                freshPayment.gatewayStatusCode = Number(telemetry.statusCode);
            }
            if (telemetry.acquiredAmountInCents !== null && telemetry.acquiredAmountInCents !== undefined) {
                freshPayment.acquiredAmountInCents = Number(telemetry.acquiredAmountInCents);
            }
            if (telemetry.threeDSecureStatus) {
                freshPayment.threeDSecureStatus = telemetry.threeDSecureStatus;
            }
            if (telemetry.threeDSecureFlow) {
                freshPayment.threeDSecureFlow = telemetry.threeDSecureFlow;
            }
            if (telemetry.authorizationCode) {
                freshPayment.authorizationCode = telemetry.authorizationCode;
            }
            if (telemetry.paymentProductId !== null && telemetry.paymentProductId !== undefined) {
                freshPayment.paymentProductId = Number(telemetry.paymentProductId);
            }
            if (derived.captureIncomplete) {
                freshPayment.lastGatewayError = `Incomplete capture: acquired ${telemetry.acquiredAmountInCents || 0} of ${freshPayment.amountInCents} cents.`;
            } else if (freshPayment.status === 'SUCCESS') {
                freshPayment.lastGatewayError = '';
            }
            freshPayment.lastVerifiedAt = new Date();
            freshPayment.rawResponse = sanitizeGatewayResponseForStorage(event);
        }

        if (eventId) {
            freshPayment.processedWebhookIds = Array.from(
                new Set([...(freshPayment.processedWebhookIds || []), eventId])
            ).slice(-50);
        }

        await freshPayment.save();

        if (freshPayment.status === 'SUCCESS' && !freshPayment.isMock && !freshPayment.rawResponse?.isMock) {
            await notifyCustomerPaymentSuccess(freshPayment).catch(() => { });
        } else if (freshPayment.status === 'FAILED' && previousStatus !== 'FAILED') {
            await notifyAdminPaymentAlert(freshPayment, isReversalOrChargeback ? 'REVERSED' : 'FAILED').catch(() => { });
        }

        console.log('✅ [ANZ Webhook] Processed event:', {
            eventId,
            eventType,
            merchantReference,
            hostedCheckoutId,
            matchedPaymentId: String(freshPayment._id),
            signatureValid: true,
            previousStatus,
            updatedStatus: freshPayment.status,
        });

            return { matched: true, duplicate: false, status: freshPayment.status };
        })
    );
};

/**
 * Handle ANZ Worldline Webhooks
 * Always returns 200 quickly after valid signature verification, then processes safely.
 * @route POST /api/payments/webhook
 */
export const handleWebhook = async (req, res) => {
    try {
        const verification = await verifyAndParseWebhook(req);
        if (!verification.valid) {
            console.warn('⚠️ [ANZ Webhook] Invalid signature rejected:', {
                reason: verification.reason || 'Signature verification failed',
                signatureValid: false,
            });
            return res.status(400).json({
                success: false,
                message: verification.reason || 'Invalid webhook signature.',
            });
        }

        const event = verification.event || req.body || {};

        // Acknowledge ANZ immediately so gateway never retries due to processing latency
        res.status(200).json({
            success: true,
            received: true,
            message: 'Webhook received and queued for processing.',
        });

        const jobPromise = new Promise((resolve) => {
            setImmediate(async () => {
                try {
                    await processWebhookEvent(event);
                } catch (procErr) {
                    console.error('❌ [ANZ Webhook] Async processing error:', procErr?.message || procErr);
                } finally {
                    pendingWebhookJobs.delete(jobPromise);
                    resolve();
                }
            });
        });
        pendingWebhookJobs.add(jobPromise);
    } catch (error) {
        console.error('❌ Error verifying webhook:', error);
        if (!res.headersSent) {
            return res.status(500).json({ success: false, message: 'Webhook verification error.' });
        }
    }
};

/**
 * Admin: Get all payments list with filters and statistics
 * @route GET /api/payments/admin/all
 */
export const getAdminPayments = async (req, res, next) => {
    try {
        const {
            page = 1,
            limit = 10,
            search = '',
            status = '',
            sortBy = 'createdAt',
            sortOrder = 'desc',
        } = req.query;

        const pageNum = parseInt(page, 10) || 1;
        const limitNum = parseInt(limit, 10) || 10;
        const skip = (pageNum - 1) * limitNum;

        const filter = {};
        const andConditions = [];
        if (status) {
            const statusUpper = String(status).toUpperCase();
            if (['PENDING_AUTHENTICATION', 'AUTHORIZED', 'CAPTURE_REQUESTED', 'CAPTURED', 'UNKNOWN'].includes(statusUpper)) {
                andConditions.push({ $or: [{ status: statusUpper }, { paymentState: statusUpper }] });
            } else if (statusUpper === 'MOCK') {
                andConditions.push({
                    $or: [
                        { isMock: true },
                        { 'rawResponse.isMock': true },
                        { hostedCheckoutId: { $regex: '^hc_\\d{10,}' } },
                        { transactionId: { $regex: '^txn_sim_' } },
                    ],
                });
            } else {
                filter.status = statusUpper;
            }
        }

        if (search) {
            const escapedSearch = String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            andConditions.push({
                $or: [
                    { orderId: { $regex: escapedSearch, $options: 'i' } },
                    { projectNumber: { $regex: escapedSearch, $options: 'i' } },
                    { transactionId: { $regex: escapedSearch, $options: 'i' } },
                    { 'customer.firstName': { $regex: escapedSearch, $options: 'i' } },
                    { 'customer.lastName': { $regex: escapedSearch, $options: 'i' } },
                    { 'customer.email': { $regex: escapedSearch, $options: 'i' } },
                    { 'customer.phone': { $regex: escapedSearch, $options: 'i' } },
                    { 'packageDetails.title': { $regex: escapedSearch, $options: 'i' } },
                ],
            });
        }
        if (andConditions.length === 1) {
            filter.$or = andConditions[0].$or;
        } else if (andConditions.length > 1) {
            filter.$and = andConditions;
        }

        const ALLOWED_SORT_FIELDS = ['createdAt', 'updatedAt', 'amount', 'status', 'orderId'];
        const safeSortBy = ALLOWED_SORT_FIELDS.includes(sortBy) ? sortBy : 'createdAt';
        const sort = { [safeSortBy]: sortOrder === 'asc' ? 1 : -1 };

        const [payments, total, allStatsRows] = await Promise.all([
            Payment.find(filter).sort(sort).skip(skip).limit(limitNum),
            Payment.countDocuments(filter),
            Payment.find({}, 'status paymentState isCaptured isMock amount hostedCheckoutId transactionId rawResponse.isMock').lean(),
        ]);

        let totalCount = 0;
        let successCount = 0;
        let pendingCount = 0;
        let pendingAuthCount = 0;
        let authorizedOnlyCount = 0;
        let captureRequestedCount = 0;
        let unknownCount = 0;
        let failedCount = 0;
        let cancelledCount = 0;
        let refundedCount = 0;
        let mockCount = 0;
        let mockRevenue = 0;
        let totalRevenue = 0;

        allStatsRows.forEach((p) => {
            totalCount += 1;
            const hcId = String(p.hostedCheckoutId || '');
            const txId = String(p.transactionId || '');
            const isMockRecord = Boolean(
                p.isMock ||
                p.rawResponse?.isMock ||
                /^hc_\d{10,}/.test(hcId) ||
                txId.startsWith('txn_sim_')
            );
            if (isMockRecord) {
                mockCount += 1;
                if (p.status === 'SUCCESS') {
                    mockRevenue += Number(p.amount || 0);
                }
                return;
            }
            const state = p.paymentState || p.status;
            if (p.status === 'SUCCESS') {
                successCount += 1;
                totalRevenue += Number(p.amount || 0);
            } else if (p.status === 'UNKNOWN' || state === 'UNKNOWN') {
                unknownCount += 1;
            } else if (p.status === 'AUTHORIZED' || state === 'AUTHORIZED') {
                authorizedOnlyCount += 1;
            } else if (p.status === 'CAPTURE_REQUESTED' || state === 'CAPTURE_REQUESTED') {
                captureRequestedCount += 1;
            } else if (p.status === 'PENDING_AUTHENTICATION' || state === 'PENDING_AUTHENTICATION') {
                pendingAuthCount += 1;
            } else if (p.status === 'PENDING') {
                pendingCount += 1;
            } else if (p.status === 'FAILED') {
                failedCount += 1;
            } else if (p.status === 'CANCELLED') {
                cancelledCount += 1;
            } else if (p.status === 'REFUNDED') {
                refundedCount += 1;
            }
        });

        const stats = {
            total: totalCount,
            success: successCount,
            pending: pendingCount + pendingAuthCount + authorizedOnlyCount + captureRequestedCount,
            pendingOnly: pendingCount,
            pendingAuthCount,
            authorizedOnlyCount,
            captureRequestedCount,
            unknownCount,
            failed: failedCount,
            cancelled: cancelledCount,
            refunded: refundedCount,
            mockCount,
            mockRevenue,
            totalRevenue,
        };

        res.json({
            success: true,
            data: {
                payments,
                pagination: {
                    total,
                    page: pageNum,
                    limit: limitNum,
                    totalPages: Math.ceil(total / limitNum) || 1,
                },
                stats,
            },
        });
    } catch (error) {
        console.error('❌ Error fetching admin payments:', error);
        next(error);
    }
};

/**
 * Admin: Synchronize payment status directly with ANZ Worldline
 * @route POST /api/payments/:paymentId/sync
 */
export const syncPaymentStatus = async (req, res, next) => {
    try {
        const { paymentId } = req.params;
        const payment = await Payment.findById(paymentId);
        if (!payment) {
            return res.status(404).json({ success: false, message: 'Payment record not found.' });
        }

        // Guard against race condition during active Hosted Checkout creation (<2m or in progress)
        return await coalesceSync(String(payment._id), async () => {
            const fresh = await Payment.findById(payment._id);
            if (!fresh) {
                return res.status(404).json({ success: false, message: 'Payment record not found.' });
            }

            if (fresh.hostedCheckoutId || fresh.transactionId) {
                try {
                    const syncResult = await syncPaymentWithGatewayUnlocked(fresh, {}, { allowReverifyTerminal: true });
                    const synced = syncResult.payment;
                    let syncMessage = `Payment synchronized: ${synced.paymentState || synced.status}`;
                    if (syncResult.verificationState === 'mock_rejected') {
                        syncMessage = 'Simulated/mock payment record cannot be verified or reported as a real ANZ payment.';
                    } else if (syncResult.verificationState === 'mismatch') {
                        syncMessage = `Verification mismatch detected: ${synced.lastGatewayError}`;
                    } else if (synced.paymentState === 'AUTHORIZED') {
                        syncMessage = 'Gateway authorized only (PENDING_CAPTURE) — funds have NOT been captured.';
                    } else if (synced.paymentState === 'CAPTURE_REQUESTED') {
                        syncMessage = 'Capture requested — awaiting gateway confirmation of CAPTURED status.';
                    } else if (synced.paymentState === 'PENDING_AUTHENTICATION') {
                        syncMessage = 'Awaiting 3-D Secure bank authentication completion.';
                    } else if (synced.status === 'UNKNOWN' || synced.paymentState === 'UNKNOWN') {
                        syncMessage = 'Gateway status ambiguous/unknown — manual verification needed before retrying charge.';
                    } else if (synced.status === 'SUCCESS') {
                        syncMessage = 'Verified gateway CAPTURED (note: bank settlement is not confirmed by API).';
                    }
                    return res.json({
                        success: true,
                        verificationState: syncResult.verificationState,
                        message: syncMessage,
                        data: synced,
                    });
                } catch (err) {
                    console.warn('⚠️ Could not sync with ANZ API:', err.message);
                    return res.status(400).json({
                        success: false,
                        message: `ANZ Gateway sync failed: ${err.message}`,
                        data: fresh,
                    });
                }
            }

            const ageMs = fresh.createdAt ? Date.now() - new Date(fresh.createdAt).getTime() : 0;
            if (fresh.checkoutCreationInProgress || ageMs < MIN_NO_SESSION_FAIL_AGE_MS) {
                return res.json({
                    success: true,
                    pendingCreation: true,
                    message: 'Hosted checkout session creation is still in progress or within the 2-minute grace window. Please retry shortly.',
                    data: fresh,
                });
            }

            if (fresh.status === 'PENDING') {
                const graceCutoff = new Date(Date.now() - MIN_NO_SESSION_FAIL_AGE_MS);
                const updatedFail = await Payment.findOneAndUpdate(
                    {
                        _id: fresh._id,
                        status: 'PENDING',
                        hostedCheckoutId: '',
                        transactionId: '',
                        checkoutCreationInProgress: { $ne: true },
                        createdAt: { $lte: graceCutoff },
                    },
                    {
                        $set: {
                            status: 'FAILED',
                            paymentState: 'FAILED',
                            isCaptured: false,
                            gatewayStatus: 'NO_CHECKOUT_SESSION',
                            lastGatewayError: 'Marked FAILED: No ANZ Hosted Checkout ID found after 2-minute creation window.',
                            lastVerifiedAt: new Date(),
                            rawResponse: {
                                ...(fresh.rawResponse || {}),
                                syncNote: 'Marked FAILED: No ANZ Hosted Checkout ID found for this record.',
                                syncedAt: new Date().toISOString(),
                            },
                        },
                    },
                    { new: true }
                );
                if (updatedFail) {
                    return res.json({
                        success: true,
                        message: 'No ANZ Hosted Checkout session exists for this transaction after the grace window. Status updated to FAILED.',
                        data: updatedFail,
                    });
                }
            }

            const latest = (await Payment.findById(fresh._id)) || fresh;
            return res.json({
                success: true,
                message: `Payment status preserved: ${latest.status}`,
                data: latest,
            });
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Admin: Reconcile all PENDING payments against ANZ Worldline immediately
 * @route POST /api/payments/admin/sync-pending
 */
export const syncAllPendingPayments = async (req, res, next) => {
    try {
        const result = await reconcilePendingPayments({ forceAll: true });
        return res.json({
            success: true,
            message: result.skipped
                ? result.message
                : `Reconciliation complete: checked ${result.checked}, updated ${result.updated}, errors ${result.errors}.`,
            data: result,
        });
    } catch (error) {
        next(error);
    }
};

export default {
    createPayment,
    getPaymentStatus,
    handleWebhook,
    getAdminPayments,
    syncPaymentStatus,
    syncAllPendingPayments,
};
