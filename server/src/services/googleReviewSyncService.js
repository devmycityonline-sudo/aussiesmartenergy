import crypto from 'crypto';
import mongoose from 'mongoose';
import Review from '../models/Review.js';
import { realAussieSmartEnergyReviews } from '../scripts/seedReviews.js';

const AUSSIE_SMART_ENERGY_NAME = 'Aussie Smart Energy';

const DEFAULT_GOOGLE_MAPS_URL =
    process.env.GOOGLE_BUSINESS_URL ||
    'https://www.google.com/maps/place/Aussie+Smart+Energy/@-24.1501978,148.5507008,3254937m/data=!3m1!1e3!4m18!1m9!3m8!1s0x6ad68f00519106fd:0xa7f31a6fee7380cf!2sAussie+Smart+Energy!8m2!3d-24.1501978!4d148.5507008!9m1!1b1!16s%2Fg%2F11y8snbby8!3m7!1s0x6ad68f00519106fd:0xa7f31a6fee7380cf!8m2!3d-24.1501978!4d148.5507008!9m1!1b1!16s%2Fg%2F11y8snbby8?entry=ttu';

export const SYNC_FRESHNESS_TTL_MS = 12 * 60 * 60 * 1000; // 12-hour freshness cache in MongoDB
export const STARTUP_SYNC_DELAY_MS = 45 * 1000; // Delay initial boot check by 45s
export const RATE_LIMIT_COOLDOWN_MS = 60 * 60 * 1000; // 1-hour cooldown after HTTP 429 / OVER_QUERY_LIMIT
export const REQUEST_PACING_MS = 1500; // 1.5s pacing between Google Places API requests

const SYNC_METADATA_KEY = 'google_places_reviews';

let isSyncRunning = false;
let rateLimitedUntilMs = 0;
let lastSuccessfulSyncMs = 0;
let cachedResolvedPlaceId = '';
let startupTimerHandle = null;
let syncIntervalHandle = null;

const sleep = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

/**
 * Test-only reset helper for isolated unit tests.
 */
export const __resetGoogleSyncStateForTests = () => {
    isSyncRunning = false;
    rateLimitedUntilMs = 0;
    lastSuccessfulSyncMs = 0;
    cachedResolvedPlaceId = '';
};

const readSyncMetadataFromDb = async () => {
    if (mongoose.connection?.readyState !== 1 || !mongoose.connection?.db) return null;
    try {
        return await mongoose.connection.db
            .collection('syncmetadata')
            .findOne({ _id: SYNC_METADATA_KEY });
    } catch {
        return null;
    }
};

const writeSyncMetadataToDb = async (fields = {}) => {
    if (mongoose.connection?.readyState !== 1 || !mongoose.connection?.db) return;
    try {
        await mongoose.connection.db.collection('syncmetadata').updateOne(
            { _id: SYNC_METADATA_KEY },
            { $set: { ...fields, updatedAt: new Date() } },
            { upsert: true }
        );
    } catch {
        // Metadata persistence is best-effort
    }
};

export const triggerRateLimitCooldown = async (reason = 'HTTP 429', cooldownMs = RATE_LIMIT_COOLDOWN_MS) => {
    const until = Date.now() + cooldownMs;
    if (until > rateLimitedUntilMs) {
        rateLimitedUntilMs = until;
    }
    await writeSyncMetadataToDb({
        rateLimitedUntil: new Date(rateLimitedUntilMs),
        lastRateLimitReason: String(reason || 'HTTP 429'),
    });
    console.warn(
        `[GoogleSyncService] Rate limit triggered (${reason}). Pausing Google Places API calls for ${Math.round(cooldownMs / 60000)} minutes.`
    );
};

export const isGooglePlacesRateLimited = async () => {
    const now = Date.now();
    if (rateLimitedUntilMs > now) {
        return true;
    }
    const meta = await readSyncMetadataFromDb();
    if (meta?.rateLimitedUntil) {
        const dbUntil = new Date(meta.rateLimitedUntil).getTime();
        if (Number.isFinite(dbUntil) && dbUntil > now) {
            rateLimitedUntilMs = dbUntil;
            return true;
        }
    }
    return false;
};

export const recordGoogleSyncSuccess = async (placeId = '') => {
    const now = new Date();
    lastSuccessfulSyncMs = now.getTime();
    if (placeId) {
        cachedResolvedPlaceId = String(placeId).trim();
    }
    await writeSyncMetadataToDb({
        lastSyncedAt: now,
        rateLimitedUntil: null,
        ...(cachedResolvedPlaceId ? { placeId: cachedResolvedPlaceId } : {}),
    });
};

