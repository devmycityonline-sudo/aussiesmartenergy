import { body, validationResult } from 'express-validator';

export const validateEnquiry = [
    body('firstName').isString().withMessage('First name must be text').trim().notEmpty().withMessage('First name is required'),
    body('lastName').isString().withMessage('Last name must be text').trim().notEmpty().withMessage('Last name is required'),
    body('email').isString().withMessage('Email must be text').trim().isEmail().withMessage('Please provide a valid email'),
    body('phone')
        .isString().withMessage('Phone must be text')
        .trim()
        .notEmpty().withMessage('Phone is required')
        .custom((val) => {
            let clean = val.replace(/[^\d+]/g, '');
            if (clean.startsWith('+61')) clean = '0' + clean.slice(3);
            else if (clean.startsWith('61') && clean.length > 10) clean = '0' + clean.slice(2);
            const digits = clean.replace(/\D/g, '');
            if (digits.length !== 10) {
                throw new Error('Phone number must be a 10-digit Australian phone number');
            }
            if (!/^(0[23478]\d{8}|1[38]00\d{6}|0\d{9})$/.test(digits)) {
                throw new Error('Please enter a valid 10-digit Australian phone number');
            }
            return true;
        }),
    body('address').optional({ values: 'falsy' }).isString().withMessage('Address must be text').trim(),
    body('message').optional({ values: 'falsy' }).isString().withMessage('Message must be text').trim(),
    body('consent').optional().isBoolean().withMessage('Consent must be true or false'),
    body('formType')
        .optional({ values: 'falsy' })
        .isString().withMessage('Invalid form type')
        .trim()
        .toLowerCase()
        .matches(/^[a-z0-9][a-z0-9_-]{0,99}$/)
        .withMessage('Invalid form type'),
    (req, res, next) => {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ success: false, message: 'Validation failed', errors: errors.array() });
        }
        next();
    },
];
