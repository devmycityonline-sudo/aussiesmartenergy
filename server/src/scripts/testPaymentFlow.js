/**
 * Automated Payment Flow Verification Suite
 * Exercises Express routes, Mongoose Payment validation, ANZ webhook signature verification,
 * status mapping, PENDING_CAPTURE auto-capture + re-check, reconciliation job, and notifications
 * using an isolated in-memory store and mocked ANZ SDK client (never touches live DB or cards).
 *
 * Run: node server/src/scripts/testPaymentFlow.js
 */
import assert from 'assert';
import crypto from 'crypto';
import http from 'http';
import express from 'express';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test_jwt_secret_key_for_automated_verification_suite_12345';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/aussieDB_test';
process.env.PAYMENT_MODE = 'sandbox';
process.env.ANZ_ENVIRONMENT = 'sandbox';
process.env.ANZ_API_ENDPOINT = 'payment.preprod.anzworldline-solutions.com.au';
process.env.ANZ_MERCHANT_ID = 'TestMerchant123';
process.env.ANZ_API_KEY = 'test_api_key_123456';
process.env.ANZ_API_SECRET = 'test_api_secret_123456';
process.env.ANZ_WEBHOOK_SECRET = 'test_webhook_secret_key_xyz';
process.env.FRONTEND_URL = 'https://www.aussiesmartenergy.com.au';
process.env.ANZ_REQUEST_TIMEOUT_MS = '250';
process.env.DISABLE_PAYMENT_RATE_LIMIT = 'true';

const Payment = (await import('../models/Payment.js')).default;
const Enquiry = (await import('../models/Enquiry.js')).default;
const Admin = (await import('../models/Admin.js')).default;
const paymentRoutes = (await import('../routes/paymentRoutes.js')).default;
const enquiryRoutes = (await import('../routes/enquiryRoutes.js')).default;
const healthRoutes = (await import('../routes/healthRoutes.js')).default;
const paymentController = await import('../controllers/paymentController.js');
const anzService = await import('../services/anzWorldlineService.js');
const {
    default: connectDB,
    assertProductionSecurityConfig,
    __setDatabaseReadyForTests,
} = await import('../config/db.js');
const {
    sanitizeNoSqlInput,
    escapeRegex,
    createRateLimiter,
} = await import('../middleware/security.js');
const {
    reconcilePendingPayments,
    startPaymentReconciliationJob,
    stopPaymentReconciliationJob,
} = await import('../services/paymentReconciliationService.js');
const { __setNotificationSenderForTests, notifyAdminPaymentAlert } = await import('../services/paymentNotificationService.js');
const {
    notifyOwnerNewEnquiry,
    parseRecipientEmails,
    getEnquiryEmailConfig,
    __setEnquiryEmailSenderForTests,
    __setSmtpTransportFactoryForTests,
} = await import('../services/enquiryNotificationService.js');

// ── In-memory Mongoose-backed test store ────────────────────────────────────────
const paymentsStore = new Map();
const enquiriesStore = new Map();

const getNestedValue = (obj, path) => {
    if (!path || !obj) return undefined;
    if (!path.includes('.')) return obj[path];
    return path.split('.').reduce((acc, part) => (acc && typeof acc === 'object' ? acc[part] : undefined), obj);
};

const setNestedValue = (obj, path, value) => {
    if (!path || !obj) return;
    if (!path.includes('.')) {
        obj[path] = value;
        return;
    }
    const parts = path.split('.');
    let cursor = obj;
    for (let i = 0; i < parts.length - 1; i++) {
        const key = parts[i];
        if (!cursor[key] || typeof cursor[key] !== 'object') {
            cursor[key] = {};
        }
        cursor = cursor[key];
    }
    cursor[parts[parts.length - 1]] = value;
};

const matchesFilter = (doc, filter = {}) => {
    for (const [k, v] of Object.entries(filter)) {
        if (k === '$or') {
            if (!v.some((sub) => matchesFilter(doc, sub))) return false;
            continue;
        }
        if (k === '$and') {
            if (!v.every((sub) => matchesFilter(doc, sub))) return false;
            continue;
        }
        const val = getNestedValue(doc, k);
        const isObjectId = (x) => Boolean(x && (x instanceof mongoose.Types.ObjectId || x._bsontype === 'ObjectId'));
        if (isObjectId(v) || isObjectId(val)) {
            if (String(val) !== String(v)) return false;
            continue;
        }
        if (v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) {
            if (v.$exists === false && val !== undefined) return false;
            if (v.$ne !== undefined && val === v.$ne) return false;
            if (v.$nin && v.$nin.includes(val ?? '')) return false;
            if (v.$gte && (!val || new Date(val) < new Date(v.$gte))) return false;
            if (v.$lte && (!val || new Date(val) > new Date(v.$lte))) return false;
            if (v.$lt && (!val || new Date(val) >= new Date(v.$lt))) return false;
            continue;
        }
        if (v === null) {
            if (val !== null && val !== undefined) return false;
            continue;
        }
        if (Array.isArray(val)) {
            if (!val.includes(v)) return false;
            continue;
        }
        if (val !== v) return false;
    }
    return true;
};

const wrapQuery = (res) => {
    const p = Promise.resolve(res);
    p.sort = () => p;
    p.skip = () => p;
    p.limit = () => p;
    p.lean = () => Promise.resolve(
        Array.isArray(res)
            ? res.map((d) => (typeof d?.toObject === 'function' ? d.toObject() : d))
            : res
    );
    return p;
};

Payment.prototype.save = async function () {
    await this.validate();
    if (this.idempotencyKey) {
        for (const [id, existing] of paymentsStore.entries()) {
            if (id !== String(this._id) && existing.idempotencyKey === this.idempotencyKey) {
                const dupErr = new Error(`E11000 duplicate key error collection: payments index: idempotencyKey_1 dup key: { idempotencyKey: "${this.idempotencyKey}" }`);
                dupErr.code = 11000;
                throw dupErr;
            }
        }
    }
    const now = new Date();
    if (!this.createdAt) this.createdAt = now;
    this.updatedAt = now;
    paymentsStore.set(String(this._id), this);
    return this;
};

Payment.findById = (id) => wrapQuery(paymentsStore.get(String(id)) || null);

Payment.findOne = (filter = {}) => {
    const all = Array.from(paymentsStore.values()).filter((d) => matchesFilter(d, filter));
    all.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    return wrapQuery(all[0] || null);
};

Payment.find = (filter = {}) => {
    const all = Array.from(paymentsStore.values()).filter((d) => matchesFilter(d, filter));
    all.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    return wrapQuery(all);
};

Payment.countDocuments = (filter = {}) =>
    Promise.resolve(Array.from(paymentsStore.values()).filter((d) => matchesFilter(d, filter)).length);

Payment.findOneAndUpdate = async (filter = {}, update = {}) => {
    const doc = await Payment.findOne(filter);
    if (!doc) return null;
    if (update.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
            setNestedValue(doc, k, v);
        }
    }
    await doc.save();
    return doc;
};

Payment.updateMany = async (filter = {}, update = {}) => {
    const docs = await Payment.find(filter);
    let modifiedCount = 0;
    for (const doc of docs) {
        if (update.$set) Object.assign(doc, update.$set);
        await doc.save();
        modifiedCount++;
    }
    return { modifiedCount };
};

Enquiry.create = async (data) => {
    const doc = new Enquiry(data);
    await doc.validate();
    const now = new Date();
    if (!doc.createdAt) doc.createdAt = now;
    doc.updatedAt = now;
    enquiriesStore.set(String(doc._id), doc);
    return doc;
};

Enquiry.find = (filter = {}) => {
    const all = Array.from(enquiriesStore.values()).filter((d) => matchesFilter(d, filter));
    all.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    return wrapQuery(all);
};

Enquiry.countDocuments = (filter = {}) =>
    Promise.resolve(Array.from(enquiriesStore.values()).filter((d) => matchesFilter(d, filter)).length);

Enquiry.findById = (id) => wrapQuery(enquiriesStore.get(String(id)) || null);

Enquiry.findByIdAndDelete = async (id) => {
    const key = String(id);
    const existing = enquiriesStore.get(key) || null;
    if (existing) enquiriesStore.delete(key);
    return existing;
};

Enquiry.updateOne = async (filter = {}, update = {}) => {
    const doc = Array.from(enquiriesStore.values()).find((d) => matchesFilter(d, filter));
    if (!doc) return { modifiedCount: 0 };
    if (update.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
            setNestedValue(doc, k, v);
        }
    }
    doc.updatedAt = new Date();
    enquiriesStore.set(String(doc._id), doc);
    return { modifiedCount: 1 };
};

Admin.findById = (id) => {
    const res = id === '507f1f77bcf86cd799439011'
        ? { _id: id, username: 'test-admin', email: 'admin@aussiesmartenergy.com.au', role: 'admin' }
        : null;
    const q = wrapQuery(res);
    q.select = () => q;
    return q;
};

// ── Express test server ─────────────────────────────────────────────────────────
const app = express();
app.use(
    '/api/payments/webhook',
    express.raw({ type: '*/*' }),
    (req, _res, next) => {
        if (Buffer.isBuffer(req.body)) {
            req.rawBody = req.body;
        }
        next();
    }
);
app.use(express.json({ limit: '100kb' }));
app.use(sanitizeNoSqlInput);
app.use('/api/health', healthRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/enquiries', enquiryRoutes);

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

const apiCall = async (method, path, body = null, headers = {}) => {
    const raw = body !== null ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined;
    const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
            ...(raw !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...headers,
        },
        body: raw,
    });
    const json = await res.json();
    return { status: res.status, json };
};

const signWebhook = (payloadStr, secret = process.env.ANZ_WEBHOOK_SECRET, keyId = 'key-1') => ({
    'X-GCS-Signature': crypto.createHmac('sha256', secret).update(Buffer.from(payloadStr, 'utf8')).digest('base64'),
    'X-GCS-KeyId': keyId,
});

// ── Mock ANZ SDK & Email Sender ─────────────────────────────────────────────────
let mockState = {};
let sentEmails = [];

const resetMocks = () => {
    sentEmails = [];
    mockState = {
        createCount: 0,
        createDelayMs: 0,
        lastCreateRequest: null,
        createBehavior: null,
        getCheckoutCount: 0,
        getPaymentCount: 0,
        captureCount: 0,
        checkoutBehavior: null,
        paymentBehavior: null,
        captureBehavior: null,
    };
};

__setNotificationSenderForTests(async (payload) => {
    sentEmails.push(payload);
    return true;
});

anzService.__setSdkClientForTests({
    hostedCheckout: {
        createHostedCheckout: async (_merchantId, reqBody) => {
            mockState.createCount += 1;
            mockState.lastCreateRequest = reqBody;
            if (typeof mockState.createBehavior === 'function') {
                return mockState.createBehavior(reqBody);
            }
            if (mockState.createDelayMs > 0) {
                await new Promise((r) => setTimeout(r, mockState.createDelayMs));
            }
            const id = `hc_test_${mockState.createCount}_${Date.now()}`;
            return {
                status: 201,
                isSuccess: true,
                body: {
                    hostedCheckoutId: id,
                    partialRedirectUrl: `checkout/${id}`,
                    RETURNMAC: 'ret_mac_test',
                    merchantReference: reqBody.order.references.merchantReference,
                },
            };
        },
        getHostedCheckout: async (_merchantId, hcId) => {
            mockState.getCheckoutCount += 1;
            if (typeof mockState.checkoutBehavior === 'function') {
                return mockState.checkoutBehavior(hcId);
            }
            return { status: 200, isSuccess: true, body: { status: 'IN_PROGRESS' } };
        },
    },
    payments: {
        getPayment: async (_merchantId, txnId) => {
            mockState.getPaymentCount += 1;
            if (typeof mockState.paymentBehavior === 'function') {
                return mockState.paymentBehavior(txnId);
            }
            return {
                status: 200,
                isSuccess: true,
                body: { id: txnId, status: 'CAPTURED', statusOutput: { statusCategory: 'COMPLETED', statusCode: 9 } },
            };
        },
        capturePayment: async (_merchantId, txnId) => {
            mockState.captureCount += 1;
            if (typeof mockState.captureBehavior === 'function') {
                return mockState.captureBehavior(txnId);
            }
            return {
                status: 202,
                isSuccess: true,
                body: { id: `${txnId}_cap`, status: 'CAPTURE_REQUESTED' },
            };
        },
    },
});

const baseCustomer = {
    firstName: 'Alex',
    lastName: 'Taylor',
    email: 'alex.taylor@example.com',
    phone: '0412345678',
    address: '10 George St Sydney',
    amount: 2499,
    projectNumber: 'PRJ-1001',
};

const results = [];
const runTest = async (name, fn) => {
    paymentsStore.clear();
    resetMocks();
    __setDatabaseReadyForTests(true);
    await fn();
    results.push(`PASS: ${name}`);
};

