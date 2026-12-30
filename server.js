const express = require('express');
const app = express();
const http = require('http').createServer(app);
const io = require('socket.io')(http, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});
const { Dropbox } = require('dropbox');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { createYouTubeChatTracker } = require('./youtube-chat-tracker');

// Global CORS & preflight support for GitHub Pages control deck and widgets
app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-shop-key, x-nc-token');
    if (req.method === 'OPTIONS') {
        return res.sendStatus(204);
    }
    next();
});

// Middleware for JSON/base64 payload support
app.use(express.json({ limit: '20mb' }));
app.use(express.urlencoded({ extended: true, limit: '20mb' }));

// External API Clients - Permanent Refresh Token Auth
const dbx = new Dropbox({
    clientId: process.env.DROPBOX_APP_KEY,
    clientSecret: process.env.DROPBOX_APP_SECRET,
    refreshToken: process.env.DROPBOX_REFRESH_TOKEN,
    fetch: fetch
});

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || '');

const RECAP_DROPBOX_PATH = '/recap_state.json';
const OFFER_ARCHIVE_PATH = '/offer_history_archive.jsonl';
const SHOP_CONTROL_KEY = process.env.SHOP_CONTROL_KEY || '';
const NC_WEBHOOK_TOKEN = process.env.NC_WEBHOOK_TOKEN || '';
const YOUTUBE_CHANNEL_ID = process.env.YOUTUBE_CHANNEL_ID || 'UCVj0qbUz2NhcZrZ5VmnbiyQ';
const GEMINI_MODEL_NAME = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const DEFAULT_MAP_ZOOM = 12;

// Serialize all shift_stats / Dropbox mutations to prevent lost offer_history entries
let dropboxMutationQueue = Promise.resolve();
function enqueueDropboxMutation(fn) {
    const next = dropboxMutationQueue.then(fn, fn);
    dropboxMutationQueue = next.catch(() => {});
    return next;
}

// In-memory logo buffer cache to avoid re-downloading /logos/* on every offer
const logoBufferCache = new Map();

// APP BRAND THEME MAP
const APP_THEMES = {
    "DoorDash": { color: "#FF3008", logoFilename: "dd logo.png" },
    "Uber Eats": { color: "#06C167", logoFilename: "uber eats logo.png" },
    "Instacart": { color: "#00A254", logoFilename: "insta logo.png" },
    "Amazon Flex": { color: "#00A8E8", logoFilename: "flex logo1.png" },
    "Shipt": { color: "#00B2A9", logoFilename: "shipt logo.png" },
    "Roadie": { color: "#C02823", logoFilename: "roadie logo.png" }
};

function normalizeAppName(rawName, fallback = 'DoorDash') {
    const cleaned = String(rawName || '').trim().toLowerCase();
    if (!cleaned) return fallback;
    if (cleaned === 'unknown' || cleaned === 'none' || cleaned === 'n/a') return 'UNKNOWN';
    if (cleaned.includes('doordash') || cleaned === 'dd') return 'DoorDash';
    if (cleaned.includes('uber') || cleaned === 'ue') return 'Uber Eats';
    if (cleaned.includes('instacart') || cleaned === 'ic') return 'Instacart';
    if (cleaned.includes('flex') || cleaned === 'amazon') return 'Amazon Flex';
    if (cleaned.includes('shipt')) return 'Shipt';
    if (cleaned.includes('roadie')) return 'Roadie';
    return fallback;
}

function getSeasonalContext(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Los_Angeles',
        month: 'numeric',
        day: 'numeric'
    }).formatToParts(date);

    const month = Number(parts.find((p) => p.type === 'month')?.value || 1);
    const day = Number(parts.find((p) => p.type === 'day')?.value || 1);

    if (month === 12 && day >= 26) {
        return {
            season: 'New Year Countdown',
            guidance: "Focus strictly on New Year's Eve/Day, ball drops, midnight resolutions, hangovers, champagne, and fresh-start energy. Do NOT use Christmas, Santa, sleighs, stockings, or coal."
        };
    }
    if (month === 1 && day <= 7) {
        return {
            season: 'New Year / Fresh Start',
            guidance: 'Focus on New Year resolutions, gym/diet resets, and fresh-start humor. Do NOT use Christmas references.'
        };
    }
    if (month === 2 && day <= 15) {
        return {
            season: "Valentine's / Post-Resolution",
            guidance: 'Lean into romance, heartbreak, takeout dates, and abandoned New Year resolutions.'
        };
    }
    if (month === 10 && day >= 1) {
        return {
            season: 'Halloween / Spooky Season',
            guidance: 'Lean into horror, monsters, jump scares, and trick-or-treat humor.'
        };
    }
    if (month === 11 && day <= 27) {
        return {
            season: 'Thanksgiving',
            guidance: 'Lean into turkey, stuffing, family chaos, and Black Friday/travel humor.'
        };
    }
    if (month === 12 && day <= 25) {
        return {
            season: 'Christmas / Winter Holidays',
            guidance: 'Lean into Christmas, gifts, wrapping paper, and winter holiday humor.'
        };
    }
    return {
        season: 'Everyday / Standard',
        guidance: 'Skip holiday clichés and focus on sharp, current-era comedy and gig-work absurdity.'
    };
}

// Rate-limit resistant upload helper with exponential backoff retry logic
async function uploadToDropbox(filename, content, retries = 3, delay = 400) {
    if (!process.env.DROPBOX_REFRESH_TOKEN) return;
    const cleanPath = filename.startsWith('/') ? filename : '/' + filename;

    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            return await dbx.filesUpload({
                path: cleanPath,
                contents: String(content),
                mode: { '.tag': 'overwrite' }
            });
        } catch (err) {
            const status = err.status || (err.error && err.error.status);
            if ((status === 429 || status === 409) && attempt < retries) {
                console.warn(`[Dropbox ${status} - ${filename}] Retrying attempt ${attempt}/${retries} in ${delay}ms...`);
                await new Promise(res => setTimeout(res, delay));
                delay *= 2;
            } else {
                console.error(`[Dropbox Upload Error - ${filename}]:`, status || err.message);
                break;
            }
        }
    }
}

async function appendOfferArchiveLine(offerRecord) {
    if (!process.env.DROPBOX_REFRESH_TOKEN || !offerRecord) return;
    try {
        let existing = '';
        try {
            const dl = await dbx.filesDownload({ path: OFFER_ARCHIVE_PATH });
            existing = dl.result.fileBinary
                ? Buffer.from(dl.result.fileBinary).toString('utf-8')
                : String(dl.result.fileBinary || '');
        } catch (_) {}
        const line = JSON.stringify(offerRecord) + '\n';
        const nextContent = (existing ? existing.replace(/\s*$/, '\n') : '') + line;
        await uploadToDropbox(OFFER_ARCHIVE_PATH, nextContent);
    } catch (err) {
        console.warn('[Offer Archive Append Skipped]:', err.message || err);
    }
}

// In-place byte copy to overwrite /gig logo.png without deleting it
async function copyDropboxLogo(sourceLogoFilename) {
    if (!process.env.DROPBOX_REFRESH_TOKEN || !sourceLogoFilename) return;
    try {
        let logoBuffer = logoBufferCache.get(sourceLogoFilename);
        if (!logoBuffer) {
            const fileDownload = await dbx.filesDownload({ path: '/logos/' + sourceLogoFilename });
            logoBuffer = fileDownload.result.fileBinary
                ? (Buffer.isBuffer(fileDownload.result.fileBinary)
                    ? fileDownload.result.fileBinary
                    : Buffer.from(fileDownload.result.fileBinary))
                : Buffer.from('');
            if (logoBuffer.length > 0) {
                logoBufferCache.set(sourceLogoFilename, logoBuffer);
            }
        }

        await dbx.filesUpload({
            path: '/gig logo.png',
            contents: logoBuffer,
            mode: { '.tag': 'overwrite' }
        });

        console.log(`[Dropbox Logo Sync] Overwrote /gig logo.png in-place with /logos/${sourceLogoFilename}`);
    } catch (err) {
        logoBufferCache.delete(sourceLogoFilename);
        console.error(`[Dropbox Logo Copy Error]:`, err.status || err.message);
    }
}

function getDefaultStats() {
    return {
        app_tips: "0.00",
        stream_tips: "0.00",
        other_donations: "0.00",
        shortcut_donations: 0,
        superchats: "0.00",
        jewels: 0,
        members: 0,
        subs: 0,
        shift_start_subs: null,
        grand_total: "0.00",
        total_miles: "0.0",
        offer_history: []
    };
}

// Helper to safely fetch shift_stats.json using Buffer parsing
async function getShiftStatsFromDropbox() {
    const defaultStats = getDefaultStats();
    try {
        const fileDownload = await dbx.filesDownload({ path: '/shift_stats.json' });
        const contents = fileDownload.result.fileBinary
            ? Buffer.from(fileDownload.result.fileBinary).toString('utf-8')
            : String(fileDownload.result.fileBinary || '');

        const stats = JSON.parse(contents);
        if (!Array.isArray(stats.offer_history)) stats.offer_history = [];
        if (!stats.total_miles) stats.total_miles = "0.0";
        if (!stats.app_tips) stats.app_tips = "0.00";
        if (!stats.other_donations) stats.other_donations = "0.00";
        if (stats.shortcut_donations === undefined) stats.shortcut_donations = parseFloat(stats.other_donations || 0) || 0;
        if (!stats.superchats) stats.superchats = "0.00";
        if (stats.jewels === undefined) stats.jewels = 0;
        if (stats.members === undefined) stats.members = 0;
        if (stats.subs === undefined) stats.subs = 0;
        if (stats.shift_start_subs === undefined) stats.shift_start_subs = null;
        return stats;
    } catch (e) {
        console.log('shift_stats.json not found on Dropbox or failed to read, initializing fresh state...');
        return defaultStats;
    }
}

function normalizeShopEntries(rawItems) {
    if (!Array.isArray(rawItems)) return [];
    return rawItems.map((entry, idx) => {
        if (typeof entry === 'string') {
            return {
                id: `item_${idx}_${entry.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 18)}`,
                name: entry.trim(),
                status: 'pending',
                subName: null,
                updatedAt: null
            };
        }
        if (entry && typeof entry === 'object') {
            const cleanName = String(entry.name || entry.label || entry.title || '').trim();
            const validStatuses = ['pending', 'checked', 'subbed', 'dropped'];
            const status = validStatuses.includes(entry.status) ? entry.status : 'pending';
            return {
                id: entry.id || `item_${idx}_${cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 18)}`,
                name: cleanName,
                status,
                subName: entry.subName ? String(entry.subName).trim() : null,
                updatedAt: entry.updatedAt || null
            };
        }
        return null;
    }).filter(item => item && item.name);
}

function getDefaultItemsPayload() {
    return {
        status: "DELIVERING",
        merchant: "",
        appName: "",
        items: [],
        shopEntries: [],
        shopStartedAt: null,
        shopBonusSeconds: 0,
        totalCalories: 0,
        totalProtein: 0,
        estimatedPrice: 0.00
    };
}

async function getCurrentItemsFromDropbox() {
    try {
        const fileDownload = await dbx.filesDownload({ path: '/current_items.json' });
        const contents = fileDownload.result.fileBinary
            ? Buffer.from(fileDownload.result.fileBinary).toString('utf-8')
            : String(fileDownload.result.fileBinary || '');
        const parsed = JSON.parse(contents);
        const normalizedEntries = normalizeShopEntries(
            Array.isArray(parsed.shopEntries) && parsed.shopEntries.length > 0
                ? parsed.shopEntries
                : parsed.items
        );
        return {
            ...getDefaultItemsPayload(),
            ...parsed,
            items: Array.isArray(parsed.items) ? parsed.items : normalizedEntries.map(e => e.name),
            shopEntries: normalizedEntries
        };
    } catch (e) {
        return getDefaultItemsPayload();
    }
}

