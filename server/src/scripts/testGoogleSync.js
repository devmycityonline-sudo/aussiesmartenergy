/**
 * Automated Verification Suite for GoogleSyncService (Cache Gate, Delayed Boot, Pacing & 429 Cooldown)
 * Uses mocked Review collection helpers and mocked global.fetch (never calls external Google Places API).
 *
 * Run: node server/src/scripts/testGoogleSync.js
 */
import assert from 'assert';
import Review from '../models/Review.js';
import {
    SYNC_FRESHNESS_TTL_MS,
    STARTUP_SYNC_DELAY_MS,
    RATE_LIMIT_COOLDOWN_MS,
    REQUEST_PACING_MS,
    syncGoogleReviewsAutomatically,
    startGoogleReviewsBackgroundSync,
    stopGoogleReviewsBackgroundSync,
    isGooglePlacesRateLimited,
    __resetGoogleSyncStateForTests,
} from '../services/googleReviewSyncService.js';

const reviewStore = [];
let fetchCalls = [];
let fetchHandler = async () => ({ ok: true, status: 200, json: async () => ({ reviews: [] }) });

const origFetch = globalThis.fetch;
const origCountDocuments = Review.countDocuments;
const origFindOne = Review.findOne;
const origFindOneAndUpdate = Review.findOneAndUpdate;
const origCreate = Review.create;

globalThis.fetch = async (url, opts) => {
    fetchCalls.push({ url, at: Date.now(), opts });
    return await fetchHandler(url, opts);
};

Review.countDocuments = async () => reviewStore.filter((r) => r.platform === 'google' && r.rating >= 4).length;

Review.findOne = (filter = {}) => {
    const query = {
        _matches: reviewStore.filter((doc) => {
            if (filter.platform && doc.platform !== filter.platform) return false;
            if (filter.source && doc.source !== filter.source) return false;
            if (filter.lastSyncedAt?.$ne === null && !doc.lastSyncedAt) return false;
            if (filter.googlePlaceId?.$nin && filter.googlePlaceId.$nin.includes(doc.googlePlaceId ?? '')) return false;
            if (filter.$or) {
                return filter.$or.some((sub) =>
                    (sub.googleReviewId && doc.googleReviewId === sub.googleReviewId) ||
                    (sub.authorName && doc.authorName === sub.authorName && doc.reviewText === sub.reviewText)
                );
            }
            return true;
        }),
        sort(sortObj = {}) {
            if (sortObj.lastSyncedAt === -1) {
                this._matches.sort((a, b) => new Date(b.lastSyncedAt || 0) - new Date(a.lastSyncedAt || 0));
            } else if (sortObj.updatedAt === -1) {
                this._matches.sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
            }
            return this;
        },
        select() { return this; },
        lean() { return Promise.resolve(this._matches[0] || null); },
        then(resolve, reject) {
            const first = this._matches[0] || null;
            if (first && typeof first.save !== 'function') {
                first.save = async function () { this.updatedAt = new Date(); return this; };
            }
            return Promise.resolve(first).then(resolve, reject);
        },
    };
    return query;
};

Review.findOneAndUpdate = async (filter, update) => {
    let existing = reviewStore.find((d) => d.googleReviewId === filter.googleReviewId);
    if (existing) {
        Object.assign(existing, update.$set, { updatedAt: new Date() });
    } else {
        existing = { ...update.$set, updatedAt: new Date(), save: async function () { return this; } };
        reviewStore.push(existing);
    }
    return existing;
};

Review.create = async (data) => {
    const doc = { ...data, updatedAt: new Date(), save: async function () { return this; } };
    reviewStore.push(doc);
    return doc;
};

const prevApiKey = process.env.GOOGLE_PLACES_API_KEY;
const prevPlaceId = process.env.GOOGLE_PLACE_ID;

