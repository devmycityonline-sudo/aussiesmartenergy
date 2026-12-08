import express from 'express';
import {
    createPayment,
    getPaymentStatus,
    handleWebhook,
    getAdminPayments,
    syncPaymentStatus,
    syncAllPendingPayments,
} from '../controllers/paymentController.js';
import { protectAdmin } from '../middleware/auth.js';
import { requireDatabaseReady } from '../config/db.js';
import { createRateLimiter } from '../middleware/security.js';

const router = express.Router();

const createPaymentLimiter = createRateLimiter({
    windowMs: 10 * 60 * 1000, // 10 minutes
    maxRequests: 20,
    message: 'Too many payment requests from this IP. Please wait a few minutes and try again.',
});

const statusCheckLimiter = createRateLimiter({
    windowMs: 5 * 60 * 1000, // 5 minutes
    maxRequests: 60,
    message: 'Too many payment status requests. Please wait briefly and try again.',
});

// Guard all payment endpoints until MongoDB is ready
router.use(requireDatabaseReady);

// Public Payment Routes
router.post('/create', createPaymentLimiter, createPayment);
router.get('/:paymentId/status', statusCheckLimiter, getPaymentStatus);
router.post('/webhook', handleWebhook);

// Protected Admin Payment Management Routes
router.get('/admin/all', protectAdmin, getAdminPayments);
router.post('/admin/sync-pending', protectAdmin, syncAllPendingPayments);
router.post('/:paymentId/sync', protectAdmin, syncPaymentStatus);

export default router;
