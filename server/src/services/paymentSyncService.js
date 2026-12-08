import Payment from '../models/Payment.js';
import {
    getCredentials,
    derivePaymentState,
    getHostedCheckoutStatus,
    getPaymentByIdFromGateway,
    sanitizeGatewayResponseForStorage,
} from './anzWorldlineService.js';
import {
    notifyCustomerPaymentSuccess,
    notifyAdminPaymentAlert,
} from './paymentNotificationService.js';

// In-flight verification coalescing to prevent duplicate gateway calls and duplicate captures
const inFlightSyncs = new Map();
const serializedPaymentQueues = new Map();

export const coalesceSync = async (key, fn) => {
    if (inFlightSyncs.has(key)) {
        return inFlightSyncs.get(key);
    }
    const promise = (async () => {
        try {
            return await fn();
        } finally {
            inFlightSyncs.delete(key);
        }
    })();
    inFlightSyncs.set(key, promise);
    return promise;
};

/**
 * Serialize state-mutating webhook jobs per payment ID so concurrent distinct webhook
 * events wait their turn instead of being dropped or racing on stale reads.
 */
export const serializePaymentWork = (key, fn) => {
    const previous = serializedPaymentQueues.get(key) || Promise.resolve();
    const runPromise = previous.catch(() => { }).then(() => fn());
    const tracked = runPromise.finally(() => {
        if (serializedPaymentQueues.get(key) === tracked) {
            serializedPaymentQueues.delete(key);
        }
    });
    serializedPaymentQueues.set(key, tracked);
    return tracked;
};

/**
 * Enforce strict payment state precedence so confirmed payments are never downgraded
 * by stale responses or out-of-order webhooks.
 */
export const canTransitionStatus = (currentStatus, nextStatus) => {
    if (!nextStatus || currentStatus === nextStatus) return false;

    if (currentStatus === 'REFUNDED') {
        return false;
    }
    if (currentStatus === 'SUCCESS' || currentStatus === 'CAPTURED') {
        return nextStatus === 'REFUNDED';
    }
    if (currentStatus === 'FAILED' || currentStatus === 'CANCELLED') {
        return nextStatus === 'SUCCESS' || nextStatus === 'CAPTURED' || nextStatus === 'REFUNDED';
    }
    if (['PENDING', 'PENDING_AUTHENTICATION', 'AUTHORIZED', 'CAPTURE_REQUESTED', 'UNKNOWN'].includes(currentStatus)) {
        return [
            'PENDING',
            'PENDING_AUTHENTICATION',
            'AUTHORIZED',
            'CAPTURE_REQUESTED',
            'CAPTURED',
            'SUCCESS',
            'FAILED',
            'CANCELLED',
            'UNKNOWN',
            'REFUNDED',
        ].includes(nextStatus);
    }
    return false;
};

/**
 * Verify that gateway merchantReference belongs to this MongoDB order when provided.
 */
export const verifyOrderReference = (payment, merchantReference) => {
    const ref = String(merchantReference || '').trim();
    if (!ref) return { matched: true };
    const candidates = [
        String(payment?.orderId || '').trim(),
        String(payment?.projectNumber || '').trim(),
        String(payment?.projectNumber || '').trim().substring(0, 50),
    ].filter(Boolean);
    if (candidates.length === 0 || candidates.includes(ref)) {
        return { matched: true };
    }
    return {
        matched: false,
        reason: `Order reference mismatch: expected [${candidates.join(', ')}], gateway reported '${ref}'.`,
    };
};

/**
 * Verify that the amount and currency reported by ANZ Worldline match the original MongoDB order.
 */
export const verifyOrderAmountAndCurrency = (payment, gatewayAmountInCents, gatewayCurrency) => {
    if (gatewayAmountInCents === null || gatewayAmountInCents === undefined) {
        return { matched: true };
    }
    const expectedAmount = Number(payment?.amountInCents);
    const expectedCurrency = String(payment?.currency || 'AUD').trim().toUpperCase();
    const actualAmount = Number(gatewayAmountInCents);
    const actualCurrency = String(gatewayCurrency || expectedCurrency).trim().toUpperCase();

    if (Number.isFinite(expectedAmount) && Number.isFinite(actualAmount) && actualAmount !== expectedAmount) {
        return {
            matched: false,
            reason: `Amount mismatch: expected ${expectedAmount} ${expectedCurrency}, gateway reported ${actualAmount} ${actualCurrency}.`,
        };
    }
    if (actualCurrency && expectedCurrency && actualCurrency !== expectedCurrency) {
        return {
            matched: false,
            reason: `Currency mismatch: expected ${expectedCurrency}, gateway reported ${actualCurrency}.`,
        };
    }
    return { matched: true };
};

