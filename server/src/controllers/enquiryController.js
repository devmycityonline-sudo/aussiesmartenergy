import Enquiry from '../models/Enquiry.js';
import { successResponse, errorResponse } from '../utils/apiResponse.js';
import { escapeRegex } from '../middleware/security.js';
import { notifyOwnerNewEnquiry } from '../services/enquiryNotificationService.js';

export const createEnquiry = async (req, res, next) => {
    try {
        const {
            firstName,
            lastName,
            email,
            phone,
            address = '',
            message = '',
            consent = false,
            formType = 'contact',
        } = req.body;

        const enquiry = await Enquiry.create({
            firstName: String(firstName || '').trim(),
            lastName: String(lastName || '').trim(),
            email: String(email || '').trim().toLowerCase(),
            phone: String(phone || '').trim(),
            address: String(address || '').trim(),
            message: String(message || '').trim(),
            consent: Boolean(consent),
            formType,
            source: 'website',
        });

        try {
            await notifyOwnerNewEnquiry(enquiry);
        } catch (emailErr) {
            console.error(
                `❌ [EnquiryNotification] Unexpected dispatch error for enquiry ${enquiry?._id || 'n/a'}:`,
                emailErr?.message || 'Unknown error'
            );
        }

        return successResponse(res, enquiry, 'Enquiry submitted successfully', 201);
    } catch (error) {
        next(error);
    }
};

export const getAllEnquiries = async (req, res, next) => {
    try {
        const page = Number(req.query.page) || 1;
        const limit = Number(req.query.limit) || 10;
        const search = req.query.search || '';
        const formType = req.query.formType || '';
        const category = req.query.category || '';
        const sortBy = req.query.sortBy || 'createdAt';
        const sortOrder = req.query.sortOrder === 'asc' ? 1 : -1;

        const query = {};
        if (search) {
            const safeSearch = escapeRegex(search);
            query.$or = [
                { firstName: { $regex: safeSearch, $options: 'i' } },
                { lastName: { $regex: safeSearch, $options: 'i' } },
                { email: { $regex: safeSearch, $options: 'i' } },
                { message: { $regex: safeSearch, $options: 'i' } },
            ];
        }

        if (formType) {
            query.formType = formType;
        } else if (category === 'residential') {
            query.formType = { $regex: '^residential', $options: 'i' };
        } else if (category === 'commercial') {
            query.formType = { $regex: '^commercial', $options: 'i' };
        }

        const total = await Enquiry.countDocuments(query);
        const enquiries = await Enquiry.find(query)
            .sort({ [sortBy]: sortOrder })
            .skip((page - 1) * limit)
            .limit(limit);

        return successResponse(res, {
            enquiries,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit),
            },
        }, 'Enquiries retrieved successfully');
    } catch (error) {
        next(error);
    }
};

export const getEnquiryById = async (req, res, next) => {
    try {
        const enquiry = await Enquiry.findById(req.params.id);
        if (!enquiry) return errorResponse(res, 'Enquiry not found', 404);
        return successResponse(res, enquiry, 'Enquiry retrieved successfully');
    } catch (error) {
        next(error);
    }
};

export const deleteEnquiry = async (req, res, next) => {
    try {
        const enquiry = await Enquiry.findByIdAndDelete(req.params.id);
        if (!enquiry) return errorResponse(res, 'Enquiry not found', 404);
        return successResponse(res, null, 'Enquiry deleted successfully');
    } catch (error) {
        next(error);
    }
};