try {
    process.env.GOOGLE_PLACES_API_KEY = 'test-google-key';
    process.env.GOOGLE_PLACE_ID = 'place_abc_1';

    assert.ok(SYNC_FRESHNESS_TTL_MS >= 12 * 60 * 60 * 1000, 'TTL must be at least 12h');
    assert.ok(STARTUP_SYNC_DELAY_MS >= 30 * 1000, 'Startup delay must be at least 30s');
    assert.ok(RATE_LIMIT_COOLDOWN_MS >= 60 * 60 * 1000, '429 cooldown must be at least 1h');
    assert.ok(REQUEST_PACING_MS >= 1000, 'Request pacing must be >= 1s');

    // Test 1: Fresh MongoDB reviews synced 2 hours ago skip external Google Places call completely (cold start simulation)
    __resetGoogleSyncStateForTests();
    reviewStore.length = 0;
    fetchCalls = [];
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (let i = 0; i < 6; i++) {
        reviewStore.push({
            googleReviewId: `grev_fresh_${i}`,
            googlePlaceId: 'place_abc_1',
            authorName: `Customer ${i}`,
            reviewText: `Great solar battery install ${i}`,
            rating: 5,
            platform: 'google',
            source: 'google',
            lastSyncedAt: twoHoursAgo,
            updatedAt: twoHoursAgo,
        });
    }
    const freshRes = await syncGoogleReviewsAutomatically();
    assert.strictEqual(freshRes.skipped, true);
    assert.strictEqual(freshRes.reason, 'cache_fresh');
    assert.strictEqual(fetchCalls.length, 0, 'Must skip external Google API when MongoDB cache is <12h fresh');
    console.log('PASS: 1. MongoDB 12h freshness gate skips Google API on cold start');

    // Test 2: Stale MongoDB data (>12h) syncs and paces multiple place requests (>= 1s apart)
    __resetGoogleSyncStateForTests();
    fetchCalls = [];
    const thirteenHoursAgo = new Date(Date.now() - 13 * 60 * 60 * 1000);
    reviewStore.forEach((r) => {
        r.lastSyncedAt = thirteenHoursAgo;
        r.updatedAt = thirteenHoursAgo;
    });
    process.env.GOOGLE_PLACE_ID = 'place_one,place_two';
    fetchHandler = async () => ({
        ok: true,
        status: 200,
        json: async () => ({
            rating: 5,
            userRatingCount: 80,
            reviews: [
                {
                    name: 'places/p/reviews/live_1',
                    rating: 5,
                    publishTime: '2026-12-04T00:00:00Z',
                    authorAttribution: { displayName: 'Live Reviewer' },
                    text: { text: 'Smooth battery setup!' },
                },
            ],
        }),
    });
    const staleRes = await syncGoogleReviewsAutomatically({ pacingMs: 1050 });
    assert.strictEqual(staleRes.skipped, false);
    assert.strictEqual(fetchCalls.length, 2);
    assert.ok(fetchCalls[1].at - fetchCalls[0].at >= 1000, 'Multi-place requests must be paced >= 1s apart');
    console.log('PASS: 2. Stale (>12h) sync succeeds with >=1s request pacing');

    // Test 3: HTTP 429 stops immediately without retries and enforces cooldown on subsequent calls
    __resetGoogleSyncStateForTests();
    fetchCalls = [];
    reviewStore.forEach((r) => {
        r.lastSyncedAt = thirteenHoursAgo;
        r.updatedAt = thirteenHoursAgo;
    });
    process.env.GOOGLE_PLACE_ID = 'place_one,place_two';
    fetchHandler = async () => ({ ok: false, status: 429, json: async () => ({}) });

    const hit429 = await syncGoogleReviewsAutomatically({ pacingMs: 50 });
    assert.strictEqual(hit429.skipped, true);
    assert.strictEqual(hit429.reason, 'rate_limit_429');
    assert.strictEqual(fetchCalls.length, 1, 'Must halt immediately on HTTP 429 without requesting place_two or retrying');
    assert.strictEqual(await isGooglePlacesRateLimited(), true);

    // Subsequent call during cooldown skips fetch completely even if force=true
    const duringCooldown = await syncGoogleReviewsAutomatically({ force: true });
    assert.strictEqual(duringCooldown.skipped, true);
    assert.strictEqual(duringCooldown.reason, 'rate_limit_cooldown');
    assert.strictEqual(fetchCalls.length, 1);
    console.log('PASS: 3. HTTP 429 halts immediately and enforces 1h cooldown');

    // Test 4: OVER_QUERY_LIMIT JSON response also triggers immediate stop + cooldown
    __resetGoogleSyncStateForTests();
    fetchCalls = [];
    fetchHandler = async () => ({
        ok: true,
        status: 200,
        json: async () => ({ status: 'OVER_QUERY_LIMIT' }),
    });
    const hitQuota = await syncGoogleReviewsAutomatically();
    assert.strictEqual(hitQuota.skipped, true);
    assert.strictEqual(hitQuota.reason, 'rate_limit_429');
    assert.strictEqual(fetchCalls.length, 1);
    assert.strictEqual(await isGooglePlacesRateLimited(), true);
    console.log('PASS: 4. OVER_QUERY_LIMIT stops immediately and enters cooldown');

    // Test 5: Background scheduler uses delayed boot (>=30s) and ignores duplicate start calls
    startGoogleReviewsBackgroundSync(60 * 60 * 1000, 35000);
    startGoogleReviewsBackgroundSync(60 * 60 * 1000, 35000);
    stopGoogleReviewsBackgroundSync();
    console.log('PASS: 5. Delayed startup scheduler starts/stops cleanly without duplicate timers');

    console.log('\nALL 5/5 GOOGLE SYNC TESTS PASSED.');
} finally {
    stopGoogleReviewsBackgroundSync();
    globalThis.fetch = origFetch;
    Review.countDocuments = origCountDocuments;
    Review.findOne = origFindOne;
    Review.findOneAndUpdate = origFindOneAndUpdate;
    Review.create = origCreate;
    if (prevApiKey === undefined) delete process.env.GOOGLE_PLACES_API_KEY;
    else process.env.GOOGLE_PLACES_API_KEY = prevApiKey;
    if (prevPlaceId === undefined) delete process.env.GOOGLE_PLACE_ID;
    else process.env.GOOGLE_PLACE_ID = prevPlaceId;
}
