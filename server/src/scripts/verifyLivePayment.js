/**
 * Read-only post-payment verification & unknown gatewayStatus scanner.
 *
 * Usage:
 *   node server/src/scripts/verifyLivePayment.js <orderId | paymentId | hostedCheckoutId>
 *   node server/src/scripts/verifyLivePayment.js --scan-statuses
 *   node server/src/scripts/verifyLivePayment.js <identifier> --scan-statuses
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import path from 'path';
import { fileURLToPath } from 'url';
import '../config/env.js';
import Payment from '../models/Payment.js';
import {
    mapWorldlineStatusToInternal,
    isKnownWorldlineStatus,
} from '../services/anzWorldlineService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

export const maskEmail = (email) => {
    if (!email || typeof email !== 'string' || !email.includes('@')) return '[not set]';
    const [local, domain] = email.trim().split('@');
    if (!local) return `***@${domain}`;
    const prefix = local.slice(0, 1);
    return `${prefix}***@${domain}`;
};

const formatDate = (val) => (val ? new Date(val).toISOString() : null);

export const findPaymentReadOnly = async (identifier) => {
    if (!identifier) return null;
    if (/^[0-9a-fA-F]{24}$/.test(identifier)) {
        const byId = await Payment.findById(identifier).lean();
        if (byId) return byId;
    }
    return (
        (await Payment.findOne({ orderId: identifier }).lean()) ||
        (await Payment.findOne({ hostedCheckoutId: identifier }).lean()) ||
        (await Payment.findOne({ transactionId: identifier }).lean())
    );
};

export const evaluatePaymentChecks = (payment) => {
    const webhookIds = Array.isArray(payment.processedWebhookIds) ? payment.processedWebhookIds : [];
    const uniqueWebhookIds = new Set(webhookIds);
    const hasDuplicateWebhooks = uniqueWebhookIds.size !== webhookIds.length;

    const gatewayStatusKnown = Boolean(payment.gatewayStatus && isKnownWorldlineStatus(payment.gatewayStatus));
    const captureConsistent = Boolean(payment.captureRequested) === Boolean(payment.capturedAt);
    const noGatewayError = !payment.lastGatewayError || String(payment.lastGatewayError).trim() === '';

    return {
        webhookIds,
        hasDuplicateWebhooks,
        checks: [
            {
                name: 'status === SUCCESS',
                passed: payment.status === 'SUCCESS',
                detail: `status=${payment.status}`,
            },
            {
                name: 'gatewayStatus is explicitly mapped in mapWorldlineStatusToInternal',
                passed: gatewayStatusKnown,
                detail: `gatewayStatus=${payment.gatewayStatus || '(empty)'}`,
            },
            {
                name: 'confirmationEmailSent (informational; payment emails optional)',
                passed: true,
                informational: true,
                detail: `confirmationEmailSent=${Boolean(payment.confirmationEmailSent)}, sentAt=${formatDate(payment.confirmationEmailSentAt) || 'null'}`,
            },
            {
                name: 'At least one webhook ID recorded (no duplicates)',
                passed: webhookIds.length >= 1 && !hasDuplicateWebhooks,
                detail: `count=${webhookIds.length}, duplicates=${hasDuplicateWebhooks}`,
            },
            {
                name: 'lastGatewayError is empty',
                passed: noGatewayError,
                detail: noGatewayError ? 'empty' : payment.lastGatewayError,
            },
            {
                name: 'captureRequested/capturedAt consistent (captured at most once)',
                passed: captureConsistent,
                detail: `captureRequested=${Boolean(payment.captureRequested)}, capturedAt=${formatDate(payment.capturedAt) || 'null'}`,
            },
        ],
    };
};

export const scanGatewayStatuses = async () => {
    const grouped = await Payment.aggregate([
        {
            $group: {
                _id: { $ifNull: ['$gatewayStatus', ''] },
                count: { $sum: 1 },
            },
        },
        { $sort: { count: -1, _id: 1 } },
    ]);

    const rows = grouped.map((entry) => {
        const raw = entry._id || '';
        const explicitlyHandled = raw ? isKnownWorldlineStatus(raw) : false;
        const internalStatus = raw ? mapWorldlineStatusToInternal(raw, {}) : '(empty)';
        return {
            gatewayStatus: raw || '(empty)',
            count: entry.count,
            mapsTo: internalStatus,
            explicitlyMapped: raw ? (explicitlyHandled ? 'YES' : 'FLAG: UNMAPPED') : 'N/A (empty)',
        };
    });

    console.log('\n=== Distinct gatewayStatus Values Across All Payments ===');
    if (rows.length === 0) {
        console.log('No payment records found.');
    } else {
        console.table(rows);
    }

    const unmapped = rows.filter((r) => r.explicitlyMapped === 'FLAG: UNMAPPED');
    if (unmapped.length > 0) {
        console.warn(`\n⚠️ Found ${unmapped.length} unmapped gatewayStatus value(s): ${unmapped.map((u) => u.gatewayStatus).join(', ')}`);
    } else {
        console.log('\n✅ All non-empty gatewayStatus values are explicitly mapped.');
    }

    return rows;
};

export const printPaymentVerification = (payment) => {
    const evalResult = evaluatePaymentChecks(payment);

    console.log('\n=== Payment Record (Sanitized / Read-Only) ===');
    console.log({
        _id: String(payment._id),
        orderId: payment.orderId,
        status: payment.status,
        gatewayStatus: payment.gatewayStatus || '',
        hostedCheckoutId: payment.hostedCheckoutId || '',
        transactionId: payment.transactionId || '',
        customerEmail: maskEmail(payment.customer?.email),
        amount: payment.amount,
        currency: payment.currency,
        createdAt: formatDate(payment.createdAt),
        updatedAt: formatDate(payment.updatedAt),
        lastVerifiedAt: formatDate(payment.lastVerifiedAt),
        lastSyncAttemptAt: formatDate(payment.lastSyncAttemptAt),
        lastGatewayError: payment.lastGatewayError || '',
        captureRequested: Boolean(payment.captureRequested),
        capturedAt: formatDate(payment.capturedAt),
        confirmationEmailSent: Boolean(payment.confirmationEmailSent),
        confirmationEmailSentAt: formatDate(payment.confirmationEmailSentAt),
        processedWebhookIdsCount: evalResult.webhookIds.length,
        processedWebhookIds: evalResult.webhookIds,
    });

    if (evalResult.hasDuplicateWebhooks) {
        console.warn('⚠️ WARNING: Duplicate webhook ID(s) detected in processedWebhookIds!');
    }

    console.log('\n=== Verification Checklist ===');
    let allPassed = true;
    for (const item of evalResult.checks) {
        if (item.informational) {
            console.log(`[INFO] ${item.name} -> ${item.detail}`);
            continue;
        }
        if (!item.passed) allPassed = false;
        console.log(`[${item.passed ? 'PASS' : 'FAIL'}] ${item.name} -> ${item.detail}`);
    }

    console.log(`\nOverall Result: ${allPassed ? 'PASS' : 'FAIL'}\n`);
    return allPassed;
};

const runCli = async () => {
    const args = process.argv.slice(2);
    const scanFlag = args.includes('--scan-statuses') || args.includes('--scan');
    const identifier = args.find((a) => !a.startsWith('-'));

    if (!identifier && !scanFlag) {
        console.error('Usage: node server/src/scripts/verifyLivePayment.js <orderId | paymentId | hostedCheckoutId> [--scan-statuses]');
        process.exit(1);
    }

    const mongoUri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/aussiesmartenergy';
    const maskedUri = mongoUri.replace(/:([^:@]+)@/, ':****@');
    console.log(`Connecting (read-only) to MongoDB: ${maskedUri}`);

    await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 15000 });

    try {
        let exitCode = 0;

        if (identifier) {
            const payment = await findPaymentReadOnly(identifier);
            if (!payment) {
                console.error(`❌ Payment not found for identifier: ${identifier}`);
                exitCode = 1;
            } else {
                const passed = printPaymentVerification(payment);
                if (!passed) exitCode = 1;
            }
        }

        if (scanFlag) {
            await scanGatewayStatuses();
        }

        process.exitCode = exitCode;
    } finally {
        await mongoose.disconnect();
    }
};

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirectRun) {
    runCli().catch((err) => {
        console.error('❌ Verification script error:', err.message);
        process.exit(1);
    });
}