export const getLastGoogleSyncTimestamp = async () => {
    let latestMs = lastSuccessfulSyncMs;

    const meta = await readSyncMetadataFromDb();
    if (meta?.lastSyncedAt) {
        const metaMs = new Date(meta.lastSyncedAt).getTime();
        if (Number.isFinite(metaMs) && metaMs > latestMs) {
            latestMs = metaMs;
        }
    }

    try {
        const latestSynced = await Review.findOne({
            platform: 'google',
            lastSyncedAt: { $ne: null },
        })
            .sort({ lastSyncedAt: -1 })
            .select('lastSyncedAt updatedAt')
            .lean();

        if (latestSynced?.lastSyncedAt) {
            const docMs = new Date(latestSynced.lastSyncedAt).getTime();
            if (Number.isFinite(docMs) && docMs > latestMs) {
                latestMs = docMs;
            }
        } else {
            // Backward compatibility: inspect existing live-synced Google reviews before lastSyncedAt existed
            const legacyLive = await Review.findOne({
                platform: 'google',
                source: 'google',
                googlePlaceId: { $nin: ['', null] },
            })
                .sort({ updatedAt: -1 })
                .select('updatedAt')
                .lean();

            if (legacyLive?.updatedAt) {
                const legacyMs = new Date(legacyLive.updatedAt).getTime();
                if (Number.isFinite(legacyMs) && legacyMs > latestMs) {
                    latestMs = legacyMs;
                }
            }
        }
    } catch {
        // Ignore transient DB query errors here
    }

    return latestMs > 0 ? new Date(latestMs) : null;
};

export const isGoogleSyncFresh = async (ttlMs = SYNC_FRESHNESS_TTL_MS) => {
    const lastSynced = await getLastGoogleSyncTimestamp();
    if (!lastSynced) return false;
    return Date.now() - lastSynced.getTime() < ttlMs;
};

export function generateDeterministicReviewId(authorName, publishTime, rating, text) {
    const raw = `${(authorName || '').trim()}|${(publishTime || '').trim()}|${rating}|${(text || '').trim().slice(0, 100)}`;
    const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 20);
    const sanitizedAuthor = (authorName || 'user').toLowerCase().replace(/[^a-z0-9]/g, '_').slice(0, 15);
    return `grev_${sanitizedAuthor}_${hash}`;
}

const createRateLimitError = (message) => {
    const err = new Error(message);
    err.status = 429;
    err.isRateLimit = true;
    return err;
};

/**
 * Auto-discover Place ID using text search if not explicitly set, caching the result
 */
async function autoResolvePlaceId(apiKey) {
    if (cachedResolvedPlaceId) {
        return cachedResolvedPlaceId;
    }

    const meta = await readSyncMetadataFromDb();
    if (meta?.placeId) {
        cachedResolvedPlaceId = String(meta.placeId).trim();
        return cachedResolvedPlaceId;
    }

    const url = 'https://places.googleapis.com/v1/places:searchText';
    const res = await fetch(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': apiKey,
            'X-Goog-FieldMask': 'places.id,places.displayName'
        },
        body: JSON.stringify({ textQuery: 'Aussie Smart Energy Australia' })
    });

    if (res.status === 429) {
        await triggerRateLimitCooldown('places:searchText HTTP 429');
        throw createRateLimitError('Google Places API returned status 429');
    }

    if (res.ok) {
        const data = await res.json();
        if (data?.status === 'OVER_QUERY_LIMIT' || data?.error?.status === 'RESOURCE_EXHAUSTED') {
            await triggerRateLimitCooldown('places:searchText OVER_QUERY_LIMIT');
            throw createRateLimitError('Google Places API quota limit reached (OVER_QUERY_LIMIT)');
        }
        if (data.places && data.places.length > 0 && data.places[0].id) {
            cachedResolvedPlaceId = data.places[0].id;
            return cachedResolvedPlaceId;
        }
    }

    return null;
}

/**
 * Fetch reviews from Places API (New) for one or more Place IDs with pacing & 429 stop
 */
