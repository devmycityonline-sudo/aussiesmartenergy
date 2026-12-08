import mongoose from 'mongoose';

let connectInFlight = null;
let reconnectTimer = null;
let listenersAttached = false;
let autoRetryEnabled = false;
let onConnectedCallback = null;
let currentBackoffMs = 5000;
let databaseReadyOverride = null;

export const isDatabaseConnected = () => {
    if (typeof databaseReadyOverride === 'boolean') {
        return databaseReadyOverride;
    }
    return mongoose.connection.readyState === 1;
};

/**
 * Safely extract only the MongoDB database name without credentials or full connection string.
 */
export const extractMongoDbName = (mongoUri = '') => {
    const raw = String(mongoUri || '').trim();
    if (!raw) return '';
    try {
        const normalized = raw
            .replace(/^mongodb\+srv:\/\//i, 'https://')
            .replace(/^mongodb:\/\//i, 'http://');
        const parsed = new URL(normalized);
        return parsed.pathname.replace(/^\/+/, '').split('/')[0] || '';
    } catch {
        const match = raw.match(/^mongodb(?:\+srv)?:\/\/[^/]+\/([^/?]+)/i);
        return match ? match[1] : '';
    }
};

/**
 * Detect whether the server is running in local development (never triggers on Render).
 */
export const isLocalRuntimeEnvironment = () => {
    const isRender = Boolean(
        process.env.RENDER ||
        process.env.RENDER_SERVICE_ID ||
        process.env.RENDER_INSTANCE_ID
    );
    if (isRender) return false;
    const nodeEnv = String(process.env.NODE_ENV || '').trim().toLowerCase();
    const frontendUrl = String(process.env.FRONTEND_URL || '').trim().toLowerCase();
    return nodeEnv !== 'production' || frontendUrl.includes('localhost') || frontendUrl.includes('127.0.0.1');
};

/**
 * Enforce strict isolation in local development so local runs can never connect to
 * production `aussieDB` or activate production ANZ Worldline credentials/endpoint.
 */
export const assertLocalEnvironmentIsolation = () => {
    if (!isLocalRuntimeEnvironment()) {
        return { enforced: false, environment: 'production' };
    }

    const errors = [];
    const dbName = extractMongoDbName(process.env.MONGODB_URI);
    if (!dbName || dbName === 'aussieDB' || dbName !== 'aussieDB_test') {
        errors.push(
            `MongoDB database must be 'aussieDB_test' in local development (found '${dbName || 'unset'}'). Production 'aussieDB' is blocked.`
        );
    }

    const nodeEnv = String(process.env.NODE_ENV || '').trim().toLowerCase();
    const paymentMode = String(process.env.PAYMENT_MODE || '').trim().toLowerCase();
    const anzEnvs = [
        process.env.ANZ_ENVIRONMENT,
        process.env.ANZ_ENV,
        process.env.ANZ_WORLDLINE_ENVIRONMENT,
    ]
        .map((v) => String(v || '').trim().toLowerCase())
        .filter(Boolean);
    const anzEnv = anzEnvs[0] || '';
    const anzEndpoint = String(process.env.ANZ_API_ENDPOINT || process.env.ANZ_WORLDLINE_API_ENDPOINT || '')
        .trim()
        .replace(/^https?:\/\//i, '')
        .replace(/\/.*$/, '')
        .toLowerCase();

    if (
        nodeEnv === 'production' ||
        paymentMode === 'production' ||
        anzEnvs.some((e) => e === 'production' || e === 'prod')
    ) {
        errors.push(
            `Production mode flags cannot be active locally (NODE_ENV='${nodeEnv || 'unset'}', PAYMENT_MODE='${paymentMode || 'unset'}', ANZ_ENVIRONMENT='${anzEnv || 'unset'}').`
        );
    }

    if (anzEndpoint !== 'payment.preprod.anzworldline-solutions.com.au') {
        errors.push(
            `ANZ API endpoint must be the sandbox/preprod host 'payment.preprod.anzworldline-solutions.com.au' in local development (found '${anzEndpoint || 'unset'}').`
        );
    }

    if (!process.env.ANZ_MERCHANT_ID || !process.env.ANZ_API_KEY || !process.env.ANZ_API_SECRET) {
        errors.push('Active ANZ sandbox testing credentials must be set in local server/.env.');
    }

    if (errors.length > 0) {
        const message = `[Local Isolation Guard] Startup blocked to protect production:\n - ${errors.join('\n - ')}`;
        const err = new Error(message);
        err.code = 'LOCAL_ISOLATION_VIOLATION';
        throw err;
    }

    return {
        enforced: true,
        environment: 'local',
        databaseName: dbName,
        anzHost: anzEndpoint,
        paymentMode: paymentMode || anzEnv || 'sandbox',
    };
};

/**
 * Enforce baseline production security configuration (JWT_SECRET & production MONGODB_URI)
 * when NODE_ENV === 'production'.
 */
export const assertProductionSecurityConfig = () => {
    const nodeEnv = String(process.env.NODE_ENV || '').trim().toLowerCase();
    if (nodeEnv !== 'production') {
        return { enforced: false, environment: nodeEnv || 'development' };
    }

    const errors = [];
    const jwtSecret = String(process.env.JWT_SECRET || '').trim();
    if (!jwtSecret || jwtSecret.length < 32 || /^(secret|changeme|your_jwt_secret|default)$/i.test(jwtSecret)) {
        errors.push('JWT_SECRET must be set to a strong secret (>= 32 characters) in production.');
    }

    const mongoUri = String(process.env.MONGODB_URI || '').trim();
    const dbName = extractMongoDbName(mongoUri);
    if (!mongoUri || !dbName) {
        errors.push('MONGODB_URI must be explicitly configured with a database name in production.');
    } else if (dbName === 'aussieDB_test' || dbName.endsWith('_test')) {
        errors.push(`Production runtime cannot connect to test database '${dbName}'.`);
    }

    if (errors.length > 0) {
        const err = new Error(`[Production Security Guard] Startup blocked:\n - ${errors.join('\n - ')}`);
        err.code = 'PROD_SECURITY_CONFIG_INVALID';
        throw err;
    }

    return {
        enforced: true,
        environment: 'production',
        databaseName: dbName,
    };
};

/**
 * Detect transient MongoDB / Mongoose connection errors during an active request.
 */
export const isDatabaseConnectionError = (err) => {
    if (!err) return false;
    if (!isDatabaseConnected()) return true;
    const name = String(err.name || '');
    const msg = String(err.message || '');
    return (
        name === 'MongoNetworkError' ||
        name === 'MongoServerSelectionError' ||
        name === 'MongoNotConnectedError' ||
        name === 'MongooseServerSelectionError' ||
        name === 'MongoWaitQueueTimeoutError' ||
        /Topology is closed|Client must be connected|ECONNREFUSED|ECONNRESET|ETIMEDOUT|buffering timed out/i.test(msg)
    );
};

/**
 * Test-only hook for mocked offline integration tests.
 */
export const __setDatabaseReadyForTests = (ready) => {
    databaseReadyOverride = ready;
};

/**
 * Express middleware that blocks payment operations with HTTP 503 until MongoDB is ready.
 */
export const requireDatabaseReady = (req, res, next) => {
    if (!isDatabaseConnected()) {
        return res.status(503).json({
            success: false,
            retryable: true,
            message: 'Payment service is warming up (database connecting). Please retry shortly.',
        });
    }
    return next();
};

const clearReconnectTimer = () => {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
};

const scheduleReconnect = (baseDelayMs = 5000, maxDelayMs = 30000) => {
    if (!autoRetryEnabled || reconnectTimer || connectInFlight || mongoose.connection.readyState === 1) {
        return;
    }

    const delay = currentBackoffMs;
    currentBackoffMs = Math.min(maxDelayMs, currentBackoffMs * 2);

    console.warn(`Scheduling MongoDB reconnect in ${Math.round(delay / 1000)}s...`);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        attemptConnect({ baseDelayMs, maxDelayMs }).catch(() => { });
    }, delay);

    if (typeof reconnectTimer.unref === 'function') {
        reconnectTimer.unref();
    }
};

const attachConnectionListeners = (baseDelayMs, maxDelayMs) => {
    if (listenersAttached) return;
    listenersAttached = true;

    mongoose.connection.on('connected', () => {
        clearReconnectTimer();
        currentBackoffMs = baseDelayMs;
        if (typeof onConnectedCallback === 'function') {
            onConnectedCallback();
        }
    });

    mongoose.connection.on('reconnected', () => {
        clearReconnectTimer();
        currentBackoffMs = baseDelayMs;
        console.log('MongoDB reconnected successfully');
        if (typeof onConnectedCallback === 'function') {
            onConnectedCallback();
        }
    });

    mongoose.connection.on('disconnected', () => {
        console.warn('MongoDB disconnected');
        if (autoRetryEnabled) {
            scheduleReconnect(baseDelayMs, maxDelayMs);
        }
    });

    mongoose.connection.on('error', (err) => {
        console.error('MongoDB connection error:', err.message);
    });
};

const attemptConnect = async ({ baseDelayMs = 5000, maxDelayMs = 30000 } = {}) => {
    if (mongoose.connection.readyState === 1) {
        clearReconnectTimer();
        if (typeof onConnectedCallback === 'function') {
            onConnectedCallback();
        }
        return true;
    }

    if (connectInFlight) {
        return connectInFlight;
    }

    // Enforce local environment safety check before attempting DB connection
    assertLocalEnvironmentIsolation();

    // Read MongoDB connection details from the environment with a local fallback.
    const mongoUri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/aussieDB_test';
    const targetDbName = extractMongoDbName(mongoUri) || '(default)';

    connectInFlight = (async () => {
        try {
            // Log only the safe database name — never print passwords or full connection strings.
            console.log(`Connecting to MongoDB database: ${targetDbName}`);

            // Open the Mongoose connection without running any application queries.
            await mongoose.connect(mongoUri, {
                serverSelectionTimeoutMS: 10000,
            });

            clearReconnectTimer();
            currentBackoffMs = baseDelayMs;
            const connectedDbName = mongoose.connection?.name || targetDbName;
            console.log(`MongoDB connected successfully (database: ${connectedDbName})`);
            if (typeof onConnectedCallback === 'function') {
                onConnectedCallback();
            }
            return true;
        } catch (error) {
            // Keep the HTTP process alive so /health/live can still answer quickly.
            console.error('MongoDB connection failed:', error.message);
            if (autoRetryEnabled) {
                scheduleReconnect(baseDelayMs, maxDelayMs);
            }
            return false;
        } finally {
            connectInFlight = null;
        }
    })();

    return connectInFlight;
};

const connectDB = async (options = {}) => {
    const {
        autoRetry = false,
        retryDelayMs = 5000,
        maxRetryDelayMs = 30000,
        onConnected = null,
    } = options;

    if (autoRetry) {
        autoRetryEnabled = true;
    }
    if (typeof onConnected === 'function') {
        onConnectedCallback = onConnected;
    }
    currentBackoffMs = retryDelayMs;
    attachConnectionListeners(retryDelayMs, maxRetryDelayMs);

    return attemptConnect({
        baseDelayMs: retryDelayMs,
        maxDelayMs: maxRetryDelayMs,
    });
};

export default connectDB;
