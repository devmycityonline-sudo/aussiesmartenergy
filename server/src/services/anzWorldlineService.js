import crypto from 'crypto';
import https from 'https';
import onlinePaymentsSdk from 'onlinepayments-sdk-nodejs';

/**
 * ANZ Worldline Solutions Payment Gateway Service
 * Integrates ANZ Worldline Hosted Checkout Page (CreateHostedCheckout) and Status verification APIs.
 * Official Docs: https://docs.anzworldline-solutions.com.au/en/integration/basic-integration-methods/hosted-checkout-page
 */

let sdkClient = null;
let sdkClientKey = '';

const DEFAULT_GATEWAY_TIMEOUT_MS = 15000;

const getGatewayTimeoutMs = () => {
    const parsed = Number(process.env.ANZ_REQUEST_TIMEOUT_MS);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_GATEWAY_TIMEOUT_MS;
};


/**
 * Bound any gateway SDK request so stalled sockets never hang Express handlers indefinitely.
 */
const withTimeout = (promise, timeoutMs, operationName) => {
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
            const err = new Error(`ANZ Worldline ${operationName} timed out after ${timeoutMs}ms`);
            err.code = 'GATEWAY_TIMEOUT';
            reject(err);
        }, timeoutMs);
    });

    return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
};

export const sanitizeGatewayResponseForStorage = (res) => {
    if (!res || typeof res !== 'object') return res;
    if ('body' in res || 'status' in res || 'isSuccess' in res) {
        return {
            status: res.status,
            isSuccess: res.isSuccess,
            body: res.body || undefined,
        };
    }
    return res;
};

const AU_STATE_REGEX = /\b(NSW|VIC|QLD|WA|SA|TAS|ACT|NT)\b/i;
const AU_POSTCODE_REGEX = /\b(\d{4})\b/;

/**
 * Parse real customer billing address fields without fabricating placeholder values.
 * Returns null if no address or countryCode was provided.
 */
export const parseBillingAddress = (customer = {}) => {
    if (!customer || typeof customer !== 'object') return null;

    const structured = customer.billingAddress && typeof customer.billingAddress === 'object'
        ? customer.billingAddress
        : null;

    const rawAddress = String(customer.address || '').trim();
    const explicitCountry = String(structured?.countryCode || customer.countryCode || '').trim().toUpperCase();

    if (!rawAddress && !structured && !explicitCountry) {
        return null;
    }

    const billing = {
        countryCode: explicitCountry || 'AU',
    };

    if (structured) {
        if (structured.street) billing.street = String(structured.street).trim().slice(0, 50);
        if (structured.houseNumber) billing.houseNumber = String(structured.houseNumber).trim().slice(0, 15);
        if (structured.city) billing.city = String(structured.city).trim().slice(0, 40);
        if (structured.state) billing.state = String(structured.state).trim().slice(0, 35);
        if (structured.zip) billing.zip = String(structured.zip).trim().slice(0, 10);
        if (Object.keys(billing).length > 1 || explicitCountry) {
            return billing;
        }
        return null;
    }

    if (!rawAddress) {
        return explicitCountry ? billing : null;
    }

    let remaining = rawAddress;
    const postcodeMatch = remaining.match(AU_POSTCODE_REGEX);
    if (postcodeMatch) {
        billing.zip = postcodeMatch[1];
        remaining = remaining.replace(postcodeMatch[0], ' ');
    }

    const stateMatch = remaining.match(AU_STATE_REGEX);
    if (stateMatch) {
        billing.state = stateMatch[1].toUpperCase();
        remaining = remaining.replace(stateMatch[0], ' ');
    }

    const parts = remaining
        .split(',')
        .map((p) => p.replace(/\s+/g, ' ').trim())
        .filter(Boolean);

    if (parts.length >= 2) {
        billing.street = parts.slice(0, -1).join(', ').slice(0, 50);
        billing.city = parts[parts.length - 1].slice(0, 40);
    } else if (parts.length === 1) {
        billing.street = parts[0].slice(0, 50);
    }

    return billing;
};

const formatCustomerContactDetails = (customer = {}) => {
    const contactDetails = {};
    const email = String(customer.email || '').trim();
    const phone = String(customer.phone || '').trim();

    if (email) {
        contactDetails.emailAddress = email;
    }
    if (phone) {
        contactDetails.phoneNumber = phone;
        const digits = phone.replace(/\D/g, '');
        if (/^04\d{8}$/.test(digits)) {
            contactDetails.mobilePhoneNumber = `+61${digits.slice(1)}`;
        } else if (/^614\d{8}$/.test(digits)) {
            contactDetails.mobilePhoneNumber = `+${digits}`;
        }
    }
    return contactDetails;
};

/**
 * Extract amountInCents and currencyCode from an ANZ payment/checkout/webhook payload.
 */
export const extractGatewayAmountAndCurrency = (payload = {}) => {
    const paymentOutput =
        payload?.createdPaymentOutput?.payment?.paymentOutput ||
        payload?.payment?.paymentOutput ||
        payload?.paymentOutput ||
        null;
    const refundOutput = payload?.refund?.refundOutput || payload?.refundOutput || null;

    const money =
        paymentOutput?.amountOfMoney ||
        paymentOutput?.acquiredAmount?.amountOfMoney ||
        paymentOutput?.acquiredAmount ||
        refundOutput?.amountOfMoney ||
        null;

    if (!money || money.amount === undefined || money.amount === null) {
        return null;
    }

    const amountInCents = Number(money.amount);
    if (!Number.isFinite(amountInCents)) {
        return null;
    }

    return {
        amountInCents,
        currencyCode: String(money.currencyCode || '').trim().toUpperCase(),
    };
};

export const extractAcquiredAmountAndCurrency = (payload = {}) => {
    const paymentOutput =
        payload?.createdPaymentOutput?.payment?.paymentOutput ||
        payload?.payment?.paymentOutput ||
        payload?.paymentOutput ||
        null;
    const money = paymentOutput?.acquiredAmount?.amountOfMoney || paymentOutput?.acquiredAmount || null;
    if (!money || money.amount === undefined || money.amount === null) {
        return null;
    }
    const amountInCents = Number(money.amount);
    if (!Number.isFinite(amountInCents)) return null;
    return {
        amountInCents,
        currencyCode: String(money.currencyCode || '').trim().toUpperCase(),
    };
};

export const extractGatewayMerchantReference = (payload = {}) => {
    const paymentOutput =
        payload?.createdPaymentOutput?.payment?.paymentOutput ||
        payload?.payment?.paymentOutput ||
        payload?.paymentOutput ||
        null;
    const refundOutput = payload?.refund?.refundOutput || payload?.refundOutput || null;
    return String(
        paymentOutput?.references?.merchantReference ||
        paymentOutput?.references?.merchantOrderId ||
        refundOutput?.references?.merchantReference ||
        refundOutput?.references?.merchantOrderId ||
        payload?.merchantReference ||
        payload?.merchantOrderId ||
        ''
    ).trim();
};

export const extractPaymentTelemetry = (payload = {}) => {
    const paymentObj =
        payload?.createdPaymentOutput?.payment ||
        payload?.payment ||
        (payload?.statusOutput || payload?.paymentOutput ? payload : null);
    const paymentOutput = paymentObj?.paymentOutput || payload?.paymentOutput || null;
    const cardOutput = paymentOutput?.cardPaymentMethodSpecificOutput || null;
    const statusOutput = paymentObj?.statusOutput || payload?.statusOutput || null;
    const acquired = extractAcquiredAmountAndCurrency(payload);

    return {
        statusCode: statusOutput?.statusCode ?? null,
        statusCategory: String(statusOutput?.statusCategory || '').trim().toUpperCase(),
        isAuthorized: statusOutput?.isAuthorized ?? null,
        acquiredAmountInCents: acquired?.amountInCents ?? null,
        acquiredCurrency: acquired?.currencyCode || '',
        merchantReference: extractGatewayMerchantReference(payload),
        threeDSecureStatus: String(cardOutput?.threeDSecureResults?.authenticationStatus || '').trim(),
        threeDSecureFlow: String(cardOutput?.threeDSecureResults?.flow || '').trim(),
        authorizationCode: String(cardOutput?.authorisationCode || '').trim(),
        paymentProductId: cardOutput?.paymentProductId ?? null,
    };
};

