import Payment from '../models/Payment.js';
import { isDatabaseConnected } from '../config/db.js';
import { syncPaymentWithGateway } from './paymentSyncService.js';
import { notifyAdminPaymentAlert } from './paymentNotificationService.js';

export const MIN_NO_SESSION_FAIL_AGE_MS = 2 * 60 * 1000; // Wait at least 2 minutes before marking missing-session records FAILED

const BATCH_SIZE = 10;
const DEFAULT_BATCH_DELAY_MS = 500;
const MIN_AGE_MS = 2 * 60 * 1000; // Wait 2 minutes before background polling newly created checkouts
const MAX_AGE_MS = 72 * 60 * 60 * 1000; // Primary reconciliation window (up to 72 hours); >72h gets final check & manual review flag
const INSTANCE_COOLDOWN_MS = 60 * 1000; // Multi-instance lock cooldown (60s)
const LONG_PENDING_ALERT_MS = 15 * 60 * 1000; // Alert admin if still unresolved after 15 minutes
const DEFAULT_RECONCILE_INTERVAL_MS = 3 * 60 * 1000; // Every 3 minutes

let isReconciling = false;
let intervalHandle = null;
let initialTimerHandle = null;

const sleep = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

/**
 * Reconcile stuck PENDING payments against ANZ Worldline.
 * - Scheduled runs check PENDING payments aged 2m..72h with a 60s multi-instance lock cooldown.
 * - Also marks orphan PENDING payments >72h with no hostedCheckoutId/transactionId as FAILED.
 * - forceAll=true (Admin "Sync all pending") checks all PENDING payments immediately.
 */