async function readDropboxFloat(filePath, defaultValue = 0.0) {
    try {
        const cleanPath = filePath.startsWith('/') ? filePath : '/' + filePath;
        const fileDownload = await dbx.filesDownload({ path: cleanPath });
        const contents = fileDownload.result.fileBinary
            ? Buffer.from(fileDownload.result.fileBinary).toString('utf-8')
            : String(fileDownload.result.fileBinary || '');
        const cleanVal = String(contents).replace(/[^0-9.]/g, '');
        const parsed = parseFloat(cleanVal);
        return isNaN(parsed) ? defaultValue : parsed;
    } catch (e) {
        return defaultValue;
    }
}

async function loadRecapFromDropbox() {
    if (!process.env.DROPBOX_REFRESH_TOKEN) return null;
    try {
        const fileDownload = await dbx.filesDownload({ path: RECAP_DROPBOX_PATH });
        const raw = fileDownload.result.fileBinary
            ? Buffer.from(fileDownload.result.fileBinary).toString('utf-8')
            : String(fileDownload.result.fileBinary || '');
        return raw ? JSON.parse(raw) : null;
    } catch (err) {
        return null;
    }
}

async function saveRecapToDropbox(snapshot) {
    if (!process.env.DROPBOX_REFRESH_TOKEN || !snapshot) return;
    await uploadToDropbox(RECAP_DROPBOX_PATH, JSON.stringify(snapshot, null, 2));
}

const MILEAGE_RATE = 0.725;

let shortcutStartMiles = null;
let shortcutMaxRange = null;
let lastKnownAltitudeMeters = null;
let accumulatedTerrainAdjustmentMiles = 0.0;
let rangeDistanceBaseline = 0.0;
let sessionMilesBaseline = 0.0;
let latestRawDistanceMiles = 0.0;
let shiftStartTime = null;
let savedPreviousTripsMiles = 0.0;
let lastKnownRawMiles = 0.0;
let currentLat = 37.6017;
let currentLon = -122.4868;
let currentHeading = null;
let currentSpeedMph = 0;

let cachedShopState = getDefaultItemsPayload();
let cachedShiftStats = getDefaultStats();
let toteboardState = {
    shortcut_donations: 0,
    superchats: 0,
    members: 0,
    jewels: 0
};

function buildCanonicalToteboardResponse(stats, trackerPayload) {
    const safeStats = { ...getDefaultStats(), ...(stats || {}) };
    const tracker = trackerPayload || {};

    const appsBreakdown = {
        "DoorDash": 0,
        "Uber Eats": 0,
        "Instacart": 0,
        "Amazon Flex": 0,
        "Shipt": 0,
        "Roadie": 0
    };

    if (Array.isArray(safeStats.offer_history)) {
        safeStats.offer_history.forEach(offer => {
            const name = normalizeAppName(offer.appName, 'Other');
            const pay = parseFloat(offer.pay || 0) || 0;
            appsBreakdown[name] = (appsBreakdown[name] || 0) + pay;
        });
    }

    const giftedList = tracker.leaderboards && Array.isArray(tracker.leaderboards.gifted)
        ? tracker.leaderboards.gifted
        : null;
    const giftedSum = giftedList && giftedList.length > 0
        ? giftedList.reduce((sum, row) => sum + (parseInt(row && row.total, 10) || 0), 0)
        : null;

    const shortcutDonations = Number((tracker.shortcut_donations ?? safeStats.shortcut_donations ?? 0) || 0);
    const superchats = Number((tracker.superchats ?? safeStats.superchats ?? 0) || 0);
    const jewels = parseInt(tracker.jewels ?? safeStats.jewels ?? 0, 10) || 0;
    const members = giftedSum !== null
        ? giftedSum
        : (parseInt(tracker.members ?? safeStats.members ?? 0, 10) || 0);

    const offersSum = Array.isArray(safeStats.offer_history)
        ? safeStats.offer_history.reduce((sum, o) => sum + (parseFloat(o && o.pay || 0) || 0), 0)
        : 0;
    const appTips = parseFloat(safeStats.app_tips || 0) || 0;
    const computedGross = offersSum + shortcutDonations + superchats;
    const rawGrandTotal = parseFloat(safeStats.grand_total || 0) || 0;
    const grossEarnings = computedGross > 0 ? Number(computedGross.toFixed(2)) : Number(rawGrandTotal.toFixed(2));

    return {
        gross_earnings: grossEarnings,
        miles: parseFloat(safeStats.total_miles || 0) || 0,
        app_tips: Number(appTips.toFixed(2)),
        other_donations: Number(shortcutDonations.toFixed(2)),
        shortcut_donations: Number(shortcutDonations.toFixed(2)),
        superchats: Number(superchats.toFixed(2)),
        jewels,
        members,
        subs: parseInt(safeStats.subs || 0, 10) || 0,
        shift_start_subs: safeStats.shift_start_subs,
        leaderboards: tracker.leaderboards || { superchats: [], tips: [], gifted: [], jewels: [] },
        apps_breakdown: appsBreakdown,
        offer_history: safeStats.offer_history || [],
        last_updated: safeStats.lastUpdated || new Date().toISOString()
    };
}

function syncToteboardStateFromStats(stats) {
    const tipsVal = parseFloat(stats.other_donations ?? stats.shortcut_donations ?? 0) || 0;
    const scVal = parseFloat(stats.superchats ?? 0) || 0;
    const memVal = parseInt(stats.members ?? 0, 10) || 0;
    const jewVal = parseInt(stats.jewels ?? 0, 10) || 0;

    toteboardState.shortcut_donations = Number(tipsVal.toFixed(2));
    toteboardState.superchats = Number(scVal.toFixed(2));
    toteboardState.members = memVal;
    toteboardState.jewels = jewVal;
}

async function saveToteboardStateToDropbox(nextState) {
    return enqueueDropboxMutation(async () => {
        const latestStats = { ...getDefaultStats(), ...(await getShiftStatsFromDropbox()) };
        toteboardState = {
            ...toteboardState,
            ...nextState
        };

        const tipsFixed = Number(toteboardState.shortcut_donations || 0).toFixed(2);
        const scFixed = Number(toteboardState.superchats || 0).toFixed(2);
        const memInt = Math.round(Number(toteboardState.members || 0));
        const jewInt = Math.round(Number(toteboardState.jewels || 0));

        latestStats.other_donations = tipsFixed;
        latestStats.shortcut_donations = Number(tipsFixed);
        latestStats.superchats = scFixed;
        latestStats.members = memInt;
        latestStats.jewels = jewInt;
        latestStats.lastUpdated = new Date().toISOString();

        cachedShiftStats = latestStats;
        await uploadToDropbox('shift_stats.json', JSON.stringify(cachedShiftStats, null, 2));
    });
}

const ytTracker = createYouTubeChatTracker({
    getToteboardState: () => toteboardState,
    saveToteboardState: saveToteboardStateToDropbox,
    loadRecapState: loadRecapFromDropbox,
    saveRecapState: saveRecapToDropbox,
    io
});

async function autoAttachLiveChatOnBoot() {
    try {
        await new Promise((r) => setTimeout(r, 2500));
        const found = await ytTracker.findActiveOrUpcomingBroadcast();
        if (!found || !found.activeLiveChatId) {
            console.log('[YT Auto-Attach] No active or upcoming broadcast on boot.');
            return;
        }
        const started = ytTracker.startStream(found.activeLiveChatId, { resetPrevious: false });
        console.log(
            `[YT Auto-Attach] Attached (${found.status}) to "${found.title}" (${found.videoId}) | resetPreviousApplied=${started.resetPreviousApplied}`
        );
    } catch (err) {
        console.warn('[YT Auto-Attach] Skipped on boot:', err.message || err);
    }
}

(async () => {
    const initialStats = await getShiftStatsFromDropbox();
    cachedShiftStats = { ...getDefaultStats(), ...initialStats };
    syncToteboardStateFromStats(cachedShiftStats);

    const initialItems = await getCurrentItemsFromDropbox();
    cachedShopState = { ...getDefaultItemsPayload(), ...initialItems };
})();

app.get('/', (req, res) => {
    res.send('Telemetry physics engine server is up and running safely!');
});

app.get('/current-city', (req, res) => {
    res.json({ lat: currentLat, lon: currentLon });
});

app.get('/api/current-items', async (req, res) => {
    try {
        if (cachedShopState && (cachedShopState.shopEntries.length > 0 || cachedShopState.items.length > 0 || cachedShopState.status === 'SHOPPING')) {
            return res.json(cachedShopState);
        }
        const itemsObj = await getCurrentItemsFromDropbox();
        cachedShopState = { ...getDefaultItemsPayload(), ...itemsObj };
        res.json(cachedShopState);
    } catch (err) {
        res.status(500).json({ error: 'Failed to fetch current items' });
    }
});

// =========================================================================
// INTERACTIVE SHOPPING CHECKLIST & TIMER ENDPOINTS (/api/shop/*)
// =========================================================================
app.get('/api/shop/state', async (req, res) => {
    try {
        if (!cachedShopState || (!cachedShopState.shopEntries.length && !cachedShopState.items.length)) {
            const fromDbx = await getCurrentItemsFromDropbox();
            cachedShopState = { ...getDefaultItemsPayload(), ...fromDbx };
        }
        res.json({ ok: true, state: cachedShopState, serverNow: Date.now() });
    } catch (err) {
        res.status(500).json({ ok: false, error: 'Failed to load shopping state' });
    }
});

