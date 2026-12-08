import mongoose from 'mongoose';

const enquirySchema = new mongoose.Schema(
    {
        firstName: { type: String, required: true, trim: true },
        lastName: { type: String, required: true, trim: true },
        email: { type: String, required: true, trim: true, lowercase: true },
        phone: { type: String, required: true, trim: true },
        address: { type: String, trim: true, default: '' },
        message: { type: String, trim: true, default: '' },
        consent: { type: Boolean, default: false },
        formType: {
            type: String,
            trim: true,
            lowercase: true,
            maxlength: 100,
            match: [/^[a-z0-9][a-z0-9_-]{0,99}$/, 'Invalid form type'],
            default: 'contact',
        },
        source: { type: String, default: 'website' },
        ownerNotificationSent: { type: Boolean, default: false },
        ownerNotificationSentAt: { type: Date, default: null },
        ownerNotificationMessageId: { type: String, trim: true, default: '' },
    },
    { timestamps: true }
);

const Enquiry = mongoose.model('Enquiry', enquirySchema);

export default Enquiry;
