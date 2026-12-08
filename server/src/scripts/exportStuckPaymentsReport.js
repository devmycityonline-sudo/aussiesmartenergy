/**
 * Read-only ANZ Worldline support report exporter for stuck/errored payments.
 *
 * Usage:
 *   node server/src/scripts/exportStuckPaymentsReport.js [--days 30]
 */
import dotenv from 'dotenv';
import fs from 'fs';
import mongoose from 'mongoose';
import path from 'path';
import { fileURLToPath } from 'url';
import '../config/env.js';
import Payment from '../models/Payment.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;

export const parseDaysArg = (argv = process.argv.slice(2)) => {
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--days' && argv[i + 1]) {
            const parsed = Number(argv[i + 1]);
            if (Number.isFinite(parsed) && parsed > 0) return parsed;
        }
        if (argv[i].startsWith('--days=')) {
            const parsed = Number(argv[i].split('=')[1]);
            if (Number.isFinite(parsed) && parsed > 0) return parsed;
        }
    }
    return 30;
};

export const formatSydneyTime = (dateInput) => {
    if (!dateInput) return '';
    const d = new Date(dateInput);
    if (isNaN(d.getTime())) return '';
    return new Intl.DateTimeFormat('en-AU', {
        timeZone: 'Australia/Sydney',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
        timeZoneName: 'short',
    }).format(d);
};

const csvEscape = (value) => {
    const str = value === null || value === undefined ? '' : String(value);
    if (/[",\n\r]/.test(str)) {
        return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
};

export const isStuckOrErroredPayment = (payment, nowMs = Date.now()) => {
    if (!payment || !payment.createdAt) return { matched: false, reasons: [] };

    const createdMs = new Date(payment.createdAt).getTime();
    const resolvedMs = new Date(payment.capturedAt || payment.updatedAt || payment.createdAt).getTime();
    const reasons = [];

    if (payment.status === 'PENDING' && nowMs - createdMs > FIFTEEN_MINUTES_MS) {
        reasons.push('still_pending_gt_15m');
    }
    if (payment.status !== 'PENDING' && resolvedMs - createdMs > FIFTEEN_MINUTES_MS) {
        reasons.push('pending_gt_15m_before_change');
    }
    if (payment.lastGatewayError && String(payment.lastGatewayError).trim() !== '') {
        reasons.push('has_gateway_error');
    }

    return { matched: reasons.length > 0, reasons };
};

export const buildCsvRows = (payments) => {
    const header = [
        'orderId',
        'hostedCheckoutId',
        'transactionId',
        'amount',
        'currency',
        'status',
        'gatewayStatus',
        'createdAt_UTC',
        'createdAt_Australia_Sydney',
        'updatedAt',
    ].join(',');

    const lines = payments.map((p) =>
        [
            p.orderId || '',
            p.hostedCheckoutId || '',
            p.transactionId || '',
            p.amount ?? '',
            p.currency || 'AUD',
            p.status || '',
            p.gatewayStatus || '',
            p.createdAt ? new Date(p.createdAt).toISOString() : '',
            formatSydneyTime(p.createdAt),
            p.updatedAt ? new Date(p.updatedAt).toISOString() : '',
        ]
            .map(csvEscape)
            .join(',')
    );

    return [header, ...lines].join('\n');
};

export const ANZ_SUPPORT_MESSAGE =
    'Several customers on iOS Chrome (opened from WhatsApp) get stuck on a blank page at methodurl.psp-solutions.com during 3DS2. Funds are sometimes debited. Please review the attached hostedCheckoutIds and timestamps.';

const runCli = async () => {
    const days = parseDaysArg();
    const nowMs = Date.now();
    const sinceDate = new Date(nowMs - days * 24 * 60 * 60 * 1000);

    const mongoUri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/aussiesmartenergy';
    const maskedUri = mongoUri.replace(/:([^:@]+)@/, ':****@');
    console.log(`Connecting (read-only) to MongoDB: ${maskedUri}`);

    await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 15000 });

    try {
        // Read-only projection excluding customer PII
        const recentPayments = await Payment.find(
            { createdAt: { $gte: sinceDate } },
            {
                orderId: 1,
                hostedCheckoutId: 1,
                transactionId: 1,
                amount: 1,
                currency: 1,
                status: 1,
                gatewayStatus: 1,
                lastGatewayError: 1,
                capturedAt: 1,
                createdAt: 1,
                updatedAt: 1,
            }
        )
            .sort({ createdAt: -1 })
            .lean();

        const matched = [];
        const reasonCounts = {
            still_pending_gt_15m: 0,
            pending_gt_15m_before_change: 0,
            has_gateway_error: 0,
        };

        for (const p of recentPayments) {
            const check = isStuckOrErroredPayment(p, nowMs);
            if (check.matched) {
                matched.push(p);
                for (const r of check.reasons) {
                    reasonCounts[r] = (reasonCounts[r] || 0) + 1;
                }
            }
        }

        const reportsDir = path.resolve(__dirname, '../../reports');
        fs.mkdirSync(reportsDir, { recursive: true });
        const dateStamp = new Date().toISOString().slice(0, 10);
        const outPath = path.join(reportsDir, `stuck-payments-${dateStamp}.csv`);

        const csvContent = buildCsvRows(matched);
        fs.writeFileSync(outPath, csvContent, 'utf8');

        console.log(`\n=== Stuck / Errored Payments Report (Last ${days} Days) ===`);
        console.log(`Scanned payments: ${recentPayments.length}`);
        console.log(`Matched rows:     ${matched.length}`);
        console.log(`  - Currently PENDING > 15m:         ${reasonCounts.still_pending_gt_15m}`);
        console.log(`  - Were PENDING > 15m before change:${reasonCounts.pending_gt_15m_before_change}`);
        console.log(`  - Has lastGatewayError set:        ${reasonCounts.has_gateway_error}`);
        console.log(`CSV written to:   ${outPath}\n`);

        console.log('=== Ready-to-Send ANZ Worldline Support Message ===');
        console.log(ANZ_SUPPORT_MESSAGE);
        console.log('');
    } finally {
        await mongoose.disconnect();
    }
};

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirectRun) {
    runCli().catch((err) => {
        console.error('❌ Report export failed:', err.message);
        process.exit(1);
    });
}