app.post('/api/shop/action', async (req, res) => {
    try {
        if (SHOP_CONTROL_KEY) {
            const providedKey = req.query.key || req.headers['x-shop-key'] || (req.body && req.body.key);
            if (providedKey !== SHOP_CONTROL_KEY) {
                return res.status(401).json({ ok: false, error: 'Unauthorized shop control key' });
            }
        }

        const { action, id, index, subName, newItemName, seconds, merchant, appName } = req.body || {};
        if (!action) {
            return res.status(400).json({ ok: false, error: 'Missing action' });
        }

        let current = {
            ...getDefaultItemsPayload(),
            ...(cachedShopState && (cachedShopState.shopEntries.length || cachedShopState.items.length || cachedShopState.status === 'SHOPPING')
                ? cachedShopState
                : await getCurrentItemsFromDropbox())
        };

        let entries = normalizeShopEntries(
            Array.isArray(current.shopEntries) && current.shopEntries.length > 0
                ? current.shopEntries
                : current.items
        );

        const findTargetIndex = () => {
            if (id) {
                const byId = entries.findIndex(e => e.id === id);
                if (byId !== -1) return byId;
            }
            if (typeof index === 'number' && index >= 0 && index < entries.length) {
                return index;
            }
            return -1;
        };

        if (action === 'start_shop') {
            current.status = 'SHOPPING';
            if (merchant) current.merchant = String(merchant).toUpperCase();
            if (appName) current.appName = normalizeAppName(appName, current.appName || '');
            current.shopStartedAt = Date.now();
            current.shopBonusSeconds = 0;
        } else if (action === 'check') {
            const idx = findTargetIndex();
            if (idx !== -1) {
                entries[idx].status = 'checked';
                entries[idx].subName = null;
                entries[idx].updatedAt = Date.now();
            }
            if (!current.shopStartedAt) current.shopStartedAt = Date.now();
            current.status = 'SHOPPING';
        } else if (action === 'uncheck') {
            const idx = findTargetIndex();
            if (idx !== -1) {
                entries[idx].status = 'pending';
                entries[idx].subName = null;
                entries[idx].updatedAt = Date.now();
            }
            current.status = 'SHOPPING';
        } else if (action === 'sub') {
            const idx = findTargetIndex();
            const cleanSub = String(subName || '').trim();
            if (idx !== -1) {
                entries[idx].status = 'subbed';
                entries[idx].subName = cleanSub || 'Substituted Item';
                entries[idx].updatedAt = Date.now();
            }
            if (!current.shopStartedAt) current.shopStartedAt = Date.now();
            current.status = 'SHOPPING';
        } else if (action === 'drop') {
            const idx = findTargetIndex();
            if (idx !== -1) {
                entries[idx].status = 'dropped';
                entries[idx].subName = null;
                entries[idx].updatedAt = Date.now();
            }
            if (!current.shopStartedAt) current.shopStartedAt = Date.now();
            current.status = 'SHOPPING';
        } else if (action === 'add') {
            const cleanItem = String(newItemName || '').trim();
            if (!cleanItem) {
                return res.status(400).json({ ok: false, error: 'Item name is required' });
            }
            entries.push({
                id: `item_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
                name: cleanItem,
                status: 'pending',
                subName: null,
                updatedAt: Date.now()
            });
            if (!current.shopStartedAt) current.shopStartedAt = Date.now();
            current.status = 'SHOPPING';
        } else if (action === 'add_time') {
            const addSec = parseInt(seconds, 10);
            const delta = !isNaN(addSec) ? addSec : 120;
            if (!current.shopStartedAt) current.shopStartedAt = Date.now();
            current.shopBonusSeconds = (parseInt(current.shopBonusSeconds || 0, 10) || 0) + delta;
        } else if (action === 'reset_timer') {
            current.shopStartedAt = Date.now();
            current.shopBonusSeconds = 0;
        } else if (action === 'clear_shop') {
            current = getDefaultItemsPayload();
            entries = [];
        } else {
            return res.status(400).json({ ok: false, error: `Unknown action: ${action}` });
        }

        const updatedPayload = {
            ...current,
            items: entries.map(e => e.name),
            shopEntries: entries,
            updatedAt: Date.now()
        };

        cachedShopState = updatedPayload;
        await uploadToDropbox('current_items.json', JSON.stringify(updatedPayload, null, 2));
        io.emit('items_update', updatedPayload);

        return res.json({ ok: true, state: updatedPayload, serverNow: Date.now() });
    } catch (err) {
        console.error('Shop Action Error:', err.message || err);
        return res.status(500).json({ ok: false, error: 'Failed to process shop action', details: err.message });
    }
});

async function executeShiftReset() {
    return enqueueDropboxMutation(async () => {
        const freshStats = {
            ...getDefaultStats(),
            lastUpdated: new Date().toISOString()
        };

        const emptyItemsObject = getDefaultItemsPayload();

        const emptyOfferObject = {
            pay: "$0.00",
            miles: "0.0",
            merchant: "READY",
            rank: "NONE",
            reason: "",
            timestamp: Date.now()
        };

        const resetFiles = [
            { name: 'current_offer.txt', content: '$0.00' },
            { name: 'offer_miles.txt', content: '0.0' },
            { name: 'merchant_name.txt', content: 'READY' },
            { name: 'offer_rank.txt', content: 'NONE' },
            { name: 'current_offer.json', content: JSON.stringify(emptyOfferObject, null, 2) },
            { name: 'total.txt', content: '$0.00' },
            { name: 'miles.txt', content: '0.0' },
            { name: 'current_items.json', content: JSON.stringify(emptyItemsObject, null, 2) },
            { name: 'shift_stats.json', content: JSON.stringify(freshStats, null, 2) }
        ];

        for (const file of resetFiles) {
            await uploadToDropbox(file.name, file.content);
        }

        cachedShopState = emptyItemsObject;
        cachedShiftStats = freshStats;
        syncToteboardStateFromStats(cachedShiftStats);

        return freshStats;
    });
}

app.get('/reset-shift', async (req, res) => {
    try {
        await executeShiftReset();
        await ytTracker.resetShiftStats();
        accumulatedTerrainAdjustmentMiles = 0.0;
        lastKnownAltitudeMeters = null;
        savedPreviousTripsMiles = 0.0;
        lastKnownRawMiles = 0.0;
        shiftStartTime = null;
        io.emit('shift_reset');

        console.log('[Shift Reset] Shift totals, chat/recap stats, and telemetry successfully cleared.');
        res.json({ status: 'success', message: 'Shift stats reset to $0.00 and 0.0 miles!' });
    } catch (err) {
        console.error('Reset Shift Error:', err.message || err);
        res.status(500).json({ error: 'Failed to reset shift', details: err.message });
    }
});

app.get('/update-range', (req, res) => {
    try {
        if (req.query.fullReset === 'true') {
            accumulatedTerrainAdjustmentMiles = 0.0;
            lastKnownAltitudeMeters = null;
            savedPreviousTripsMiles = 0.0;
            lastKnownRawMiles = 0.0;
            shiftStartTime = null;
            rangeDistanceBaseline = latestRawDistanceMiles;
            sessionMilesBaseline = latestRawDistanceMiles;

            io.emit('shift_reset');
            io.emit('manual_range_update', {
                startMiles: shortcutStartMiles !== null ? shortcutStartMiles : 0,
                maxRangeInput: shortcutMaxRange !== null ? shortcutMaxRange : 70
            });

            console.log('[Shift Reset] Full stream shift clock, miles, and range reset executed.');
            return res.send('Success: Full shift clock, session miles, and range reset to 0!');
        }

        if (req.query.reset === 'true') {
            accumulatedTerrainAdjustmentMiles = 0.0;
            lastKnownAltitudeMeters = null;
            rangeDistanceBaseline = latestRawDistanceMiles;

            io.emit('manual_range_update', {
                startMiles: shortcutStartMiles !== null ? shortcutStartMiles : 0,
                maxRangeInput: shortcutMaxRange !== null ? shortcutMaxRange : 70
            });

            console.log(`[Battery Charge Reset] Range baseline set to: ${rangeDistanceBaseline.toFixed(2)} mi`);
            return res.send('Success: Range bar reset to 70mi!');
        }

        const parsedStart = parseFloat(req.query.startMiles);
        const parsedRange = parseFloat(req.query.maxRange);
        if (!isNaN(parsedStart)) shortcutStartMiles = parsedStart;
        if (!isNaN(parsedRange)) shortcutMaxRange = parsedRange;

        if (!isNaN(parsedStart) || !isNaN(parsedRange)) {
            io.emit('manual_range_update', {
                startMiles: shortcutStartMiles !== null ? shortcutStartMiles : 0,
                maxRangeInput: shortcutMaxRange !== null ? shortcutMaxRange : 70
            });
            return res.send(`Updated! Start Miles: ${shortcutStartMiles}, Max Range: ${shortcutMaxRange}`);
        }
        return res.status(400).send('Error: No valid numeric parameters received.');
    } catch (error) {
        console.error('Shortcut endpoint error:', error.message);
        res.status(500).send('Error handled safely.');
    }
});

app.get('/live', async (req, res) => {
    try {
        const getParam = (key) => {
            const val = req.query[key] || req.query[key.toUpperCase()] || req.query[key.toLowerCase()];
            const first = Array.isArray(val) ? val[0] : val;
            if (first === undefined || first === null || first === "" || isNaN(parseFloat(first))) return null;
            return parseFloat(first);
        };

        const rawSpeedKmh = getParam('kff1001') || 0;
        let speedMph = rawSpeedKmh * 0.621371;
        if (isNaN(speedMph) || speedMph < 0.8 || speedMph > 110) speedMph = 0;
        currentSpeedMph = speedMph;

        if (speedMph > 1.0 && shiftStartTime === null) {
            shiftStartTime = Date.now();
            console.log(`[Shift Timer] Started shift timer at ${new Date(shiftStartTime).toLocaleTimeString()}`);
        }

        const shiftDurationSeconds = shiftStartTime ? Math.floor((Date.now() - shiftStartTime) / 1000) : 0;

        const incomingDistanceKm = getParam('kff1204');
        let rawTripDistanceMiles = lastKnownRawMiles;

        if (incomingDistanceKm !== null) {
            const parsedMiles = incomingDistanceKm * 0.621371;

            if (!isNaN(parsedMiles) && parsedMiles >= 0) {
                if (lastKnownRawMiles > 0 && parsedMiles > (lastKnownRawMiles + 5.0)) {
                    console.warn(`[Glitch Blocked] Ignored sudden jump from ${lastKnownRawMiles.toFixed(1)} to ${parsedMiles.toFixed(1)} mi`);
                    rawTripDistanceMiles = lastKnownRawMiles;
                } else if (lastKnownRawMiles > 1.0 && parsedMiles < 0.5) {
                    savedPreviousTripsMiles += Math.max(0, lastKnownRawMiles - sessionMilesBaseline);
                    sessionMilesBaseline = parsedMiles;
                    rangeDistanceBaseline = parsedMiles;
                    rawTripDistanceMiles = parsedMiles;
                    lastKnownRawMiles = parsedMiles;
                    console.log(`[Torque Auto-Reset] Valid reset confirmed at ${parsedMiles.toFixed(2)} mi.`);
                } else if (parsedMiles >= lastKnownRawMiles) {
                    rawTripDistanceMiles = parsedMiles;
                    lastKnownRawMiles = parsedMiles;
                }
            }
        }

        latestRawDistanceMiles = rawTripDistanceMiles;

        const currentUnweightedMiles = Math.max(0, rawTripDistanceMiles - sessionMilesBaseline);
        const trueSessionMiles = Number.isNaN(savedPreviousTripsMiles + currentUnweightedMiles)
            ? 0.0
            : (savedPreviousTripsMiles + currentUnweightedMiles);

        const milesOnCurrentCharge = Math.max(0, rawTripDistanceMiles - rangeDistanceBaseline);
        const taxSaved = trueSessionMiles * MILEAGE_RATE;

        const hwyPercent = getParam('kff1297') || 0;

        let speedPenalty = 0.0;
        if (speedMph > 53) {
            speedPenalty = Math.min(0.18, ((speedMph - 53) / 17) * 0.18);
        }
        const hwyPenalty = (hwyPercent / 100) * 0.10;
        const styleMultiplier = 1.0 + speedPenalty + hwyPenalty;

        const baseWeightedMiles = milesOnCurrentCharge * styleMultiplier;

        const rawAltitudeMeters = getParam('kff1010');

        if (speedMph > 2 && rawAltitudeMeters !== null) {
            if (lastKnownAltitudeMeters !== null && !isNaN(lastKnownAltitudeMeters)) {
                const deltaMeters = rawAltitudeMeters - lastKnownAltitudeMeters;
                const deltaFeet = deltaMeters * 3.28084;

                if (deltaFeet > 3.0 && deltaFeet < 120.0) {
                    accumulatedTerrainAdjustmentMiles += deltaFeet * 0.005;
                }
            }
            lastKnownAltitudeMeters = rawAltitudeMeters;
        }

        let adjustedTripDistanceMiles = baseWeightedMiles + Math.max(0, accumulatedTerrainAdjustmentMiles);
        if (isNaN(adjustedTripDistanceMiles) || adjustedTripDistanceMiles < 0) adjustedTripDistanceMiles = 0;

        const rawAmbientCelsius = getParam('k46');
        let tempFahrenheit = "--°F";
        if (rawAmbientCelsius !== null) {
            tempFahrenheit = (Math.round((rawAmbientCelsius * 9 / 5) + 32) + 1) + "°F";
        }

        let elevationDisplay = "-- ft";
        if (rawAltitudeMeters !== null) {
            const trueFeet = (rawAltitudeMeters * 3.28084) + 104;
            elevationDisplay = Math.round(trueFeet) + " ft";
        }

        const rawBearing = getParam('kff123b');
        let compassHeading = "--";
        if (rawBearing !== null) {
            currentHeading = ((rawBearing % 360) + 360) % 360;
            const directions = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
            const index = Math.round(((rawBearing % 360) / 45)) % 8;
            compassHeading = directions[index];
        }

        const latIn = getParam('kff1006');
        if (latIn !== null && latIn !== 0) currentLat = latIn;

        const lonIn = getParam('kff1005');
        if (lonIn !== null && lonIn !== 0) currentLon = lonIn;

        const telemetryData = {
            distance: adjustedTripDistanceMiles.toFixed(1) + " mi",
            speed: Math.round(speedMph) + " mph",
            elevation: elevationDisplay,
            temperature: tempFahrenheit,
            compass: compassHeading,
            heading: currentHeading,
            lat: currentLat,
            lon: currentLon,
            tripMilesRaw: adjustedTripDistanceMiles,
            actualSessionMilesRaw: trueSessionMiles,
            shiftSeconds: shiftDurationSeconds,
            rawSpeed: speedMph,
            tax: "$" + taxSaved.toFixed(2)
        };

        io.emit('telemetry_update', telemetryData);
        res.send('OK!');
    } catch (liveError) {
        console.error('Error handling live Torque packet:', liveError.message);
        res.send('OK!');
    }
});

// =========================================================================
// AI OFFER CARD PARSER (/parse-offer) - SEASONAL + DISAMBIGUATION
// =========================================================================
app.post('/parse-offer', async (req, res) => {
    try {
        const { imageBase64, appHint } = req.body;
        if (!imageBase64) {
            return res.status(400).json({ error: 'No image provided' });
        }

        const cleanBase64 = String(imageBase64)
            .replace(/^data:image\/\w+;base64,/, '')
            .replace(/\s+/g, '');

        const seasonal = getSeasonalContext();
        const model = genAI.getGenerativeModel({ model: GEMINI_MODEL_NAME });

        const prompt = `Analyze this gig delivery offer card or order details screenshot from one of these platforms:
DoorDash, Uber Eats, Instacart, Amazon Flex, Shipt, or Roadie.

This screenshot could be EITHER:
A) An initial offer acceptance card (showing payout price, distance miles, and merchant).
B) An order items / itemized shopping list screen (showing food/grocery items).

### ACTIVE SEASONAL CONTEXT:
- Current Season: ${seasonal.season}
- Guidance: ${seasonal.guidance}

### APP CLASSIFICATION RULES (CRITICAL FOR TEXT-ONLY / CROPPED SCREENSHOTS):
- "Instacart": Shop & Deliver, batch, aisle numbers, replacements/refunds, checkout with card, "X items / Y units", or grocery/retailer cards without block/station wording.
- "Amazon Flex": Time-windowed blocks (e.g. "2 hr", "3 hr"), station/warehouse pickup, route codes, package counts, QR scan check-ins, or Whole Foods/Amazon Fresh block offers.
- "UNKNOWN": Use ONLY when the image is an itemized list or partial screen with NO visible app header, logo, or platform-specific UI cues. Do NOT guess "Amazon Flex" for a plain grocery list.

### ATTITUDE, PERSONA & SLANG INSTRUCTIONS:
- Channel a fast-paced, wild, frantic, hysterical modern comedian like Robin Williams style delivery with high energy, modern references, and R-rated humor allowed.
- Direct your roasts and critical attitude strictly at the GIG APP (e.g., DoorDash, Uber Eats, Instacart) for lowballing base pay or sending garbage algorithms—DO NOT blame store or restaurant workers.
- Use hilarious store slang terms when referencing merchants, e.g.:
  - Wingstop -> "WingSchlop"
  - McDonald's -> "MickeySneeze"
  - Taco Bell -> "Taco Smell"
  - Burger King -> "Burger Schwing"
  - Chick-fil-A -> "Sic-Filet"
  - Jack in the Box -> "Jack in the Whack"

### MILEAGE & PAY THRESHOLD RULES:
1. Low Dollar-Per-Mile Floor: ANY offer paying under $1.00 per mile (Payout < Miles, e.g. $6.58 for 7.0 mi) CANNOT be a BANGER or SOLID. It must be ranked "MEH", "DESPERATE", "SCARY", or "SUS!".

### CRITICAL SHOPPING / GROCERY RULE ($1/ITEM THRESHOLD):
For Shop & Deliver, Grocery, Instacart, or Shipt orders where an item count is present:
- Factor in time effort based on item count alongside payout vs miles.
- A payout rate of at least $1.00 per item (Payout >= Item Count) is required for a large shop to be considered "SOLID" or "BANGER!".
- If an order has a high item count (e.g., 20+ items) and pays LESS than $1.00 per item, rank it "MEH", "DESPERATE", or "SUS!".

### GENERAL RANKING RULES:
1. "BANGER!" - Minimum payout $17.00+, high pay-per-mile ($2.49+/mile), AND for shops ~$1.00/item.
2. "SOLID" - Fair payout ($1.50 - $2.00/mile), reasonable distance, and for shops ~$1.00/item.
3. "MEH" - Borderline payout ($1.00 - $1.50/mile) or grocery shop under $1.00/item despite decent mileage.
4. "DESPERATE" - Under $1.00/mile, high item count for tiny pay, or bad time commitment (can use "SCARY" or "GHOST TOWN").
5. "SUS!" - Major red flags or multi-stop nightmare.

Extract the details and return ONLY a valid JSON object with no markdown formatting:
{
  "app_name": "DoorDash | Uber Eats | Instacart | Amazon Flex | Shipt | Roadie | UNKNOWN",
  "merchant": "Store or Restaurant Name",
  "pay": 0.00,
  "miles": 0.0,
  "tip": 0.00,
  "stops": 1,
  "is_alcohol": false,
  "is_shop_and_deliver": false,
  "is_shopping": false,
  "item_count": 0,
  "items": [],
  "total_calories": 0,
  "total_protein": 0,
  "estimated_price": 0.00,
  "rank": "BANGER! | SOLID | MEH | DESPERATE | SCARY | SUS!",
  "reason": "Short 5 word or less sentence funny/punchy/smart explanation with attitude"
}

Rules:
1. "pay" is the total earnings payout shown on an offer card; if none is visible, set 0.00.
2. "miles" is the distance miles shown on an offer card; if none is visible, set 0.0.
3. "merchant" is the pickup store/restaurant; if unknown, set "".
4. "stops" is the number of pickups + dropoffs / order stops.
5. "is_alcohol" is true if alcohol, wine, beer, restricted item, or ID verification is required.
6. "is_shop_and_deliver" is true if red card shopping, grocery picking, shop & deliver, or Instacart/Shipt shopping is required.
7. "is_shopping" is true for Instacart/Shipt or grocery/retail/store Shop & Deliver runs.
8. "item_count" is the total number of items shown if it is a shop & deliver or grocery order.
9. "items" is an array of strings containing ONLY the primary food menu items or grocery items with quantities.
10. "total_calories" is the estimated total calorie count for all items combined.
11. "total_protein" is the estimated total protein content in grams (integer) combined for all items combined.
12. "estimated_price" is the estimated total retail price as a float.
13. "rank" MUST follow the ranking rules, mileage floor, and $1/item threshold.
14. "reason" MUST be a single punchy, funny, witty 5 word max sentence matching the ACTIVE SEASONAL CONTEXT above (never stale past holidays), Robin Williams energy, R-rated allowed.
15. If no app header/logo/platform cue is visible on a text-only or itemized list, set "app_name" to "UNKNOWN".`;

        const imageParts = [{ inlineData: { data: cleanBase64, mimeType: 'image/png' } }];
        const result = await model.generateContent([prompt, ...imageParts]);
        const responseText = result.response.text();

        const jsonMatch = responseText.match(/\{[\s\S]*\}/);
        if (!jsonMatch) {
            throw new Error('Gemini response did not contain JSON');
        }

        const parsedData = JSON.parse(jsonMatch[0]);

        const hintedApp = appHint ? normalizeAppName(appHint, 'UNKNOWN') : 'UNKNOWN';
        const detectedApp = normalizeAppName(parsedData.app_name, 'DoorDash');
        const appName = detectedApp !== 'UNKNOWN'
            ? detectedApp
            : (hintedApp !== 'UNKNOWN' ? hintedApp : 'UNKNOWN');

        const merchant = (parsedData.merchant || '').toUpperCase();
        const payNum = parseFloat(parsedData.pay || 0);
        const milesNum = parseFloat(parsedData.miles || 0);
        const tipNum = parseFloat(parsedData.tip || 0);

        const aiRank = (parsedData.rank || 'MEH').toUpperCase();
        const reason = parsedData.reason || `Ranked ${aiRank} by AI offer parser.`;

        const parsedItems = Array.isArray(parsedData.items)
            ? parsedData.items.map(i => String(i).trim()).filter(Boolean)
            : [];

        const totalCalories = parseInt(parsedData.total_calories || 0, 10) || 0;
        const totalProtein = parseInt(parsedData.total_protein || 0, 10) || 0;
        const estimatedPrice = parseFloat(parsedData.estimated_price || 0).toFixed(2);

        const isShoppingRun = Boolean(
            parsedData.is_shopping ||
            parsedData.is_shop_and_deliver ||
            ['Instacart', 'Shipt'].includes(appName)
        );
        const orderStatus = isShoppingRun ? 'SHOPPING' : 'DELIVERING';

        if (payNum > 0 || milesNum > 0) {
            const effectiveApp = appName === 'UNKNOWN' ? 'DoorDash' : appName;
            const friction = {
                stops: parseInt(parsedData.stops || 1, 10) || 1,
                is_alcohol: Boolean(parsedData.is_alcohol),
                is_shop_and_deliver: Boolean(parsedData.is_shop_and_deliver),
                item_count: parseInt(parsedData.item_count || 0, 10) || 0
            };

            const pay = payNum.toFixed(2);
            const miles = milesNum.toFixed(1);
            const theme = APP_THEMES[effectiveApp] || { color: "#FF3008", logoFilename: "dd logo.png" };

            const offerRecord = {
                id: Date.now(),
                appName: effectiveApp,
                merchant: merchant || "DELIVERY OFFER",
                pay: payNum,
                miles: milesNum,
                tip: tipNum,
                rank: aiRank,
                reason,
                friction,
                orderStatus,
                items: parsedItems,
                totalCalories,
                totalProtein,
                estimatedPrice: parseFloat(estimatedPrice),
                timestamp: new Date().toISOString()
            };

            const { newGrandTotal, newTotalMiles, itemsPayload } = await enqueueDropboxMutation(async () => {
                const currentStats = { ...getDefaultStats(), ...(await getShiftStatsFromDropbox()) };

                const baseGrandTotal = parseFloat(currentStats.grand_total || 0);
                const baseTotalMiles = parseFloat(currentStats.total_miles || 0);

                const existingGrandTotal = await readDropboxFloat('/total.txt', baseGrandTotal);
                const existingTotalMiles = await readDropboxFloat('/miles.txt', baseTotalMiles);

                const nextGrandTotal = (existingGrandTotal + payNum).toFixed(2);
                const nextTotalMiles = (existingTotalMiles + milesNum).toFixed(1);

                currentStats.grand_total = nextGrandTotal;
                currentStats.total_miles = nextTotalMiles;
                currentStats.last_offer = {
                    appName: effectiveApp,
                    merchant: merchant || "DELIVERY OFFER",
                    pay: `$${pay}`,
                    miles,
                    rank: aiRank,
                    reason,
                    friction,
                    orderStatus,
                    items: parsedItems,
                    totalCalories,
                    totalProtein,
                    estimatedPrice: `$${estimatedPrice}`,
                    themeColor: theme.color,
                    logoFilename: theme.logoFilename
                };

                if (tipNum > 0) {
                    currentStats.app_tips = (parseFloat(currentStats.app_tips || 0) + tipNum).toFixed(2);
                }

                currentStats.offer_history.push(offerRecord);
                currentStats.lastUpdated = new Date().toISOString();

                cachedShiftStats = currentStats;
                syncToteboardStateFromStats(cachedShiftStats);

                const shopEntries = normalizeShopEntries(parsedItems);
                const nextItemsPayload = {
                    status: orderStatus,
                    merchant: merchant || "DELIVERY OFFER",
                    appName: effectiveApp,
                    items: parsedItems,
                    shopEntries,
                    shopStartedAt: isShoppingRun ? Date.now() : null,
                    shopBonusSeconds: 0,
                    totalCalories,
                    totalProtein,
                    estimatedPrice: parseFloat(estimatedPrice)
                };
                cachedShopState = nextItemsPayload;

                const currentOfferPayload = {
                    pay: `$${pay}`,
                    miles,
                    merchant: merchant || "DELIVERY OFFER",
                    rank: aiRank,
                    reason,
                    timestamp: Date.now()
                };

                const filesToUpload = [
                    { name: 'current_offer.txt', content: `$${pay}` },
                    { name: 'offer_miles.txt', content: miles },
                    { name: 'merchant_name.txt', content: merchant || "DELIVERY OFFER" },
                    { name: 'offer_rank.txt', content: aiRank },
                    { name: 'current_offer.json', content: JSON.stringify(currentOfferPayload, null, 2) },
                    { name: 'total.txt', content: `$${nextGrandTotal}` },
                    { name: 'miles.txt', content: nextTotalMiles },
                    { name: 'current_items.json', content: JSON.stringify(nextItemsPayload, null, 2) },
                    { name: 'shift_stats.json', content: JSON.stringify(currentStats, null, 2) }
                ];

                for (const file of filesToUpload) {
                    await uploadToDropbox(file.name, file.content);
                }

                await appendOfferArchiveLine(offerRecord);
                return { newGrandTotal: nextGrandTotal, newTotalMiles: nextTotalMiles, itemsPayload: nextItemsPayload };
            });

            if (appName !== 'UNKNOWN') {
                await copyDropboxLogo(theme.logoFilename);
            }
            io.emit('items_update', itemsPayload);

            return res.json({
                status: 'success',
                type: 'OFFER_CARD',
                data: {
                    appName: effectiveApp,
                    merchant: merchant || "DELIVERY OFFER",
                    pay: `$${pay}`,
                    miles,
                    rank: aiRank,
                    reason,
                    friction,
                    orderStatus,
                    items: parsedItems,
                    totalCalories,
                    totalProtein,
                    estimatedPrice: `$${estimatedPrice}`,
                    newGrandTotal: `$${newGrandTotal}`,
                    newTotalMiles
                }
            });
        } else {
            const existingItemsObj = await getCurrentItemsFromDropbox();
            const existingEntries = normalizeShopEntries(
                Array.isArray(existingItemsObj.shopEntries) && existingItemsObj.shopEntries.length > 0
                    ? existingItemsObj.shopEntries
                    : existingItemsObj.items
            );
            const mergedItems = Array.isArray(existingItemsObj.items) ? [...existingItemsObj.items] : [];

            parsedItems.forEach(newItem => {
                const clean = newItem.trim();
                if (clean && !mergedItems.includes(clean)) {
                    mergedItems.push(clean);
                    existingEntries.push({
                        id: `item_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
                        name: clean,
                        status: 'pending',
                        subName: null,
                        updatedAt: null
                    });
                }
            });

            const cumulativeCalories = (existingItemsObj.totalCalories || 0) + totalCalories;
            const cumulativeProtein = (existingItemsObj.totalProtein || 0) + totalProtein;
            const cumulativePrice = (parseFloat(existingItemsObj.estimatedPrice || 0) + parseFloat(estimatedPrice)).toFixed(2);

            const preservedAppName = appName !== 'UNKNOWN'
                ? appName
                : (existingItemsObj.appName || cachedShopState.appName || '');

            const shouldStartTimer = isShoppingRun && (!existingItemsObj.shopStartedAt || existingItemsObj.status !== 'SHOPPING');
            const itemsPayload = {
                ...existingItemsObj,
                appName: preservedAppName,
                status: isShoppingRun ? 'SHOPPING' : (existingItemsObj.status || orderStatus),
                items: mergedItems,
                shopEntries: existingEntries,
                shopStartedAt: shouldStartTimer ? Date.now() : (existingItemsObj.shopStartedAt || null),
                shopBonusSeconds: shouldStartTimer ? 0 : (existingItemsObj.shopBonusSeconds || 0),
                totalCalories: cumulativeCalories,
                totalProtein: cumulativeProtein,
                estimatedPrice: parseFloat(cumulativePrice)
            };

            cachedShopState = itemsPayload;
            await uploadToDropbox('current_items.json', JSON.stringify(itemsPayload, null, 2));
            io.emit('items_update', itemsPayload);

            return res.json({
                status: 'success',
                type: 'ITEMS_ONLY',
                data: {
                    orderStatus: itemsPayload.status,
                    appName: preservedAppName,
                    items: mergedItems,
                    totalCalories: cumulativeCalories,
                    totalProtein: cumulativeProtein,
                    estimatedPrice: `$${cumulativePrice}`
                }
            });
        }
    } catch (err) {
        console.error('AI Offer Parsing Error Detail:', err.message || err);
        res.status(500).json({ error: 'Failed to parse offer card screenshot', details: err.message });
    }
});

