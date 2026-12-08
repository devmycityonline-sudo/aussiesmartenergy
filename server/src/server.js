import './config/env.js';
import express from 'express';
import dotenv from 'dotenv';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import connectDB, {
    requireDatabaseReady,
    assertLocalEnvironmentIsolation,
    assertProductionSecurityConfig,
} from './config/db.js';
import { sanitizeNoSqlInput } from './middleware/security.js';
import enquiryRoutes from './routes/enquiryRoutes.js';
import projectRoutes from './routes/projectRoutes.js';
import reviewRoutes from './routes/reviewRoutes.js';
import adminRoutes from './routes/adminRoutes.js';
import bannerRoutes from './routes/bannerRoutes.js';
import headlineRoutes from './routes/headlineRoutes.js';
import googleReviewRoutes from './routes/googleReviewRoutes.js';
import healthRoutes from './routes/healthRoutes.js';
import paymentRoutes from './routes/paymentRoutes.js';
import seoRoutes from './routes/seoRoutes.js';
import { getDynamicSitemap, getDynamicRobots } from './controllers/seoController.js';
import { resolveSeoForPath, injectSeoIntoHtml } from './utils/seoPrerender.js';
import errorHandler, { notFound } from './middleware/errorHandler.js';
import { startGoogleReviewsBackgroundSync } from './services/googleReviewSyncService.js';
import { startPaymentReconciliationJob } from './services/paymentReconciliationService.js';
import fs from 'fs';
import path from 'path';
import { getUploadsDir } from './config/cloudinary.js';

// Load .env from both server folder and root directory
dotenv.config({ path: path.join(process.cwd(), 'server', '.env') });
dotenv.config({ path: path.join(process.cwd(), '.env') });
dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

// Respect X-Forwarded-For behind Render/reverse proxies for accurate rate limiting
app.set('trust proxy', 1);

const configuredFrontendOrigins = String(process.env.FRONTEND_URL || '')
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);

const allowedOrigins = [
    ...(process.env.NODE_ENV !== 'production'
        ? [
            'http://localhost:5173',
            'http://localhost:5174',
            'http://localhost:5175',
            'http://192.168.1.11:5176',
        ]
        : []),
    'https://aussiesmartenergy.vercel.app',
    'https://aussiesmartenergy.onrender.com',
    'https://www.aussiesmartenergy.com.au',
    'https://aussiesmartenergy.com.au',
    ...configuredFrontendOrigins,
].filter(Boolean);

const corsOptions = {
    origin: (origin, callback) => {
        // Allow requests with no Origin or 'null' origin (mobile WebViews, 3DS redirects, server-to-server webhooks, curl)
        if (!origin || origin === 'null') return callback(null, true);
        if (allowedOrigins.includes(origin)) return callback(null, true);
        if (
            process.env.NODE_ENV !== 'production' &&
            /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)
        ) {
            return callback(null, true);
        }
        if (/^https:\/\/[a-z0-9-]+--?aussiesmartenergy[a-z0-9-]*\.vercel\.app$/i.test(origin)) {
            return callback(null, true);
        }
        return callback(null, false);
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
        'Content-Type',
        'Authorization',
        'Accept',
        'X-Requested-With',
        'Idempotency-Key',
        'X-Idempotency-Key',
    ],
    credentials: true,
    optionsSuccessStatus: 204,
};

app.use(cors(corsOptions));
app.options('*', cors(corsOptions));
app.use(helmet({
    contentSecurityPolicy: false,
}));
app.use(morgan('dev'));
// Preserve exact raw bytes for ANZ Worldline webhook HMAC-SHA256 verification before JSON parsing
app.use(
    '/api/payments/webhook',
    express.raw({ type: '*/*', limit: '100kb' }),
    (req, _res, next) => {
        if (Buffer.isBuffer(req.body)) {
            req.rawBody = req.body;
        }
        next();
    }
);
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: true, limit: '100kb', parameterLimit: 100 }));
app.use(sanitizeNoSqlInput);

// Dynamic Technical SEO Routes (served before static files so search engines receive live XML/TXT)
app.get('/sitemap.xml', getDynamicSitemap);
app.get('/robots.txt', getDynamicRobots);

// Google Search Console HTML File Verification Handler (prevents SPA rewrite to index.html)
app.get('/google:hash.html', (req, res) => {
    const filename = `google${req.params.hash}.html`;
    const distPath = path.join(clientDistDir, filename);
    const publicPath = process.cwd().endsWith('server')
        ? path.join(process.cwd(), '..', 'public', filename)
        : path.join(process.cwd(), 'public', filename);

    if (fs.existsSync(distPath)) return res.sendFile(distPath);
    if (fs.existsSync(publicPath)) return res.sendFile(publicPath);

    return res.status(404).type('text/plain').send('Google verification file not found on server.');
});

