const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Escape user-supplied search terms before constructing MongoDB $regex queries.
 */
export const escapeRegex = (value = '') =>
    String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Recursively strip MongoDB operators ($-prefixed keys), dot-notation path keys,
 * and prototype-pollution keys from parsed request payloads.
 */
export const sanitizeObjectInPlace = (target, depth = 0) => {
    if (!target || typeof target !== 'object' || Buffer.isBuffer(target) || depth > 10) {
        return target;
    }

    if (Array.isArray(target)) {
        for (const item of target) {
            sanitizeObjectInPlace(item, depth + 1);
        }
        return target;
    }

    for (const key of Object.keys(target)) {
        if (PROTOTYPE_POLLUTION_KEYS.has(key) || key.startsWith('$') || key.includes('.')) {
            delete target[key];
            continue;
        }
        sanitizeObjectInPlace(target[key], depth + 1);
    }

    return target;
};

/**
 * Express middleware that neutralizes NoSQL operator & prototype-pollution payloads
 * across req.body, req.query, and req.params while leaving raw Buffer bodies untouched.
 */
export const sanitizeNoSqlInput = (req, _res, next) => {
    if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
        sanitizeObjectInPlace(req.body);
    }
    if (req.query && typeof req.query === 'object') {
        sanitizeObjectInPlace(req.query);
    }
    if (req.params && typeof req.params === 'object') {
        sanitizeObjectInPlace(req.params);
    }
    next();
};

/**
 * Lightweight in-memory sliding-window rate limiter for Express routes.
 */
export const createRateLimiter = ({
    windowMs,
    maxRequests,
    message,
    disableEnvFlag = 'DISABLE_PAYMENT_RATE_LIMIT',
}) => {
    const hits = new Map();

    return (req, res, next) => {
        if (disableEnvFlag && process.env[disableEnvFlag] === 'true') {
            return next();
        }

        const key = req.ip || req.socket?.remoteAddress || 'unknown';
        const now = Date.now();
        const cutoff = now - windowMs;

        const timestamps = (hits.get(key) || []).filter((ts) => ts > cutoff);
        if (timestamps.length >= maxRequests) {
            const oldestMs = timestamps[0] || now;
            const retryAfterSec = Math.max(1, Math.ceil((oldestMs + windowMs - now) / 1000));
            res.setHeader('Retry-After', String(retryAfterSec));
            return res.status(429).json({
                success: false,
                message,
            });
        }

        timestamps.push(now);
        hits.set(key, timestamps);

        if (hits.size > 5000) {
            for (const [k, list] of hits.entries()) {
                if (!list.some((ts) => ts > cutoff)) {
                    hits.delete(k);
                }
            }
        }

        return next();
    };
};

export const adminLoginLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000, // 15 minutes
    maxRequests: 10,
    message: 'Too many admin login attempts from this IP. Please try again in 15 minutes.',
    disableEnvFlag: 'DISABLE_ADMIN_RATE_LIMIT',
});

export const publicEnquiryLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000, // 15 minutes
    maxRequests: 15,
    message: 'Too many enquiry submissions from this IP. Please wait a few minutes and try again.',
    disableEnvFlag: 'DISABLE_PAYMENT_RATE_LIMIT',
});

export default {
    escapeRegex,
    sanitizeObjectInPlace,
    sanitizeNoSqlInput,
    createRateLimiter,
    adminLoginLimiter,
    publicEnquiryLimiter,
};