// =========================================================================
// REMOVE LAST OFFER ENDPOINT (/remove-offer)
// =========================================================================
app.post('/remove-offer', async (req, res) => {
    try {
        const result = await enqueueDropboxMutation(async () => {
            const currentStats = { ...getDefaultStats(), ...(await getShiftStatsFromDropbox()) };

            if (!currentStats.offer_history || currentStats.offer_history.length === 0) {
                return {
                    status: 'error',
                    message: 'No recent offer found in history to remove.'
                };
            }

            const lastOffer = currentStats.offer_history.pop();

            const baseGrandTotal = parseFloat(currentStats.grand_total || 0);
            const baseTotalMiles = parseFloat(currentStats.total_miles || 0);

            const existingGrandTotal = await readDropboxFloat('/total.txt', baseGrandTotal);
            const existingTotalMiles = await readDropboxFloat('/miles.txt', baseTotalMiles);

            const newGrandTotal = Math.max(0, existingGrandTotal - lastOffer.pay).toFixed(2);
            const newTotalMiles = Math.max(0, existingTotalMiles - lastOffer.miles).toFixed(1);

            currentStats.grand_total = newGrandTotal;
            currentStats.total_miles = newTotalMiles;
            if (lastOffer.tip > 0) {
                currentStats.app_tips = Math.max(0, parseFloat(currentStats.app_tips || 0) - lastOffer.tip).toFixed(2);
            }
            currentStats.lastUpdated = new Date().toISOString();

            cachedShiftStats = currentStats;
            syncToteboardStateFromStats(cachedShiftStats);

            const emptyItemsObject = getDefaultItemsPayload();
            cachedShopState = emptyItemsObject;

            const emptyOfferObject = {
                pay: "$0.00",
                miles: "0.0",
                merchant: "[CANCELED]",
                rank: "NONE",
                reason: "",
                timestamp: Date.now()
            };

            const filesToUpload = [
                { name: 'current_offer.txt', content: '$0.00' },
                { name: 'offer_miles.txt', content: '0.0' },
                { name: 'merchant_name.txt', content: '[CANCELED]' },
                { name: 'offer_rank.txt', content: 'NONE' },
                { name: 'current_offer.json', content: JSON.stringify(emptyOfferObject, null, 2) },
                { name: 'total.txt', content: `$${newGrandTotal}` },
                { name: 'miles.txt', content: newTotalMiles },
                { name: 'current_items.json', content: JSON.stringify(emptyItemsObject, null, 2) },
                { name: 'shift_stats.json', content: JSON.stringify(currentStats, null, 2) }
            ];

            for (const file of filesToUpload) {
                await uploadToDropbox(file.name, file.content);
            }

            io.emit('items_update', emptyItemsObject);

            return {
                status: 'success',
                message: `Removed $${lastOffer.pay.toFixed(2)} / ${lastOffer.miles} mi (${lastOffer.merchant})`,
                data: {
                    removedOffer: lastOffer,
                    newGrandTotal: `$${newGrandTotal}`,
                    newTotalMiles
                }
            };
        });

        res.json(result);
    } catch (err) {
        console.error('Remove Offer Error:', err.message || err);
        res.status(500).json({ error: 'Failed to remove last offer', details: err.message });
    }
});