/**
 * Preserve related ANZ Worldline payment IDs (e.g. _0 -> _1 across maintenance/capture operations)
 * and append non-duplicate entries to bounded operationHistory.
 */
export const recordPaymentOperation = (
    payment,
    {
        operationId = '',
        status = '',
        statusCode = null,
        statusCategory = '',
        amountInCents = null,
        source = 'sync',
    } = {}
) => {
    if (!payment) return;

    const cleanOpId = String(operationId || '').trim();
    const cleanExistingTx = String(payment.transactionId || '').trim();
    const existingRelated = Array.isArray(payment.relatedTransactionIds) ? payment.relatedTransactionIds : [];
    const mergedRelated = Array.from(new Set([...existingRelated, cleanExistingTx, cleanOpId].filter(Boolean)));
    if (mergedRelated.length > 0) {
        payment.relatedTransactionIds = mergedRelated.slice(-20);
    }

    const cleanStatus = String(status || '').trim();
    const normalizedCode =
        statusCode !== null && statusCode !== undefined && statusCode !== '' ? Number(statusCode) : null;
    const cleanCategory = String(statusCategory || '').trim().toUpperCase();
    const normalizedAmount =
        amountInCents !== null && amountInCents !== undefined && Number.isFinite(Number(amountInCents))
            ? Number(amountInCents)
            : null;

    if (cleanOpId || cleanStatus || normalizedCode !== null) {
        const history = Array.isArray(payment.operationHistory) ? [...payment.operationHistory] : [];
        const lastEntry = history[history.length - 1];
        const isDuplicateTail =
            lastEntry &&
            String(lastEntry.operationId || '') === cleanOpId &&
            String(lastEntry.status || '') === cleanStatus &&
            (lastEntry.statusCode ?? null) === normalizedCode &&
            String(lastEntry.source || '') === String(source || 'sync');

        if (!isDuplicateTail) {
            history.push({
                operationId: cleanOpId,
                status: cleanStatus,
                statusCode: normalizedCode,
                statusCategory: cleanCategory,
                amountInCents: normalizedAmount,
                source: String(source || 'sync'),
                recordedAt: new Date(),
            });
            payment.operationHistory = history.slice(-25);
        }
    }
};

/**
 * Core unlocked gateway sync. Callers must hold coalesceSync(String(payment._id), ...)
 * (used directly by processWebhookEvent to avoid re-entrant coalesceSync deadlocks).
 */
