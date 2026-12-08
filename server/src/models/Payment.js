import mongoose from 'mongoose';

const paymentSchema = new mongoose.Schema(
    {
        orderId: {
            type: String,
            required: true,
            unique: true,
            trim: true,
            index: true,
        },
        projectNumber: {
            type: String,
            trim: true,
            default: '',
            index: true,
        },
        customer: {
            firstName: { type: String, required: true, trim: true },
            lastName: { type: String, required: true, trim: true },
            email: { type: String, required: true, trim: true, lowercase: true },
            phone: { type: String, required: true, trim: true },
            address: { type: String, trim: true, default: '' },
        },
        amount: {
            type: Number,
            required: true,
            min: 0,
        },
        amountInCents: {
            type: Number,
            required: true,
            min: 0,
        },
        currency: {
            type: String,
            default: 'AUD',
            uppercase: true,
        },
        status: {
            type: String,
            enum: ['PENDING', 'PENDING_AUTHENTICATION', 'AUTHORIZED', 'CAPTURE_REQUESTED', 'CAPTURED', 'SUCCESS', 'FAILED', 'CANCELLED', 'UNKNOWN', 'REFUNDED'],
            default: 'PENDING',
            index: true,
        },
        paymentState: {
            type: String,
            enum: ['PENDING', 'PENDING_AUTHENTICATION', 'AUTHORIZED', 'CAPTURE_REQUESTED', 'CAPTURED', 'FAILED', 'CANCELLED', 'UNKNOWN', 'REFUNDED'],
            default: 'PENDING',
            index: true,
        },
        isCaptured: {
            type: Boolean,
            default: false,
            index: true,
        },
        isMock: {
            type: Boolean,
            default: false,
            index: true,
        },
        gatewayEnvironment: {
            type: String,
            enum: ['production', 'sandbox', 'simulation', ''],
            default: '',
        },
        gatewayStatusCode: {
            type: Number,
            default: null,
        },
        acquiredAmountInCents: {
            type: Number,
            default: null,
        },
        threeDSecureStatus: {
            type: String,
            default: '',
            trim: true,
        },
        threeDSecureFlow: {
            type: String,
            default: '',
            trim: true,
        },
        authorizationCode: {
            type: String,
            default: '',
            trim: true,
        },
        paymentProductId: {
            type: Number,
            default: null,
        },
        transactionId: {
            type: String,
            default: '',
            trim: true,
        },
        relatedTransactionIds: {
            type: [String],
            default: [],
            index: true,
        },
        operationHistory: {
            type: [
                {
                    _id: false,
                    operationId: { type: String, default: '', trim: true },
                    status: { type: String, default: '', trim: true },
                    statusCode: { type: Number, default: null },
                    statusCategory: { type: String, default: '', trim: true },
                    amountInCents: { type: Number, default: null },
                    source: { type: String, default: '', trim: true },
                    recordedAt: { type: Date, default: Date.now },
                },
            ],
            default: [],
        },
        hostedCheckoutId: {
            type: String,
            default: '',
            trim: true,
            index: true,
        },
        idempotencyKey: {
            type: String,
            trim: true,
            index: true,
            unique: true,
            sparse: true,
        },
        redirectUrl: {
            type: String,
            default: '',
        },
        gatewayStatus: {
            type: String,
            default: '',
            trim: true,
        },
        captureRequested: {
            type: Boolean,
            default: false,
        },
        capturedAt: {
            type: Date,
            default: null,
        },
        lastVerifiedAt: {
            type: Date,
            default: null,
        },
        lastSyncAttemptAt: {
            type: Date,
            default: null,
        },
        lastGatewayError: {
            type: String,
            default: '',
        },
        confirmationEmailSent: {
            type: Boolean,
            default: false,
        },
        confirmationEmailSentAt: {
            type: Date,
            default: null,
        },
        adminAlertSentAt: {
            type: Date,
            default: null,
        },
        longPendingAlertSentAt: {
            type: Date,
            default: null,
        },
        adminAlertCooldowns: {
            type: mongoose.Schema.Types.Mixed,
            default: {},
        },
        checkoutCreationInProgress: {
            type: Boolean,
            default: false,
        },
        checkoutCreationStartedAt: {
            type: Date,
            default: null,
        },
        requiresManualReview: {
            type: Boolean,
            default: false,
            index: true,
        },
        manualReviewReason: {
            type: String,
            default: '',
        },
        flaggedForReviewAt: {
            type: Date,
            default: null,
        },
        finalReconciliationCheckedAt: {
            type: Date,
            default: null,
        },
        processedWebhookIds: {
            type: [String],
            default: [],
        },
        packageDetails: {
            title: { type: String, default: '' },
            packageId: { type: String, default: '' },
            formType: { type: String, default: '' },
            description: { type: String, default: '' },
        },
        rawResponse: {
            type: mongoose.Schema.Types.Mixed,
            default: {},
        },
    },
    { timestamps: true }
);

const Payment = mongoose.model('Payment', paymentSchema);

export default Payment;