// =========================================================================
// MANUAL TIP RECEIVER (/add-tip)
// =========================================================================
app.post('/add-tip', async (req, res) => {
    try {
        const { amount } = req.body;
        const tipAmount = parseFloat(amount || 0);

        if (isNaN(tipAmount) || tipAmount <= 0) {
            return res.status(400).json({ error: 'Invalid tip amount' });
        }

        const payload = await enqueueDropboxMutation(async () => {
            const currentStats = { ...getDefaultStats(), ...(await getShiftStatsFromDropbox()) };

            const updatedAppTips = (parseFloat(currentStats.app_tips || 0) + tipAmount).toFixed(2);
            const updatedGrandTotal = (parseFloat(currentStats.grand_total || 0) + tipAmount).toFixed(2);

            currentStats.app_tips = updatedAppTips;
            currentStats.grand_total = updatedGrandTotal;
            currentStats.lastUpdated = new Date().toISOString();

            cachedShiftStats = currentStats;
            syncToteboardStateFromStats(cachedShiftStats);

            await uploadToDropbox('shift_stats.json', JSON.stringify(currentStats, null, 2));

            return {
                app_tips: updatedAppTips,
                stream_tips: currentStats.stream_tips || "0.00",
                grand_total: `$${updatedGrandTotal}`
            };
        });

        res.json({ status: 'success', data: payload });
    } catch (err) {
        console.error('Add Tip Error:', err.message || err);
        res.status(500).json({ error: 'Failed to record tip' });
    }
});

// =========================================================================
// PAPA GIGS TOTE BOARD, SHORTCUT TIPS & YOUTUBE CHAT RECAP ENDPOINTS
// =========================================================================
app.post('/api/donations/shortcut', async (req, res) => {
    try {
        const { amount, donor } = req.body || {};
        const tipAmount = parseFloat(amount || 0);

        if (isNaN(tipAmount) || tipAmount <= 0) {
            return res.status(400).json({ error: 'Invalid tip amount' });
        }

        await enqueueDropboxMutation(async () => {
            const latest = { ...getDefaultStats(), ...(await getShiftStatsFromDropbox()) };
            latest.grand_total = (parseFloat(latest.grand_total || 0) + tipAmount).toFixed(2);
            latest.lastUpdated = new Date().toISOString();
            cachedShiftStats = latest;
            await uploadToDropbox('shift_stats.json', JSON.stringify(latest, null, 2));
        });

        const updatedPayload = await ytTracker.recordShortcutTip({
            amount: tipAmount,
            donor: donor || 'Supporter'
        });

        res.json({ status: 'success', data: updatedPayload });
    } catch (err) {
        console.error('Shortcut tip error:', err.message || err);
        res.status(500).json({ error: 'Failed to record shortcut tip' });
    }
});

app.get('/api/toteboard', async (req, res) => {
    try {
        const stats = await getShiftStatsFromDropbox();
        cachedShiftStats = { ...getDefaultStats(), ...stats };
        syncToteboardStateFromStats(cachedShiftStats);

        const trackerPayload = ytTracker.buildToteboardPayload();
        res.json(buildCanonicalToteboardResponse(cachedShiftStats, trackerPayload));
    } catch (err) {
        console.error('Tote board stats fetch error:', err.message || err);
        res.status(500).json({ error: 'Failed to fetch tote board metrics' });
    }
});