async function fetchPlacesApiNew(placeId, apiKey, pacingMs = REQUEST_PACING_MS) {
    const rawPlaceIds = String(placeId || '')
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean);

    let targets = rawPlaceIds;
    if (targets.length === 0) {
        const resolved = await autoResolvePlaceId(apiKey);
        if (!resolved) return null;
        targets = [resolved];
        // Respect pacing delay between searchText and place details call
        await sleep(pacingMs);
    }

    const combinedReviews = [];
    let latestRating = 5.0;
    let latestTotalReviews = 79;
    let latestPlaceUrl = DEFAULT_GOOGLE_MAPS_URL;
    let primaryPlaceId = targets[0];

    for (let i = 0; i < targets.length; i++) {
        if (i > 0) {
            await sleep(pacingMs);
        }

        const targetPlaceId = targets[i];
        const url = `https://places.googleapis.com/v1/places/${encodeURIComponent(targetPlaceId)}`;
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 7000);

        let res;
        try {
            res = await fetch(url, {
                method: 'GET',
                signal: controller.signal,
                headers: {
                    'Accept': 'application/json',
                    'X-Goog-Api-Key': apiKey,
                    'X-Goog-FieldMask': 'displayName,rating,userRatingCount,reviews,googleMapsUri'
                }
            });
        } finally {
            clearTimeout(timeoutId);
        }

        if (res.status === 429) {
            await triggerRateLimitCooldown('places details HTTP 429');
            throw createRateLimitError('Google Places API returned status 429');
        }

        if (!res.ok) {
            throw new Error(`Google Places API returned status ${res.status}`);
        }

        const data = await res.json();
        if (data?.status === 'OVER_QUERY_LIMIT' || data?.error?.status === 'RESOURCE_EXHAUSTED') {
            await triggerRateLimitCooldown('places details OVER_QUERY_LIMIT');
            throw createRateLimitError('Google Places API returned OVER_QUERY_LIMIT');
        }

        if (typeof data.rating === 'number') {
            latestRating = Number(data.rating.toFixed(1));
        }
        if (typeof data.userRatingCount === 'number') {
            latestTotalReviews = data.userRatingCount;
        }
        if (data.googleMapsUri) {
            latestPlaceUrl = data.googleMapsUri;
        }

        const liveReviews = Array.isArray(data.reviews) ? data.reviews : [];
        const filtered = liveReviews
            .filter((r) => Number(r.rating) >= 4)
            .map((r) => {
                const authorName = r.authorAttribution?.displayName || 'Verified Customer';
                const publishTime = r.publishTime || new Date().toISOString();
                const rating = Number(r.rating) || 5;
                const text = r.text?.text || r.originalText?.text || '';
                const stableId = r.name || generateDeterministicReviewId(authorName, publishTime, rating, text);

                return {
                    googleReviewId: stableId,
                    googlePlaceId: targetPlaceId,
                    googleMapsUri: r.authorAttribution?.uri || DEFAULT_GOOGLE_MAPS_URL,
                    authorName,
                    roleOrLocation: 'Google Reviewer',
                    authorImage: r.authorAttribution?.photoUri || '',
                    authorUrl: r.authorAttribution?.uri || DEFAULT_GOOGLE_MAPS_URL,
                    rating,
                    reviewText: text,
                    publishTime,
                    reviewDate: r.relativePublishTimeDescription || 'Recently',
                    platform: 'google',
                    source: 'google',
                    isVerified: true,
                    isFeatured: true
                };
            });

        combinedReviews.push(...filtered);
    }

    return {
        placeId: primaryPlaceId,
        businessName: AUSSIE_SMART_ENERGY_NAME,
        rating: latestRating,
        totalReviews: latestTotalReviews,
        placeUrl: latestPlaceUrl,
        reviews: combinedReviews
    };
}

/**
 * Sync Google Reviews automatically into MongoDB with freshness cache + 429 cooldown
 */