try {
    // 1. Webhook arrives BEFORE customer returns to /payment/result
    await runTest('1. Webhook arrives before customer returns', async () => {
        const created = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-1' });
        assert.strictEqual(created.status, 201);
        const { paymentId, hostedCheckoutId } = created.json.data;

        const payload = JSON.stringify({
            apiVersion: 'v1',
            id: 'evt_before_1',
            type: 'payment.paid',
            payment: {
                id: 'txn_before_1',
                status: 'PAID',
                hostedCheckoutSpecificOutput: { hostedCheckoutId },
            },
        });

        const wh = await apiCall('POST', '/api/payments/webhook', payload, signWebhook(payload));
        assert.strictEqual(wh.status, 200);
        await paymentController.__flushPendingWebhooksForTests();

        assert.strictEqual(paymentsStore.get(paymentId).status, 'SUCCESS');
        assert.strictEqual(paymentsStore.get(paymentId).gatewayStatus, 'PAID');
        assert.strictEqual(paymentsStore.get(paymentId).confirmationEmailSent, true);
        assert.strictEqual(sentEmails.length, 1);

        // Customer later loads /payment/result
        const statusRes = await apiCall('GET', `/api/payments/${paymentId}/status`);
        assert.strictEqual(statusRes.status, 200);
        assert.strictEqual(statusRes.json.data.status, 'SUCCESS');
        assert.strictEqual(statusRes.json.data.verificationState, 'verified');
        assert.strictEqual(mockState.getCheckoutCount, 0);
        assert.strictEqual(sentEmails.length, 1); // No duplicate email
    });

    // 2. Customer returns BEFORE webhook arrives (intermediate status -> later webhook resolves)
    await runTest('2. Return before webhook (intermediate PENDING -> webhook SUCCESS)', async () => {
        const created = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-2' });
        const { paymentId, hostedCheckoutId } = created.json.data;

        mockState.checkoutBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                status: 'PAYMENT_CREATED',
                createdPaymentOutput: {
                    paymentStatusCategory: 'PENDING_PAYMENT',
                    payment: { id: 'txn_return_first', status: 'AUTHORIZATION_REQUESTED' },
                },
            },
        });

        const check1 = await apiCall('GET', `/api/payments/${paymentId}/status`);
        assert.strictEqual(check1.json.data.status, 'PENDING');
        assert.strictEqual(check1.json.data.gatewayStatus, 'AUTHORIZATION_REQUESTED');
        assert.strictEqual(check1.json.data.verificationState, 'verified');
        assert.strictEqual(sentEmails.length, 0);

        const whPayload = JSON.stringify({
            apiVersion: 'v1',
            id: 'evt_after_1',
            type: 'payment.captured',
            payment: {
                id: 'txn_return_first',
                status: 'CAPTURED',
                hostedCheckoutSpecificOutput: { hostedCheckoutId },
            },
        });
        const wh = await apiCall('POST', '/api/payments/webhook', whPayload, signWebhook(whPayload));
        assert.strictEqual(wh.status, 200);
        await paymentController.__flushPendingWebhooksForTests();

        const check2 = await apiCall('GET', `/api/payments/${paymentId}/status`);
        assert.strictEqual(check2.json.data.status, 'SUCCESS');
        assert.strictEqual(sentEmails.length, 1);
    });

    // 3. Webhook missing (e.g. stuck on methodurl.psp-solutions.com) -> reconciliation job recovers it
    await runTest('3. Webhook missing -> background reconciliation job recovers payment & cleans >72h orphans', async () => {
        const created = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-3' });
        const { paymentId } = created.json.data;
        const p = paymentsStore.get(paymentId);
        // Age payment by 5 minutes so it falls in the 2m..72h reconciliation window
        p.createdAt = new Date(Date.now() - 5 * 60 * 1000);
        p.lastVerifiedAt = null;
        p.lastSyncAttemptAt = null;

        // Also create an orphan >72h PENDING with no gateway IDs
        const orphan = new Payment({
            orderId: 'ORD-ANZ-ORPHAN-72H',
            customer: { firstName: 'Orphan', lastName: 'User', email: 'orphan@example.com', phone: '0412345678' },
            amount: 100,
            amountInCents: 10000,
            currency: 'AUD',
            status: 'PENDING',
            hostedCheckoutId: '',
            transactionId: '',
            createdAt: new Date(Date.now() - 75 * 60 * 60 * 1000),
        });
        paymentsStore.set(String(orphan._id), orphan);

        mockState.checkoutBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                status: 'PAYMENT_CREATED',
                createdPaymentOutput: { payment: { id: 'txn_reconciled_1', status: 'CAPTURED' } },
            },
        });

        const rec = await reconcilePendingPayments({ batchDelayMs: 0 });
        assert.strictEqual(rec.checked, 1);
        assert.strictEqual(rec.expiredMarkedFailed, 1);
        assert.strictEqual(paymentsStore.get(paymentId).status, 'SUCCESS');
        assert.strictEqual(paymentsStore.get(paymentId).transactionId, 'txn_reconciled_1');
        assert.strictEqual(paymentsStore.get(String(orphan._id)).status, 'FAILED');
        assert.strictEqual(sentEmails.length, 1);

        // Multi-instance lock check: running again immediately skips p (already SUCCESS anyway, also cooldown works)
        const rec2 = await reconcilePendingPayments({ batchDelayMs: 0 });
        assert.strictEqual(rec2.checked, 0);
    });

    // 4. Gateway timeout / error -> does NOT alter status, returns verificationState: 'unavailable'
    await runTest('4. Gateway timeout / 503 preserves status and sets verificationState=unavailable', async () => {
        const created = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-4' });
        const { paymentId } = created.json.data;

        mockState.checkoutBehavior = () => new Promise(() => { }); // Hangs beyond 250ms timeout
        const timeoutRes = await apiCall('GET', `/api/payments/${paymentId}/status`);
        assert.strictEqual(timeoutRes.status, 200);
        assert.strictEqual(timeoutRes.json.data.status, 'PENDING');
        assert.strictEqual(timeoutRes.json.data.verificationState, 'unavailable');
        assert.strictEqual(timeoutRes.json.data.verificationDelayed, true);
        assert.ok(paymentsStore.get(paymentId).lastGatewayError.includes('timed out'));

        // HTTP 503 isSuccess: false
        mockState.checkoutBehavior = () => ({
            status: 503,
            isSuccess: false,
            body: { errors: [{ id: 'SERVICE_UNAVAILABLE', message: 'Gateway down' }] },
        });
        const errRes = await apiCall('GET', `/api/payments/${paymentId}/status`);
        assert.strictEqual(errRes.status, 200);
        assert.strictEqual(errRes.json.data.status, 'PENDING');
        assert.strictEqual(errRes.json.data.verificationState, 'unavailable');
    });

    // 5. PENDING_CAPTURE auto-capture + post-capture re-check
    await runTest('5. PENDING_CAPTURE auto-captures once and re-checks via GetPayment', async () => {
        const created = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-5' });
        const { paymentId } = created.json.data;

        mockState.checkoutBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                status: 'PAYMENT_CREATED',
                createdPaymentOutput: {
                    payment: {
                        id: 'txn_auth_cap_1',
                        status: 'PENDING_CAPTURE',
                        statusOutput: { isAuthorized: true },
                    },
                },
            },
        });
        mockState.paymentBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: { id: 'txn_auth_cap_1', status: 'CAPTURED', statusOutput: { statusCategory: 'COMPLETED', statusCode: 9 } },
        });

        const [r1, r2] = await Promise.all([
            apiCall('GET', `/api/payments/${paymentId}/status`),
            apiCall('GET', `/api/payments/${paymentId}/status`),
        ]);
        assert.strictEqual(r1.json.data.status, 'SUCCESS');
        assert.strictEqual(r2.json.data.status, 'SUCCESS');
        assert.strictEqual(mockState.captureCount, 1);
        assert.strictEqual(mockState.getPaymentCount, 1);
        assert.strictEqual(sentEmails.length, 1);
    });

    // 6. Duplicate webhook, invalid signature, and stale webhook protection
    await runTest('6. Duplicate webhook, invalid signature, and stale webhook protection', async () => {
        const created = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-6' });
        const { paymentId, hostedCheckoutId } = created.json.data;

        const paidPayload = JSON.stringify({
            apiVersion: 'v1',
            id: 'evt_dup_check',
            type: 'payment.paid',
            payment: {
                id: 'txn_dup_check',
                status: 'PAID',
                hostedCheckoutSpecificOutput: { hostedCheckoutId },
            },
        });

        // Invalid signature -> 400
        const badSig = await apiCall('POST', '/api/payments/webhook', paidPayload, {
            'X-GCS-Signature': 'invalid_sig',
            'X-GCS-KeyId': 'key-1',
        });
        assert.strictEqual(badSig.status, 400);
        assert.strictEqual(paymentsStore.get(paymentId).status, 'PENDING');

        // Valid webhook -> 200 immediate ACK + updates DB + sends 1 email
        const ok1 = await apiCall('POST', '/api/payments/webhook', paidPayload, signWebhook(paidPayload));
        assert.strictEqual(ok1.status, 200);
        await paymentController.__flushPendingWebhooksForTests();
        assert.strictEqual(paymentsStore.get(paymentId).status, 'SUCCESS');
        assert.strictEqual(sentEmails.length, 1);

        // Duplicate webhook -> 200, ignored idempotently, no 2nd email
        const okDup = await apiCall('POST', '/api/payments/webhook', paidPayload, signWebhook(paidPayload));
        assert.strictEqual(okDup.status, 200);
        await paymentController.__flushPendingWebhooksForTests();
        assert.strictEqual(sentEmails.length, 1);

        // Stale intermediate webhook -> never downgrades SUCCESS
        const stalePayload = JSON.stringify({
            apiVersion: 'v1',
            id: 'evt_stale_99',
            type: 'payment.authorization_requested',
            payment: {
                id: 'txn_dup_check',
                status: 'AUTHORIZATION_REQUESTED',
                hostedCheckoutSpecificOutput: { hostedCheckoutId },
            },
        });
        await apiCall('POST', '/api/payments/webhook', stalePayload, signWebhook(stalePayload));
        await paymentController.__flushPendingWebhooksForTests();
        assert.strictEqual(paymentsStore.get(paymentId).status, 'SUCCESS');
    });

    // 7. Explicit ANZ status mapping & GET /api/health/live
    await runTest('7. Explicit ANZ status mapping & /api/health/live', async () => {
        const m = anzService.mapWorldlineStatusToInternal;
        assert.strictEqual(m('PAID', {}), 'SUCCESS');
        assert.strictEqual(m('CAPTURED', {}), 'SUCCESS');

        for (const pending of ['CREATED', 'REDIRECTED', 'PENDING_PAYMENT', 'PENDING_COMPLETION', 'AUTHORIZATION_REQUESTED', 'CAPTURE_REQUESTED', 'IN_PROGRESS', 'PAYMENT_CREATED', 'PENDING_CAPTURE']) {
            assert.strictEqual(m(pending, { createdPaymentOutput: { payment: { status: pending }, paymentStatusCategory: 'SUCCESSFUL' } }), 'PENDING', `Expected PENDING for ${pending}`);
        }

        for (const failed of ['REJECTED', 'REJECTED_CAPTURE', 'CLIENT_NOT_ELIGIBLE_FOR_SELECTED_PAYMENT_PRODUCT', 'EXPIRED_NO_SESSION', 'NO_CHECKOUT_SESSION']) {
            assert.strictEqual(m(failed, {}), 'FAILED', `Expected FAILED for ${failed}`);
        }

        for (const cancelled of ['CANCELLED', 'CANCELLED_BY_CONSUMER', 'REVERSED']) {
            assert.strictEqual(m(cancelled, {}), 'CANCELLED', `Expected CANCELLED for ${cancelled}`);
        }

        for (const refunded of ['REFUNDED', 'REFUND_REQUESTED']) {
            assert.strictEqual(m(refunded, {}), 'REFUNDED', `Expected REFUNDED for ${refunded}`);
        }

        const liveRes = await apiCall('GET', '/api/health/live');
        assert.strictEqual(liveRes.status, 200);
        assert.strictEqual(liveRes.json.status, 'alive');
    });

    // 8. Bug 1: Webhook refund.rejected ordering preserves SUCCESS and never maps to REFUNDED/SUCCESS/FAILED
    await runTest('8. Refund rejected webhook ordering preserves SUCCESS and avoids FAILED/SUCCESS/REFUNDED mapping', async () => {
        const m = anzService.mapWorldlineStatusToInternal;
        assert.strictEqual(
            m('refund.rejected', { refund: { status: 'REJECTED' } }),
            'REFUND_REJECTED'
        );
        assert.strictEqual(
            m('refund.rejected', {
                payment: { id: 'txn_rf_1', status: 'CAPTURED', statusOutput: { statusCategory: 'COMPLETED', statusCode: 9 } },
                refund: { id: 'rf_1', status: 'REJECTED' },
            }),
            'REFUND_REJECTED'
        );
        assert.strictEqual(m('payment.refund_rejected', {}), 'REFUND_REJECTED');
        assert.strictEqual(m('refund.cancelled', { refund: { status: 'CANCELLED' } }), 'REFUND_REJECTED');
        assert.strictEqual(m('payment.refunded', { payment: { status: 'REFUNDED' } }), 'REFUNDED');

        // Settled SUCCESS payment receiving signed refund.rejected webhook must stay SUCCESS & retain gatewayStatus=CAPTURED
        const created = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-8-succ' });
        const { paymentId, orderId, hostedCheckoutId } = created.json.data;

        const paidPayload = JSON.stringify({
            apiVersion: 'v1',
            id: 'evt_8_paid',
            type: 'payment.captured',
            payment: {
                id: 'txn_8_cap',
                status: 'CAPTURED',
                hostedCheckoutSpecificOutput: { hostedCheckoutId },
            },
        });
        await apiCall('POST', '/api/payments/webhook', paidPayload, signWebhook(paidPayload));
        await paymentController.__flushPendingWebhooksForTests();
        assert.strictEqual(paymentsStore.get(paymentId).status, 'SUCCESS');
        assert.strictEqual(paymentsStore.get(paymentId).gatewayStatus, 'CAPTURED');

        const refundRejectedPayload = JSON.stringify({
            apiVersion: 'v1',
            id: 'evt_8_refund_rej',
            type: 'refund.rejected',
            refund: {
                id: 'rf_8_1',
                status: 'REJECTED',
                refundOutput: { references: { merchantReference: orderId } },
            },
        });
        const rejRes = await apiCall('POST', '/api/payments/webhook', refundRejectedPayload, signWebhook(refundRejectedPayload));
        assert.strictEqual(rejRes.status, 200);
        await paymentController.__flushPendingWebhooksForTests();

        const updatedSuccess = paymentsStore.get(paymentId);
        assert.strictEqual(updatedSuccess.status, 'SUCCESS');
        assert.strictEqual(updatedSuccess.gatewayStatus, 'CAPTURED');
        assert.strictEqual(updatedSuccess.transactionId, 'txn_8_cap');
        assert.ok(updatedSuccess.processedWebhookIds.includes('evt_8_refund_rej'));

        // A PENDING payment receiving refund.rejected must remain PENDING (neither SUCCESS, FAILED, nor REFUNDED)
        const pendingCreated = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-8-pend' });
        const pendId = pendingCreated.json.data.paymentId;
        const pendRefundRej = JSON.stringify({
            apiVersion: 'v1',
            id: 'evt_8_pend_rej',
            type: 'refund.rejected',
            refund: {
                id: 'rf_8_2',
                status: 'REJECTED',
                refundOutput: { references: { merchantReference: pendingCreated.json.data.orderId } },
            },
        });
        await apiCall('POST', '/api/payments/webhook', pendRefundRej, signWebhook(pendRefundRej));
        await paymentController.__flushPendingWebhooksForTests();
        assert.strictEqual(paymentsStore.get(pendId).status, 'PENDING');
    });

    // 9. Bug 2: Concurrent idempotencyKey coalescing and E11000 duplicate-key conflict handling
    await runTest('9. Simultaneous duplicate createPayment requests coalesce to one checkout session & handle E11000', async () => {
        mockState.createDelayMs = 40;
        const idemKey = 'idem_concurrent_1';

        const [r1, r2, r3] = await Promise.all([
            apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: idemKey }),
            apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: idemKey }),
            apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: idemKey }),
        ]);

        assert.strictEqual(mockState.createCount, 1);
        assert.strictEqual(paymentsStore.size, 1);

        const statuses = [r1.status, r2.status, r3.status].sort();
        assert.deepStrictEqual(statuses, [200, 200, 201]);
        assert.strictEqual(r1.json.data.paymentId, r2.json.data.paymentId);
        assert.strictEqual(r2.json.data.paymentId, r3.json.data.paymentId);
        assert.strictEqual(r1.json.data.hostedCheckoutId, r2.json.data.hostedCheckoutId);
        assert.strictEqual(r1.json.data.redirectUrl, r3.json.data.redirectUrl);

        // Simulate cross-instance E11000 uniqueness conflict while original record already exists
        const origFindOne = Payment.findOne;
        let skipFirstFind = true;
        Payment.findOne = (filter = {}) => {
            if (skipFirstFind && filter.idempotencyKey === idemKey) {
                skipFirstFind = false;
                const p = Promise.resolve(null);
                p.sort = () => p;
                p.limit = () => p;
                return p;
            }
            return origFindOne(filter);
        };
        try {
            const conflictRes = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: idemKey });
            assert.strictEqual(conflictRes.status, 200);
            assert.strictEqual(conflictRes.json.reusedSession, true);
            assert.strictEqual(conflictRes.json.data.hostedCheckoutId, r1.json.data.hostedCheckoutId);
            assert.strictEqual(mockState.createCount, 1);
        } finally {
            Payment.findOne = origFindOne;
        }
    });

    // 10. Bug 3: Database startup readiness guard, single-flight reconnect, and reconciler singleton
    await runTest('10. DB readiness guard returns 503 when disconnected, deduplicates connectDB retries & reconciler job', async () => {
        // 10a. Payment endpoints blocked with 503 while DB is not ready; /health/live stays 200 & /health/ready stays 503
        __setDatabaseReadyForTests(false);
        const liveWhileDown = await apiCall('GET', '/api/health/live');
        assert.strictEqual(liveWhileDown.status, 200);
        const readyWhileDown = await apiCall('GET', '/api/health/ready');
        assert.strictEqual(readyWhileDown.status, 503);

        const blockedCreate = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-10-down' });
        assert.strictEqual(blockedCreate.status, 503);
        assert.strictEqual(blockedCreate.json.retryable, true);

        const blockedWebhook = await apiCall('POST', '/api/payments/webhook', '{}', signWebhook('{}'));
        assert.strictEqual(blockedWebhook.status, 503);

        const skippedRec = await reconcilePendingPayments({ forceAll: true, batchDelayMs: 0 });
        assert.strictEqual(skippedRec.skipped, true);

        // 10b. Single-flight connectDB & non-hanging failure recovery
        const origConnect = mongoose.connect;
        let connectCalls = 0;
        mongoose.connect = async () => {
            connectCalls += 1;
            await new Promise((r) => setTimeout(r, 30));
            throw new Error('Simulated transient Atlas timeout');
        };
        try {
            const [c1, c2] = await Promise.all([
                connectDB({ autoRetry: false }),
                connectDB({ autoRetry: false }),
            ]);
            assert.strictEqual(connectCalls, 1);
            assert.strictEqual(c1, false);
            assert.strictEqual(c2, false);
        } finally {
            mongoose.connect = origConnect;
        }

        // 10c. Reconciler job singleton prevents duplicate intervals
        const h1 = startPaymentReconciliationJob(60000);
        const h2 = startPaymentReconciliationJob(60000);
        assert.strictEqual(h1, h2);
        stopPaymentReconciliationJob();
    });

    // 11. 3DS2 payload, non-fabricated billingAddress, and query-param status spoofing protection
    await runTest('11. 3DS2 request structure, real billing parsing (no fabrication) & status query spoofing blocked', async () => {
        // Without address: billingAddress must NOT fabricate 'Australian Address'
        const noAddrRes = await apiCall('POST', '/api/payments/create', {
            firstName: 'Sam',
            lastName: 'Lee',
            email: 'sam.lee@example.com',
            phone: '0412345678',
            amount: 100,
            projectNumber: 'PRJ-NOADDR',
            idempotencyKey: 't-11-noaddr',
        });
        assert.strictEqual(noAddrRes.status, 201);
        assert.strictEqual(mockState.lastCreateRequest.order.customer.billingAddress, undefined);
        assert.strictEqual(mockState.lastCreateRequest.cardPaymentMethodSpecificInput.transactionChannel, 'ECOMMERCE');
        assert.strictEqual(mockState.lastCreateRequest.cardPaymentMethodSpecificInput.threeDSecure.skipAuthentication, false);
        assert.strictEqual(mockState.lastCreateRequest.cardPaymentMethodSpecificInput.threeDSecure.challengeIndicator, 'no-preference');
        assert.strictEqual(mockState.lastCreateRequest.order.customer.contactDetails.mobilePhoneNumber, '+61412345678');

        // With full Australian address: parsed accurately without inventing missing parts
        const withAddrRes = await apiCall('POST', '/api/payments/create', {
            firstName: 'Sam',
            lastName: 'Lee',
            email: 'sam.lee@example.com',
            phone: '0412345678',
            address: '10 George St, Sydney NSW 2000',
            amount: 100,
            projectNumber: 'PRJ-WITHADDR',
            idempotencyKey: 't-11-withaddr',
        });
        assert.strictEqual(withAddrRes.status, 201);
        assert.deepStrictEqual(mockState.lastCreateRequest.order.customer.billingAddress, {
            countryCode: 'AU',
            street: '10 George St',
            city: 'Sydney',
            state: 'NSW',
            zip: '2000',
        });

        // Spoofing ?status=SUCCESS on URL must NOT mark payment SUCCESS in sandbox/production
        mockState.checkoutBehavior = () => ({ status: 200, isSuccess: true, body: { status: 'IN_PROGRESS' } });
        const spoofCheck = await apiCall('GET', `/api/payments/${withAddrRes.json.data.paymentId}/status?status=SUCCESS`);
        assert.strictEqual(spoofCheck.status, 200);
        assert.strictEqual(spoofCheck.json.data.status, 'PENDING');
        assert.strictEqual(spoofCheck.json.data.verified, false);
    });

    // 12. 3DS authentication challenge flow & PENDING_CAPTURE webhook (no coalesceSync deadlock)
    await runTest('12. 3DS authentication challenge (PENDING_AUTHENTICATION) & PENDING_CAPTURE webhook auto-capture', async () => {
        const created = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-12' });
        const { paymentId, hostedCheckoutId } = created.json.data;

        mockState.checkoutBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                status: 'PAYMENT_CREATED',
                createdPaymentOutput: { payment: { id: 'txn_3ds_12', status: 'PENDING_AUTHENTICATION' } },
            },
        });

        const during3ds = await apiCall('GET', `/api/payments/${paymentId}/status`);
        assert.strictEqual(during3ds.json.data.status, 'PENDING');
        assert.strictEqual(during3ds.json.data.gatewayStatus, 'PENDING_AUTHENTICATION');

        // Customer stalls on secure7.arcot.com, bank finishes & sends PENDING_CAPTURE webhook
        mockState.checkoutBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                status: 'PAYMENT_CREATED',
                createdPaymentOutput: {
                    payment: {
                        id: 'txn_3ds_12',
                        status: 'PENDING_CAPTURE',
                        statusOutput: { isAuthorized: true },
                        paymentOutput: { amountOfMoney: { amount: 249900, currencyCode: 'AUD' } },
                    },
                },
            },
        });
        mockState.paymentBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                id: 'txn_3ds_12',
                status: 'CAPTURED',
                statusOutput: { statusCategory: 'COMPLETED', statusCode: 9 },
                paymentOutput: { amountOfMoney: { amount: 249900, currencyCode: 'AUD' } },
            },
        });

        const pendingCapWh = JSON.stringify({
            apiVersion: 'v1',
            id: 'evt_pending_cap_12',
            type: 'payment.pending_capture',
            payment: {
                id: 'txn_3ds_12',
                status: 'PENDING_CAPTURE',
                hostedCheckoutSpecificOutput: { hostedCheckoutId },
            },
        });

        const whRes = await apiCall('POST', '/api/payments/webhook', pendingCapWh, signWebhook(pendingCapWh));
        assert.strictEqual(whRes.status, 200);
        await paymentController.__flushPendingWebhooksForTests();

        const record = paymentsStore.get(paymentId);
        assert.strictEqual(record.status, 'SUCCESS');
        assert.strictEqual(record.gatewayStatus, 'CAPTURED');
        assert.strictEqual(mockState.captureCount, 1);
        assert.strictEqual(sentEmails.length, 1);
        assert.ok(record.processedWebhookIds.includes('evt_pending_cap_12'));
    });

    // 13. Customer closes browser during 3DS & recovers via orderId lookup (and handles FAILED/CANCELLED)
    await runTest('13. Customer closes browser during 3DS -> orderId recovery & FAILED/CANCELLED handling', async () => {
        const created = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-13-succ' });
        const { paymentId, orderId } = created.json.data;

        mockState.checkoutBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                status: 'PAYMENT_CREATED',
                createdPaymentOutput: {
                    payment: {
                        id: 'txn_recovered_13',
                        status: 'CAPTURED',
                        paymentOutput: { amountOfMoney: { amount: 249900, currencyCode: 'AUD' } },
                    },
                },
            },
        });

        // Fresh session / reopened browser looks up by orderId
        const byOrder = await apiCall('GET', `/api/payments/${encodeURIComponent(orderId)}/status`);
        assert.strictEqual(byOrder.status, 200);
        assert.strictEqual(byOrder.json.data.status, 'SUCCESS');
        assert.strictEqual(byOrder.json.data.orderId, orderId);
        assert.strictEqual(byOrder.json.data.customer.email, undefined); // Sanitized PII

        // Failed payment (REJECTED)
        const failCreated = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-13-fail' });
        mockState.checkoutBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                status: 'PAYMENT_CREATED',
                createdPaymentOutput: { payment: { id: 'txn_fail_13', status: 'REJECTED' } },
            },
        });
        const failRes = await apiCall('GET', `/api/payments/${failCreated.json.data.paymentId}/status`);
        assert.strictEqual(failRes.json.data.status, 'FAILED');
        assert.strictEqual(sentEmails.length, 2); // 1 success email + 1 admin FAILED alert

        // Cancelled payment (CANCELLED_BY_CONSUMER)
        const cancelCreated = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-13-cancel' });
        mockState.checkoutBehavior = () => ({ status: 200, isSuccess: true, body: { status: 'CANCELLED_BY_CONSUMER' } });
        const cancelRes = await apiCall('GET', `/api/payments/${cancelCreated.json.data.paymentId}/status`);
        assert.strictEqual(cancelRes.json.data.status, 'CANCELLED');
    });

    // 14. CreateHostedCheckout API timeout prevents orphan PENDING & returns 504 retryable
    await runTest('14. ANZ createHostedCheckout API timeout marks FAILED and returns 504 retryable', async () => {
        mockState.createBehavior = () => new Promise(() => {}); // Hangs past 250ms timeout
        const res = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-14-timeout' });
        assert.strictEqual(res.status, 504);
        assert.strictEqual(res.json.retryable, true);
        const all = Array.from(paymentsStore.values());
        assert.strictEqual(all.length, 1);
        assert.strictEqual(all[0].status, 'FAILED');
        assert.ok(all[0].lastGatewayError.includes('timed out'));
    });

    // 15. Amount & currency mismatch protection refuses SUCCESS
    await runTest('15. Amount/currency mismatch between ANZ response and original order blocks SUCCESS', async () => {
        const created = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-15-mismatch' });
        const { paymentId } = created.json.data;

        mockState.checkoutBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                status: 'PAYMENT_CREATED',
                createdPaymentOutput: {
                    payment: {
                        id: 'txn_mismatch_15',
                        status: 'CAPTURED',
                        paymentOutput: { amountOfMoney: { amount: 100, currencyCode: 'AUD' } }, // $1.00 instead of $2499.00
                    },
                },
            },
        });

        const statusRes = await apiCall('GET', `/api/payments/${paymentId}/status`);
        assert.strictEqual(statusRes.status, 200);
        assert.strictEqual(statusRes.json.data.status, 'PENDING');
        assert.strictEqual(statusRes.json.data.verificationState, 'mismatch');
        assert.ok(paymentsStore.get(paymentId).lastGatewayError.includes('Amount mismatch'));
    });

    // 16. Delayed webhook protection: stale FAILED never overwrites gatewayStatus/transactionId, while retry SUCCESS updates transactionId
    await runTest('16. Delayed webhook preserves settled gatewayStatus & multi-attempt retry updates transactionId', async () => {
        const created = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-16' });
        const { paymentId, hostedCheckoutId } = created.json.data;

        // Attempt 1 fails
        const failWh = JSON.stringify({
            apiVersion: 'v1',
            id: 'evt_16_fail_1',
            type: 'payment.rejected',
            payment: { id: 'txn_16_fail_1', status: 'REJECTED', hostedCheckoutSpecificOutput: { hostedCheckoutId } },
        });
        await apiCall('POST', '/api/payments/webhook', failWh, signWebhook(failWh));
        await paymentController.__flushPendingWebhooksForTests();
        assert.strictEqual(paymentsStore.get(paymentId).status, 'FAILED');
        assert.strictEqual(paymentsStore.get(paymentId).transactionId, 'txn_16_fail_1');

        // Attempt 2 on same hosted checkout succeeds -> transitions FAILED -> SUCCESS and updates transactionId
        const succWh = JSON.stringify({
            apiVersion: 'v1',
            id: 'evt_16_succ_2',
            type: 'payment.captured',
            payment: {
                id: 'txn_16_succ_2',
                status: 'CAPTURED',
                hostedCheckoutSpecificOutput: { hostedCheckoutId },
                paymentOutput: { amountOfMoney: { amount: 249900, currencyCode: 'AUD' } },
            },
        });
        await apiCall('POST', '/api/payments/webhook', succWh, signWebhook(succWh));
        await paymentController.__flushPendingWebhooksForTests();
        assert.strictEqual(paymentsStore.get(paymentId).status, 'SUCCESS');
        assert.strictEqual(paymentsStore.get(paymentId).transactionId, 'txn_16_succ_2');
        assert.strictEqual(paymentsStore.get(paymentId).gatewayStatus, 'CAPTURED');

        // Delayed failure webhook from Attempt 1 arrives late -> must NOT overwrite status, gatewayStatus, or transactionId
        const delayedFailWh = JSON.stringify({
            apiVersion: 'v1',
            id: 'evt_16_delayed_fail',
            type: 'payment.rejected',
            payment: { id: 'txn_16_fail_1', status: 'REJECTED', hostedCheckoutSpecificOutput: { hostedCheckoutId } },
        });
        await apiCall('POST', '/api/payments/webhook', delayedFailWh, signWebhook(delayedFailWh));
        await paymentController.__flushPendingWebhooksForTests();

        const settled = paymentsStore.get(paymentId);
        assert.strictEqual(settled.status, 'SUCCESS');
        assert.strictEqual(settled.gatewayStatus, 'CAPTURED');
        assert.strictEqual(settled.transactionId, 'txn_16_succ_2');
    });

    // 17. Duplicate payment protection: 409 alreadyPaid, sequential reuse, and 15s fallback double-POST
    await runTest('17. Sequential idempotency reuse, 409 alreadyPaid, and 15s double-POST fallback guard', async () => {
        const first = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-17-seq' });
        assert.strictEqual(first.status, 201);

        // Sequential retry with same idempotencyKey reuses session
        const second = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-17-seq' });
        assert.strictEqual(second.status, 200);
        assert.strictEqual(second.json.reusedSession, true);
        assert.strictEqual(mockState.createCount, 1);

        // Without idempotencyKey within 15s -> fallback guard reuses PENDING session
        const anonDup = await apiCall('POST', '/api/payments/create', { ...baseCustomer });
        assert.strictEqual(anonDup.status, 200);
        assert.strictEqual(anonDup.json.reusedSession, true);
        assert.strictEqual(mockState.createCount, 1);

        // Once SUCCESS -> retry with same idempotencyKey returns 409 alreadyPaid
        paymentsStore.get(first.json.data.paymentId).status = 'SUCCESS';
        const afterPaid = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-17-seq' });
        assert.strictEqual(afterPaid.status, 409);
        assert.strictEqual(afterPaid.json.alreadyPaid, true);
    });

    // 18. Mid-request MongoDB connection interruption returns 503 retryable & missing webhook sig rejected
    await runTest('18. Mid-request MongoNetworkError returns 503 retryable & missing webhook signature rejected', async () => {
        const origSave = Payment.prototype.save;
        Payment.prototype.save = async function () {
            const err = new Error('Topology is closed');
            err.name = 'MongoNetworkError';
            throw err;
        };
        try {
            const res = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-18-mongo-drop' });
            assert.strictEqual(res.status, 503);
            assert.strictEqual(res.json.retryable, true);
        } finally {
            Payment.prototype.save = origSave;
        }

        // Unsigned webhook when ANZ_WEBHOOK_SECRET is configured must be rejected (400) even in sandbox
        const unsignedWh = await apiCall('POST', '/api/payments/webhook', JSON.stringify({ id: 'evt_unsigned', type: 'payment.paid' }));
        assert.strictEqual(unsignedWh.status, 400);

        // Startup config validation must fail in production if ANZ_WEBHOOK_SECRET is missing or placeholder
        const prevNodeEnv = process.env.NODE_ENV;
        const prevMode = process.env.PAYMENT_MODE;
        const prevEnv = process.env.ANZ_ENVIRONMENT;
        const prevEndpoint = process.env.ANZ_API_ENDPOINT;
        const prevWhSecret = process.env.ANZ_WEBHOOK_SECRET;
        try {
            process.env.NODE_ENV = 'production';
            process.env.PAYMENT_MODE = 'production';
            process.env.ANZ_ENVIRONMENT = 'production';
            process.env.ANZ_API_ENDPOINT = 'payment.anzworldline-solutions.com.au';
            process.env.ANZ_WEBHOOK_SECRET = 'sandbox_webhook_secret';
            const cfgCheck = anzService.verifyAnzWorldlineConfig();
            assert.strictEqual(cfgCheck.isValid, false);
            assert.ok(cfgCheck.missingVars.includes('ANZ_WEBHOOK_SECRET'));
        } finally {
            process.env.NODE_ENV = prevNodeEnv;
            process.env.PAYMENT_MODE = prevMode;
            process.env.ANZ_ENVIRONMENT = prevEnv;
            process.env.ANZ_API_ENDPOINT = prevEndpoint;
            process.env.ANZ_WEBHOOK_SECRET = prevWhSecret;
        }
    });

    // 19. Strict false-SUCCESS prevention: PENDING_AUTHENTICATION, AUTHORIZED (PENDING_CAPTURE), CAPTURE_REQUESTED (91), UNKNOWN, partial acquiredAmount, incomplete 3DS, ref mismatch
    await runTest('19. Strict status derivation blocks false SUCCESS on auth-only, 91, partial capture, failed 3DS, unknown, & ref mismatch', async () => {
        const m = anzService.mapWorldlineStatusToInternal;
        assert.strictEqual(m('91', {}), 'PENDING');
        assert.strictEqual(m('CAPTURE_REQUESTED', { statusOutput: { statusCode: 91 } }), 'PENDING');
        assert.strictEqual(m('MYSTERIOUS_UNMAPPED_STATUS', {}), 'UNKNOWN');

        const created = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-19-strict' });
        const { paymentId, orderId } = created.json.data;

        // 19a. PENDING_CAPTURE without confirmed capture stays AUTHORIZED (never SUCCESS, capturedAt stays null)
        mockState.checkoutBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                status: 'PAYMENT_CREATED',
                createdPaymentOutput: {
                    payment: {
                        id: 'txn_19_auth',
                        status: 'PENDING_CAPTURE',
                        statusOutput: { isAuthorized: true, statusCode: 5 },
                        paymentOutput: { amountOfMoney: { amount: 249900, currencyCode: 'AUD' }, references: { merchantReference: orderId } },
                    },
                },
            },
        });
        mockState.captureBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: { id: 'txn_19_auth', status: 'PENDING_CAPTURE' },
        });
        mockState.paymentBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                id: 'txn_19_auth',
                status: 'PENDING_CAPTURE',
                statusOutput: { isAuthorized: true, statusCode: 5 },
                paymentOutput: { amountOfMoney: { amount: 249900, currencyCode: 'AUD' }, references: { merchantReference: orderId } },
            },
        });
        const authRes = await apiCall('GET', `/api/payments/${paymentId}/status`);
        assert.strictEqual(authRes.json.data.status, 'PENDING');
        assert.strictEqual(authRes.json.data.paymentState, 'AUTHORIZED');
        assert.strictEqual(authRes.json.data.isCaptured, false);
        assert.strictEqual(paymentsStore.get(paymentId).capturedAt, null);

        // 19b. CAPTURE_REQUESTED / statusCode 91 stays PENDING + paymentState CAPTURE_REQUESTED
        mockState.checkoutBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                status: 'PAYMENT_CREATED',
                createdPaymentOutput: {
                    payment: {
                        id: 'txn_19_auth',
                        status: 'CAPTURE_REQUESTED',
                        statusOutput: { statusCode: 91 },
                        paymentOutput: { amountOfMoney: { amount: 249900, currencyCode: 'AUD' }, references: { merchantReference: orderId } },
                    },
                },
            },
        });
        const capReqRes = await apiCall('GET', `/api/payments/${paymentId}/status`);
        assert.strictEqual(capReqRes.json.data.status, 'PENDING');
        assert.strictEqual(capReqRes.json.data.paymentState, 'CAPTURE_REQUESTED');
        assert.strictEqual(capReqRes.json.data.isCaptured, false);

        // 19c. Partial acquiredAmount (10000 < 249900) must NOT mark SUCCESS
        mockState.checkoutBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                status: 'PAYMENT_CREATED',
                createdPaymentOutput: {
                    payment: {
                        id: 'txn_19_auth',
                        status: 'CAPTURED',
                        statusOutput: { statusCode: 9 },
                        paymentOutput: {
                            amountOfMoney: { amount: 249900, currencyCode: 'AUD' },
                            acquiredAmount: { amount: 10000, currencyCode: 'AUD' },
                            references: { merchantReference: orderId },
                        },
                    },
                },
            },
        });
        const partialRes = await apiCall('GET', `/api/payments/${paymentId}/status`);
        assert.notStrictEqual(partialRes.json.data.status, 'SUCCESS');
        assert.strictEqual(partialRes.json.data.isCaptured, false);

        // 19d. Incomplete 3DS (authenticationStatus='N') must NOT mark SUCCESS
        mockState.checkoutBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                status: 'PAYMENT_CREATED',
                createdPaymentOutput: {
                    payment: {
                        id: 'txn_19_auth',
                        status: 'CAPTURED',
                        statusOutput: { statusCode: 9 },
                        paymentOutput: {
                            amountOfMoney: { amount: 249900, currencyCode: 'AUD' },
                            acquiredAmount: { amount: 249900, currencyCode: 'AUD' },
                            references: { merchantReference: orderId },
                            cardPaymentMethodSpecificOutput: { threeDSecureResults: { authenticationStatus: 'N', flow: 'challenge' } },
                        },
                    },
                },
            },
        });
        const bad3dsRes = await apiCall('GET', `/api/payments/${paymentId}/status`);
        assert.notStrictEqual(bad3dsRes.json.data.status, 'SUCCESS');
        assert.strictEqual(bad3dsRes.json.data.paymentState, 'PENDING_AUTHENTICATION');

        // 19e. Order merchantReference mismatch must NOT mark SUCCESS
        mockState.checkoutBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                status: 'PAYMENT_CREATED',
                createdPaymentOutput: {
                    payment: {
                        id: 'txn_19_auth',
                        status: 'CAPTURED',
                        statusOutput: { statusCode: 9 },
                        paymentOutput: {
                            amountOfMoney: { amount: 249900, currencyCode: 'AUD' },
                            acquiredAmount: { amount: 249900, currencyCode: 'AUD' },
                            references: { merchantReference: 'ORD-OTHER-USER' },
                        },
                    },
                },
            },
        });
        const refMisRes = await apiCall('GET', `/api/payments/${paymentId}/status`);
        assert.notStrictEqual(refMisRes.json.data.status, 'SUCCESS');
        assert.strictEqual(refMisRes.json.data.verificationState, 'mismatch');

        // 19f. Ambiguous status maps to UNKNOWN (never SUCCESS)
        mockState.checkoutBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                status: 'PAYMENT_CREATED',
                createdPaymentOutput: { payment: { id: 'txn_19_auth', status: 'MYSTERIOUS_GATEWAY_STATE' } },
            },
        });
        const unkRes = await apiCall('GET', `/api/payments/${paymentId}/status`);
        assert.strictEqual(unkRes.json.data.status, 'UNKNOWN');
        assert.strictEqual(unkRes.json.data.paymentState, 'UNKNOWN');
    });

    // 20. Duplicate-charge guard on unresolved 3DS/AUTHORIZED/UNKNOWN session >15s + Concurrent webhook serialization
    await runTest('20. Duplicate charge prevented across fresh idempotencyKeys while unresolved & webhooks serialize cleanly', async () => {
        const first = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-20-first' });
        const { paymentId, orderId, hostedCheckoutId } = first.json.data;

        // Simulate stalled 3DS/authorized session aged 2 minutes with AUTHORIZED state
        const doc = paymentsStore.get(paymentId);
        doc.paymentState = 'AUTHORIZED';
        doc.status = 'AUTHORIZED';
        doc.createdAt = new Date(Date.now() - 120 * 1000);
        await doc.save();

        mockState.checkoutBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                status: 'PAYMENT_CREATED',
                createdPaymentOutput: {
                    payment: {
                        id: 'txn_20_auth',
                        status: 'PENDING_CAPTURE',
                        statusOutput: { isAuthorized: true },
                    },
                },
            },
        });
        mockState.captureBehavior = () => ({ status: 200, isSuccess: true, body: { id: 'txn_20_auth', status: 'PENDING_CAPTURE' } });
        mockState.paymentBehavior = () => ({ status: 200, isSuccess: true, body: { id: 'txn_20_auth', status: 'PENDING_CAPTURE', statusOutput: { isAuthorized: true } } });

        // Retrying with a NEW idempotencyKey must NOT create a 2nd session -> returns 409 inProgress
        const retryBlocked = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-20-new-key' });
        assert.strictEqual(retryBlocked.status, 409);
        assert.strictEqual(retryBlocked.json.inProgress, true);
        assert.strictEqual(mockState.createCount, 1);

        // Fire 2 distinct webhooks back-to-back -> both execute sequentially via serializePaymentWork
        const w1 = JSON.stringify({
            apiVersion: 'v1',
            id: 'evt_20_cap',
            type: 'payment.captured',
            payment: {
                id: 'txn_20_auth',
                status: 'CAPTURED',
                statusOutput: { statusCode: 9 },
                paymentOutput: { amountOfMoney: { amount: 249900, currencyCode: 'AUD' }, acquiredAmount: { amount: 249900, currencyCode: 'AUD' }, references: { merchantReference: orderId } },
                hostedCheckoutSpecificOutput: { hostedCheckoutId },
            },
        });
        const w2 = JSON.stringify({
            apiVersion: 'v1',
            id: 'evt_20_stale_rej',
            type: 'payment.rejected',
            payment: { id: 'txn_20_old_fail', status: 'REJECTED', hostedCheckoutSpecificOutput: { hostedCheckoutId } },
        });
        await Promise.all([
            apiCall('POST', '/api/payments/webhook', w1, signWebhook(w1)),
            apiCall('POST', '/api/payments/webhook', w2, signWebhook(w2)),
        ]);
        await paymentController.__flushPendingWebhooksForTests();
        const updated = paymentsStore.get(paymentId);
        assert.strictEqual(updated.status, 'SUCCESS');
        assert.strictEqual(updated.paymentState, 'CAPTURED');
        assert.strictEqual(updated.isCaptured, true);
        assert.strictEqual(updated.processedWebhookIds.length, 2);
    });

    // 21. Chargeback/Reversal handling downgrades SUCCESS for same transactionId
    await runTest('21. Chargeback / Reversal downgrades SUCCESS on matching transactionId while ignoring unrelated failures', async () => {
        const created = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-21-cb' });
        const { paymentId, orderId, hostedCheckoutId } = created.json.data;

        const capWh = JSON.stringify({
            apiVersion: 'v1',
            id: 'evt_21_cap',
            type: 'payment.captured',
            payment: {
                id: 'txn_21_main',
                status: 'CAPTURED',
                statusOutput: { statusCode: 9 },
                paymentOutput: { amountOfMoney: { amount: 249900, currencyCode: 'AUD' }, references: { merchantReference: orderId } },
                hostedCheckoutSpecificOutput: { hostedCheckoutId },
            },
        });
        await apiCall('POST', '/api/payments/webhook', capWh, signWebhook(capWh));
        await paymentController.__flushPendingWebhooksForTests();
        assert.strictEqual(paymentsStore.get(paymentId).status, 'SUCCESS');

        const cbWh = JSON.stringify({
            apiVersion: 'v1',
            id: 'evt_21_cb',
            type: 'payment.chargebacked',
            payment: {
                id: 'txn_21_main',
                status: 'CHARGEBACKED',
                hostedCheckoutSpecificOutput: { hostedCheckoutId },
            },
        });
        await apiCall('POST', '/api/payments/webhook', cbWh, signWebhook(cbWh));
        await paymentController.__flushPendingWebhooksForTests();
        const afterCb = paymentsStore.get(paymentId);
        assert.strictEqual(afterCb.status, 'FAILED');
        assert.strictEqual(afterCb.isCaptured, false);
    });

    // 22. Mock exclusion in Admin stats + Reconciler recovery of AUTHORIZED / UNKNOWN records
    await runTest('22. Admin stats exclude mock payments and reconciler recovers AUTHORIZED / UNKNOWN records', async () => {
        const realPay = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-22-real' });
        const realId = realPay.json.data.paymentId;
        const realDoc = paymentsStore.get(realId);
        realDoc.status = 'UNKNOWN';
        realDoc.paymentState = 'UNKNOWN';
        realDoc.createdAt = new Date(Date.now() - 5 * 60 * 1000);
        realDoc.lastSyncAttemptAt = null;
        await realDoc.save();

        // Seed a mock payment record that must NEVER count toward real stats or revenue
        const mockDoc = new Payment({
            orderId: 'ORD-MOCK-22',
            customer: { firstName: 'Mock', lastName: 'User', email: 'mock@example.com', phone: '0412345678' },
            amount: 9999,
            amountInCents: 999900,
            currency: 'AUD',
            status: 'SUCCESS',
            isMock: true,
            hostedCheckoutId: 'hc_1791111111111',
            transactionId: 'txn_sim_22',
            rawResponse: { isMock: true },
        });
        await mockDoc.save();

        mockState.checkoutBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                status: 'PAYMENT_CREATED',
                createdPaymentOutput: {
                    payment: {
                        id: 'txn_22_real_cap',
                        status: 'CAPTURED',
                        statusOutput: { statusCode: 9 },
                        paymentOutput: {
                            amountOfMoney: { amount: 249900, currencyCode: 'AUD' },
                            acquiredAmount: { amount: 249900, currencyCode: 'AUD' },
                            references: { merchantReference: realDoc.orderId },
                            cardPaymentMethodSpecificOutput: { paymentProductId: 1, authorisationCode: '112233', threeDSecureResults: { authenticationStatus: 'Y', flow: 'frictionless' } },
                        },
                    },
                },
            },
        });

        const rec = await reconcilePendingPayments({ batchDelayMs: 0 });
        assert.strictEqual(rec.checked, 1);
        assert.strictEqual(rec.updated, 1);
        assert.strictEqual(paymentsStore.get(realId).status, 'SUCCESS');
        assert.strictEqual(paymentsStore.get(realId).paymentState, 'CAPTURED');
        assert.strictEqual(paymentsStore.get(realId).paymentProductId, 1);

        // Verify getAdminPayments excludes mockDoc ($9999) from real stats.totalRevenue
        let capturedJson = null;
        await paymentController.getAdminPayments(
            { query: {} },
            { json: (payload) => { capturedJson = payload; } },
            (err) => { if (err) throw err; }
        );
        assert.strictEqual(capturedJson.data.stats.success, 1);
        assert.strictEqual(capturedJson.data.stats.totalRevenue, 2499);
        assert.strictEqual(capturedJson.data.stats.mockCount, 1);
        assert.strictEqual(capturedJson.data.stats.mockRevenue, 9999);
    });

    // 23. ANZ Worldline numeric statusCodes (4, 5, 56, 91, 92, 93, 99) & REJECTED_CAPTURE mapping
    await runTest('23. Worldline statusCodes 4/91/92/99 (CAPTURE_REQUESTED), 5/56 (AUTHORIZED), 93 (FAILED) map accurately', async () => {
        for (const code of [4, 91, 92, 99]) {
            const payload = {
                createdPaymentOutput: {
                    payment: { id: `txn_c_${code}`, status: '', statusOutput: { statusCode: code } },
                },
            };
            const mapped = anzService.mapWorldlineStatusToInternal('', payload);
            assert.strictEqual(mapped, 'PENDING', `statusCode ${code} must map to PENDING`);
            const derived = anzService.derivePaymentState({ mappedStatus: mapped, rawStatus: '', statusCode: code });
            assert.strictEqual(derived.paymentState, 'CAPTURE_REQUESTED', `statusCode ${code} -> CAPTURE_REQUESTED`);
            assert.strictEqual(derived.isCaptured, false);
        }

        for (const code of [5, 56]) {
            const payload = {
                createdPaymentOutput: {
                    payment: { id: `txn_c_${code}`, status: 'PENDING_CAPTURE', statusOutput: { statusCode: code, isAuthorized: true } },
                },
            };
            const mapped = anzService.mapWorldlineStatusToInternal('PENDING_CAPTURE', payload);
            assert.strictEqual(mapped, 'PENDING');
            const derived = anzService.derivePaymentState({
                mappedStatus: mapped,
                rawStatus: 'PENDING_CAPTURE',
                statusCode: code,
                isAuthorized: true,
            });
            assert.strictEqual(derived.paymentState, 'AUTHORIZED');
            assert.strictEqual(derived.isCaptured, false);
        }

        const rejectedByCode = anzService.mapWorldlineStatusToInternal('', {
            createdPaymentOutput: { payment: { id: 'txn_c_93', status: 'CAPTURE_REQUESTED', statusOutput: { statusCode: 93 } } },
        });
        assert.strictEqual(rejectedByCode, 'FAILED');

        const rejectedByStatus = anzService.derivePaymentState({
            mappedStatus: anzService.mapWorldlineStatusToInternal('REJECTED_CAPTURE', { payment: { status: 'REJECTED_CAPTURE' } }),
            rawStatus: 'REJECTED_CAPTURE',
            statusCode: 93,
        });
        assert.strictEqual(rejectedByStatus.status, 'FAILED');
        assert.strictEqual(rejectedByStatus.paymentState, 'FAILED');
        assert.strictEqual(rejectedByStatus.isCaptured, false);
    });

    // 24. Duplicate capture & ambiguous background reconciliation capture guard
    await runTest('24. Duplicate captures prevented when captureRequested/ambiguous/statusCode mismatch', async () => {
        resetMocks();
        let captureCalls = 0;
        mockState.captureBehavior = () => {
            captureCalls++;
            return { status: 200, isSuccess: true, body: { id: 'txn_24', status: 'CAPTURE_REQUESTED' } };
        };
        mockState.checkoutBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                status: 'PAYMENT_CREATED',
                createdPaymentOutput: {
                    payment: {
                        id: 'txn_24_cap',
                        status: 'PENDING_CAPTURE',
                        statusOutput: { isAuthorized: true, statusCode: 92, statusCategory: 'PENDING_CONNECT_OR_3RD_PARTY' },
                        paymentOutput: { amountOfMoney: { amount: 249900, currencyCode: 'AUD' } },
                    },
                },
            },
        });

        const pay = await apiCall('POST', '/api/payments/create', {
            firstName: 'Guard',
            lastName: 'User',
            email: 'guard@example.com',
            phone: '0412345678',
            packageDetails: { packageId: '24kwh', title: '24 kWh Battery' },
        });
        const id = pay.json.data.paymentId;

        // statusCode=92 / PENDING_CONNECT_OR_3RD_PARTY must NOT trigger auto-capture
        const st1 = await apiCall('GET', `/api/payments/${id}/status`);
        assert.strictEqual(st1.status, 200);
        assert.strictEqual(captureCalls, 0);
        assert.strictEqual(st1.json.data.paymentState, 'CAPTURE_REQUESTED');

        // Also mark record as UNKNOWN and verify background reconciler does NOT call capturePayment even if gateway returns PENDING_CAPTURE
        const doc = paymentsStore.get(id);
        doc.status = 'UNKNOWN';
        doc.paymentState = 'UNKNOWN';
        doc.captureRequested = false;
        doc.createdAt = new Date(Date.now() - 5 * 60 * 1000);
        doc.lastVerifiedAt = null;
        doc.lastSyncAttemptAt = null;
        await doc.save();

        mockState.checkoutBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                status: 'PAYMENT_CREATED',
                createdPaymentOutput: {
                    payment: {
                        id: 'txn_24_cap',
                        status: 'PENDING_CAPTURE',
                        statusOutput: { isAuthorized: true, statusCode: 5, statusCategory: 'PENDING_MERCHANT' },
                        paymentOutput: { amountOfMoney: { amount: 249900, currencyCode: 'AUD' } },
                    },
                },
            },
        });

        await reconcilePendingPayments({ forceAll: false, batchDelayMs: 0 });
        assert.strictEqual(captureCalls, 0, 'Background reconciler must not auto-capture UNKNOWN records');
    });

    // 25. Related Worldline payment IDs (_0 -> _1) & operationHistory tracking + webhook match
    await runTest('25. Preserves relatedTransactionIds & operationHistory across Worldline _0 -> _1 ID changes', async () => {
        resetMocks();
        const hcId = `hc_test_25_${Date.now()}`;
        mockState.createBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                hostedCheckoutId: hcId,
                partialRedirectUrl: `pay.example/checkout/${hcId}`,
                merchantReference: 'ignored',
            },
        });

        const pay = await apiCall('POST', '/api/payments/create', {
            firstName: 'History',
            lastName: 'Tester',
            email: 'history@example.com',
            phone: '0412345678',
            packageDetails: { packageId: '24kwh', title: '24 kWh Battery' },
        });
        assert.strictEqual(pay.status, 201);
        const id = pay.json.data.paymentId;
        const orderId = pay.json.data.orderId;

        mockState.checkoutBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                status: 'PAYMENT_CREATED',
                createdPaymentOutput: {
                    payment: {
                        id: '90000025_0',
                        status: 'PENDING_CAPTURE',
                        statusOutput: { isAuthorized: true, statusCode: 5, statusCategory: 'PENDING_MERCHANT' },
                        paymentOutput: {
                            amountOfMoney: { amount: 249900, currencyCode: 'AUD' },
                            references: { merchantReference: orderId },
                        },
                    },
                },
            },
        });
        mockState.captureBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: { id: '90000025_1', status: 'CAPTURE_REQUESTED' },
        });
        mockState.paymentBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                id: '90000025_1',
                status: 'CAPTURE_REQUESTED',
                statusOutput: { statusCode: 91, statusCategory: 'PENDING_CONNECT_OR_3RD_PARTY' },
                paymentOutput: {
                    amountOfMoney: { amount: 249900, currencyCode: 'AUD' },
                    references: { merchantReference: orderId },
                },
            },
        });

        const st = await apiCall('GET', `/api/payments/${id}/status`);
        assert.strictEqual(st.status, 200);
        assert.strictEqual(st.json.data.paymentState, 'CAPTURE_REQUESTED');
        const docAfterCap = paymentsStore.get(id);
        assert.strictEqual(docAfterCap.transactionId, '90000025_1');
        assert.ok(docAfterCap.relatedTransactionIds.includes('90000025_0'));
        assert.ok(docAfterCap.relatedTransactionIds.includes('90000025_1'));
        assert.ok(docAfterCap.operationHistory.length >= 1);

        const rawBody = JSON.stringify({
            apiVersion: 'v1',
            id: `evt_25_${Date.now()}`,
            type: 'payment.paid',
            payment: {
                id: '90000025_0',
                status: 'CAPTURED',
                statusOutput: { statusCode: 9, statusCategory: 'COMPLETED' },
                paymentOutput: {
                    amountOfMoney: { amount: 249900, currencyCode: 'AUD' },
                    acquiredAmount: { amount: 249900, currencyCode: 'AUD' },
                    references: { merchantReference: orderId },
                    cardPaymentMethodSpecificOutput: {
                        paymentProductId: 1,
                        authorisationCode: '250001',
                        threeDSecureResults: { authenticationStatus: 'Y', flow: 'frictionless' },
                    },
                },
            },
        });
        const wh = await apiCall('POST', '/api/payments/webhook', rawBody, signWebhook(rawBody));
        assert.strictEqual(wh.status, 200);
        await paymentController.__flushPendingWebhooksForTests();

        const finalDoc = paymentsStore.get(id);
        assert.strictEqual(finalDoc.status, 'SUCCESS');
        assert.strictEqual(finalDoc.paymentState, 'CAPTURED');
        assert.strictEqual(finalDoc.isCaptured, true);
        assert.ok(finalDoc.relatedTransactionIds.includes('90000025_0'));
        assert.ok(finalDoc.relatedTransactionIds.includes('90000025_1'));
        assert.ok(finalDoc.operationHistory.length >= 2);
    });

    // 26. Production startup protection & contradictory env checks
    await runTest('26. Production startup validation blocks simulation, preprod, missing webhook key/secret & local prod', async () => {
        const snapshot = {
            NODE_ENV: process.env.NODE_ENV,
            PAYMENT_MODE: process.env.PAYMENT_MODE,
            ANZ_ENVIRONMENT: process.env.ANZ_ENVIRONMENT,
            ANZ_API_ENDPOINT: process.env.ANZ_API_ENDPOINT,
            ANZ_MERCHANT_ID: process.env.ANZ_MERCHANT_ID,
            ANZ_API_KEY: process.env.ANZ_API_KEY,
            ANZ_API_SECRET: process.env.ANZ_API_SECRET,
            ANZ_WEBHOOK_SECRET: process.env.ANZ_WEBHOOK_SECRET,
            ANZ_WEBHOOK_KEY_ID: process.env.ANZ_WEBHOOK_KEY_ID,
        };
        try {
            // Contradictory NODE_ENV=production + PAYMENT_MODE=sandbox
            process.env.NODE_ENV = 'production';
            process.env.PAYMENT_MODE = 'sandbox';
            process.env.ANZ_ENVIRONMENT = 'sandbox';
            process.env.ANZ_WEBHOOK_KEY_ID = 'prod-key-id';
            assert.strictEqual(anzService.verifyAnzWorldlineConfig().isValid, false);
            assert.throws(() => anzService.assertValidAnzStartupConfig(), /ANZ_CONFIG_INVALID|contradicts|requires live ANZ/i);

            // Production cannot run in simulation/mock mode
            process.env.PAYMENT_MODE = 'simulation';
            process.env.ANZ_ENVIRONMENT = 'production';
            process.env.ANZ_API_ENDPOINT = 'payment.anzworldline-solutions.com.au';
            assert.strictEqual(anzService.getCredentials().isSimulation, false);
            assert.strictEqual(anzService.verifyAnzWorldlineConfig().isValid, false);

            // Production cannot use preprod endpoint
            process.env.PAYMENT_MODE = 'production';
            process.env.ANZ_API_ENDPOINT = 'payment.preprod.anzworldline-solutions.com.au';
            assert.strictEqual(anzService.verifyAnzWorldlineConfig().isValid, false);

            // Production requires webhook key ID & secret
            process.env.ANZ_API_ENDPOINT = 'payment.anzworldline-solutions.com.au';
            delete process.env.ANZ_WEBHOOK_KEY_ID;
            const noKeyRes = anzService.verifyAnzWorldlineConfig();
            assert.strictEqual(noKeyRes.isValid, false);
            assert.ok(noKeyRes.missingVars.includes('ANZ_WEBHOOK_KEY_ID'));

            // Valid production configuration succeeds
            process.env.ANZ_WEBHOOK_KEY_ID = 'prod_key_id_real_1';
            const validProd = anzService.assertValidAnzStartupConfig();
            assert.strictEqual(validProd.isValid, true);
            assert.strictEqual(validProd.isProd, true);

            // Local development cannot target live production ANZ endpoint or mode
            process.env.NODE_ENV = 'development';
            process.env.PAYMENT_MODE = 'production';
            assert.throws(() => anzService.assertValidAnzStartupConfig(), /Non-production NODE_ENV/i);
        } finally {
            for (const [k, v] of Object.entries(snapshot)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }
    });

    // 27. Strict production webhook verification (rejects unsigned, x-anz fallback, keyId mismatch, invalid sig; allows valid once)
    await runTest('27. Webhook verification enforces X-GCS-Signature & X-GCS-KeyId in production and prevents duplicates', async () => {
        const snapshot = {
            NODE_ENV: process.env.NODE_ENV,
            PAYMENT_MODE: process.env.PAYMENT_MODE,
            ANZ_ENVIRONMENT: process.env.ANZ_ENVIRONMENT,
            ANZ_API_ENDPOINT: process.env.ANZ_API_ENDPOINT,
            ANZ_WEBHOOK_KEY_ID: process.env.ANZ_WEBHOOK_KEY_ID,
            ANZ_WEBHOOK_SECRET: process.env.ANZ_WEBHOOK_SECRET,
        };
        try {
            process.env.NODE_ENV = 'production';
            process.env.PAYMENT_MODE = 'production';
            process.env.ANZ_ENVIRONMENT = 'production';
            process.env.ANZ_API_ENDPOINT = 'payment.anzworldline-solutions.com.au';
            process.env.ANZ_WEBHOOK_KEY_ID = 'prod-key-id-27';
            process.env.ANZ_WEBHOOK_SECRET = 'prod-webhook-secret-27';

            const payload = JSON.stringify({
                apiVersion: 'v1',
                id: 'evt_27_prod',
                type: 'payment.paid',
                payment: { id: 'txn_27', status: 'CAPTURED' },
            });

            // Unsigned request rejected
            const unsigned = await apiCall('POST', '/api/payments/webhook', payload);
            assert.strictEqual(unsigned.status, 400);

            // Custom x-anz-signature without X-GCS-KeyId rejected in production
            const customHmac = crypto.createHmac('sha256', process.env.ANZ_WEBHOOK_SECRET).update(payload).digest('base64');
            const customHeaderRes = await apiCall('POST', '/api/payments/webhook', payload, { 'x-anz-signature': customHmac });
            assert.strictEqual(customHeaderRes.status, 400);

            // Mismatched X-GCS-KeyId rejected
            const wrongKeyRes = await apiCall('POST', '/api/payments/webhook', payload, signWebhook(payload, process.env.ANZ_WEBHOOK_SECRET, 'wrong-key-id'));
            assert.strictEqual(wrongKeyRes.status, 400);

            // Invalid signature rejected
            const badSigRes = await apiCall('POST', '/api/payments/webhook', payload, {
                'X-GCS-Signature': 'tampered_sig==',
                'X-GCS-KeyId': 'prod-key-id-27',
            });
            assert.strictEqual(badSigRes.status, 400);

            // Valid production signature + matching KeyId accepted
            const validRes = await apiCall('POST', '/api/payments/webhook', payload, signWebhook(payload, process.env.ANZ_WEBHOOK_SECRET, 'prod-key-id-27'));
            assert.strictEqual(validRes.status, 200);
            await paymentController.__flushPendingWebhooksForTests();
        } finally {
            for (const [k, v] of Object.entries(snapshot)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }
    });

    // 28. Reconciliation beyond 72 hours performs final gateway check, preserves states & flags unresolved for manual review
    await runTest('28. Reconciliation >72h performs final check, flags unresolved for manual review & never forces FAILED', async () => {
        const oldAge = new Date(Date.now() - 80 * 60 * 60 * 1000);

        const oldUnresolved = new Payment({
            orderId: 'ORD-OLD-72H-UNRES',
            customer: { firstName: 'Old', lastName: 'Pending', email: 'old.pending@example.com', phone: '0412345678' },
            amount: 500,
            amountInCents: 50000,
            currency: 'AUD',
            status: 'AUTHORIZED',
            paymentState: 'AUTHORIZED',
            hostedCheckoutId: 'hc_test_old_unres',
            transactionId: 'txn_old_unres',
            createdAt: oldAge,
        });
        await oldUnresolved.save();

        const oldCaptured = new Payment({
            orderId: 'ORD-OLD-72H-CAP',
            customer: { firstName: 'Old', lastName: 'Captured', email: 'old.cap@example.com', phone: '0412345678' },
            amount: 500,
            amountInCents: 50000,
            currency: 'AUD',
            status: 'PENDING',
            hostedCheckoutId: 'hc_test_old_cap',
            transactionId: 'txn_old_cap',
            createdAt: oldAge,
        });
        await oldCaptured.save();

        const alreadyRefunded = new Payment({
            orderId: 'ORD-OLD-72H-REF',
            customer: { firstName: 'Old', lastName: 'Refunded', email: 'old.ref@example.com', phone: '0412345678' },
            amount: 500,
            amountInCents: 50000,
            currency: 'AUD',
            status: 'REFUNDED',
            paymentState: 'REFUNDED',
            isCaptured: true,
            hostedCheckoutId: 'hc_test_old_ref',
            createdAt: oldAge,
        });
        await alreadyRefunded.save();

        mockState.checkoutBehavior = (hcId) => {
            if (hcId === 'hc_test_old_cap') {
                return {
                    status: 200,
                    isSuccess: true,
                    body: {
                        status: 'PAYMENT_CREATED',
                        createdPaymentOutput: {
                            payment: {
                                id: 'txn_old_cap',
                                status: 'CAPTURED',
                                statusOutput: { statusCode: 9 },
                                paymentOutput: {
                                    amountOfMoney: { amount: 50000, currencyCode: 'AUD' },
                                    acquiredAmount: { amount: 50000, currencyCode: 'AUD' },
                                    references: { merchantReference: 'ORD-OLD-72H-CAP' },
                                },
                            },
                        },
                    },
                };
            }
            return {
                status: 200,
                isSuccess: true,
                body: {
                    status: 'PAYMENT_CREATED',
                    createdPaymentOutput: {
                        payment: {
                            id: 'txn_old_unres',
                            status: 'PENDING_CAPTURE',
                            statusOutput: { isAuthorized: true, statusCode: 5 },
                            paymentOutput: {
                                amountOfMoney: { amount: 50000, currencyCode: 'AUD' },
                                references: { merchantReference: 'ORD-OLD-72H-UNRES' },
                            },
                        },
                    },
                },
            };
        };

        const rec = await reconcilePendingPayments({ batchDelayMs: 0 });
        assert.strictEqual(rec.over72hChecked, 2);
        assert.strictEqual(rec.flaggedForManualReview, 1);

        const refreshedUnres = paymentsStore.get(String(oldUnresolved._id));
        assert.notStrictEqual(refreshedUnres.status, 'FAILED');
        assert.strictEqual(refreshedUnres.requiresManualReview, true);
        assert.ok(refreshedUnres.finalReconciliationCheckedAt instanceof Date);

        const refreshedCap = paymentsStore.get(String(oldCaptured._id));
        assert.strictEqual(refreshedCap.status, 'SUCCESS');
        assert.strictEqual(refreshedCap.isCaptured, true);

        const refreshedRef = paymentsStore.get(String(alreadyRefunded._id));
        assert.strictEqual(refreshedRef.status, 'REFUNDED');
        assert.ok(sentEmails.some((e) => e.metadata?.reason === 'MANUAL_REVIEW_72H'));
    });

    // 29. Admin sync race condition during active Hosted Checkout creation (<2m / in-progress)
    await runTest('29. Admin single sync & forceAll protect active/new (<2m) checkout creation from premature FAILED', async () => {
        const creating = new Payment({
            orderId: 'ORD-RACE-29-ACTIVE',
            customer: { firstName: 'Race', lastName: 'Guard', email: 'race@example.com', phone: '0412345678' },
            amount: 100,
            amountInCents: 10000,
            currency: 'AUD',
            status: 'PENDING',
            hostedCheckoutId: '',
            transactionId: '',
            checkoutCreationInProgress: true,
            checkoutCreationStartedAt: new Date(),
            createdAt: new Date(),
        });
        await creating.save();

        const staleNoSession = new Payment({
            orderId: 'ORD-RACE-29-STALE',
            customer: { firstName: 'Stale', lastName: 'Orphan', email: 'stale@example.com', phone: '0412345678' },
            amount: 100,
            amountInCents: 10000,
            currency: 'AUD',
            status: 'PENDING',
            hostedCheckoutId: '',
            transactionId: '',
            checkoutCreationInProgress: false,
            createdAt: new Date(Date.now() - 5 * 60 * 1000),
        });
        await staleNoSession.save();

        let singleSyncJson = null;
        await paymentController.syncPaymentStatus(
            { params: { paymentId: String(creating._id) } },
            { json: (p) => { singleSyncJson = p; }, status: () => ({ json: (p) => { singleSyncJson = p; } }) },
            (err) => { if (err) throw err; }
        );
        assert.strictEqual(singleSyncJson.pendingCreation, true);
        assert.strictEqual(paymentsStore.get(String(creating._id)).status, 'PENDING');

        await reconcilePendingPayments({ forceAll: true, batchDelayMs: 0 });
        assert.strictEqual(paymentsStore.get(String(creating._id)).status, 'PENDING');
        assert.strictEqual(paymentsStore.get(String(staleNoSession._id)).status, 'FAILED');
    });

    // 30. Notification throttling & email failure safety
    await runTest('30. LONG_PENDING_15M is throttled, critical alerts still fire, and email errors do not corrupt status', async () => {
        const p = new Payment({
            orderId: 'ORD-NOTIFY-30',
            customer: { firstName: 'Notify', lastName: 'Test', email: 'notify@example.com', phone: '0412345678' },
            amount: 200,
            amountInCents: 20000,
            currency: 'AUD',
            status: 'PENDING',
            createdAt: new Date(Date.now() - 20 * 60 * 1000),
        });
        await p.save();

        const firstLong = await notifyAdminPaymentAlert(p, 'LONG_PENDING_15M');
        assert.strictEqual(firstLong.sent, true);

        const secondLong = await notifyAdminPaymentAlert(paymentsStore.get(String(p._id)), 'LONG_PENDING_15M');
        assert.strictEqual(secondLong.sent, false);
        assert.strictEqual(secondLong.throttled, true);

        // Critical status-change alert must still fire despite LONG_PENDING_15M having been sent
        const criticalAlert = await notifyAdminPaymentAlert(paymentsStore.get(String(p._id)), 'FAILED');
        assert.strictEqual(criticalAlert.sent, true);
        assert.strictEqual(sentEmails.length, 2);

        // Email transport failure must roll back cooldown for retry without throwing or altering payment status
        const pErr = new Payment({
            orderId: 'ORD-NOTIFY-ERR-30',
            customer: { firstName: 'Mail', lastName: 'Fail', email: 'fail@example.com', phone: '0412345678' },
            amount: 200,
            amountInCents: 20000,
            currency: 'AUD',
            status: 'PENDING',
        });
        await pErr.save();
        __setNotificationSenderForTests(async () => { throw new Error('SMTP connection timeout'); });
        const errRes = await notifyAdminPaymentAlert(pErr, 'FAILED');
        assert.strictEqual(errRes.sent, false);
        assert.ok(errRes.error.includes('SMTP'));
        assert.strictEqual(paymentsStore.get(String(pErr._id)).status, 'PENDING');
        __setNotificationSenderForTests(async (payload) => { sentEmails.push(payload); return true; });
        const retryRes = await notifyAdminPaymentAlert(paymentsStore.get(String(pErr._id)), 'FAILED');
        assert.strictEqual(retryRes.sent, true);
    });

    // 31. Merchant reference uniqueness & ambiguous projectNumber webhook protection
    await runTest('31. Uses unique orderId for gateway merchantReference & blocks ambiguous projectNumber webhooks', async () => {
        const first = await apiCall('POST', '/api/payments/create', {
            firstName: 'First',
            lastName: 'Payer',
            email: 'first.shared@example.com',
            phone: '0412345678',
            amount: 500,
            projectNumber: 'PRJ-SHARED-999',
            idempotencyKey: 't-31-1',
        });
        assert.strictEqual(first.status, 201);
        assert.strictEqual(mockState.lastCreateRequest.order.references.merchantReference, first.json.data.orderId);

        const second = await apiCall('POST', '/api/payments/create', {
            firstName: 'Second',
            lastName: 'Payer',
            email: 'second.shared@example.com',
            phone: '0412345678',
            amount: 500,
            projectNumber: 'PRJ-SHARED-999',
            idempotencyKey: 't-31-2',
        });
        assert.strictEqual(second.status, 201);
        assert.strictEqual(mockState.lastCreateRequest.order.references.merchantReference, second.json.data.orderId);

        // Simulate webhook with ONLY shared projectNumber as merchantReference (no hostedCheckoutId/transactionId match)
        const ambiguousWh = JSON.stringify({
            apiVersion: 'v1',
            id: `evt_31_ambig_${Date.now()}`,
            type: 'payment.paid',
            payment: {
                id: 'txn_31_unseen',
                status: 'CAPTURED',
                statusOutput: { statusCode: 9 },
                paymentOutput: {
                    amountOfMoney: { amount: 50000, currencyCode: 'AUD' },
                    acquiredAmount: { amount: 50000, currencyCode: 'AUD' },
                    references: { merchantReference: 'PRJ-SHARED-999' },
                },
            },
        });
        const wh = await apiCall('POST', '/api/payments/webhook', ambiguousWh, signWebhook(ambiguousWh));
        assert.strictEqual(wh.status, 200);
        await paymentController.__flushPendingWebhooksForTests();

        const doc1 = paymentsStore.get(first.json.data.paymentId);
        const doc2 = paymentsStore.get(second.json.data.paymentId);
        assert.strictEqual(doc1.status, 'PENDING');
        assert.strictEqual(doc2.status, 'PENDING');
        assert.strictEqual(doc1.requiresManualReview, true);
        assert.strictEqual(doc2.requiresManualReview, true);
        assert.ok(sentEmails.some((e) => e.metadata?.reason === 'AMBIGUOUS_REFERENCE'));
    });

    // 32. Server-side amount & package validation (fixed catalog + explicit custom-invoice rules)
    await runTest('32. Enforces fixed package prices, rejects unknown/tampered packages & validates custom invoice rules', async () => {
        // Unknown packageId rejected (never falls back to client amount)
        const unknownPkg = await apiCall('POST', '/api/payments/create', {
            ...baseCustomer,
            amount: 1,
            packageDetails: { packageId: 'hacked-pack', title: 'Discounted' },
            idempotencyKey: 't-32-unk',
        });
        assert.strictEqual(unknownPkg.status, 400);

        // Tampered amount for fixed package rejected
        const tamperedFixed = await apiCall('POST', '/api/payments/create', {
            ...baseCustomer,
            amount: 5,
            packageDetails: { packageId: 'goodwe-24kwh', title: 'GoodWe 24kWh' },
            idempotencyKey: 't-32-tamper',
        });
        assert.strictEqual(tamperedFixed.status, 400);

        // Invalid >2 decimal precision rejected
        const badPrecision = await apiCall('POST', '/api/payments/create', {
            ...baseCustomer,
            amount: '250.129',
            packageDetails: { packageId: 'custom', title: 'Custom' },
            idempotencyKey: 't-32-prec',
        });
        assert.strictEqual(badPrecision.status, 400);

        // custom-invoice requires valid invoice/project reference
        const missingRefInvoice = await apiCall('POST', '/api/payments/create', {
            ...baseCustomer,
            amount: 250.5,
            projectNumber: '',
            packageDetails: { packageId: 'custom-invoice', title: 'Custom Invoice' },
            idempotencyKey: 't-32-noref',
        });
        assert.strictEqual(missingRefInvoice.status, 400);

        // Valid fixed package + valid custom-invoice succeed
        const validFixed = await apiCall('POST', '/api/payments/create', {
            ...baseCustomer,
            amount: 2499,
            packageDetails: { packageId: 'goodwe-24kwh', title: 'GoodWe 24kWh' },
            idempotencyKey: 't-32-goodwe',
        });
        assert.strictEqual(validFixed.status, 201);

        const validCustomInvoice = await apiCall('POST', '/api/payments/create', {
            ...baseCustomer,
            amount: 250.5,
            projectNumber: 'INV-2026-01',
            packageDetails: { packageId: 'custom-invoice', title: 'Project Payment - INV-2026-01' },
            idempotencyKey: 't-32-inv',
        });
        assert.strictEqual(validCustomInvoice.status, 201);
        assert.strictEqual(validCustomInvoice.json.data.amount, 250.5);
    });

    // 33. express.raw webhook byte preservation + expanded mobile WebView & Chrome intent helper verification
    await runTest('33. Webhook express.raw preserves exact signature bytes & mobile WebView helpers cover iOS/Android apps', async () => {
        const { detectInAppBrowser, getExternalBrowserUrl } = await import('../../../src/utils/paymentSession.js');

        // Positive in-app WebView detections
        const instagram = detectInAppBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/21F90 Instagram 330.0.0.0');
        assert.strictEqual(instagram.isInApp, true);
        assert.strictEqual(instagram.appName, 'Instagram');

        const whatsapp = detectInAppBrowser('Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 WhatsApp/2.24');
        assert.strictEqual(whatsapp.isInApp, true);
        assert.strictEqual(whatsapp.appName, 'WhatsApp');
        assert.strictEqual(whatsapp.isAndroid, true);

        const tiktok = detectInAppBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 BytedanceWebview/d8a21c6');
        assert.strictEqual(tiktok.isInApp, true);
        assert.strictEqual(tiktok.appName, 'TikTok');

        const genericIosWebView = detectInAppBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148');
        assert.strictEqual(genericIosWebView.isInApp, true);
        assert.strictEqual(genericIosWebView.isIOS, true);

        // Negative checks: real Mobile Safari and Chrome iOS must NOT trigger WebView warning
        const mobileSafari = detectInAppBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1');
        assert.strictEqual(mobileSafari.isInApp, false);

        const chromeIos = detectInAppBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/125.0.6422.80 Mobile/15E148 Safari/604.1');
        assert.strictEqual(chromeIos.isInApp, false);

        // Android Chrome intent:// helper
        assert.strictEqual(
            getExternalBrowserUrl('https://www.aussiesmartenergy.com.au/pay-online?ref=1', true),
            'intent://www.aussiesmartenergy.com.au/pay-online?ref=1#Intent;scheme=https;package=com.android.chrome;end'
        );
        assert.strictEqual(getExternalBrowserUrl('http://localhost:5173/pay-online', true), null);

        // express.raw preserves exact whitespace in raw JSON bytes for signature verification
        const created = await apiCall('POST', '/api/payments/create', { ...baseCustomer, idempotencyKey: 't-33-raw' });
        const { paymentId, hostedCheckoutId, orderId } = created.json.data;
        const prettyRawPayload = `{\n  "apiVersion": "v1",\n  "id": "evt_33_raw",\n  "type": "payment.captured",\n  "payment": {\n    "id": "txn_33_raw",\n    "status": "CAPTURED",\n    "statusOutput": { "statusCode": 9 },\n    "paymentOutput": {\n      "amountOfMoney": { "amount": 249900, "currencyCode": "AUD" },\n      "acquiredAmount": { "amount": 249900, "currencyCode": "AUD" },\n      "references": { "merchantReference": "${orderId}" }\n    },\n    "hostedCheckoutSpecificOutput": { "hostedCheckoutId": "${hostedCheckoutId}" }\n  }\n}`;
        const whRes = await apiCall('POST', '/api/payments/webhook', prettyRawPayload, signWebhook(prettyRawPayload));
        assert.strictEqual(whRes.status, 200);
        await paymentController.__flushPendingWebhooksForTests();
        assert.strictEqual(paymentsStore.get(paymentId).status, 'SUCCESS');
        assert.strictEqual(paymentsStore.get(paymentId).isCaptured, true);
    });

    // 34. Pre-production security hardening: NoSQL sanitization, regex escaping, rate limiting & JWT/DB prod guards
    await runTest('34. NoSQL operator sanitization, rate limiting & production JWT/DB startup guards pass', async () => {
        // NoSQL key & dot-path sanitization
        const mockReq = {
            body: { $ne: '', nested: { $gt: 0, 'bad.key': 'x', safe: 'ok' }, normal: 'hello' },
            query: { $where: '1==1', page: '1' },
            params: { paymentId: '123' },
        };
        let nextCalled = false;
        sanitizeNoSqlInput(mockReq, {}, () => { nextCalled = true; });
        assert.strictEqual(nextCalled, true);
        assert.strictEqual(mockReq.body.$ne, undefined);
        assert.strictEqual(mockReq.body.nested.$gt, undefined);
        assert.strictEqual(mockReq.body.nested['bad.key'], undefined);
        assert.strictEqual(mockReq.body.nested.safe, 'ok');
        assert.strictEqual(mockReq.body.normal, 'hello');
        assert.strictEqual(mockReq.query.$where, undefined);
        assert.strictEqual(mockReq.query.page, '1');

        // Regex escaping
        assert.strictEqual(escapeRegex('user+test.*$1'), 'user\\+test\\.\\*\\$1');

        // Rate limiter enforcement (triggers 429 + Retry-After on limit+1)
        const limiter = createRateLimiter({ windowMs: 60000, maxRequests: 2, message: 'Too fast', disableEnvFlag: '' });
        let blockedStatus = null;
        let retryHeader = null;
        for (let i = 0; i < 3; i++) {
            const reqObj = { ip: '203.0.113.10' };
            const resObj = {
                setHeader: (k, v) => { if (k === 'Retry-After') retryHeader = v; },
                status: (s) => { blockedStatus = s; return { json: () => { } }; },
            };
            limiter(reqObj, resObj, () => { });
        }
        assert.strictEqual(blockedStatus, 429);
        assert.ok(Number(retryHeader) >= 1);

        // Production security guard (JWT_SECRET length + non-test DB)
        const prevEnv = process.env.NODE_ENV;
        const prevJwt = process.env.JWT_SECRET;
        const prevMongo = process.env.MONGODB_URI;
        try {
            process.env.NODE_ENV = 'production';
            process.env.JWT_SECRET = 'short';
            process.env.MONGODB_URI = 'mongodb+srv://u:p@cluster/aussieDB_test';
            assert.throws(() => assertProductionSecurityConfig(), /PROD_SECURITY_CONFIG_INVALID|JWT_SECRET|test database/i);

            process.env.JWT_SECRET = 'very_strong_production_jwt_secret_at_least_32_characters_long';
            process.env.MONGODB_URI = 'mongodb+srv://u:p@cluster/aussieDB';
            const okProd = assertProductionSecurityConfig();
            assert.strictEqual(okProd.enforced, true);
            assert.strictEqual(okProd.databaseName, 'aussieDB');
        } finally {
            if (prevEnv === undefined) delete process.env.NODE_ENV;
            else process.env.NODE_ENV = prevEnv;
            if (prevJwt === undefined) delete process.env.JWT_SECRET;
            else process.env.JWT_SECRET = prevJwt;
            if (prevMongo === undefined) delete process.env.MONGODB_URI;
            else process.env.MONGODB_URI = prevMongo;
        }
    });

    // 35. American Express (paymentProductId: 2) unrestricted Hosted Checkout, capture & webhook flow
    await runTest('35. Supports American Express (paymentProductId: 2) without paymentProductFilters & processes capture/webhook', async () => {
        const amexOrder = await apiCall('POST', '/api/payments/create', {
            ...baseCustomer,
            email: 'amex.customer@example.com',
            idempotencyKey: 't-35-amex-1',
        });
        assert.strictEqual(amexOrder.status, 201);
        const { paymentId, orderId, hostedCheckoutId } = amexOrder.json.data;

        // Hosted Checkout payload must NOT exclude/restrict card brands so Amex (productId 2) is shown
        const hcReq = mockState.lastCreateRequest;
        assert.strictEqual(hcReq.hostedCheckoutSpecificInput.paymentProductFilters, undefined);
        assert.strictEqual(hcReq.cardPaymentMethodSpecificInput.authorizationMode, 'SALE');
        assert.strictEqual(hcReq.cardPaymentMethodSpecificInput.transactionChannel, 'ECOMMERCE');
        assert.strictEqual(hcReq.cardPaymentMethodSpecificInput.threeDSecure.skipAuthentication, false);

        // Amex CAPTURED webhook (paymentProductId: 2)
        const amexWh = JSON.stringify({
            apiVersion: 'v1',
            id: `evt_amex_35_${Date.now()}`,
            type: 'payment.paid',
            payment: {
                id: 'txn_amex_35_1',
                status: 'CAPTURED',
                statusOutput: { statusCode: 9, statusCategory: 'COMPLETED' },
                paymentOutput: {
                    amountOfMoney: { amount: 249900, currencyCode: 'AUD' },
                    acquiredAmount: { amount: 249900, currencyCode: 'AUD' },
                    references: { merchantReference: orderId },
                    cardPaymentMethodSpecificOutput: {
                        paymentProductId: 2,
                        authorisationCode: 'AMEX99',
                        threeDSecureResults: { authenticationStatus: 'Y', flow: 'challenge' },
                    },
                },
                hostedCheckoutSpecificOutput: { hostedCheckoutId },
            },
        });
        const whRes = await apiCall('POST', '/api/payments/webhook', amexWh, signWebhook(amexWh));
        assert.strictEqual(whRes.status, 200);
        await paymentController.__flushPendingWebhooksForTests();

        const storedAmex = paymentsStore.get(paymentId);
        assert.strictEqual(storedAmex.status, 'SUCCESS');
        assert.strictEqual(storedAmex.paymentState, 'CAPTURED');
        assert.strictEqual(storedAmex.isCaptured, true);
        assert.strictEqual(storedAmex.paymentProductId, 2);

        // Second Amex order: PENDING_CAPTURE -> auto-capture -> CAPTURED
        const amexAuthOrder = await apiCall('POST', '/api/payments/create', {
            ...baseCustomer,
            email: 'amex.auth@example.com',
            idempotencyKey: 't-35-amex-2',
        });
        assert.strictEqual(amexAuthOrder.status, 201);
        const id2 = amexAuthOrder.json.data.paymentId;
        const order2 = amexAuthOrder.json.data.orderId;

        mockState.checkoutBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                status: 'PAYMENT_CREATED',
                createdPaymentOutput: {
                    payment: {
                        id: 'txn_amex_35_2',
                        status: 'PENDING_CAPTURE',
                        statusOutput: { isAuthorized: true, statusCode: 5, statusCategory: 'PENDING_MERCHANT' },
                        paymentOutput: {
                            amountOfMoney: { amount: 249900, currencyCode: 'AUD' },
                            references: { merchantReference: order2 },
                            cardPaymentMethodSpecificOutput: { paymentProductId: 2 },
                        },
                    },
                },
            },
        });
        mockState.captureBehavior = () => ({ status: 202, isSuccess: true, body: { id: 'txn_amex_35_2', status: 'CAPTURE_REQUESTED' } });
        mockState.paymentBehavior = () => ({
            status: 200,
            isSuccess: true,
            body: {
                id: 'txn_amex_35_2',
                status: 'CAPTURED',
                statusOutput: { isAuthorized: true, statusCode: 9, statusCategory: 'COMPLETED' },
                paymentOutput: {
                    amountOfMoney: { amount: 249900, currencyCode: 'AUD' },
                    acquiredAmount: { amount: 249900, currencyCode: 'AUD' },
                    references: { merchantReference: order2 },
                    cardPaymentMethodSpecificOutput: {
                        paymentProductId: 2,
                        authorisationCode: 'AMEX02',
                        threeDSecureResults: { authenticationStatus: 'Y', flow: 'frictionless' },
                    },
                },
            },
        });

        const st2 = await apiCall('GET', `/api/payments/${id2}/status`);
        assert.strictEqual(st2.status, 200);
        assert.strictEqual(st2.json.data.status, 'SUCCESS');
        assert.strictEqual(st2.json.data.paymentProductId, 2);
        assert.strictEqual(st2.json.data.isCaptured, true);
    });

    // 36. VEU Incentives & Battery Enquiry formType validation & mass-assignment safety
    await runTest('36. Accepts veu-rebate-enquiry, battery & calculator formTypes and rejects unsafe values', async () => {
        for (const validType of ['veu-rebate-enquiry', 'nsw-battery-finance-calculator', 'commercial-proposal', 'free-quote', 'quote-goodwe-24kwh']) {
            const res = await apiCall('POST', '/api/enquiries', {
                firstName: 'Lee',
                lastName: 'Cutajar',
                email: 'lee_cutajar@hotmail.com',
                phone: '0400469334',
                address: '36 Riverside Concourse, Cobblebank VIC 3338',
                message: 'Looking for heatpump with solar & battery',
                consent: true,
                formType: validType,
                source: 'attacker-override',
            });
            assert.strictEqual(res.status, 201, `Expected 201 for formType=${validType}, got ${res.status}: ${JSON.stringify(res.json)}`);
            assert.strictEqual(res.json.data.formType, validType);
            assert.strictEqual(res.json.data.source, 'website');
        }

        const badType = await apiCall('POST', '/api/enquiries', {
            firstName: 'Lee',
            lastName: 'Cutajar',
            email: 'lee_cutajar@hotmail.com',
            phone: '0400469334',
            consent: true,
            formType: 'bad form type!!',
        });
        assert.strictEqual(badType.status, 400);
    });

    // 37. Automatic Resend Owner Email Notifications for Customer Enquiries
    await runTest('37. Sends Resend owner email(s), survives email failures, prevents duplicate IDs & preserves Admin Panel API', async () => {
        const envSnapshot = {
            RESEND_API_KEY: process.env.RESEND_API_KEY,
            OWNER_NOTIFICATION_EMAILS: process.env.OWNER_NOTIFICATION_EMAILS,
            RESEND_FROM_EMAIL: process.env.RESEND_FROM_EMAIL,
            GMAIL_USER: process.env.GMAIL_USER,
            GMAIL_APP_PASSWORD: process.env.GMAIL_APP_PASSWORD,
            SMTP_HOST: process.env.SMTP_HOST,
            SMTP_USER: process.env.SMTP_USER,
            SMTP_PASS: process.env.SMTP_PASS,
            EMAIL_PROVIDER: process.env.EMAIL_PROVIDER,
        };
        const originalFetch = globalThis.fetch;
        const adminToken = jwt.sign({ id: '507f1f77bcf86cd799439011' }, process.env.JWT_SECRET, { expiresIn: '1h' });

        try {
            delete process.env.GMAIL_USER;
            delete process.env.GMAIL_APP_PASSWORD;
            delete process.env.SMTP_HOST;
            delete process.env.SMTP_USER;
            delete process.env.SMTP_PASS;
            delete process.env.EMAIL_PROVIDER;
            enquiriesStore.clear();

            // Scenario A: Valid single enquiry -> saved in DB, email sent with expected subject & fields
            process.env.RESEND_API_KEY = 're_test_dummy_key_12345';
            process.env.OWNER_NOTIFICATION_EMAILS = 'owner@aussiesmartenergy.com.au';
            process.env.RESEND_FROM_EMAIL = 'Aussie Smart Energy <no-reply@aussiesmartenergy.com.au>';

            const dispatchedEnquiryEmails = [];
            __setEnquiryEmailSenderForTests(async (payload) => {
                dispatchedEnquiryEmails.push(payload);
                return { id: `resend_msg_${dispatchedEnquiryEmails.length}` };
            });

            const res1 = await apiCall('POST', '/api/enquiries', {
                firstName: 'Sarah',
                lastName: 'Connor <test>',
                email: 'sarah.connor@example.com',
                phone: '0412345678',
                address: '100 Queen St, Melbourne VIC 3000',
                message: 'Interested in 10kW solar & battery quote.\nPlease call after 2pm.',
                consent: true,
                formType: 'veu-rebate-enquiry',
            });
            assert.strictEqual(res1.status, 201);
            const id1 = String(res1.json.data._id);
            assert.ok(enquiriesStore.has(id1), 'Enquiry 1 must be saved in MongoDB store');
            assert.strictEqual(dispatchedEnquiryEmails.length, 1);
            assert.strictEqual(dispatchedEnquiryEmails[0].subject, 'New Customer Enquiry – Aussie Smart Energy');
            assert.deepStrictEqual(dispatchedEnquiryEmails[0].to, ['owner@aussiesmartenergy.com.au']);
            assert.strictEqual(dispatchedEnquiryEmails[0].from, 'Aussie Smart Energy <no-reply@aussiesmartenergy.com.au>');
            assert.strictEqual(dispatchedEnquiryEmails[0].reply_to, 'sarah.connor@example.com');
            assert.strictEqual(dispatchedEnquiryEmails[0].idempotencyKey, `enquiry-notification/${id1}`);
            assert.ok(dispatchedEnquiryEmails[0].html.includes('Sarah'));
            assert.ok(dispatchedEnquiryEmails[0].html.includes('Connor &lt;test&gt;'), 'HTML special chars must be escaped');
            assert.ok(dispatchedEnquiryEmails[0].html.includes('0412345678'));
            assert.ok(dispatchedEnquiryEmails[0].html.includes('100 Queen St, Melbourne VIC 3000'));
            assert.ok(dispatchedEnquiryEmails[0].html.includes('VEU Rebate Enquiry'));
            assert.ok(dispatchedEnquiryEmails[0].html.includes('Yes (Consented)'));
            assert.strictEqual(enquiriesStore.get(id1).ownerNotificationSent, true);
            assert.strictEqual(enquiriesStore.get(id1).ownerNotificationMessageId, 'resend_msg_1');

            // Duplicate notification guard for the exact same enquiry record ID
            const dupAttempt = await notifyOwnerNewEnquiry(enquiriesStore.get(id1));
            assert.strictEqual(dupAttempt.sent, false);
            assert.strictEqual(dupAttempt.skipped, true);
            assert.strictEqual(dispatchedEnquiryEmails.length, 1);

            // Scenario B: Customer submits a second enquiry -> a second notification email is sent
            const res2 = await apiCall('POST', '/api/enquiries', {
                firstName: 'Mark',
                lastName: 'Twain',
                email: 'mark@example.com',
                phone: '0499888777',
                address: '20 George St, Sydney NSW 2000',
                message: 'Second enquiry for AlphaESS battery',
                consent: true,
                formType: 'quote-alphaess-10kwh',
            });
            assert.strictEqual(res2.status, 201);
            assert.strictEqual(dispatchedEnquiryEmails.length, 2);
            assert.notStrictEqual(res2.json.data._id, res1.json.data._id);

            // Scenario C: Multiple owner recipients (with duplicates/whitespace/invalid entries)
            process.env.OWNER_NOTIFICATION_EMAILS = ' owner1@aussiesmartenergy.com.au , sales@aussiesmartenergy.com.au; OWNER1@aussiesmartenergy.com.au , bad-email ';
            const parsed = parseRecipientEmails(process.env.OWNER_NOTIFICATION_EMAILS);
            assert.deepStrictEqual(parsed.valid, ['owner1@aussiesmartenergy.com.au', 'sales@aussiesmartenergy.com.au']);
            assert.strictEqual(parsed.invalidCount, 1);

            const res3 = await apiCall('POST', '/api/enquiries', {
                firstName: 'Elena',
                lastName: 'Vance',
                email: 'elena@example.com',
                phone: '0411222333',
                formType: 'contact',
            });
            assert.strictEqual(res3.status, 201);
            assert.strictEqual(dispatchedEnquiryEmails.length, 3);
            assert.deepStrictEqual(dispatchedEnquiryEmails[2].to, [
                'owner1@aussiesmartenergy.com.au',
                'sales@aussiesmartenergy.com.au',
            ]);

            // Scenario D: Email service fails (Resend HTTP 500 via real fetch path) -> Enquiry MUST still save & appear in Admin Panel
            __setEnquiryEmailSenderForTests(null);
            let resendHttpCalls = 0;
            globalThis.fetch = async (url, init) => {
                if (String(url).startsWith('https://api.resend.com/')) {
                    resendHttpCalls++;
                    assert.strictEqual(init.headers.Authorization, 'Bearer re_test_dummy_key_12345');
                    assert.ok(init.headers['Idempotency-Key']);
                    return new Response(JSON.stringify({ message: 'Simulated Resend outage' }), {
                        status: 500,
                        headers: { 'Content-Type': 'application/json' },
                    });
                }
                return originalFetch(url, init);
            };

            const countBeforeFailure = enquiriesStore.size;
            const res4 = await apiCall('POST', '/api/enquiries', {
                firstName: 'Resilient',
                lastName: 'Customer',
                email: 'resilient@example.com',
                phone: '0422333444',
                address: '50 Collins St, Melbourne VIC 3000',
                message: 'Should save even when Resend returns 500',
                consent: true,
                formType: 'hero',
            });
            assert.strictEqual(res4.status, 201, 'Customer enquiry must succeed even when Resend fails');
            assert.strictEqual(resendHttpCalls, 1);
            assert.strictEqual(enquiriesStore.size, countBeforeFailure + 1, 'Exactly one enquiry saved without duplicates');
            assert.strictEqual(enquiriesStore.get(String(res4.json.data._id)).ownerNotificationSent, false);

            // Scenario E: Resend HTTP 200 success via real fetch path & Admin Panel API listing/get/delete intact
            globalThis.fetch = async (url, init) => {
                if (String(url).startsWith('https://api.resend.com/')) {
                    resendHttpCalls++;
                    const body = JSON.parse(init.body);
                    assert.strictEqual(body.subject, 'New Customer Enquiry – Aussie Smart Energy');
                    assert.strictEqual(body.reply_to, 'livefetch@example.com');
                    assert.deepStrictEqual(body.to, [
                        'owner1@aussiesmartenergy.com.au',
                        'sales@aussiesmartenergy.com.au',
                    ]);
                    return new Response(JSON.stringify({ id: 'resend_http_ok_1' }), {
                        status: 200,
                        headers: { 'Content-Type': 'application/json' },
                    });
                }
                return originalFetch(url, init);
            };

            const res5 = await apiCall('POST', '/api/enquiries', {
                firstName: 'Live',
                lastName: 'Fetch',
                email: 'livefetch@example.com',
                phone: '0433444555',
                formType: 'contact',
            });
            assert.strictEqual(res5.status, 201);
            assert.strictEqual(resendHttpCalls, 2);
            assert.strictEqual(enquiriesStore.get(String(res5.json.data._id)).ownerNotificationSent, true);
            assert.strictEqual(enquiriesStore.get(String(res5.json.data._id)).ownerNotificationMessageId, 'resend_http_ok_1');

            // Verify Admin Panel GET /api/enquiries includes all saved enquiries (including failed-email enquiry)
            const adminList = await apiCall('GET', '/api/enquiries?limit=20', null, {
                Authorization: `Bearer ${adminToken}`,
            });
            assert.strictEqual(adminList.status, 200);
            assert.strictEqual(adminList.json.data.pagination.total, 5);
            assert.ok(adminList.json.data.enquiries.some((e) => e.firstName === 'Resilient'));

            // Verify missing env configuration is surfaced cleanly without leaking API key
            delete process.env.RESEND_API_KEY;
            const cfgCheck = getEnquiryEmailConfig();
            assert.strictEqual(cfgCheck.isConfigured, false);
            assert.ok(cfgCheck.missingVars.some((m) => m.includes('RESEND_API_KEY')));
        } finally {
            globalThis.fetch = originalFetch;
            __setEnquiryEmailSenderForTests(null);
            for (const [k, v] of Object.entries(envSnapshot)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }
    });

    // 38. Gmail SMTP Email Notifications (without Resend) + Failure Resilience
    await runTest('38. Sends owner email via Gmail SMTP when GMAIL_USER & GMAIL_APP_PASSWORD are set, and survives SMTP failure', async () => {
        const envSnapshot = {
            RESEND_API_KEY: process.env.RESEND_API_KEY,
            OWNER_NOTIFICATION_EMAILS: process.env.OWNER_NOTIFICATION_EMAILS,
            GMAIL_USER: process.env.GMAIL_USER,
            GMAIL_APP_PASSWORD: process.env.GMAIL_APP_PASSWORD,
            SMTP_FROM_EMAIL: process.env.SMTP_FROM_EMAIL,
            EMAIL_PROVIDER: process.env.EMAIL_PROVIDER,
        };

        try {
            delete process.env.RESEND_API_KEY;
            delete process.env.OWNER_NOTIFICATION_EMAILS;
            delete process.env.SMTP_FROM_EMAIL;
            delete process.env.EMAIL_PROVIDER;
            enquiriesStore.clear();

            process.env.GMAIL_USER = 'aussiesmart.owner@gmail.com';
            process.env.GMAIL_APP_PASSWORD = 'abcd efgh ijkl mnop';

            const smtpCalls = [];
            __setSmtpTransportFactoryForTests((transportOpts) => ({
                sendMail: async (mailOpts) => {
                    smtpCalls.push({ transportOpts, mailOpts });
                    return { messageId: `<gmail-msg-${smtpCalls.length}@smtp.gmail.com>` };
                },
            }));

            // Case 1: Only GMAIL_USER + GMAIL_APP_PASSWORD set -> defaults recipient to GMAIL_USER & strips App Password spaces
            const r1 = await apiCall('POST', '/api/enquiries', {
                firstName: 'Liam',
                lastName: 'Nguyen',
                email: 'liam.nguyen@example.com',
                phone: '0412000111',
                address: '12 Bourke St, Melbourne VIC 3000',
                message: 'Want solar battery quote',
                consent: true,
                formType: 'contact',
            });
            assert.strictEqual(r1.status, 201);
            assert.strictEqual(smtpCalls.length, 1);
            assert.strictEqual(smtpCalls[0].transportOpts.service, 'gmail');
            assert.strictEqual(smtpCalls[0].transportOpts.auth.user, 'aussiesmart.owner@gmail.com');
            assert.strictEqual(smtpCalls[0].transportOpts.auth.pass, 'abcdefghijklmnop');
            assert.deepStrictEqual(smtpCalls[0].mailOpts.to, ['aussiesmart.owner@gmail.com']);
            assert.strictEqual(smtpCalls[0].mailOpts.from, 'Aussie Smart Energy <aussiesmart.owner@gmail.com>');
            assert.strictEqual(smtpCalls[0].mailOpts.replyTo, 'liam.nguyen@example.com');
            assert.strictEqual(smtpCalls[0].mailOpts.subject, 'New Customer Enquiry – Aussie Smart Energy');
            assert.strictEqual(enquiriesStore.get(String(r1.json.data._id)).ownerNotificationSent, true);

            // Case 2: Multiple OWNER_NOTIFICATION_EMAILS with Gmail SMTP
            process.env.OWNER_NOTIFICATION_EMAILS = 'aussiesmart.owner@gmail.com, sales@aussiesmartenergy.com.au';
            const r2 = await apiCall('POST', '/api/enquiries', {
                firstName: 'Chloe',
                lastName: 'Patel',
                email: 'chloe@example.com',
                phone: '0422000111',
                formType: 'veu-rebate-enquiry',
            });
            assert.strictEqual(r2.status, 201);
            assert.strictEqual(smtpCalls.length, 2);
            assert.deepStrictEqual(smtpCalls[1].mailOpts.to, [
                'aussiesmart.owner@gmail.com',
                'sales@aussiesmartenergy.com.au',
            ]);

            // Case 3: Gmail SMTP failure still saves enquiry in MongoDB & never throws
            __setSmtpTransportFactoryForTests(() => ({
                sendMail: async () => {
                    throw new Error('535-5.7.8 Username and Password not accepted (abcdefghijklmnop)');
                },
            }));

            const r3 = await apiCall('POST', '/api/enquiries', {
                firstName: 'Fallback',
                lastName: 'Saved',
                email: 'fallback@example.com',
                phone: '0433000111',
                formType: 'hero',
            });
            assert.strictEqual(r3.status, 201);
            assert.strictEqual(enquiriesStore.size, 3);
            assert.strictEqual(enquiriesStore.get(String(r3.json.data._id)).ownerNotificationSent, false);
        } finally {
            __setSmtpTransportFactoryForTests(null);
            for (const [k, v] of Object.entries(envSnapshot)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }
    });

    console.log(results.join('\n'));
    console.log(`\nALL ${results.length}/38 TEST SUITES PASSED.`);
} finally {
    stopPaymentReconciliationJob();
    __setDatabaseReadyForTests(null);
    server.close();
}