app.post('/api/toteboard/adjust', async (req, res) => {
    try {
        if (SHOP_CONTROL_KEY) {
            const providedKey = req.query.key || req.headers['x-shop-key'] || (req.body && req.body.key);
            if (providedKey !== SHOP_CONTROL_KEY) {
                return res.status(401).json({ ok: false, error: 'Unauthorized' });
            }
        }
        const { type, delta, donor = 'Adjustment' } = req.body || {};
        const numDelta = Number(delta);
        if (!Number.isFinite(numDelta) || numDelta === 0) {
            return res.status(400).json({ error: 'Invalid delta' });
        }

        const result = await enqueueDropboxMutation(async () => {
            const currentStats = { ...getDefaultStats(), ...(await getShiftStatsFromDropbox()) };
            if (type === 'superchat') {
                toteboardState.superchats = Math.max(0, Number(((toteboardState.superchats || 0) + numDelta).toFixed(2)));
            } else if (type === 'donation' || type === 'shortcut_donation') {
                toteboardState.shortcut_donations = Math.max(0, Number(((toteboardState.shortcut_donations || 0) + numDelta).toFixed(2)));
            } else if (type === 'member' || type === 'membership') {
                toteboardState.members = Math.max(0, Math.round((toteboardState.members || 0) + numDelta));
            } else if (type === 'jewel') {
                toteboardState.jewels = Math.max(0, Math.round((toteboardState.jewels || 0) + numDelta));
            } else {
                return { error: 'Unsupported adjustment type', statusCode: 400 };
            }

            currentStats.other_donations = Number(toteboardState.shortcut_donations || 0).toFixed(2);
            currentStats.shortcut_donations = Number(currentStats.other_donations);
            currentStats.superchats = Number(toteboardState.superchats || 0).toFixed(2);
            currentStats.members = Math.round(Number(toteboardState.members || 0));
            currentStats.jewels = Math.round(Number(toteboardState.jewels || 0));
            currentStats.lastUpdated = new Date().toISOString();

            cachedShiftStats = currentStats;
            await uploadToDropbox('shift_stats.json', JSON.stringify(cachedShiftStats, null, 2));

            const trackerPayload = ytTracker.buildToteboardPayload();
            const canonical = buildCanonicalToteboardResponse(currentStats, trackerPayload);
            return { canonical };
        });

        if (result.error) {
            return res.status(result.statusCode || 400).json({ error: result.error });
        }

        io.emit('toteboard_update', result.canonical);
        res.json({ status: 'success', toteboard: result.canonical, donor });
    } catch (err) {
        console.error('Tote board adjust error:', err.message || err);
        res.status(500).json({ error: 'Failed to adjust toteboard' });
    }
});

app.post('/api/toteboard/add-donation', async (req, res) => {
    try {
        const { type, amount, donor, giftedCount } = req.body || {};
        const addAmount = parseFloat(amount || 0);

        if (isNaN(addAmount) || addAmount <= 0) {
            return res.status(400).json({ error: 'Invalid donation amount' });
        }

        const currentStats = { ...getDefaultStats(), ...(await getShiftStatsFromDropbox()) };

        if (type === 'app_tip') {
            await enqueueDropboxMutation(async () => {
                const latest = { ...getDefaultStats(), ...(await getShiftStatsFromDropbox()) };
                latest.app_tips = (parseFloat(latest.app_tips || 0) + addAmount).toFixed(2);
                latest.lastUpdated = new Date().toISOString();
                cachedShiftStats = latest;
                syncToteboardStateFromStats(cachedShiftStats);
                await uploadToDropbox('shift_stats.json', JSON.stringify(latest, null, 2));
            });
            const trackerPayload = ytTracker.buildToteboardPayload();
            const canonical = buildCanonicalToteboardResponse(cachedShiftStats, trackerPayload);
            io.emit('toteboard_update', canonical);
            return res.json({ status: 'success', data: cachedShiftStats, toteboard: canonical });
        }

        if (type === 'superchat') {
            cachedShiftStats.grand_total = (parseFloat(currentStats.grand_total || 0) + addAmount).toFixed(2);
            const payload = await ytTracker.recordDonationAdjustment({
                type: 'superchat',
                amount: addAmount,
                donor: donor || 'Supporter'
            });
            const canonical = buildCanonicalToteboardResponse(cachedShiftStats, payload);
            io.emit('toteboard_update', canonical);
            return res.json({ status: 'success', data: cachedShiftStats, toteboard: canonical });
        }

        if (type === 'jewel') {
            const payload = await ytTracker.recordDonationAdjustment({
                type: 'jewel',
                amount: parseInt(addAmount, 10) || 1,
                donor: donor || 'Supporter'
            });
            const canonical = buildCanonicalToteboardResponse(cachedShiftStats, payload);
            io.emit('toteboard_update', canonical);
            return res.json({ status: 'success', data: cachedShiftStats, toteboard: canonical });
        }

        if (type === 'member' || type === 'membership') {
            const count = Math.max(1, parseInt(giftedCount || addAmount || 1, 10) || 1);
            const payload = await ytTracker.recordDonationAdjustment({
                type: 'member',
                amount: count,
                donor: donor || 'Supporter',
                giftedCount: parseInt(giftedCount || 0, 10) || 0
            });
            await enqueueDropboxMutation(async () => {
                const latest = { ...getDefaultStats(), ...(await getShiftStatsFromDropbox()) };
                const trackerMembers = payload && payload.members !== undefined ? parseInt(payload.members, 10) : NaN;
                const stateMembers = parseInt(toteboardState.members, 10);
                const nextMembers = Number.isFinite(trackerMembers)
                    ? Math.max(0, trackerMembers)
                    : (Number.isFinite(stateMembers)
                        ? Math.max(0, stateMembers)
                        : Math.max(0, Math.round(Number(latest.members || 0))));
                toteboardState.members = nextMembers;
                latest.members = nextMembers;
                latest.lastUpdated = new Date().toISOString();
                cachedShiftStats = latest;
                await uploadToDropbox('shift_stats.json', JSON.stringify(latest, null, 2));
            });
            const canonical = buildCanonicalToteboardResponse(cachedShiftStats, payload);
            io.emit('toteboard_update', canonical);
            return res.json({ status: 'success', data: cachedShiftStats, toteboard: canonical });
        }

        if (type === 'sub' || type === 'subscriber') {
            await enqueueDropboxMutation(async () => {
                const latest = { ...getDefaultStats(), ...(await getShiftStatsFromDropbox()) };
                latest.subs = parseInt(latest.subs || 0, 10) + (parseInt(addAmount, 10) || 0);
                if (latest.shift_start_subs !== undefined && latest.shift_start_subs !== null) {
                    latest.shift_start_subs = parseInt(latest.shift_start_subs, 10) - (parseInt(addAmount, 10) || 0);
                }
                latest.lastUpdated = new Date().toISOString();
                cachedShiftStats = latest;
                await uploadToDropbox('shift_stats.json', JSON.stringify(latest, null, 2));
            });
            const trackerPayload = ytTracker.buildToteboardPayload();
            const canonical = buildCanonicalToteboardResponse(cachedShiftStats, trackerPayload);
            io.emit('toteboard_update', canonical);
            return res.json({ status: 'success', data: cachedShiftStats, toteboard: canonical });
        }

        cachedShiftStats.grand_total = (parseFloat(currentStats.grand_total || 0) + addAmount).toFixed(2);
        const payload = await ytTracker.recordDonationAdjustment({
            type: 'donation',
            amount: addAmount,
            donor: donor || 'Supporter'
        });
        const canonical = buildCanonicalToteboardResponse(cachedShiftStats, payload);
        io.emit('toteboard_update', canonical);

        res.json({ status: 'success', data: cachedShiftStats, toteboard: canonical });
    } catch (err) {
        console.error('Tote board add donation error:', err.message || err);
        res.status(500).json({ error: 'Failed to add donation' });
    }
});

app.post('/api/toteboard/reset', async (req, res) => {
    try {
        const resetStats = await executeShiftReset();
        await ytTracker.resetShiftStats();
        io.emit('items_update', getDefaultItemsPayload());
        console.log('[Tote Board Reset] Cleared shift earnings, chat/recap stats & offer history (Car telemetry untouched)');
        res.json({ status: 'success', data: resetStats });
    } catch (err) {
        console.error('Tote board reset error:', err.message || err);
        res.status(500).json({ error: 'Failed to reset tote board' });
    }
});

app.post('/api/youtube/chat/start', async (req, res) => {
    try {
        let { liveChatId, videoId, resetPrevious } = req.body || {};
        if (!liveChatId && videoId) {
            liveChatId = await ytTracker.resolveLiveChatIdFromVideoId(videoId);
        }
        if (!liveChatId) {
            return res.status(400).json({ ok: false, error: 'Provide liveChatId or videoId' });
        }
        const status = ytTracker.startStream(liveChatId, {
            resetPrevious: resetPrevious !== undefined ? resetPrevious : 'auto'
        });
        res.json({ ok: true, ...status });
    } catch (err) {
        console.error('YouTube chat start error:', err.message || err);
        res.status(500).json({ ok: false, error: err.message });
    }
});

app.post('/api/youtube/chat/auto-start', async (req, res) => {
    try {
        const { resetPrevious } = req.body || {};
        const found = await ytTracker.findActiveOrUpcomingBroadcast();
        if (!found) {
            return res.status(404).json({
                ok: false,
                error: 'No active or upcoming YouTube live broadcast found'
            });
        }
        const started = ytTracker.startStream(found.activeLiveChatId, {
            resetPrevious: resetPrevious !== undefined ? resetPrevious : false
        });
        return res.json({
            ok: true,
            broadcastStatus: found.status,
            videoId: found.videoId,
            title: found.title,
            scheduledStartTime: found.scheduledStartTime,
            ...started
        });
    } catch (err) {
        console.error('[YT Auto-Start] Error:', err.message || err);
        return res.status(500).json({ ok: false, error: err.message });
    }
});

app.post('/api/youtube/chat/auto-start-key', async (req, res) => {
    try {
        const apiKey = process.env.YOUTUBE_API_KEY;
        const channelId = req.body?.channelId || YOUTUBE_CHANNEL_ID;
        if (!apiKey) {
            return res.status(400).json({ ok: false, error: 'Missing YOUTUBE_API_KEY' });
        }

        const searchUrl = new URL('https://www.googleapis.com/youtube/v3/search');
        searchUrl.searchParams.set('part', 'id,snippet');
        searchUrl.searchParams.set('channelId', channelId);
        searchUrl.searchParams.set('eventType', 'live');
        searchUrl.searchParams.set('type', 'video');
        searchUrl.searchParams.set('maxResults', '1');
        searchUrl.searchParams.set('key', apiKey);

        const searchRes = await fetch(searchUrl.toString());
        const searchData = await searchRes.json();
        if (!searchRes.ok) {
            return res.status(searchRes.status).json({
                ok: false,
                error: `YouTube search.list error: ${JSON.stringify(searchData)}`
            });
        }

        const item = searchData?.items?.[0];
        const videoId = item?.id?.videoId;
        if (!videoId) {
            return res.status(404).json({
                ok: false,
                error: 'No active public live stream found on channel right now.'
            });
        }

        const activeLiveChatId = await ytTracker.resolveLiveChatIdFromVideoId(videoId);
        const started = ytTracker.startStream(activeLiveChatId, {
            resetPrevious: req.body?.resetPrevious ?? false
        });

        return res.json({
            ok: true,
            broadcastStatus: 'live',
            videoId,
            title: item?.snippet?.title || '',
            ...started
        });
    } catch (err) {
        console.error('[YT Auto-Start Key] Error:', err.message || err);
        return res.status(500).json({ ok: false, error: err.message });
    }
});

app.post('/api/youtube/chat/stop', (req, res) => {
    ytTracker.stopStream();
    res.json({ ok: true, running: false });
});

app.get('/api/recap', (req, res) => {
    const topN = Math.max(1, Math.min(20, parseInt(req.query.top || '5', 10) || 5));
    res.json(ytTracker.getRecapData(topN));
});

