import mongoose from 'mongoose';

const ReviewSchema = new mongoose.Schema({
    authorName: {
        type: String,
        required: [true, 'Author name is required'],
        trim: true,
    },
    roleOrLocation: {
        type: String,
        default: 'Verified Customer',
        trim: true,
    },
    rating: {
        type: Number,
        default: 5,
        min: 1,
        max: 5,
    },
    reviewText: {
        type: String,
        required: [true, 'Review text is required'],
        trim: true,
    },
    authorImage: {
        type: String,
        default: '',
    },
    reviewDate: {
        type: String,
        default: 'Recently',
        trim: true,
    },
    reviewLink: {
        type: String,
        default: '',
        trim: true,
    },
    platform: {
        type: String,
        enum: ['google', 'solarquotes', 'productreview', 'trustpilot', 'website', 'other'],
        default: 'google',
    },
    source: {
        type: String,
        enum: ['google', 'manual', 'synced'],
        default: 'manual',
    },
    googleReviewId: {
        type: String,
        default: '',
        index: true,
    },
    googlePlaceId: {
        type: String,
        default: '',
    },
    googleMapsUri: {
        type: String,
        default: '',
    },
    publishTime: {
        type: String,
        default: '',
    },
    isGoogleFeatured: {
        type: Boolean,
        default: false,
        index: true,
    },
    isFeatured: {
        type: Boolean,
        default: true,
    },
    isVerified: {
        type: Boolean,
        default: true,
    },
    displayOrder: {
        type: Number,
        default: 0,
    },
    lastSyncedAt: {
        type: Date,
        default: null,
        index: true,
    },
}, { timestamps: true });

export default mongoose.model('Review', ReviewSchema);