/**
 * Derive unambiguous state & capture flags without ever treating auth, capture request,
 * incomplete 3DS, partial capture, or unknown responses as SUCCESS / CAPTURED.
 * Does NOT invent a SETTLED state because ANZ Online Payments API does not report bank payout settlement.
 */
export const derivePaymentState = ({
    mappedStatus,
    rawStatus = '',
    statusCode = null,
    isAuthorized = null,
    acquiredAmountInCents = null,
    expectedAmountInCents = null,
    threeDSecureStatus = '',
}) => {
    const rawUpper = String(rawStatus || '').trim().toUpperCase();
    const threeDSUpper = String(threeDSecureStatus || '').trim().toUpperCase();
    const numericStatusCode = statusCode !== null && statusCode !== undefined && statusCode !== '' ? Number(statusCode) : null;

    if (mappedStatus === 'REFUNDED') {
        return { status: 'REFUNDED', paymentState: 'REFUNDED', isCaptured: true };
    }
    if (mappedStatus === 'CANCELLED') {
        return { status: 'CANCELLED', paymentState: 'CANCELLED', isCaptured: false };
    }
    if (
        mappedStatus === 'FAILED' ||
        rawUpper === 'REJECTED_CAPTURE' ||
        rawUpper.endsWith('.REJECTED_CAPTURE') ||
        numericStatusCode === 93
    ) {
        return { status: 'FAILED', paymentState: 'FAILED', isCaptured: false };
    }
    if (mappedStatus === 'UNKNOWN') {
        return { status: 'UNKNOWN', paymentState: 'UNKNOWN', isCaptured: false };
    }

    if (
        rawUpper === 'PENDING_AUTHENTICATION' ||
        rawUpper.endsWith('.PENDING_AUTHENTICATION') ||
        rawUpper === 'AUTHENTICATION_REQUESTED'
    ) {
        return { status: 'PENDING', paymentState: 'PENDING_AUTHENTICATION', isCaptured: false };
    }

    if (
        rawUpper === 'CAPTURE_REQUESTED' ||
        rawUpper.endsWith('.CAPTURE_REQUESTED') ||
        [4, 91, 92, 99].includes(numericStatusCode)
    ) {
        return { status: 'PENDING', paymentState: 'CAPTURE_REQUESTED', isCaptured: false };
    }

    if (
        rawUpper === 'PENDING_CAPTURE' ||
        rawUpper.endsWith('.PENDING_CAPTURE') ||
        numericStatusCode === 5 ||
        numericStatusCode === 56
    ) {
        return {
            status: 'PENDING',
            paymentState: isAuthorized === false ? 'PENDING' : 'AUTHORIZED',
            isCaptured: false,
        };
    }

    if (mappedStatus === 'SUCCESS') {
        if (
            acquiredAmountInCents !== null &&
            expectedAmountInCents !== null &&
            acquiredAmountInCents < expectedAmountInCents
        ) {
            return {
                status: 'PENDING',
                paymentState: acquiredAmountInCents > 0 ? 'CAPTURE_REQUESTED' : 'AUTHORIZED',
                isCaptured: false,
                captureIncomplete: true,
            };
        }
        if (['N', 'R', 'C'].includes(threeDSUpper)) {
            return {
                status: 'PENDING',
                paymentState: 'PENDING_AUTHENTICATION',
                isCaptured: false,
                threeDSIncomplete: true,
            };
        }
        return { status: 'SUCCESS', paymentState: 'CAPTURED', isCaptured: true };
    }

    return {
        status: 'PENDING',
        paymentState: isAuthorized === true ? 'AUTHORIZED' : 'PENDING',
        isCaptured: false,
    };
};

const extractGatewayErrorMessage = (response, fallbackMessage = 'ANZ Worldline Gateway error') => {
    const errObj = response?.body?.errors?.[0];
    if (errObj) {
        return errObj.message || errObj.id || errObj.code || fallbackMessage;
    }
    if (response?.status) {
        return `${fallbackMessage} (HTTP ${response.status})`;
    }
    return fallbackMessage;
};

/**
 * Mask credential string for safe diagnostic logging
 */
export const maskCredential = (val) => {
    if (!val) return '[NOT CONFIGURED]';
    const trimmed = String(val).trim();
    if (trimmed.length <= 8) return '****';
    return `${trimmed.substring(0, 4)}...${trimmed.substring(trimmed.length - 4)}`;
};

export const LIVE_ANZ_HOST = 'payment.anzworldline-solutions.com.au';
export const PREPROD_ANZ_HOST = 'payment.preprod.anzworldline-solutions.com.au';

export const isPlaceholder = (val) => {
    if (!val) return true;
    const lower = String(val).trim().toLowerCase();
    return (
        lower === '' ||
        lower === 'your_anz_api_key' ||
        lower === 'your_api_key_id' ||
        lower === 'your_api_key_here' ||
        lower === 'sandbox_api_key' ||
        lower === 'your_merchant_id' ||
        lower === 'your_merchant_id_here' ||
        lower === 'sandbox_merchant_id' ||
        lower === 'your_anz_merchant_id' ||
        lower === 'your_secret_api_key' ||
        lower === 'your_api_secret_here' ||
        lower === 'sandbox_api_secret' ||
        lower === 'your_anz_api_secret' ||
        lower === 'sandbox_webhook_secret' ||
        lower === 'your_anz_webhook_secret' ||
        lower === 'your_webhook_secret' ||
        lower === 'your_webhook_key_id' ||
        lower === 'your_anz_webhook_key_id' ||
        lower === 'sandbox_webhook_key_id'
    );
};