// =========================================================================
// AUTOMATIC SCANNING/CHARGING DATA CLEANUP WATCHER
// =========================================================================
let lastCleanedStatus = "";

async function checkAndCleanScanningStatus() {
    try {
        const fileDownload = await dbx.filesDownload({ path: '/status.txt' });
        const contents = fileDownload.result.fileBinary
            ? Buffer.from(fileDownload.result.fileBinary).toString('utf-8')
            : String(fileDownload.result.fileBinary || '');

        const status = String(contents).trim().toLowerCase();

        if ((status === 'scanning' || status === 'charging') && lastCleanedStatus !== status) {
            lastCleanedStatus = status;

            const emptyItemsObject = getDefaultItemsPayload();
            cachedShopState = emptyItemsObject;

            const emptyOfferObject = {
                pay: "$0.00",
                miles: "0.0",
                merchant: "READY",
                rank: "NONE",
                reason: "",
                timestamp: Date.now()
            };

            const clearFiles = [
                { name: 'current_offer.txt', content: '$0.00' },
                { name: 'offer_miles.txt', content: '0.0' },
                { name: 'merchant_name.txt', content: 'READY' },
                { name: 'offer_rank.txt', content: 'NONE' },
                { name: 'current_offer.json', content: JSON.stringify(emptyOfferObject, null, 2) },
                { name: 'current_items.json', content: JSON.stringify(emptyItemsObject, null, 2) }
            ];

            for (const file of clearFiles) {
                await uploadToDropbox(file.name, file.content);
            }

            io.emit('items_update', emptyItemsObject);
        } else if (status !== 'scanning' && status !== 'charging') {
            lastCleanedStatus = status;
        }
    } catch (err) {
        // Silent catch if status.txt is momentarily locked or missing
    }
}

setInterval(checkAndCleanScanningStatus, 10000);

// =========================================================================
// NIGHTCRAWLER HUD // CHP GOLDEN GATE + NWS + USGS + GPS + SIRI RESPOND
// =========================================================================
const CHP_GG_CAD_URL =
    process.env.CHP_GG_CAD_URL ||
    'https://cad.chp.ca.gov/traffic.aspx?__EVENTTARGET=ddlComCenter&ddlComCenter=GGCC';
const CHP_POLL_INTERVAL_MS = 45000;
const NWS_POLL_INTERVAL_MS = 240000;
const USGS_POLL_INTERVAL_MS = 120000;
const NWS_USER_AGENT = process.env.NWS_USER_AGENT || 'PapaGigsNightcrawler/1.0 (contact@papagigs.local)';

let nightcrawlerState = {
    activeCall: null,
    chpFeed: [],
    nwsFeed: [],
    usgsFeed: [],
    lastPoll: null,
    lastError: null,
    nwsLastPoll: null,
    nwsError: null,
    usgsLastPoll: null,
    usgsError: null
};

const geocodeCache = new Map();

function haversineMiles(lat1, lon1, lat2, lon2) {
    const toRad = (d) => (d * Math.PI) / 180;
    const R = 3958.8;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function escapeXml(str = '') {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function clampWords(str = '', maxWords = 8) {
    const words = String(str).trim().split(/\s+/).filter(Boolean);
    return words.slice(0, maxWords).join(' ');
}

function parseSiriCall(rawText = '') {
    const cleaned = String(rawText)
        .replace(/^(hey siri[, ]*)?(i am |i'm |we are |we're )?(responding to|en route to|headed to|rolling to)\s+/i, '')
        .trim();

    const lower = cleaned.toLowerCase();
    let agency = 'CAD';
    let type = 'INCIDENT';

    if (/\b(fire|structure|brush|smoke|hazmat)\b/.test(lower)) {
        agency = 'FIRE';
        type = 'FIRE RESPONSE';
    } else if (/\b(collision|crash|accident|wreck|spinout|tc)\b/.test(lower)) {
        agency = 'CHP';
        type = 'COLLISION';
    } else if (/\b(medical|ems|ambulance|aid)\b/.test(lower)) {
        agency = 'EMS';
        type = 'MEDICAL AID';
    } else if (/\b(hazard|debris|stall|sigalert|closure|flood)\b/.test(lower)) {
        agency = 'CHP';
        type = 'ROAD HAZARD';
    }

    const areaMatch = cleaned.match(/\b(daly city|pacifica|south san francisco|san bruno|millbrae|burlingame|san mateo|colma|half moon bay|san francisco|oakland|marin)\b/i);
    const area = areaMatch ? areaMatch[1].toUpperCase() : 'BAY AREA';

    return {
        agency,
        type,
        detail: '',
        location: cleaned || 'ACTIVE SCENE',
        area,
        status: 'EN_ROUTE',
        time: new Date().toLocaleTimeString('en-US', {
            timeZone: 'America/Los_Angeles',
            hour: 'numeric',
            minute: '2-digit'
        }),
        source: 'SIRI'
    };
}

async function parseCallWithGemini(rawText, gps) {
    if (!process.env.GEMINI_API_KEY || process.env.USE_GEMINI_DISPATCH === 'false') {
        return null;
    }

    const prompt = [
        'Normalize this voice dispatch into JSON only.',
        'Keys:',
        '- agency: CAD shorthand (CHP|FIRE|EMS|PD|CAD)',
        '- type: CAD shorthand/code (short uppercase, e.g. DISTURBANCE, VEHICLE FIRE, COLLISION)',
        '- detail: 6-8 words of concrete spoken context when provided (no filler like "caller says" or "units responding"); empty string "" if none',
        '- location: street, highway, or cross-streets',
        '- area: uppercase city or corridor',
        '- status: EN_ROUTE',
        `GPS hint: ${gps?.lat ?? ''},${gps?.lon ?? ''}`,
        `Utterance: ${rawText}`
    ].join('\n');

    try {
        const model = genAI.getGenerativeModel({ model: GEMINI_MODEL_NAME });
        const result = await Promise.race([
            model.generateContent(prompt),
            new Promise((_, reject) => setTimeout(() => reject(new Error('Gemini timeout')), 9500))
        ]);
        const text = result?.response?.text?.() || '';
        const match = text.match(/\{[\s\S]*\}/);
        if (!match) return null;
        return JSON.parse(match[0]);
    } catch (err) {
        console.warn('[Siri Gemini Parser Fallback]:', err.message || err);
        return null;
    }
}

async function geocodeTarget(location, area) {
    const cleanedLoc = String(location || '')
        .replace(/^(fire|collision|crash|accident|hazard|medical|ems)\s+(in|on|at|near)\s+/i, '')
        .trim();

    const candidates = [
        [cleanedLoc, area, 'CA'].filter(Boolean).join(', '),
        [area, 'CA'].filter(Boolean).join(', ')
    ].filter((q, i, arr) => q && arr.indexOf(q) === i);

    for (const q of candidates) {
        if (geocodeCache.has(q)) return geocodeCache.get(q);
        try {
            const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(q)}`;
            const response = await fetch(url, {
                headers: { 'User-Agent': NWS_USER_AGENT },
                signal: AbortSignal.timeout(3000)
            });
            if (!response.ok) continue;
            const arr = await response.json();
            const hit = arr?.[0];
            if (!hit) continue;
            const coords = { lat: parseFloat(hit.lat), lon: parseFloat(hit.lon) };
            if (Number.isFinite(coords.lat) && Number.isFinite(coords.lon)) {
                geocodeCache.set(q, coords);
                return coords;
            }
        } catch (_) {}
    }
    return null;
}

function buildStaticRadarSvg(gps, target, call) {
    const w = 180;
    const h = 92;
    const hasBoth = gps && typeof gps.lat === 'number' && typeof gps.lon === 'number' && target;

    let carX = 42;
    let carY = 66;
    let pinX = 138;
    let pinY = 28;
    let distLabel = 'TRACKING';

    if (hasBoth) {
        const dLat = target.lat - gps.lat;
        const dLon = target.lon - gps.lon;
        const maxSpan = Math.max(Math.abs(dLat), Math.abs(dLon), 0.015);
        const nx = (dLon / maxSpan) * 44;
        const ny = -(dLat / maxSpan) * 24;
        carX = Math.round(90 - nx * 0.8);
        carY = Math.round(46 - ny * 0.8);
        pinX = Math.round(90 + nx * 0.8);
        pinY = Math.round(46 + ny * 0.8);
        const mi = haversineMiles(gps.lat, gps.lon, target.lat, target.lon);
        distLabel = `${mi.toFixed(1)} MI`;
    }

    const label = escapeXml(call.area || 'SECTOR');
    const svg = `
<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
  <rect width="${w}" height="${h}" rx="8" fill="#09101a"/>
  <path d="M0 23H${w}M0 46H${w}M0 69H${w}M45 0V${h}M90 0V${h}M135 0V${h}" stroke="#00e5ff" stroke-opacity="0.12" stroke-width="1"/>
  <circle cx="${pinX}" cy="${pinY}" r="18" fill="none" stroke="#ff2e3d" stroke-opacity="0.28" stroke-width="1.2"/>
  <line x1="${carX}" y1="${carY}" x2="${pinX}" y2="${pinY}" stroke="#00e5ff" stroke-width="1.6" stroke-dasharray="4 3" stroke-opacity="0.85"/>
  <circle cx="${carX}" cy="${carY}" r="4.5" fill="#00e5ff" stroke="#ffffff" stroke-width="1.5"/>
  <circle cx="${pinX}" cy="${pinY}" r="5" fill="#ff2e3d" stroke="#ffffff" stroke-width="1.5"/>
  <text x="8" y="14" fill="#9fb3c8" font-family="monospace" font-size="9">${label}</text>
  <text x="${w - 8}" y="${h - 8}" text-anchor="end" fill="#ffd447" font-family="monospace" font-size="9">${distLabel}</text>
</svg>`.trim();

    return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}

app.post('/api/nightcrawler/respond', async (req, res) => {
    try {
        if (NC_WEBHOOK_TOKEN) {
            const provided = req.headers['x-nc-token'] || req.headers['x-shop-key'] || (req.body && req.body.token);
            if (provided !== NC_WEBHOOK_TOKEN) {
                return res.status(401).json({ ok: false, error: 'Unauthorized' });
            }
        }

        const body = req.body || {};
        if (body.clear === true) {
            nightcrawlerState.activeCall = null;
            io.emit('nightcrawler_update', { activeCall: null, zoom: DEFAULT_MAP_ZOOM });
            return res.json({ ok: true, activeCall: null, zoom: DEFAULT_MAP_ZOOM });
        }

        const gps = getCruisingGpsPayload();
        const rawText = String(body.text || '').trim();
        const fallback = parseSiriCall(rawText);
        const ai = rawText ? await parseCallWithGemini(rawText, gps) : null;

        const cadType = clampWords(body.type || ai?.type || fallback.type || 'RESPONSE', 4).toUpperCase().slice(0, 60);
        const detail = clampWords(body.detail ?? ai?.detail ?? '', 8).slice(0, 100);
        const combinedType = detail ? `${cadType} · ${detail}` : cadType;

        const call = {
            agency: String(body.agency || ai?.agency || fallback.agency || 'CAD').slice(0, 60),
            type: combinedType.slice(0, 160),
            cadType,
            detail,
            location: String(body.location || ai?.location || fallback.location || 'ACTIVE SCENE').slice(0, 160),
            area: String(body.area || ai?.area || fallback.area || 'BAY AREA').slice(0, 60),
            status: body.status === 'ON_SCENE' ? 'ON_SCENE' : 'EN_ROUTE',
            time: String(body.time || fallback.time).slice(0, 20),
            source: ai ? 'SIRI+AI' : 'SIRI'
        };

        const targetCoords = await geocodeTarget(call.location, call.area);
        call.coords = targetCoords || null;
        call.mapUrl = buildStaticRadarSvg(gps, targetCoords, call);

        nightcrawlerState.activeCall = call;
        io.emit('nightcrawler_update', { activeCall: call, zoom: DEFAULT_MAP_ZOOM });
        return res.json({ ok: true, activeCall: call, zoom: DEFAULT_MAP_ZOOM });
    } catch (err) {
        console.error('[Nightcrawler Respond Error]:', err.message || err);
        return res.status(500).json({ ok: false, error: 'Failed to process response update' });
    }
});

function decodeHtmlEntityText(html = '') {
    return String(html)
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function parseChpGoldenGateHtml(html = '') {
    const rows = [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)];
    const incidents = [];
    let loggedSample = false;

    for (const match of rows) {
        const rawCells = [...match[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)]
            .map((m) => decodeHtmlEntityText(m[1]));

        const cells = rawCells.filter(Boolean);
        if (cells.length < 2) continue;

        const joined = cells.join(' ');
        if (
            /^details$/i.test(cells[0]) &&
            /location desc/i.test(joined)
        ) {
            continue;
        }

        const timeIdx = cells.findIndex((c) => /\b\d{1,2}:\d{2}\s*(AM|PM)?\b/i.test(c));
        if (timeIdx === -1) {
            if (!loggedSample && cells.some((c) => /collision|hazard|flood|sigalert|closure|mph/i.test(c))) {
                console.warn('[CHP Parser Sample - No Time]:', rawCells);
                loggedSample = true;
            }
            continue;
        }

        const time = cells[timeIdx];
        const beforeTime = cells.slice(0, timeIdx).filter((c) => !/^details$/i.test(c));
        const afterTime = cells.slice(timeIdx + 1);

        const lastCell = afterTime.length > 0 ? afterTime[afterTime.length - 1] : '';
        const area =
            lastCell && !/^(details|media)$/i.test(lastCell) && !/\b\d{1,2}:\d{2}\b/.test(lastCell)
                ? lastCell
                : (beforeTime.find((c) => !/^\d+$/.test(c)) || 'GOLDEN GATE');

        const middleCells = afterTime.length > 1 ? afterTime.slice(0, -1) : afterTime;
        const incidentId = beforeTime.find((c) => /^\d+$/.test(c)) || '';
        const rawType = middleCells[0] || 'INCIDENT';
        const type = incidentId ? `${incidentId} · ${rawType}` : rawType;
        const location = middleCells.slice(1).join(' · ') || middleCells[0] || '';

        if (
            !location ||
            /^media$/i.test(location) ||
            /master flood log|\*\*\* flood log/i.test(location)
        ) {
            continue;
        }

        incidents.push({ area, time, type, location });
    }

    if (incidents.length === 0 && rows.length > 0) {
        console.warn(`[CHP Parser] ${rows.length} <tr> rows seen, 0 matched. Sample row:`, rows[0][1].slice(0, 400));
    }

    return incidents.slice(0, 40);
}

async function pollChpGoldenGateFeed() {
    try {
        const response = await fetch(CHP_GG_CAD_URL, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (compatible; PapaGigsNightcrawler/1.0)',
                'Accept': 'text/html,application/xhtml+xml'
            },
            signal: AbortSignal.timeout(12000)
        });
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }

        const html = await response.text();
        const parsed = parseChpGoldenGateHtml(html);
        if (parsed.length > 0) {
            nightcrawlerState.chpFeed = parsed;
        }
        nightcrawlerState.lastPoll = new Date().toISOString();
        nightcrawlerState.lastError = parsed.length === 0 ? `Parsed 0 rows (htmlLen=${html.length})` : null;
        io.emit('chp_feed', nightcrawlerState.chpFeed);
    } catch (err) {
        nightcrawlerState.lastError = err.message || String(err);
    }
}

async function pollNwsAlertsFeed() {
    try {
        const lat = Number.isFinite(currentLat) ? currentLat.toFixed(4) : '37.6017';
        const lon = Number.isFinite(currentLon) ? currentLon.toFixed(4) : '-122.4868';
        const url = `https://api.weather.gov/alerts/active?point=${lat},${lon}`;

        const response = await fetch(url, {
            headers: {
                'User-Agent': NWS_USER_AGENT,
                'Accept': 'application/geo+json,application/json'
            },
            signal: AbortSignal.timeout(12000)
        });
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }

        const data = await response.json();
        const features = Array.isArray(data?.features) ? data.features : [];
        const alerts = features.slice(0, 15).map((f, idx) => {
            const props = f?.properties || {};
            const sent = props.sent || props.onset || '';
            const timeStr = sent
                ? new Date(sent).toLocaleTimeString('en-US', {
                    timeZone: 'America/Los_Angeles',
                    hour: 'numeric',
                    minute: '2-digit'
                })
                : 'LIVE';
            return {
                id: f?.id || props.id || `nws_${idx}`,
                source: 'NWS',
                area: String(props.areaDesc || 'BAY AREA').split(';')[0].trim().slice(0, 48),
                time: timeStr,
                type: String(props.event || 'WEATHER ALERT').slice(0, 80),
                location: String(props.headline || props.description || '').slice(0, 180),
                severity: String(props.severity || 'Moderate'),
                geometry: f?.geometry || null
            };
        });

        nightcrawlerState.nwsFeed = alerts;
        nightcrawlerState.nwsLastPoll = new Date().toISOString();
        nightcrawlerState.nwsError = null;
        io.emit('nws_feed', nightcrawlerState.nwsFeed);
    } catch (err) {
        nightcrawlerState.nwsError = err.message || String(err);
    }
}

async function pollUsgsQuakesFeed() {
    try {
        const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        const url =
            `https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson` +
            `&starttime=${encodeURIComponent(since)}` +
            `&minmagnitude=1.5&minlatitude=36.8&maxlatitude=38.9&minlongitude=-123.3&maxlongitude=-121.4`;

        const response = await fetch(url, {
            headers: {
                'User-Agent': NWS_USER_AGENT,
                'Accept': 'application/json'
            },
            signal: AbortSignal.timeout(12000)
        });
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }

        const data = await response.json();
        const features = Array.isArray(data?.features) ? data.features : [];
        const quakes = features.slice(0, 20).map((f, idx) => {
            const props = f?.properties || {};
            const coords = Array.isArray(f?.geometry?.coordinates) ? f.geometry.coordinates : [];
            const mag = typeof props.mag === 'number' ? props.mag.toFixed(1) : '?';
            const timeStr = props.time
                ? new Date(props.time).toLocaleTimeString('en-US', {
                    timeZone: 'America/Los_Angeles',
                    hour: 'numeric',
                    minute: '2-digit'
                })
                : 'LIVE';
            return {
                id: f?.id || `usgs_${idx}`,
                source: 'USGS',
                area: `M${mag}`,
                time: timeStr,
                type: `QUAKE M${mag}`,
                location: String(props.place || 'Bay Area').slice(0, 140),
                mag: Number(props.mag || 0),
                lat: typeof coords[1] === 'number' ? coords[1] : null,
                lon: typeof coords[0] === 'number' ? coords[0] : null
            };
        });

        nightcrawlerState.usgsFeed = quakes;
        nightcrawlerState.usgsLastPoll = new Date().toISOString();
        nightcrawlerState.usgsError = null;
        io.emit('usgs_feed', nightcrawlerState.usgsFeed);
    } catch (err) {
        nightcrawlerState.usgsError = err.message || String(err);
    }
}

