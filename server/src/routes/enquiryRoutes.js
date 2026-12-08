import express from 'express';
import { createEnquiry, getAllEnquiries, getEnquiryById, deleteEnquiry } from '../controllers/enquiryController.js';
import { validateEnquiry } from '../validation/enquiryValidation.js';
import { protectAdmin } from '../middleware/auth.js';
import { publicEnquiryLimiter } from '../middleware/security.js';

const router = express.Router();

router.post('/', publicEnquiryLimiter, validateEnquiry, createEnquiry);
router.get('/', protectAdmin, getAllEnquiries);
router.get('/:id', protectAdmin, getEnquiryById);
router.delete('/:id', protectAdmin, deleteEnquiry);

export default router;