export const getCredentials = () => {
    const nodeEnv = (process.env.NODE_ENV || '').trim().toLowerCase();
    const paymentMode = (process.env.PAYMENT_MODE || '').trim().toLowerCase();
    const rawAnzEnvs = [
        process.env.ANZ_ENV,
        process.env.ANZ_ENVIRONMENT,
        process.env.ANZ_WORLDLINE_ENVIRONMENT,
    ]
        .map((v) => String(v || '').trim().toLowerCase())
        .filter(Boolean);
    const uniqueAnzEnvs = Array.from(new Set(rawAnzEnvs));
    const hasConflictingAnzEnv = uniqueAnzEnvs.length > 1;
    const explicitAnzEnv = uniqueAnzEnvs[0] || '';

    const env = (
        explicitAnzEnv ||
        (paymentMode === 'production' ? 'production' : nodeEnv === 'production' ? '' : 'sandbox')
    ).trim().toLowerCase();

    const apiKeyId = (process.env.ANZ_API_KEY || process.env.ANZ_WORLDLINE_API_KEY || '').trim();
    const secretApiKey = (process.env.ANZ_API_SECRET || process.env.ANZ_WORLDLINE_API_SECRET || '').trim();
    const merchantId = (process.env.ANZ_MERCHANT_ID || process.env.ANZ_WORLDLINE_MERCHANT_ID || '').trim();
    const webhookKeyId = (process.env.ANZ_WEBHOOK_KEY_ID || process.env.ANZ_WORLDLINE_WEBHOOK_KEY_ID || '').trim();
    const webhookSecret = (process.env.ANZ_WORLDLINE_WEBHOOK_SECRET || process.env.ANZ_WEBHOOK_SECRET || '').trim();

    const isProd =
        nodeEnv === 'production' ||
        env === 'production' ||
        env === 'prod' ||
        paymentMode === 'production';
    const isSimulation = nodeEnv !== 'production' && paymentMode === 'simulation' && !isProd;

    const defaultEndpoint = isProd ? LIVE_ANZ_HOST : PREPROD_ANZ_HOST;

    const configuredEndpoint = (process.env.ANZ_API_ENDPOINT || process.env.ANZ_WORLDLINE_API_ENDPOINT || '').trim();
    const rawEndpoint = configuredEndpoint || defaultEndpoint;

    const host = rawEndpoint
        .replace(/^https?:\/\//i, '')
        .replace(/\/.*$/, '')
        .trim();
    return {
        nodeEnv,
        env,
        explicitAnzEnv,
        hasConflictingAnzEnv,
        paymentMode,
        isProd,
        isSimulation,
        apiKeyId,
        secretApiKey,
        merchantId,
        webhookKeyId,
        webhookSecret,
        configuredEndpoint,
        rawEndpoint,
        host,
    };
};

/**
 * Perform strict server-side verification of ANZ Worldline environment variables.
 * Never silently downgrades NODE_ENV=production to sandbox or simulation on contradictory/missing config.
 */
export const verifyAnzWorldlineConfig = () => {
    const {
        nodeEnv,
        env,
        explicitAnzEnv,
        hasConflictingAnzEnv,
        paymentMode,
        isProd,
        isSimulation,
        apiKeyId,
        secretApiKey,
        merchantId,
        webhookKeyId,
        webhookSecret,
        host,
    } = getCredentials();

    const missingOrInvalid = [];
    const errors = [];

    if (hasConflictingAnzEnv) {
        errors.push('Conflicting ANZ environment variables configured (ANZ_ENV / ANZ_ENVIRONMENT / ANZ_WORLDLINE_ENVIRONMENT).');
    }

    if (nodeEnv === 'production') {
        if (paymentMode === 'simulation') {
            errors.push('NODE_ENV=production cannot run in simulation/mock mode (PAYMENT_MODE=simulation).');
        } else if (paymentMode && paymentMode !== 'production') {
            errors.push(`NODE_ENV=production contradicts PAYMENT_MODE='${paymentMode}' (must be 'production').`);
        }

        if (explicitAnzEnv && explicitAnzEnv !== 'production' && explicitAnzEnv !== 'prod') {
            errors.push(`NODE_ENV=production contradicts ANZ environment '${explicitAnzEnv}' (must be 'production').`);
        }

        if (!explicitAnzEnv && !paymentMode) {
            errors.push('NODE_ENV=production requires explicit live ANZ environment flags (ANZ_ENVIRONMENT=production and/or PAYMENT_MODE=production).');
        }

        if (host.toLowerCase() !== LIVE_ANZ_HOST) {
            errors.push(`NODE_ENV=production requires live ANZ endpoint '${LIVE_ANZ_HOST}', but resolved '${host || 'unset'}'.`);
        }

        if (!merchantId || isPlaceholder(merchantId)) missingOrInvalid.push('ANZ_MERCHANT_ID');
        if (!apiKeyId || isPlaceholder(apiKeyId)) missingOrInvalid.push('ANZ_API_KEY');
        if (!secretApiKey || isPlaceholder(secretApiKey)) missingOrInvalid.push('ANZ_API_SECRET');
        if (!webhookKeyId || isPlaceholder(webhookKeyId)) missingOrInvalid.push('ANZ_WEBHOOK_KEY_ID');
        if (!webhookSecret || isPlaceholder(webhookSecret)) missingOrInvalid.push('ANZ_WEBHOOK_SECRET');
    } else {
        // Non-production runtime must NEVER accidentally point at live ANZ production
        if (paymentMode === 'production') {
            errors.push(`Non-production NODE_ENV ('${nodeEnv || 'unset'}') cannot activate PAYMENT_MODE=production.`);
        }
        if (explicitAnzEnv === 'production' || explicitAnzEnv === 'prod') {
            errors.push(`Non-production NODE_ENV ('${nodeEnv || 'unset'}') cannot activate live ANZ environment '${explicitAnzEnv}'.`);
        }
        if (host.toLowerCase() === LIVE_ANZ_HOST) {
            errors.push(`Non-production NODE_ENV ('${nodeEnv || 'unset'}') cannot target live ANZ endpoint '${LIVE_ANZ_HOST}'.`);
        }

        if (!isSimulation) {
            if (!merchantId || isPlaceholder(merchantId)) missingOrInvalid.push('ANZ_MERCHANT_ID');
            if (!apiKeyId || isPlaceholder(apiKeyId)) missingOrInvalid.push('ANZ_API_KEY');
            if (!secretApiKey || isPlaceholder(secretApiKey)) missingOrInvalid.push('ANZ_API_SECRET');
        }
    }

    if (missingOrInvalid.length > 0 || errors.length > 0) {
        const combinedParts = [];
        if (missingOrInvalid.length > 0) {
            combinedParts.push(`Missing or placeholder environment variable(s): ${missingOrInvalid.join(', ')}`);
        }
        if (errors.length > 0) {
            combinedParts.push(...errors);
        }
        const message = `ANZ Worldline Gateway Configuration Error: ${combinedParts.join(' ')}`;

        if (nodeEnv === 'production' || isProd) {
            console.error(`❌ [ANZ Worldline Production Error] ${message}`);
        } else {
            console.warn(`⚠️ [ANZ Worldline Config Notice] ${message}`);
        }

        return {
            isValid: false,
            isProd,
            env,
            host,
            missingVars: missingOrInvalid,
            errors,
            message,
        };
    }

    if (nodeEnv !== 'production' && !isSimulation && (!webhookSecret || isPlaceholder(webhookSecret))) {
        console.warn('⚠️ [ANZ Worldline Config Notice] ANZ_WEBHOOK_SECRET is not configured; signed sandbox webhooks will be rejected.');
    }

    if (nodeEnv === 'production' && !process.env.FRONTEND_URL) {
        console.warn('⚠️ [ANZ Worldline Config Warning] FRONTEND_URL is not explicitly set; falling back to https://www.aussiesmartenergy.com.au.');
    }

    console.log(`🔒 [ANZ Worldline Config Verified] Mode: ${isProd ? 'PRODUCTION' : (isSimulation ? 'SIMULATION' : 'SANDBOX')} | Environment: ${env} | Endpoint: https://${host}/ | Merchant ID: ${maskCredential(merchantId)} | API Key: ${maskCredential(apiKeyId)} | Webhook Key ID: ${maskCredential(webhookKeyId)} | Webhook Secret: ${maskCredential(webhookSecret)}`);

    return {
        isValid: true,
        env,
        host,
        isProd,
        merchantIdMasked: maskCredential(merchantId),
        apiKeyIdMasked: maskCredential(apiKeyId),
        webhookKeyIdConfigured: Boolean(webhookKeyId && !isPlaceholder(webhookKeyId)),
        webhookSecretConfigured: Boolean(webhookSecret && !isPlaceholder(webhookSecret)),
    };
};

/**
 * Startup gate: throws if gateway configuration is missing, contradictory, or unsafe for NODE_ENV.
 */
export const assertValidAnzStartupConfig = () => {
    const result = verifyAnzWorldlineConfig();
    if (!result.isValid) {
        const err = new Error(result.message);
        err.code = 'ANZ_CONFIG_INVALID';
        err.details = result;
        throw err;
    }
    return result;
};

/**
 * Initialize ANZ Worldline SDK Client
 */
const getSdkClient = () => {
    const { isProd, apiKeyId, secretApiKey, merchantId, host } = getCredentials();
    const secretFingerprint = crypto
        .createHash('sha256')
        .update(String(secretApiKey || ''))
        .digest('hex')
        .slice(0, 12);
    const currentKey = `${host}|${merchantId || ''}|${apiKeyId || ''}|${secretFingerprint}`;
    if (sdkClient && sdkClientKey === currentKey) return sdkClient;

    const verification = verifyAnzWorldlineConfig();

    if (!verification.isValid) {
        if (isProd) {
            console.error(`❌ [ANZ Worldline SDK] Failed to initialize client in production mode due to unconfigured variables: ${verification.missingVars.join(', ')}`);
        }
        return null;
    }

    try {
        sdkClient = onlinePaymentsSdk.init({
            host,
            apiKeyId,
            secretApiKey,
            integrator: 'AussieSmartEnergy',
            connectionOptions: {
                agent: new https.Agent({
                    keepAlive: true,
                    timeout: getGatewayTimeoutMs(),
                }),
            },
        });
        sdkClientKey = currentKey;
        console.log(`✅ [ANZ Worldline SDK] Client initialized for https://${host}/ (Merchant: ${maskCredential(merchantId)})`);
        return sdkClient;
    } catch (err) {
        console.error('❌ [ANZ Worldline SDK] Failed to initialize SDK client:', err.message);
        return null;
    }
};

/**
 * Test-only helper to inject a mock SDK client during automated verification.
 */
export const __setSdkClientForTests = (client) => {
    sdkClient = client;
    if (client) {
        const { apiKeyId, secretApiKey, merchantId, host } = getCredentials();
        const secretFingerprint = crypto
            .createHash('sha256')
            .update(String(secretApiKey || ''))
            .digest('hex')
            .slice(0, 12);
        sdkClientKey = `${host}|${merchantId || ''}|${apiKeyId || ''}|${secretFingerprint}`;
    } else {
        sdkClientKey = '';
    }
};

/**
 * Verify that an ANZ Worldline payment object strictly qualifies for auto-capture.
 * Requires explicit authorization (PENDING_CAPTURE + isAuthorized === true + compatible statusCode/statusCategory)
 * and rejects already-captured, capture-requested, or ambiguous states.
 */
export const isEligibleForAutoCapture = (paymentObj, options = {}) => {
    if (!paymentObj?.id) {
        return { eligible: false, reason: 'missing_payment_id' };
    }
    if (options.skipAutoCapture || options.alreadyCaptured) {
        return { eligible: false, reason: options.alreadyCaptured ? 'already_captured_or_requested' : 'skip_auto_capture' };
    }

    const pStatus = String(paymentObj.status || '').trim().toUpperCase();
    const statusCategory = String(paymentObj.statusOutput?.statusCategory || '').trim().toUpperCase();
    const rawCode = paymentObj.statusOutput?.statusCode;
    const statusCode = rawCode !== null && rawCode !== undefined && rawCode !== '' ? Number(rawCode) : null;
    const isAuthorized = paymentObj.statusOutput?.isAuthorized;

    if (pStatus !== 'PENDING_CAPTURE') {
        return { eligible: false, reason: `status_${pStatus || 'empty'}` };
    }
    if (isAuthorized !== true) {
        return { eligible: false, reason: 'not_explicitly_authorized' };
    }
    if (statusCode !== null && ![5, 56].includes(statusCode)) {
        return { eligible: false, reason: `ineligible_status_code_${statusCode}` };
    }
    if (statusCategory && !['PENDING_MERCHANT', 'PENDING_APPROVAL'].includes(statusCategory)) {
        return { eligible: false, reason: `ineligible_status_category_${statusCategory}` };
    }

    return { eligible: true, reason: 'authorized_pending_capture' };
};

/**
 * Idempotently capture an authorized payment in PENDING_CAPTURE state.
 */
export const captureAuthorizedPayment = async (client, merchantId, paymentId, alreadyCaptured = false) => {
    if (!client || !merchantId || !paymentId) {
        return { attempted: false, captured: false, alreadyCaptured: Boolean(alreadyCaptured) };
    }
    if (alreadyCaptured) {
        return { attempted: false, captured: false, alreadyCaptured: true, skipped: true };
    }

    try {
        console.log(`⚡ [ANZ Worldline API] Auto-capturing authorized payment ${paymentId}...`);
        const capRes = await withTimeout(
            client.payments.capturePayment(
                merchantId,
                paymentId,
                { isFinal: true },
                { idempotence: { key: `cap_${paymentId}`.slice(0, 40) } }
            ),
            getGatewayTimeoutMs(),
            'capturePayment'
        );

        if (capRes?.isSuccess === false) {
            const errId = capRes?.body?.errors?.[0]?.id || '';
            const errMsg = extractGatewayErrorMessage(capRes, 'Capture request rejected');
            // 409 / already captured means funds were already captured by ANZ or an earlier call
            if (capRes.status === 409 || String(errId).includes('ALREADY') || String(errId).includes('NOT_ALLOWED')) {
                console.warn(`ℹ️ [ANZ Worldline API] Capture already processed or not needed for ${paymentId}: ${errMsg}`);
                return { attempted: true, captured: false, alreadyCapturedOrSettled: true, error: errMsg, response: capRes };
            }
            console.warn(`⚠️ [ANZ Worldline API] Auto-capture returned error for ${paymentId}: ${errMsg}`);
            return { attempted: true, captured: false, error: errMsg, response: capRes };
        }

        const captureStatus = capRes?.body?.status || 'CAPTURE_REQUESTED';
        console.log(`✅ [ANZ Worldline API] Auto-capture successful for ${paymentId}: ${captureStatus}`);
        return {
            attempted: true,
            captured: true,
            status: captureStatus,
            captureId: capRes?.body?.id || '',
            response: capRes,
        };
    } catch (capErr) {
        console.warn(`⚠️ [ANZ Worldline API] Auto-capture exception for ${paymentId}:`, capErr.message);
        return { attempted: true, captured: false, error: capErr.message };
    }
};

/**
 * Create Hosted Checkout Session via ANZ Worldline CreateHostedCheckout API
 */
export const createHostedCheckoutSession = async ({
    orderId,
    amountInCents,
    currency = 'AUD',
    returnUrl,
    customer = {},
    packageDetails = {},
    projectNumber = '',
}) => {
    const { isSimulation, env, merchantId, apiKeyId, host } = getCredentials();
    const verification = verifyAnzWorldlineConfig();

    // In Production or Sandbox mode, configuration MUST be valid
    if (!verification.isValid && !isSimulation) {
        throw new Error(verification.message);
    }

    const client = getSdkClient();
    // Always send the unique immutable orderId as gateway merchantReference so shared projectNumber values
    // can never cause webhook/reference collisions across separate customer orders.
    const uniqueMerchantRef = String(orderId || projectNumber || '').trim();

    const contactDetails = formatCustomerContactDetails(customer);
    const billingAddress = parseBillingAddress(customer);
    const firstName = String(customer.firstName || '').trim();
    const lastName = String(customer.lastName || '').trim();

    const customerPayload = {};
    if (Object.keys(contactDetails).length > 0) {
        customerPayload.contactDetails = contactDetails;
    }
    if (firstName || lastName) {
        customerPayload.personalInformation = {
            name: {
                ...(firstName ? { firstName } : {}),
                ...(lastName ? { surname: lastName } : {}),
            },
        };
    }
    if (billingAddress) {
        customerPayload.billingAddress = billingAddress;
    }

    const threeDSecure = {
        skipAuthentication: false,
        challengeIndicator: 'no-preference',
    };
    if (process.env.ANZ_3DS_CHALLENGE_CANVAS_SIZE) {
        threeDSecure.challengeCanvasSize = process.env.ANZ_3DS_CHALLENGE_CANVAS_SIZE.trim();
    }

    const createHostedCheckoutRequest = {
        order: {
            amountOfMoney: {
                amount: amountInCents,
                currencyCode: currency.toUpperCase(),
            },
            ...(Object.keys(customerPayload).length > 0 ? { customer: customerPayload } : {}),
            references: {
                merchantReference: uniqueMerchantRef.substring(0, 50),
            },
        },
        cardPaymentMethodSpecificInput: {
            authorizationMode: 'SALE',
            transactionChannel: 'ECOMMERCE',
            threeDSecure,
        },
        hostedCheckoutSpecificInput: {
            locale: 'en_AU',
            returnUrl,
            showResultPage: false,
        },
    };

    if (process.env.ANZ_TEMPLATE_VARIANT) {
        createHostedCheckoutRequest.hostedCheckoutSpecificInput.variant = process.env.ANZ_TEMPLATE_VARIANT;
    }

    if (client) {
        try {
            console.log(`📡 [ANZ Worldline API] Requesting createHostedCheckout for Merchant ${maskCredential(merchantId)} on host ${host}...`);
            const response = await withTimeout(
                client.hostedCheckout.createHostedCheckout(
                    merchantId,
                    createHostedCheckoutRequest,
                    { idempotence: { key: String(orderId).slice(0, 40) } }
                ),
                getGatewayTimeoutMs(),
                'createHostedCheckout'
            );

            if (response?.isSuccess === false) {
                const apiErrMsg = extractGatewayErrorMessage(response, `ANZ Worldline API Error (Status ${response?.status || 403})`);
                if (!isSimulation) {
                    const err = new Error(`ANZ Worldline API Gateway Error: ${apiErrMsg}`);
                    err.status = response?.status || 403;
                    err.errorId = response?.body?.errorId || null;
                    err.gatewayErrors = response?.body?.errors || undefined;
                    throw err;
                }
                console.warn(`⚠️ [ANZ Worldline Development Notice] Gateway returned ${apiErrMsg}. Development simulation active.`);
            } else {
                const body = response?.body || response;
                if (body && (body.redirectUrl || body.hostedCheckoutRedirectUrl || body.hostedCheckoutId || body.partialRedirectUrl)) {
                    let redirectUrl = body.redirectUrl || body.hostedCheckoutRedirectUrl;
                    if (!redirectUrl && body.partialRedirectUrl) {
                        const cleanPartial = body.partialRedirectUrl.replace(/^\//, '');
                        if (cleanPartial.startsWith('http://') || cleanPartial.startsWith('https://')) {
                            redirectUrl = cleanPartial;
                        } else if (cleanPartial.startsWith(host)) {
                            redirectUrl = `https://${cleanPartial}`;
                        } else {
                            redirectUrl = `https://${host}/${cleanPartial}`;
                        }
                    } else if (redirectUrl && !redirectUrl.startsWith('http')) {
                        redirectUrl = `https://${host}/${redirectUrl.replace(/^\//, '')}`;
                    }

                    return {
                        hostedCheckoutId: body.hostedCheckoutId,
                        partialRedirectUrl: body.partialRedirectUrl || '',
                        redirectUrl,
                        RETURNMAC: body.RETURNMAC || '',
                        isMock: false,
                        raw: sanitizeGatewayResponseForStorage(response),
                    };
                }

                const apiErrMsg = extractGatewayErrorMessage(response, `ANZ Worldline API Error (Status ${response?.status || 403})`);
                if (!isSimulation) {
                    throw new Error(`ANZ Worldline API Gateway Error: ${apiErrMsg}`);
                }
                console.warn(`⚠️ [ANZ Worldline Development Notice] Gateway returned ${apiErrMsg}. Development simulation active.`);
            }
        } catch (error) {
            console.error('❌ [ANZ Worldline API] CreateHostedCheckout Exception:', {
                status: error?.status || error?.response?.status || null,
                code: error?.code || null,
                errorId: error?.errorId || error?.body?.errorId || error?.response?.body?.errorId || null,
                message: error?.message || 'Unknown gateway error',
                errors: error?.gatewayErrors || error?.body?.errors || error?.response?.body?.errors || undefined,
                host,
                environment: env,
                merchantId: maskCredential(merchantId),
                apiKey: maskCredential(apiKeyId),
            });

            if (!isSimulation) {
                const wrappedErr = new Error(error?.message || 'ANZ Worldline Payment Gateway communication failed.');
                if (error?.code) wrappedErr.code = error.code;
                if (error?.status) wrappedErr.status = error.status;
                if (error?.errorId) wrappedErr.errorId = error.errorId;
                if (error?.gatewayErrors) wrappedErr.gatewayErrors = error.gatewayErrors;
                throw wrappedErr;
            }
        }
    } else if (!isSimulation) {
        throw new Error(`ANZ Worldline Payment Gateway is unavailable. ${verification.message}`);
    }

    // Local Test Simulation Mode - ONLY allowed if PAYMENT_MODE=simulation in local dev
    if (isSimulation) {
        const mockHostedCheckoutId = `hc_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
        let frontendUrl = (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, '');
        if (frontendUrl.includes('aussiesmartenergy.com.au') && !frontendUrl.includes('www.aussiesmartenergy.com.au')) {
            frontendUrl = frontendUrl.replace('://aussiesmartenergy.com.au', '://www.aussiesmartenergy.com.au');
        }
        const amountVal = (amountInCents / 100).toFixed(2);
        const formattedProjectNumber = String(projectNumber || orderId || '').trim();
        const constructedRedirectUrl = `${frontendUrl}/hostedcheckout/HostedCheckout/${mockHostedCheckoutId}?returnUrl=${encodeURIComponent(returnUrl)}&amount=${amountVal}&projectNumber=${encodeURIComponent(formattedProjectNumber)}&email=${encodeURIComponent(customer.email || '')}`;

        console.log(`ℹ️ [Development Simulation Mode] Hosted Checkout Redirect URL: ${constructedRedirectUrl}`);

        return {
            hostedCheckoutId: mockHostedCheckoutId,
            partialRedirectUrl: `hostedcheckout/HostedCheckout/${mockHostedCheckoutId}`,
            redirectUrl: constructedRedirectUrl,
            RETURNMAC: 'test_return_mac',
            isMock: true,
        };
    }

    throw new Error('ANZ Worldline Payment Gateway could not initialize session.');
};

/**
 * Re-query GetPayment after an automatic capture so the live ANZ status (CAPTURED / CAPTURE_REQUESTED) is captured.
 */
const resolvePaymentWithAutoCapture = async (client, merchantId, paymentObj, options = {}) => {
    let effectivePayment = paymentObj;
    let rawStatus = effectivePayment?.status || '';
    let captureResult = null;

    const eligibility = isEligibleForAutoCapture(effectivePayment, options);
    if (eligibility.eligible) {
        captureResult = await captureAuthorizedPayment(
            client,
            merchantId,
            effectivePayment.id,
            Boolean(options.alreadyCaptured)
        );

        if (captureResult.captured || captureResult.alreadyCapturedOrSettled) {
            try {
                const recheckRes = await withTimeout(
                    client.payments.getPayment(merchantId, effectivePayment.id),
                    getGatewayTimeoutMs(),
                    'getPaymentAfterCapture'
                );
                if (recheckRes?.isSuccess !== false && recheckRes?.body) {
                    effectivePayment = recheckRes.body;
                    rawStatus = effectivePayment.status || captureResult.status || rawStatus;
                } else if (captureResult.status) {
                    rawStatus = captureResult.status;
                }
            } catch (recheckErr) {
                console.warn(`⚠️ [ANZ Worldline API] Post-capture re-check note for ${effectivePayment.id}:`, recheckErr.message);
                if (captureResult.status) {
                    rawStatus = captureResult.status;
                }
            }
        }
    }

    return {
        paymentObj: effectivePayment,
        rawStatus,
        captureResult,
    };
};

const createGatewayUnavailableError = (message, code = 'GATEWAY_UNAVAILABLE') => {
    const err = new Error(message);
    err.code = code;
    err.isGatewayUnavailable = true;
    return err;
};

/**
 * Retrieve direct Payment status by ANZ Payment/Transaction ID via GetPayment API
 */
export const getPaymentByIdFromGateway = async (transactionId, options = {}) => {
    if (!transactionId) {
        throw createGatewayUnavailableError('Transaction ID is required to fetch payment details.', 'MISSING_TXN_ID');
    }

    const { isSimulation, merchantId } = getCredentials();
    if (isSimulation && transactionId.startsWith('txn_sim_')) {
        return {
            status: 'SUCCESS',
            rawStatus: 'CAPTURED',
            transactionId,
            isMock: true,
        };
    }

    const client = getSdkClient();
    if (!client) {
        throw createGatewayUnavailableError('ANZ Worldline Gateway client is not configured on backend.');
    }

    let response;
    try {
        response = await withTimeout(
            client.payments.getPayment(merchantId, transactionId),
            getGatewayTimeoutMs(),
            'getPayment'
        );
    } catch (err) {
        throw createGatewayUnavailableError(err.message || 'Gateway API unreachable', err.code || 'GATEWAY_TIMEOUT');
    }

    if (!response || response.isSuccess === false) {
        throw createGatewayUnavailableError(
            extractGatewayErrorMessage(response, 'Failed to retrieve payment from ANZ Worldline'),
            'GATEWAY_ERROR_RESPONSE'
        );
    }

    const initialPaymentObj = response.body || response;
    const { paymentObj, rawStatus: resolvedRawStatus, captureResult } = await resolvePaymentWithAutoCapture(
        client,
        merchantId,
        initialPaymentObj,
        options
    );

    const rawStatus = resolvedRawStatus || paymentObj.status || paymentObj.statusOutput?.statusCategory || '';
    const wrappedPayload = { createdPaymentOutput: { payment: paymentObj } };
    const mappedStatus = mapWorldlineStatusToInternal(rawStatus, wrappedPayload);
    const gatewayMoney = extractGatewayAmountAndCurrency({ payment: paymentObj });
    const telemetry = extractPaymentTelemetry(wrappedPayload);

    return {
        status: mappedStatus,
        rawStatus,
        ...telemetry,
        transactionId: paymentObj.id || transactionId,
        relatedTransactionIds: Array.from(new Set([transactionId, initialPaymentObj?.id, paymentObj?.id].filter(Boolean))),
        gatewayAmountInCents: gatewayMoney?.amountInCents ?? null,
        gatewayCurrency: gatewayMoney?.currencyCode || '',
        captureTriggered: Boolean(captureResult?.captured),
        captureError: captureResult?.error || '',
        response: sanitizeGatewayResponseForStorage(paymentObj !== initialPaymentObj ? { ...response, body: paymentObj } : response),
        isMock: false,
    };
};

/**
 * Retrieve transaction status from ANZ Worldline GetHostedCheckout API
 */
export const getHostedCheckoutStatus = async (hostedCheckoutId, queryParams = {}, options = {}) => {
    if (!hostedCheckoutId) {
        throw createGatewayUnavailableError('Hosted Checkout ID is required to fetch status.', 'MISSING_CHECKOUT_ID');
    }

    const { isSimulation, env, merchantId, apiKeyId, host } = getCredentials();
    const client = getSdkClient();

    // Query param override & mock check are strictly forbidden unless PAYMENT_MODE=simulation
    if (isSimulation) {
        if (queryParams.status) {
            const qStatus = String(queryParams.status).toUpperCase();
            if (['CANCELLED', 'FAILED', 'SUCCESS', 'PENDING'].includes(qStatus)) {
                return {
                    status: qStatus,
                    rawStatus: qStatus,
                    statusOutput: { statusCode: qStatus === 'SUCCESS' ? 9 : 0, statusCategory: qStatus },
                    transactionId: `txn_sim_${qStatus.toLowerCase()}_${Date.now()}`,
                    isMock: true,
                };
            }
        }

        if (hostedCheckoutId.startsWith('hc_')) {
            return {
                status: 'SUCCESS',
                rawStatus: 'CAPTURED',
                statusOutput: { statusCode: 9, statusCategory: 'COMPLETED' },
                transactionId: `txn_sim_${Date.now()}`,
                isMock: true,
            };
        }
    }

    if (!client) {
        throw createGatewayUnavailableError('ANZ Worldline Gateway client is not configured on backend.');
    }

    try {
        const response = await withTimeout(
            client.hostedCheckout.getHostedCheckout(merchantId, hostedCheckoutId),
            getGatewayTimeoutMs(),
            'getHostedCheckout'
        );

        console.log(`✅ [ANZ Worldline API] GetHostedCheckout Status for ${hostedCheckoutId}: HTTP ${response?.status ?? 200} (isSuccess=${response?.isSuccess !== false})`);

        if (!response || response.isSuccess === false) {
            console.error('❌ [ANZ Worldline API] GetHostedCheckout Rejected:', {
                httpStatus: response?.status ?? null,
                errorId: response?.body?.errorId || null,
                errors: response?.body?.errors || undefined,
                host,
                environment: env,
                merchantId: maskCredential(merchantId),
                apiKey: maskCredential(apiKeyId),
                hostedCheckoutId,
            });
            if (options.existingTransactionId) {
                console.warn(`⚠️ [ANZ Worldline API] GetHostedCheckout failed for ${hostedCheckoutId}; falling back to GetPayment(${options.existingTransactionId}).`);
                return await getPaymentByIdFromGateway(options.existingTransactionId, options);
            }
            throw createGatewayUnavailableError(
                extractGatewayErrorMessage(response, 'ANZ Worldline GetHostedCheckout returned an error'),
                'GATEWAY_ERROR_RESPONSE'
            );
        }

        const body = response?.body || response;
        const createdPayment = body.createdPaymentOutput?.payment;
        const transactionId = createdPayment?.id || body.paymentId || options.existingTransactionId || '';

        // If hosted checkout has no embedded payment details yet, check GetPayment directly if we have a transactionId
        if (!createdPayment && options.existingTransactionId) {
            try {
                return await getPaymentByIdFromGateway(options.existingTransactionId, options);
            } catch (fallbackErr) {
                console.warn('⚠️ [ANZ Worldline API] GetPayment fallback note:', fallbackErr.message);
            }
        }

        const { paymentObj: effectivePayment, rawStatus: capturedRawStatus, captureResult } = createdPayment
            ? await resolvePaymentWithAutoCapture(client, merchantId, createdPayment, options)
            : { paymentObj: null, rawStatus: '', captureResult: null };

        const rawStatus =
            capturedRawStatus ||
            effectivePayment?.status ||
            body.createdPaymentOutput?.paymentStatusCategory ||
            body.status ||
            '';

        const effectiveBody = effectivePayment && effectivePayment !== createdPayment
            ? {
                ...body,
                createdPaymentOutput: {
                    ...(body.createdPaymentOutput || {}),
                    payment: effectivePayment,
                },
            }
            : body;

        const mappedStatus = mapWorldlineStatusToInternal(rawStatus, effectiveBody);
        const gatewayMoney = extractGatewayAmountAndCurrency(effectiveBody);
        const telemetry = extractPaymentTelemetry(effectiveBody);

        return {
            status: mappedStatus,
            rawStatus,
            ...telemetry,
            transactionId: effectivePayment?.id || transactionId,
            relatedTransactionIds: Array.from(
                new Set([createdPayment?.id, effectivePayment?.id, transactionId].filter(Boolean))
            ),
            gatewayAmountInCents: gatewayMoney?.amountInCents ?? null,
            gatewayCurrency: gatewayMoney?.currencyCode || '',
            captureTriggered: Boolean(captureResult?.captured),
            captureError: captureResult?.error || '',
            response: sanitizeGatewayResponseForStorage(effectiveBody !== body ? { ...response, body: effectiveBody } : response),
            isMock: false,
        };
    } catch (error) {
        console.error('❌ [ANZ Worldline API] GetHostedCheckout Error:', error?.message || error);
        throw createGatewayUnavailableError(
            `Failed to retrieve ANZ Worldline transaction status: ${error?.message || 'Gateway API unreachable'}`,
            error?.code || 'GATEWAY_UNAVAILABLE'
        );
    }
};

const REFUND_REJECTED_TOKENS = [
    'REFUND_REJECTED',
    'REFUND_FAILED',
    'REFUND_CANCELLED',
    'PAYMENT.REFUND_REJECTED',
    'REFUND.REJECTED',
    'REFUND.FAILED',
    'REFUND.CANCELLED',
];
const REFUNDED_TOKENS = ['REFUNDED', 'REFUND_REQUESTED', 'REFUNDED_BY_MERCHANT'];
const CANCELLED_TOKENS = ['CANCELLED', 'CANCELLED_BY_CONSUMER', 'CANCELLED_BY_MERCHANT', 'REVERSED'];
const FAILED_TOKENS = [
    'REJECTED',
    'REJECTED_CAPTURE',
    'CLIENT_NOT_ELIGIBLE_FOR_SELECTED_PAYMENT_PRODUCT',
    'FAILED',
    'CHARGEBACKED',
    'UNSUCCESSFUL',
    'EXPIRED',
    'SESSION_EXPIRED',
    'AUTHORIZATION_EXPIRED',
    'EXPIRED_NO_SESSION',
    'NO_CHECKOUT_SESSION',
    '93',
];
const PENDING_TOKENS = [
    'CREATED',
    'REDIRECTED',
    'PENDING_PAYMENT',
    'PENDING_COMPLETION',
    'PENDING_AUTHENTICATION',
    'AUTHENTICATION_REQUESTED',
    'PENDING_ONLINE_VALIDATION',
    'AUTHORIZATION_REQUESTED',
    'CAPTURE_REQUESTED',
    'PENDING_CAPTURE',
    'IN_PROGRESS',
    'PAYMENT_CREATED',
    'PAYMENT_CREATED_PENDING',
    'PENDING_APPROVAL',
    'PENDING_FRAUD_APPROVAL',
    'WAITING_FOR_PAYMENT',
    'PENDING_MERCHANT',
    'PENDING_CONNECT_OR_3RD_PARTY',
    'REQUIRES_APPROVAL',
    'STATUS_UNKNOWN',
    '4',
    '5',
    '56',
    '91',
    '92',
    '99',
];
const SUCCESS_TOKENS = ['PAID', 'CAPTURED', 'COMPLETED', 'PAYMENT_CREATED_SUCCESS', '9', '900'];

export const KNOWN_WORLDLINE_STATUSES = new Set([
    ...REFUND_REJECTED_TOKENS,
    ...REFUNDED_TOKENS,
    ...CANCELLED_TOKENS,
    ...FAILED_TOKENS,
    ...PENDING_TOKENS,
    ...SUCCESS_TOKENS,
]);

export const isKnownWorldlineStatus = (rawStatus) => {
    const normalized = String(rawStatus || '').trim().toUpperCase();
    if (!normalized) return false;
    if (KNOWN_WORLDLINE_STATUSES.has(normalized)) return true;
    const suffix = normalized.includes('.') ? normalized.split('.').pop() : '';
    return Boolean(suffix && KNOWN_WORLDLINE_STATUSES.has(suffix));
};

/**
 * Central mapping of ANZ Worldline status strings to internal payment statuses.
 * Explicit intermediate/terminal payment statuses take precedence over coarse category hints.
 */
export const mapWorldlineStatusToInternal = (rawStatus, responseObj = {}) => {
    const checkoutStatus = String(responseObj?.status || '').toUpperCase();
    const category = String(
        responseObj?.createdPaymentOutput?.paymentStatusCategory ||
        responseObj?.paymentStatusCategory ||
        ''
    ).toUpperCase();

    const createdPayment =
        responseObj?.createdPaymentOutput?.payment ||
        responseObj?.payment ||
        responseObj?.refund ||
        (responseObj?.statusOutput ? responseObj : null);

    const pStatus = String(createdPayment?.status || '').toUpperCase();
    const statusCategory = String(
        createdPayment?.statusOutput?.statusCategory ||
        responseObj?.statusOutput?.statusCategory ||
        ''
    ).toUpperCase();
    const statusCode = createdPayment?.statusOutput?.statusCode ?? responseObj?.statusOutput?.statusCode;
    const statusUpper = String(rawStatus || '').toUpperCase();

    const refundObj = responseObj?.refund || null;
    const refundStatus = String(refundObj?.status || '').toUpperCase();
    const refundStatusCategory = String(refundObj?.statusOutput?.statusCategory || '').toUpperCase();
    const hasRefundContext = Boolean(refundObj) || statusUpper.includes('REFUND') || pStatus.includes('REFUND');

    // 0. Rejected / failed / cancelled refund events must NOT map to REFUNDED, SUCCESS, or ordinary FAILED
    if (
        hasRefundContext && (
            REFUND_REJECTED_TOKENS.includes(statusUpper) ||
            REFUND_REJECTED_TOKENS.includes(refundStatus) ||
            REFUND_REJECTED_TOKENS.includes(pStatus) ||
            FAILED_TOKENS.includes(refundStatus) ||
            CANCELLED_TOKENS.includes(refundStatus) ||
            FAILED_TOKENS.includes(refundStatusCategory) ||
            CANCELLED_TOKENS.includes(refundStatusCategory) ||
            statusUpper.includes('REJECT') ||
            statusUpper.includes('FAIL') ||
            statusUpper.includes('CANCEL') ||
            statusUpper.includes('REVERS') ||
            statusUpper.includes('CHARGEBACK') ||
            refundStatus.includes('REJECT') ||
            refundStatus.includes('FAIL') ||
            refundStatus.includes('CANCEL') ||
            (Boolean(refundObj) && (FAILED_TOKENS.includes(pStatus) || CANCELLED_TOKENS.includes(pStatus)))
        )
    ) {
        return 'REFUND_REJECTED';
    }

    // 1. Refunded states (only positive refund confirmation / request events reach here)
    if (
        REFUNDED_TOKENS.includes(pStatus) ||
        REFUNDED_TOKENS.includes(refundStatus) ||
        REFUNDED_TOKENS.includes(statusUpper) ||
        statusUpper.endsWith('.REFUNDED') ||
        statusUpper.endsWith('.REFUND_REQUESTED') ||
        statusUpper.endsWith('.REFUNDED_BY_MERCHANT') ||
        refundStatus.includes('REFUND') ||
        statusUpper.includes('REFUND')
    ) {
        return 'REFUNDED';
    }

    // 2. Cancelled / Reversed states
    if (
        CANCELLED_TOKENS.includes(pStatus) ||
        CANCELLED_TOKENS.includes(statusUpper) ||
        CANCELLED_TOKENS.includes(checkoutStatus) ||
        CANCELLED_TOKENS.includes(category) ||
        statusUpper.includes('CANCELLED') ||
        statusUpper.endsWith('.REVERSED')
    ) {
        return 'CANCELLED';
    }

    // 3. Failed / Rejected / Ineligible states
    const numericStatusCode =
        statusCode !== null && statusCode !== undefined && statusCode !== '' ? Number(statusCode) : null;

    if (
        FAILED_TOKENS.includes(pStatus) ||
        FAILED_TOKENS.includes(statusUpper) ||
        FAILED_TOKENS.includes(checkoutStatus) ||
        FAILED_TOKENS.includes(category) ||
        FAILED_TOKENS.includes(statusCategory) ||
        numericStatusCode === 93 ||
        statusUpper.includes('REJECTED') ||
        statusUpper.includes('FAILED') ||
        statusUpper.endsWith('.CHARGEBACKED')
    ) {
        return 'FAILED';
    }

    // 4. Explicit Pending / Intermediate / Awaiting-Capture states (must keep polling)
    if (
        PENDING_TOKENS.includes(pStatus) ||
        PENDING_TOKENS.includes(statusUpper) ||
        [4, 5, 56, 91, 92, 99].includes(numericStatusCode) ||
        statusUpper.endsWith('.PENDING_CAPTURE') ||
        statusUpper.endsWith('.AUTHORIZATION_REQUESTED') ||
        statusUpper.endsWith('.CAPTURE_REQUESTED') ||
        statusUpper.endsWith('.CREATED') ||
        statusUpper.endsWith('.REDIRECTED')
    ) {
        return 'PENDING';
    }

    // 5. Confirmed settled / paid states
    if (
        SUCCESS_TOKENS.includes(pStatus) ||
        SUCCESS_TOKENS.includes(statusUpper) ||
        statusUpper.endsWith('.PAID') ||
        statusUpper.endsWith('.CAPTURED') ||
        (!pStatus && (category === 'SUCCESSFUL' || statusCategory === 'COMPLETED' || statusCode === 9))
    ) {
        return 'SUCCESS';
    }

    const unmappedCandidate = pStatus || statusUpper || checkoutStatus;
    if (unmappedCandidate) {
        console.warn(`[ANZ] Unmapped status: ${unmappedCandidate}`);
    }

    // 6. Checkout-level pending fallback ONLY when there is no payment-level status overriding it
    if (!pStatus && (PENDING_TOKENS.includes(checkoutStatus) || PENDING_TOKENS.includes(statusCategory))) {
        return 'PENDING';
    }

    // Ambiguous or unrecognized gateway statuses must be preserved as UNKNOWN, never SUCCESS
    return 'UNKNOWN';
};

const safeTimingCompare = (a, b) => {
    const bufA = Buffer.from(String(a), 'utf8');
    const bufB = Buffer.from(String(b), 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
};

/**
 * Verify ANZ Worldline Webhook signature and return the verified/parsed event.
 * Always awaits SDK verification and hashes exact rawBody bytes.
 */
export const verifyAndParseWebhook = async (req) => {
    const { isProd, nodeEnv, webhookKeyId, webhookSecret } = getCredentials();
    const strictProd = isProd || nodeEnv === 'production';
    const signature = req.headers['x-gcs-signature'] || req.headers['x-anz-signature'];
    const keyId = req.headers['x-gcs-keyid'];

    const rawBody = req.rawBody
        ? req.rawBody
        : Buffer.isBuffer(req.body)
            ? req.body
            : typeof req.body === 'string'
                ? req.body
                : JSON.stringify(req.body || {});

    let parsedBody = req.body;
    if (Buffer.isBuffer(req.body) || typeof req.body === 'string') {
        try {
            parsedBody = JSON.parse(req.body.toString('utf8'));
        } catch {
            return { valid: false, reason: 'Malformed webhook JSON payload.' };
        }
    }

    if (strictProd) {
        if (!webhookSecret || isPlaceholder(webhookSecret) || !webhookKeyId || isPlaceholder(webhookKeyId)) {
            console.warn('⚠️ [ANZ Webhook Rejected] Webhook key ID or secret is missing in production mode.');
            return { valid: false, reason: 'Production webhook key ID and secret are not configured.' };
        }
        if (!req.headers['x-gcs-signature'] || !keyId) {
            console.warn('⚠️ [ANZ Webhook Rejected] Missing required X-GCS-Signature or X-GCS-KeyId header in production mode.');
            return { valid: false, reason: 'Missing required X-GCS-Signature or X-GCS-KeyId header in production mode.' };
        }
    }

    if (!signature || !webhookSecret) {
        if (webhookSecret && !signature) {
            console.warn('⚠️ [ANZ Webhook Rejected] Missing signature header while webhook secret is configured.');
            return { valid: false, reason: 'Missing webhook signature header.' };
        }
        if (signature && !webhookSecret) {
            console.warn('⚠️ [ANZ Webhook Rejected] Signature provided but webhook secret is not configured.');
            return { valid: false, reason: 'Webhook secret is not configured.' };
        }
        return { valid: true, event: parsedBody, unverifiedDev: true };
    }

    // Standard Worldline / ANZ Online Payments webhook headers: X-GCS-Signature + X-GCS-KeyId
    if (req.headers['x-gcs-signature'] && keyId) {
        try {
            const webhooksHelper = onlinePaymentsSdk.webhooks.init({
                getSecretKey: async (incomingKeyId) => {
                    if (webhookKeyId && incomingKeyId && String(incomingKeyId).trim() !== webhookKeyId) {
                        throw new Error(`Unknown webhook key ID '${incomingKeyId}'.`);
                    }
                    return webhookSecret;
                },
            });
            const event = await webhooksHelper.unmarshal(rawBody, req.headers);
            return { valid: true, event };
        } catch (err) {
            console.warn('⚠️ [ANZ Webhook Rejected] SDK signature verification failed:', err.message);
            return { valid: false, reason: err.message };
        }
    }

    if (strictProd) {
        return { valid: false, reason: 'Standard X-GCS-Signature and X-GCS-KeyId headers are required in production.' };
    }

    // Non-production HMAC-SHA256 fallback only when custom header x-anz-signature is used without X-GCS-KeyId
    try {
        const expectedBase64 = crypto
            .createHmac('sha256', webhookSecret)
            .update(rawBody)
            .digest('base64');
        const expectedHex = crypto
            .createHmac('sha256', webhookSecret)
            .update(rawBody)
            .digest('hex');

        if (safeTimingCompare(signature, expectedBase64) || safeTimingCompare(signature, expectedHex)) {
            return { valid: true, event: parsedBody };
        }
        console.warn('⚠️ [ANZ Webhook Rejected] HMAC signature mismatch.');
        return { valid: false, reason: 'Signature mismatch.' };
    } catch (err) {
        console.warn('⚠️ [ANZ Webhook Rejected] Signature verification error:', err.message);
        return { valid: false, reason: err.message };
    }
};

/**
 * Backward-compatible async signature check helper
 */
export const verifyWebhookSignature = async (req) => {
    const result = await verifyAndParseWebhook(req);
    return result.valid;
};

/**
 * Non-transactional ANZ Worldline connectivity & credential authorization check via GET /v2/{merchantId}/services/testconnection.
 */
export const testGatewayConnection = async () => {
    const creds = getCredentials();
    const verification = verifyAnzWorldlineConfig();
    if (!verification.isValid) {
        return {
            ok: false,
            stage: 'config_verification',
            environment: creds.env,
            host: creds.host,
            merchantId: maskCredential(creds.merchantId),
            apiKey: maskCredential(creds.apiKeyId),
            message: verification.message,
        };
    }

    const client = getSdkClient();
    if (!client) {
        return {
            ok: false,
            stage: 'sdk_init',
            environment: creds.env,
            host: creds.host,
            merchantId: maskCredential(creds.merchantId),
            apiKey: maskCredential(creds.apiKeyId),
            message: 'ANZ Worldline SDK client could not be initialized.',
        };
    }

    const response = await withTimeout(
        client.services.testConnection(creds.merchantId),
        getGatewayTimeoutMs(),
        'testConnection'
    );

    return {
        ok: response?.isSuccess !== false,
        httpStatus: response?.status ?? null,
        errorId: response?.body?.errorId || null,
        errors: response?.body?.errors || undefined,
        body: response?.body || undefined,
        environment: creds.env,
        host: creds.host,
        merchantId: maskCredential(creds.merchantId),
        apiKey: maskCredential(creds.apiKeyId),
    };
};

export default {
    getCredentials,
    verifyAnzWorldlineConfig,
    assertValidAnzStartupConfig,
    testGatewayConnection,
    createHostedCheckoutSession,
    getHostedCheckoutStatus,
    getPaymentByIdFromGateway,
    captureAuthorizedPayment,
    mapWorldlineStatusToInternal,
    verifyAndParseWebhook,
    verifyWebhookSignature,
};