export const syncPaymentWithGatewayUnlocked = async (
    payment,
    queryParams = {},
    { allowReverifyTerminal = false, skipAutoCapture = false } = {}
) => {
    const freshPayment = await Payment.findById(payment._id);
    if (!freshPayment) {
        return { payment, verificationState: 'verified', verificationDelayed: false, changed: false };
    }

    const creds = getCredentials();
    const hcId = String(freshPayment.hostedCheckoutId || '');
    const txId = String(freshPayment.transactionId || '');
    const recordIsMock = Boolean(
        freshPayment.rawResponse?.isMock ||
        /^hc_\d{10,}/.test(hcId) ||
        txId.startsWith('txn_sim_')
    );
    if (recordIsMock && !creds.isSimulation) {
        freshPayment.lastVerifiedAt = new Date();
        freshPayment.lastGatewayError = 'Simulated/mock payment record cannot be verified or reported as a real ANZ payment.';
        await freshPayment.save().catch(() => { });
        return {
            payment: freshPayment,
            verificationState: 'mock_rejected',
            verificationDelayed: false,
            changed: false,
            previousStatus: freshPayment.status,
        };
    }

    if (!allowReverifyTerminal && (freshPayment.status === 'SUCCESS' || freshPayment.status === 'REFUNDED')) {
        if (freshPayment.status === 'SUCCESS' && !freshPayment.confirmationEmailSent && !recordIsMock) {
            await notifyCustomerPaymentSuccess(freshPayment).catch(() => { });
        }
        return { payment: freshPayment, verificationState: 'verified', verificationDelayed: false, changed: false };
    }

    const options = {
        existingTransactionId: freshPayment.transactionId || '',
        alreadyCaptured: Boolean(
            freshPayment.capturedAt ||
            freshPayment.captureRequested ||
            freshPayment.paymentState === 'CAPTURE_REQUESTED' ||
            freshPayment.status === 'CAPTURE_REQUESTED' ||
            freshPayment.status === 'SUCCESS'
        ),
        skipAutoCapture: Boolean(skipAutoCapture),
    };

    let statusResult;
    try {
        if (freshPayment.hostedCheckoutId) {
            statusResult = await getHostedCheckoutStatus(freshPayment.hostedCheckoutId, queryParams, options);
        } else if (freshPayment.transactionId) {
            statusResult = await getPaymentByIdFromGateway(freshPayment.transactionId, options);
        } else {
            return { payment: freshPayment, verificationState: 'verified', verificationDelayed: false, changed: false };
        }
    } catch (gatewayErr) {
        // Preserve last known status; only record diagnostics and verification timestamp
        freshPayment.lastGatewayError = gatewayErr.message || 'Gateway verification unavailable';
        freshPayment.lastVerifiedAt = new Date();
        await freshPayment.save().catch(() => { });
        throw gatewayErr;
    }

    const previousStatus = freshPayment.status;

    const derived = derivePaymentState({
        mappedStatus: statusResult.status,
        rawStatus: statusResult.rawStatus,
        statusCode: statusResult.statusCode ?? null,
        isAuthorized: statusResult.isAuthorized ?? null,
        acquiredAmountInCents: statusResult.acquiredAmountInCents ?? null,
        expectedAmountInCents: freshPayment.amountInCents,
        threeDSecureStatus: statusResult.threeDSecureStatus || '',
    });

    if (statusResult.captureTriggered || derived.paymentState === 'CAPTURE_REQUESTED' || derived.isCaptured) {
        freshPayment.captureRequested = true;
    }
    if (derived.isCaptured) {
        freshPayment.capturedAt = freshPayment.capturedAt || new Date();
    }

    // Defense-in-depth: never mark SUCCESS unless derived.isCaptured === true
    if (derived.status === 'SUCCESS' && !derived.isCaptured) {
        derived.status = 'PENDING';
    }

    // Verify order ownership, amount, and currency before accepting SUCCESS
    if (derived.status === 'SUCCESS') {
        const refCheck = verifyOrderReference(freshPayment, statusResult.merchantReference);
        if (!refCheck.matched) {
            console.error(`❌ [PaymentSync] ${refCheck.reason} (orderId=${freshPayment.orderId})`);
            freshPayment.lastGatewayError = refCheck.reason;
            freshPayment.lastVerifiedAt = new Date();
            await freshPayment.save();
            await notifyAdminPaymentAlert(freshPayment, 'REFERENCE_MISMATCH').catch(() => { });
            return {
                payment: freshPayment,
                verificationState: 'mismatch',
                verificationDelayed: false,
                changed: false,
                previousStatus,
            };
        }

        const moneyCheck = verifyOrderAmountAndCurrency(
            freshPayment,
            statusResult.gatewayAmountInCents,
            statusResult.gatewayCurrency
        );
        if (!moneyCheck.matched) {
            console.error(`❌ [PaymentSync] ${moneyCheck.reason} (orderId=${freshPayment.orderId})`);
            freshPayment.lastGatewayError = moneyCheck.reason;
            freshPayment.lastVerifiedAt = new Date();
            await freshPayment.save();
            await notifyAdminPaymentAlert(freshPayment, 'AMOUNT_MISMATCH').catch(() => { });
            return {
                payment: freshPayment,
                verificationState: 'mismatch',
                verificationDelayed: false,
                changed: false,
                previousStatus,
            };
        }
    }

    const rawUpper = String(statusResult.rawStatus || '').toUpperCase();
    const isReversalOrChargeback = ['REVERSED', 'CHARGEBACKED', 'CHARGEBACK'].includes(rawUpper);
    const sameTransaction =
        !freshPayment.transactionId ||
        !statusResult.transactionId ||
        String(freshPayment.transactionId) === String(statusResult.transactionId) ||
        String(statusResult.transactionId).startsWith(String(freshPayment.transactionId)) ||
        String(freshPayment.transactionId).startsWith(String(statusResult.transactionId));

    const isTerminalProtected =
        (freshPayment.status === 'SUCCESS' &&
            derived.status !== 'SUCCESS' &&
            derived.status !== 'REFUNDED' &&
            !(isReversalOrChargeback && sameTransaction)) ||
        (freshPayment.status === 'REFUNDED' && derived.status !== 'REFUNDED');

    if (isTerminalProtected) {
        console.warn(`ℹ️ [PaymentSync] Ignoring stale/lower-precedence gateway status '${statusResult.rawStatus || derived.status}' for ${freshPayment.orderId} (preserved ${freshPayment.status}).`);
        freshPayment.lastVerifiedAt = new Date();
        await freshPayment.save();
        return {
            payment: freshPayment,
            verificationState: 'verified',
            verificationDelayed: false,
            changed: false,
            previousStatus,
        };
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

    if (Array.isArray(statusResult.relatedTransactionIds) && statusResult.relatedTransactionIds.length > 0) {
        const existingRel = Array.isArray(freshPayment.relatedTransactionIds) ? freshPayment.relatedTransactionIds : [];
        freshPayment.relatedTransactionIds = Array.from(
            new Set([...existingRel, ...statusResult.relatedTransactionIds].filter(Boolean))
        ).slice(-20);
    }

    recordPaymentOperation(freshPayment, {
        operationId: statusResult.transactionId || freshPayment.transactionId || '',
        status: statusResult.rawStatus || derived.paymentState || derived.status || '',
        statusCode: statusResult.statusCode ?? null,
        statusCategory: statusResult.statusCategory || '',
        amountInCents: statusResult.acquiredAmountInCents ?? statusResult.gatewayAmountInCents ?? null,
        source: 'sync',
    });

    if (
        statusResult.transactionId &&
        (!freshPayment.transactionId || derived.status === 'SUCCESS' || derived.paymentState === 'CAPTURE_REQUESTED')
    ) {
        freshPayment.transactionId = statusResult.transactionId;
    }

    if (statusResult.rawStatus) {
        freshPayment.gatewayStatus = String(statusResult.rawStatus);
    }
    if (statusResult.statusCode !== null && statusResult.statusCode !== undefined) {
        freshPayment.gatewayStatusCode = Number(statusResult.statusCode);
    }
    if (statusResult.acquiredAmountInCents !== null && statusResult.acquiredAmountInCents !== undefined) {
        freshPayment.acquiredAmountInCents = Number(statusResult.acquiredAmountInCents);
    }
    if (statusResult.threeDSecureStatus) {
        freshPayment.threeDSecureStatus = statusResult.threeDSecureStatus;
    }
    if (statusResult.threeDSecureFlow) {
        freshPayment.threeDSecureFlow = statusResult.threeDSecureFlow;
    }
    if (statusResult.authorizationCode) {
        freshPayment.authorizationCode = statusResult.authorizationCode;
    }
    if (statusResult.paymentProductId !== null && statusResult.paymentProductId !== undefined) {
        freshPayment.paymentProductId = Number(statusResult.paymentProductId);
    }
    if (!freshPayment.gatewayEnvironment) {
        freshPayment.gatewayEnvironment = recordIsMock
            ? 'simulation'
            : creds.isProd
                ? 'production'
                : 'sandbox';
    }
    freshPayment.isMock = recordIsMock || Boolean(statusResult.isMock);

    if (statusResult.response) {
        freshPayment.rawResponse = sanitizeGatewayResponseForStorage(statusResult.response);
    }

    freshPayment.lastVerifiedAt = new Date();
    if (derived.captureIncomplete) {
        freshPayment.lastGatewayError = `Incomplete capture: acquired ${statusResult.acquiredAmountInCents || 0} of ${freshPayment.amountInCents} cents.`;
    } else if (derived.threeDSIncomplete) {
        freshPayment.lastGatewayError = `3-D Secure authentication incomplete (status=${statusResult.threeDSecureStatus}).`;
    } else {
        freshPayment.lastGatewayError = statusResult.captureError || '';
    }

    await freshPayment.save();

    if (freshPayment.status === 'SUCCESS' && !freshPayment.isMock && !statusResult.isMock) {
        await notifyCustomerPaymentSuccess(freshPayment).catch(() => { });
    } else if (freshPayment.status === 'FAILED' && previousStatus !== 'FAILED') {
        await notifyAdminPaymentAlert(freshPayment, isReversalOrChargeback ? 'REVERSED' : 'FAILED').catch(() => { });
    }

    return {
        payment: freshPayment,
        verificationState: derived.captureIncomplete ? 'mismatch' : 'verified',
        verificationDelayed: false,
        changed: previousStatus !== freshPayment.status,
        previousStatus,
    };
};

/**
 * Synchronize a payment document with ANZ Worldline inside a coalesced critical section.
 * Never overwrites payment.status on gateway errors or timeouts.
 */
export const syncPaymentWithGateway = async (payment, queryParams = {}, options = {}) => {
    const syncKey = String(payment._id);
    return coalesceSync(syncKey, () => syncPaymentWithGatewayUnlocked(payment, queryParams, options));
};

export default {
    coalesceSync,
    serializePaymentWork,
    canTransitionStatus,
    recordPaymentOperation,
    verifyOrderAmountAndCurrency,
    verifyOrderReference,
    syncPaymentWithGatewayUnlocked,
    syncPaymentWithGateway,
};