export const reconcilePendingPayments = async ({
    forceAll = false,
    batchDelayMs = DEFAULT_BATCH_DELAY_MS,
} = {}) => {
    if (!isDatabaseConnected()) {
        return {
            skipped: true,
            checked: 0,
            updated: 0,
            errors: 0,
            message: 'Skipped reconciliation: database connection is not ready.',
        };
    }

    if (isReconciling) {
        return {
            skipped: true,
            checked: 0,
            updated: 0,
            errors: 0,
            message: 'Reconciliation run already in progress.',
        };
    }

    isReconciling = true;
    const startedAt = new Date();
    let checked = 0;
    let updated = 0;
    let unchanged = 0;
    let expiredMarkedFailed = 0;
    let over72hChecked = 0;
    let flaggedForManualReview = 0;
    let errors = 0;
    const details = [];

    try {
        const now = Date.now();
        const minCreatedAtCutoff = new Date(now - MIN_AGE_MS);
        const noSessionFailCutoff = new Date(now - MIN_NO_SESSION_FAIL_AGE_MS);
        const maxAgeCutoff = new Date(now - MAX_AGE_MS);
        const cooldownCutoff = new Date(now - INSTANCE_COOLDOWN_MS);
        const longPendingCutoff = new Date(now - LONG_PENDING_ALERT_MS);

        // 1. Clean up true no-session orphan PENDING records older than 72 hours with NO gateway identifiers at all
        const orphanRes = await Payment.updateMany(
            {
                status: 'PENDING',
                createdAt: { $lt: maxAgeCutoff },
                checkoutCreationInProgress: { $ne: true },
                $and: [
                    { $or: [{ hostedCheckoutId: '' }, { hostedCheckoutId: { $exists: false } }] },
                    { $or: [{ transactionId: '' }, { transactionId: { $exists: false } }] },
                ],
            },
            {
                $set: {
                    status: 'FAILED',
                    paymentState: 'FAILED',
                    isCaptured: false,
                    gatewayStatus: 'EXPIRED_NO_SESSION',
                    lastGatewayError: 'Marked FAILED after 72h with no ANZ Hosted Checkout or Transaction ID.',
                    lastVerifiedAt: startedAt,
                },
            }
        );
        expiredMarkedFailed = orphanRes?.modifiedCount || 0;
        updated += expiredMarkedFailed;

        // 2. Find unresolved payments (PENDING / PENDING_AUTHENTICATION / AUTHORIZED / CAPTURE_REQUESTED / UNKNOWN)
        //    covering both the 2m..72h window AND >72h payments that have not yet received a final check.
        const unresolvedStatusOr = [
            { status: 'PENDING' },
            { status: 'PENDING_AUTHENTICATION' },
            { status: 'AUTHORIZED' },
            { status: 'CAPTURE_REQUESTED' },
            { status: 'UNKNOWN' },
        ];
        const query = forceAll
            ? {
                $or: unresolvedStatusOr,
                isMock: { $ne: true },
            }
            : {
                isMock: { $ne: true },
                $and: [
                    { $or: unresolvedStatusOr },
                    { $or: [{ hostedCheckoutId: { $nin: ['', null] } }, { transactionId: { $nin: ['', null] } }] },
                    {
                        $or: [
                            { createdAt: { $lte: minCreatedAtCutoff, $gte: maxAgeCutoff } },
                            {
                                createdAt: { $lt: maxAgeCutoff },
                                $or: [{ finalReconciliationCheckedAt: null }, { finalReconciliationCheckedAt: { $exists: false } }],
                            },
                        ],
                    },
                    { $or: [{ lastVerifiedAt: null }, { lastVerifiedAt: { $lte: cooldownCutoff } }] },
                    { $or: [{ lastSyncAttemptAt: null }, { lastSyncAttemptAt: { $lte: cooldownCutoff } }] },
                ],
            };

        const candidates = await Payment.find(query).sort({ createdAt: 1 }).limit(200);

        for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
            const batch = candidates.slice(i, i + BATCH_SIZE);

            for (const candidate of batch) {
                const isOver72Hours = candidate.createdAt && new Date(candidate.createdAt) < maxAgeCutoff;

                // If admin forced sync on a no-session record, NEVER mark FAILED if checkout creation is active or <2 minutes old
                if (!candidate.hostedCheckoutId && !candidate.transactionId) {
                    if (forceAll && candidate.status === 'PENDING') {
                        const createdMs = candidate.createdAt ? new Date(candidate.createdAt).getTime() : now;
                        if (candidate.checkoutCreationInProgress || now - createdMs < MIN_NO_SESSION_FAIL_AGE_MS) {
                            continue;
                        }
                        const guarded = await Payment.findOneAndUpdate(
                            {
                                _id: candidate._id,
                                status: 'PENDING',
                                hostedCheckoutId: '',
                                transactionId: '',
                                checkoutCreationInProgress: { $ne: true },
                                createdAt: { $lte: noSessionFailCutoff },
                            },
                            {
                                $set: {
                                    status: 'FAILED',
                                    paymentState: 'FAILED',
                                    isCaptured: false,
                                    gatewayStatus: 'NO_CHECKOUT_SESSION',
                                    lastGatewayError: 'Marked FAILED: No ANZ Hosted Checkout ID or Transaction ID found after 2m grace window.',
                                    lastVerifiedAt: new Date(),
                                },
                            },
                            { new: true }
                        );
                        if (guarded) {
                            checked++;
                            updated++;
                            details.push({ orderId: guarded.orderId, status: guarded.status, changed: true });
                        }
                    }
                    continue;
                }

                // Multi-instance atomic claim when running scheduled reconciliation
                let lockedPayment = candidate;
                if (!forceAll) {
                    lockedPayment = await Payment.findOneAndUpdate(
                        {
                            _id: candidate._id,
                            $and: [
                                { $or: unresolvedStatusOr },
                                { $or: [{ lastSyncAttemptAt: null }, { lastSyncAttemptAt: { $lte: cooldownCutoff } }] },
                            ],
                        },
                        { $set: { lastSyncAttemptAt: new Date() } },
                        { new: true }
                    );
                    if (!lockedPayment) {
                        continue; // Already claimed by another instance within 60s
                    }
                } else {
                    await Payment.findOneAndUpdate(
                        { _id: candidate._id },
                        { $set: { lastSyncAttemptAt: new Date() } }
                    ).catch(() => { });
                }

                checked++;
                if (isOver72Hours) over72hChecked++;
                try {
                    const syncResult = await syncPaymentWithGateway(lockedPayment, {}, {
                        skipAutoCapture:
                            !forceAll &&
                            (isOver72Hours ||
                                lockedPayment.status === 'UNKNOWN' ||
                                lockedPayment.paymentState === 'UNKNOWN'),
                    });
                    const syncedDoc = syncResult.payment || lockedPayment;
                    const stillUnresolved = ['PENDING', 'PENDING_AUTHENTICATION', 'AUTHORIZED', 'CAPTURE_REQUESTED', 'UNKNOWN'].includes(
                        syncedDoc.status
                    );

                    if (isOver72Hours) {
                        syncedDoc.finalReconciliationCheckedAt = new Date();
                        if (stillUnresolved) {
                            // Never mark a real >72h payment FAILED merely because of age — flag for manual review
                            syncedDoc.requiresManualReview = true;
                            syncedDoc.flaggedForReviewAt = syncedDoc.flaggedForReviewAt || new Date();
                            syncedDoc.manualReviewReason = `Payment remains unresolved (${syncedDoc.paymentState || syncedDoc.status}) after final >72h gateway check; manual verification in ANZ portal required.`;
                            await syncedDoc.save();
                            flaggedForManualReview++;
                            await notifyAdminPaymentAlert(syncedDoc, 'MANUAL_REVIEW_72H').catch(() => { });
                        } else {
                            await syncedDoc.save().catch(() => { });
                        }
                    }

                    if (syncResult.changed) {
                        updated++;
                    } else {
                        unchanged++;
                        // Throttled admin alert for long-unresolved (>15m) real payments within the 72h window
                        if (
                            !isOver72Hours &&
                            stillUnresolved &&
                            !syncedDoc.isMock &&
                            syncedDoc.createdAt &&
                            new Date(syncedDoc.createdAt) <= longPendingCutoff
                        ) {
                            await notifyAdminPaymentAlert(syncedDoc, 'LONG_PENDING_15M').catch(() => { });
                        }
                    }
                    details.push({
                        orderId: syncedDoc.orderId || candidate.orderId,
                        status: syncedDoc.status || candidate.status,
                        gatewayStatus: syncedDoc.gatewayStatus || '',
                        changed: syncResult.changed,
                        requiresManualReview: Boolean(syncedDoc.requiresManualReview),
                    });
                } catch (err) {
                    errors++;
                    if (isOver72Hours) {
                        lockedPayment.finalReconciliationCheckedAt = new Date();
                        lockedPayment.requiresManualReview = true;
                        lockedPayment.flaggedForReviewAt = lockedPayment.flaggedForReviewAt || new Date();
                        lockedPayment.manualReviewReason = `Final >72h gateway check encountered error (${err.message}); manual review required.`;
                        await lockedPayment.save().catch(() => { });
                        flaggedForManualReview++;
                        await notifyAdminPaymentAlert(lockedPayment, 'MANUAL_REVIEW_72H').catch(() => { });
                    }
                    details.push({
                        orderId: candidate.orderId,
                        status: candidate.status,
                        error: err.message,
                    });
                }
            }

            if (i + BATCH_SIZE < candidates.length) {
                await sleep(batchDelayMs);
            }
        }

        console.log(
            `🔄 [PaymentReconciliation] Run complete: checked=${checked}, updated=${updated}, unchanged=${unchanged}, expiredOrphans=${expiredMarkedFailed}, over72hChecked=${over72hChecked}, flaggedForManualReview=${flaggedForManualReview}, errors=${errors}`
        );

        return {
            skipped: false,
            checked,
            updated,
            unchanged,
            expiredMarkedFailed,
            over72hChecked,
            flaggedForManualReview,
            errors,
            details,
        };
    } catch (err) {
        console.error('❌ [PaymentReconciliation] Fatal job error:', err.message);
        return {
            skipped: false,
            checked,
            updated,
            unchanged,
            expiredMarkedFailed,
            over72hChecked,
            flaggedForManualReview,
            errors: errors + 1,
            error: err.message,
            details,
        };
    } finally {
        isReconciling = false;
    }
};

/**
 * Start periodic payment reconciliation every 3 minutes.
 */
export const startPaymentReconciliationJob = (intervalMs = DEFAULT_RECONCILE_INTERVAL_MS) => {
    if (intervalHandle) return intervalHandle;

    // Initial pass 30 seconds after DB connect
    initialTimerHandle = setTimeout(() => {
        initialTimerHandle = null;
        reconcilePendingPayments().catch(() => { });
    }, 30 * 1000);

    intervalHandle = setInterval(() => {
        reconcilePendingPayments().catch(() => { });
    }, intervalMs);

    console.log(`⏱️ [PaymentReconciliation] Scheduled job active (every ${Math.round(intervalMs / 1000)}s).`);
    return intervalHandle;
};

export const stopPaymentReconciliationJob = () => {
    if (initialTimerHandle) {
        clearTimeout(initialTimerHandle);
        initialTimerHandle = null;
    }
    if (intervalHandle) {
        clearInterval(intervalHandle);
        intervalHandle = null;
    }
};

export default {
    reconcilePendingPayments,
    startPaymentReconciliationJob,
    stopPaymentReconciliationJob,
};