export async function syncGoogleReviewsAutomatically({
    force = false,
    ttlMs = SYNC_FRESHNESS_TTL_MS,
    pacingMs = REQUEST_PACING_MS,
} = {}) {
    if (isSyncRunning) {
        return { skipped: true, reason: 'already_in_progress' };
    }
    isSyncRunning = true;

    try {
        const apiKey = (process.env.GOOGLE_PLACES_API_KEY || '').trim();
        const placeId = (process.env.GOOGLE_PLACE_ID || '').trim();

        // 1. Ensure baseline verified Google Maps reviews exist in DB (never calls Google API)
        const count = await Review.countDocuments({ platform: 'google', rating: { $gte: 4 } });
        if (count < 5) {
            for (const item of realAussieSmartEnergyReviews) {
                if (item.rating >= 4) {
                    await Review.findOneAndUpdate(
                        { googleReviewId: item.googleReviewId },
                        { $set: item },
                        { upsert: true, new: true }
                    );
                }
            }
            console.log('[GoogleSyncService] Seeded baseline Google Maps reviews into MongoDB.');
        }

        if (!apiKey) {
            return { skipped: true, reason: 'missing_api_key' };
        }

        // 2. Enforce active 429 / OVER_QUERY_LIMIT cooldown before attempting any external call
        if (await isGooglePlacesRateLimited()) {
            const remainingMin = Math.max(1, Math.ceil((rateLimitedUntilMs - Date.now()) / 60000));
            console.log(`[GoogleSyncService] Skipping sync — rate-limit cooldown active (~${remainingMin}m remaining).`);
            return { skipped: true, reason: 'rate_limit_cooldown' };
        }

        // 3. MongoDB freshness gate: skip external Google Places API call if synced within TTL (12h default)
        if (!force && (await isGoogleSyncFresh(ttlMs))) {
            console.log('[GoogleSyncService] Skipping external Google Places API call — MongoDB review cache is fresh (<12h).');
            return { skipped: true, reason: 'cache_fresh' };
        }

        // 4. Query live Google Places API
        const liveData = await fetchPlacesApiNew(placeId, apiKey, pacingMs);
        const syncedAt = new Date();

        if (liveData && Array.isArray(liveData.reviews)) {
            let newCount = 0;
            let updatedCount = 0;

            for (const r of liveData.reviews) {
                if (r.rating < 4) continue;

                const existing = await Review.findOne({
                    $or: [
                        { googleReviewId: r.googleReviewId },
                        { authorName: r.authorName, reviewText: r.reviewText }
                    ]
                });

                if (existing) {
                    existing.authorName = r.authorName;
                    existing.reviewText = r.reviewText;
                    existing.rating = r.rating;
                    existing.reviewDate = r.reviewDate;
                    existing.googlePlaceId = r.googlePlaceId || existing.googlePlaceId;
                    existing.lastSyncedAt = syncedAt;
                    if (r.authorImage && !existing.authorImage) {
                        existing.authorImage = r.authorImage;
                    }
                    await existing.save();
                    updatedCount++;
                } else {
                    await Review.create({
                        ...r,
                        lastSyncedAt: syncedAt,
                        isGoogleFeatured: false,
                        displayOrder: 99
                    });
                    newCount++;
                }
            }

            await recordGoogleSyncSuccess(liveData.placeId || placeId);
            console.log(`[GoogleSyncService] Live Sync Complete: ${newCount} new reviews added, ${updatedCount} updated.`);
            return { skipped: false, newCount, updatedCount };
        }

        return { skipped: false, newCount: 0, updatedCount: 0 };
    } catch (err) {
        if (err?.status === 429 || err?.isRateLimit || String(err?.message || '').includes('429')) {
            if (rateLimitedUntilMs <= Date.now()) {
                await triggerRateLimitCooldown(err.message);
            }
            console.warn(`[GoogleSyncService] Halted background sync due to rate limit: ${err.message}`);
            return { skipped: true, reason: 'rate_limit_429', error: err.message };
        }
        console.warn('[GoogleSyncService] Background sync warning:', err.message);
        return { skipped: false, error: err.message };
    } finally {
        isSyncRunning = false;
    }
}

/**
 * Initialize delayed background sync (delays boot check by 45s and gates API calls to 12h freshness)
 */
export function startGoogleReviewsBackgroundSync(
    intervalMs = 60 * 60 * 1000,
    startupDelayMs = STARTUP_SYNC_DELAY_MS
) {
    if (startupTimerHandle || syncIntervalHandle) {
        return;
    }

    // Delay initial check after Render/server boot so cold starts never immediately spike Google API
    startupTimerHandle = setTimeout(() => {
        startupTimerHandle = null;
        syncGoogleReviewsAutomatically();
    }, startupDelayMs);

    // Periodic check; external Places API is still skipped unless >12h stale and not in 429 cooldown
    syncIntervalHandle = setInterval(() => {
        syncGoogleReviewsAutomatically();
    }, intervalMs);
}

export function stopGoogleReviewsBackgroundSync() {
    if (startupTimerHandle) {
        clearTimeout(startupTimerHandle);
        startupTimerHandle = null;
    }
    if (syncIntervalHandle) {
        clearInterval(syncIntervalHandle);
        syncIntervalHandle = null;
    }
}