function getCruisingGpsPayload() {
    return {
        lat: currentLat,
        lon: currentLon,
        heading: currentHeading,
        speedMph: currentSpeedMph,
        zoom: DEFAULT_MAP_ZOOM
    };
}

function bindNightcrawlerSocket(socket) {
    socket.on('nightcrawler_request_state', () => {
        socket.emit('nightcrawler_update', { activeCall: nightcrawlerState.activeCall, zoom: DEFAULT_MAP_ZOOM });
        socket.emit('chp_feed', nightcrawlerState.chpFeed);
        socket.emit('nws_feed', nightcrawlerState.nwsFeed);
        socket.emit('usgs_feed', nightcrawlerState.usgsFeed);
        socket.emit('nightcrawler_gps', getCruisingGpsPayload());
    });

    socket.on('nightcrawler_gps', (payload = {}) => {
        const lat = Number(payload.lat);
        const lon = Number(payload.lon);
        if (Number.isFinite(lat) && lat !== 0) currentLat = lat;
        if (Number.isFinite(lon) && lon !== 0) currentLon = lon;
        if (payload.heading !== undefined && payload.heading !== null && Number.isFinite(Number(payload.heading))) {
            currentHeading = ((Number(payload.heading) % 360) + 360) % 360;
        }
        io.emit('nightcrawler_gps', getCruisingGpsPayload());
    });

    socket.on('nightcrawler_set_call', (payload) => {
        if (!payload || !payload.type || !payload.location) return;
        nightcrawlerState.activeCall = {
            agency: String(payload.agency || 'CHP // GOLDEN GATE').slice(0, 60),
            type: String(payload.type).slice(0, 160),
            location: String(payload.location).slice(0, 160),
            area: String(payload.area || 'BAY AREA').slice(0, 60),
            time: String(payload.time || '').slice(0, 20),
            status: payload.status === 'ON_SCENE' ? 'ON_SCENE' : 'EN_ROUTE'
        };
        io.emit('nightcrawler_update', { activeCall: nightcrawlerState.activeCall, zoom: DEFAULT_MAP_ZOOM });
    });

    socket.on('nightcrawler_status', (payload = {}) => {
        if (!nightcrawlerState.activeCall) return;
        nightcrawlerState.activeCall.status =
            payload.status === 'ON_SCENE' ? 'ON_SCENE' : 'EN_ROUTE';
        io.emit('nightcrawler_update', { activeCall: nightcrawlerState.activeCall, zoom: DEFAULT_MAP_ZOOM });
    });

    socket.on('nightcrawler_clear', () => {
        nightcrawlerState.activeCall = null;
        io.emit('nightcrawler_update', { activeCall: null, zoom: DEFAULT_MAP_ZOOM });
    });
}

io.on('connection', (socket) => {
    bindNightcrawlerSocket(socket);
});

app.get('/api/nightcrawler', (req, res) => {
    res.json({
        ok: true,
        defaultZoom: DEFAULT_MAP_ZOOM,
        activeCall: nightcrawlerState.activeCall,
        chpFeedCount: nightcrawlerState.chpFeed.length,
        chpFeed: nightcrawlerState.chpFeed,
        nwsFeedCount: nightcrawlerState.nwsFeed.length,
        nwsFeed: nightcrawlerState.nwsFeed,
        usgsFeedCount: nightcrawlerState.usgsFeed.length,
        usgsFeed: nightcrawlerState.usgsFeed,
        gps: getCruisingGpsPayload(),
        lastPoll: nightcrawlerState.lastPoll,
        lastError: nightcrawlerState.lastError,
        nwsLastPoll: nightcrawlerState.nwsLastPoll,
        nwsError: nightcrawlerState.nwsError,
        usgsLastPoll: nightcrawlerState.usgsLastPoll,
        usgsError: nightcrawlerState.usgsError
    });
});

pollChpGoldenGateFeed();
setInterval(pollChpGoldenGateFeed, CHP_POLL_INTERVAL_MS);

pollNwsAlertsFeed();
setInterval(pollNwsAlertsFeed, NWS_POLL_INTERVAL_MS);

pollUsgsQuakesFeed();
setInterval(pollUsgsQuakesFeed, USGS_POLL_INTERVAL_MS);

// =========================================================================
// SERVER LISTEN
// =========================================================================
const PORT = process.env.PORT || 3000;
http.listen(PORT, () => {
    console.log(`Server listening on port ${PORT} (Nightcrawler HUD + /api/nightcrawler active)`);
    autoAttachLiveChatOnBoot();
});