// Mount lightweight health endpoints before application routes and error handlers.
app.use('/health', healthRoutes);
app.use('/api/health', healthRoutes);
app.use('/api/seo', seoRoutes);
app.use('/api/enquiries', enquiryRoutes);
app.use('/api/projects', projectRoutes);
app.use('/api/reviews', reviewRoutes);
app.use('/api/google-reviews', googleReviewRoutes);
app.use('/api/banners', bannerRoutes);
app.use('/api/headline', headlineRoutes);
app.use('/api/headlines', headlineRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/payments', requireDatabaseReady, paymentRoutes);

app.use('/login/admin', (req, res) => {
    res.json({ success: true, message: 'Use the admin login endpoint at /api/admin/login' });
});

// Serve uploaded files (must be before notFound handler)
// crossOriginResourcePolicy set to cross-origin so browsers can load images from the API server
const uploadsDir = getUploadsDir();

app.use('/uploads', (req, res, next) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    next();
}, express.static(uploadsDir));

// Serve frontend build if dist folder exists (for full-stack deployment on Render)
const clientDistDir = process.cwd().endsWith('server')
    ? path.join(process.cwd(), '..', 'dist')
    : path.join(process.cwd(), 'dist');

if (fs.existsSync(clientDistDir)) {
    // Serve static assets from dist (images, js, css)
    app.use(express.static(clientDistDir, { index: false }));
}

// Helper to serve index.html with dynamic SEO metadata injection
const serveSeoIndexHtml = async (req, res) => {
    const indexPath = path.join(clientDistDir, 'index.html');
    if (!fs.existsSync(indexPath)) {
        return res.json({
            success: true,
            message: 'Aussie Smart Energy API Server is active.',
            environment: process.env.NODE_ENV || 'production',
            endpoints: {
                health: '/health',
                seo: '/api/seo',
                sitemap: '/sitemap.xml',
                robots: '/robots.txt',
                enquiries: '/api/enquiries',
                projects: '/api/projects',
                reviews: '/api/reviews',
                payments: '/api/payments',
                admin: '/api/admin',
            },
        });
    }

    try {
        const rawHtml = await fs.promises.readFile(indexPath, 'utf-8');
        const seoData = await resolveSeoForPath(req.path || '/');
        const renderedHtml = injectSeoIntoHtml(rawHtml, seoData);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.send(renderedHtml);
    } catch (err) {
        // Fallback to static sendFile if any error occurs
        return res.sendFile(indexPath);
    }
};

// Root route handler
app.get('/', (req, res) => {
    return serveSeoIndexHtml(req, res);
});

if (fs.existsSync(clientDistDir)) {
    app.get('*', (req, res, next) => {
        if (
            req.path.startsWith('/api') ||
            req.path.startsWith('/uploads') ||
            req.path.startsWith('/health') ||
            req.path === '/sitemap.xml' ||
            req.path === '/robots.txt'
        ) {
            return next();
        }
        return serveSeoIndexHtml(req, res);
    });
}

app.use(notFound);
app.use(errorHandler);

import { assertValidAnzStartupConfig } from './services/anzWorldlineService.js';
import { logEnquiryNotificationStartupStatus } from './services/enquiryNotificationService.js';

// Fail fast in local development if production DB (`aussieDB`) or live ANZ credentials/endpoint are active
try {
    const isolation = assertLocalEnvironmentIsolation();
    if (isolation.enforced) {
        console.log(
            `🛡️ [Local Isolation Verified] Database: ${isolation.databaseName} | Mode: ${isolation.paymentMode} | ANZ Host: ${isolation.anzHost}`
        );
    }
    assertProductionSecurityConfig();
    assertValidAnzStartupConfig();
    logEnquiryNotificationStartupStatus();
} catch (startupErr) {
    console.error(`❌ ${startupErr.message}`);
    process.exit(1);
}

// Start accepting HTTP traffic immediately so liveness checks work during startup.
app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
});

// Connect to MongoDB after HTTP starts; background jobs start only once DB is ready.
let backgroundJobsStarted = false;
connectDB({
    autoRetry: true,
    onConnected: () => {
        if (backgroundJobsStarted) return;
        backgroundJobsStarted = true;
        startGoogleReviewsBackgroundSync();
        startPaymentReconciliationJob();
    },
});

