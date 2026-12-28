// youtube-chat-tracker.js
// Complete YouTube Live Chat poller & supporter/recap tracker with automatic mod detection

const fs = require('fs');
const path = require('path');

const GREETING_REGEX =
  /^(hi+|hey+|hello+|yo+|sup+|what'?s up|good (morning|afternoon|evening|night)|rollin'?|we'?re rollin'?|o7|👋|🙌)\b/i;

const BOT_HANDLES = new Set([
  '@streamlabs',
  '@streamelements',
  '@nightbot',
  '@moobot',
  '@fossabot',
  '@wizebot',
  '@pretzelrocks',
  '@soundalerts'
]);

const DEFAULT_RECAP_CACHE_FILE = path.join(__dirname, 'recap-state.json');

function normalizeHandle(name = '') {
  const cleaned = String(name || '').trim().toLowerCase();
  return cleaned.startsWith('@') ? cleaned : `@${cleaned}`;
}

function isBotViewer(viewer) {
  if (!viewer) return false;
  return BOT_HANDLES.has(normalizeHandle(viewer.name));
}

function createYouTubeChatTracker({
  getToteboardState,
  saveToteboardState,
  loadRecapState,
  saveRecapState,
  io,
  apiKey = process.env.YOUTUBE_API_KEY || '',
  accessToken = process.env.YOUTUBE_OAUTH_ACCESS_TOKEN || ''
}) {
  let activeLiveChatId = null;
  let lastBroadcastChatId = null;
  let nextPageToken = null;
  let abortController = null;
  let reconnectTimer = null;
  let persistTimer = null;
  let isRunning = false;
  let oauthFatalBackoffUntil = 0;
  let lastOAuthFatalLogAt = 0;

  let firstChatter = null;
  let lastChatter = null;

  let cachedAccessToken = accessToken || '';
  let tokenExpiresAt = 0;

  const giftComboByMessageId = new Map();
  const countedGiftDrops = new Set();
  const recentGiftBatches = new Map(); // `${channelId}:${count}` -> timestamp ms
  const processedMessageIds = new Set();
  const recentPaidFingerprints = new Map(); // fingerprint -> timestamp ms
  const viewerStats = new Map();

  const supporterTotals = {
    superchats: new Map(),
    tips: new Map(),
    gifted: new Map(),
    jewels: new Map()
  };

  function rememberMessageId(messageId) {
    if (!messageId) return false;
    const id = String(messageId);
    if (processedMessageIds.has(id)) return true;
    processedMessageIds.add(id);
    if (processedMessageIds.size > 5000) {
      const oldest = processedMessageIds.values().next().value;
      processedMessageIds.delete(oldest);
    }
    return false;
  }

  function isDuplicatePaidFingerprint(key, windowMs = 120_000) {
    if (!key) return false;
    const now = Date.now();
    for (const [k, ts] of recentPaidFingerprints.entries()) {
      if (now - ts > windowMs * 5) {
        recentPaidFingerprints.delete(k);
      }
    }
    const prev = recentPaidFingerprints.get(key);
    if (prev && now - prev < windowMs) {
      return true;
    }
    recentPaidFingerprints.set(key, now);
    return false;
  }

  function wasRecentGiftBatchCounted(channelId, count, windowMs = 60_000) {
    const now = Date.now();
    for (const [k, ts] of recentGiftBatches.entries()) {
      if (now - ts > windowMs * 3) {
        recentGiftBatches.delete(k);
      }
    }
    const key = `${String(channelId || '')}:${Number(count || 0)}`;
    const prev = recentGiftBatches.get(key);
    return Boolean(prev && now - prev < windowMs);
  }

  function markGiftBatchCounted(channelId, count) {
    const key = `${String(channelId || '')}:${Number(count || 0)}`;
    recentGiftBatches.set(key, Date.now());
  }

  function exportRecapSnapshot() {
    return {
      savedAt: new Date().toISOString(),
      lastBroadcastChatId: activeLiveChatId || lastBroadcastChatId || null,
      firstChatter,
      lastChatter,
      countedGiftDrops: Array.from(countedGiftDrops).slice(-1000),
      processedMessageIds: Array.from(processedMessageIds).slice(-2000),
      viewerStats: Array.from(viewerStats.entries()),
      supporterTotals: {
        superchats: Array.from(supporterTotals.superchats.entries()),
        tips: Array.from(supporterTotals.tips.entries()),
        gifted: Array.from(supporterTotals.gifted.entries()),
        jewels: Array.from(supporterTotals.jewels.entries())
      }
    };
  }

  function importRecapSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return;

    if (snapshot.lastBroadcastChatId) {
      lastBroadcastChatId = String(snapshot.lastBroadcastChatId);
    }
    firstChatter = snapshot.firstChatter || null;
    lastChatter = snapshot.lastChatter || null;

    countedGiftDrops.clear();
    if (Array.isArray(snapshot.countedGiftDrops)) {
      for (const dropId of snapshot.countedGiftDrops) {
        if (dropId) countedGiftDrops.add(String(dropId));
      }
    }

    processedMessageIds.clear();
    if (Array.isArray(snapshot.processedMessageIds)) {
      for (const msgId of snapshot.processedMessageIds) {
        if (msgId) processedMessageIds.add(String(msgId));
      }
    }

    if (Array.isArray(snapshot.viewerStats)) {
      viewerStats.clear();
      for (const [k, v] of snapshot.viewerStats) {
        if (k && v && typeof v === 'object') {
          viewerStats.set(String(k), {
            ...v,
            isModerator: Boolean(v.isModerator)
          });
        }
      }
    }

    const st = snapshot.supporterTotals || {};
    for (const key of ['superchats', 'tips', 'gifted', 'jewels']) {
      if (Array.isArray(st[key])) {
        supporterTotals[key].clear();
        for (const [name, val] of st[key]) {
          if (name) {
            supporterTotals[key].set(String(name), Number(val) || 0);
          }
        }
      }
    }
  }

  async function persistRecapNow() {
    const snapshot = exportRecapSnapshot();
    try {
      await fs.promises.writeFile(DEFAULT_RECAP_CACHE_FILE, JSON.stringify(snapshot, null, 2), 'utf8');
    } catch (err) {
      console.warn('[YT Chat Recap] Local disk save warning:', err.message);
    }

    if (typeof saveRecapState === 'function') {
      try {
        await saveRecapState(snapshot);
      } catch (err) {
        console.warn('[YT Chat Recap] External saveRecapState warning:', err.message);
      }
    }
  }

  function scheduleRecapPersist(immediate = false) {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    if (immediate) {
      persistRecapNow();
      return;
    }
    persistTimer = setTimeout(() => {
      persistTimer = null;
      persistRecapNow();
    }, 2000);
  }

  async function initPersistedRecap() {
    if (typeof loadRecapState === 'function') {
      try {
        const external = await loadRecapState();
        if (external && (Array.isArray(external.viewerStats) || external.supporterTotals)) {
          importRecapSnapshot(external);
          console.log(`[YT Chat Recap] Restored ${viewerStats.size} viewer(s) from external storage`);
          return;
        }
      } catch (err) {
        console.warn('[YT Chat Recap] External loadRecapState warning:', err.message);
      }
    }

    try {
      if (fs.existsSync(DEFAULT_RECAP_CACHE_FILE)) {
        const raw = await fs.promises.readFile(DEFAULT_RECAP_CACHE_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        importRecapSnapshot(parsed);
        console.log(`[YT Chat Recap] Restored ${viewerStats.size} viewer(s) from local cache`);
      }
    } catch (err) {
      console.warn('[YT Chat Recap] Local cache load warning:', err.message);
    }
  }

  async function getAuthHeaders() {
    const clientId = process.env.YOUTUBE_CLIENT_ID;
    const clientSecret = process.env.YOUTUBE_CLIENT_SECRET;
    const refreshToken = process.env.YOUTUBE_REFRESH_TOKEN;

    if (!clientId || !clientSecret || !refreshToken) {
      return cachedAccessToken ? { Authorization: `Bearer ${cachedAccessToken}` } : {};
    }

    if (Date.now() < oauthFatalBackoffUntil) {
      throw new Error('YouTube OAuth refresh backed off after invalid_grant; redeploy a valid YOUTUBE_REFRESH_TOKEN.');
    }

    if (!cachedAccessToken || Date.now() >= tokenExpiresAt - 60_000) {
      const res = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: refreshToken,
          grant_type: 'refresh_token'
        })
      });

      const data = await res.json();
      if (!res.ok || !data.access_token) {
        if (data && data.error === 'invalid_grant') {
          oauthFatalBackoffUntil = Date.now() + 15 * 60_000;
          if (Date.now() - lastOAuthFatalLogAt > 60_000) {
            lastOAuthFatalLogAt = Date.now();
            console.error('[YT OAuth] invalid_grant — backing off refresh attempts for 15 minutes.');
          }
        }
        throw new Error(`YouTube OAuth refresh failed: ${JSON.stringify(data)}`);
      }

      oauthFatalBackoffUntil = 0;
      cachedAccessToken = data.access_token;
      tokenExpiresAt = Date.now() + Number(data.expires_in || 3600) * 1000;
    }

    return { Authorization: `Bearer ${cachedAccessToken}` };
  }

  function invalidateAccessToken() {
    cachedAccessToken = '';
    tokenExpiresAt = 0;
  }

  function getOrCreateViewer(channelId, displayName = 'Viewer', isModerator = false) {
    const safeId = String(channelId || displayName || 'unknown');
    if (!viewerStats.has(safeId)) {
      viewerStats.set(safeId, {
        channelId: safeId,
        name: String(displayName || 'Viewer').trim() || 'Viewer',
        isModerator: Boolean(isModerator),
        messages: 0,
        greetings: 0,
        commands: 0,
        favoriteCommands: {},
        superchatsAmount: 0,
        tipsAmount: 0,
        giftedMembers: 0,
        jewelsAmount: 0
      });
    }
    const v = viewerStats.get(safeId);
    if (displayName && displayName.trim()) {
      v.name = displayName.trim();
    }
    if (isModerator) {
      v.isModerator = true;
    }
    return v;
  }

  function addSupporterTotal(categoryMap, name, delta, isInt = false) {
    const cleanName = String(name || 'Supporter').trim() || 'Supporter';
    const numDelta = Number(delta || 0);
    if (!Number.isFinite(numDelta) || numDelta === 0) return;

    const current = categoryMap.get(cleanName) || 0;
    const next = Math.max(0, current + numDelta);
    categoryMap.set(cleanName, isInt ? Math.round(next) : Number(next.toFixed(2)));
  }

  function serializeLeaderboard(categoryMap, isInt = false, limit = 10) {
    return Array.from(categoryMap.entries())
      .map(([name, total]) => ({
        name,
        total: isInt ? Math.round(total) : Number(Number(total).toFixed(2))
      }))
      .filter((entry) => entry.total > 0)
      .sort((a, b) => b.total - a.total)
      .slice(0, limit);
  }

  function buildToteboardPayload() {
    const state = getToteboardState();
    return {
      ...state,
      shortcut_donations: Number(state.shortcut_donations || 0),
      donations: Number(state.shortcut_donations || 0),
      superchats: Number(state.superchats || 0),
      members: Math.round(Number(state.members || 0)),
      jewels: Math.round(Number(state.jewels || 0)),
      leaderboards: {
        superchats: serializeLeaderboard(supporterTotals.superchats, false, 10),
        tips: serializeLeaderboard(supporterTotals.tips, false, 10),
        gifted: serializeLeaderboard(supporterTotals.gifted, true, 10),
        jewels: serializeLeaderboard(supporterTotals.jewels, true, 10)
      }
    };
  }

  async function broadcastState(persist = true, immediateRecapSave = false) {
    const payload = buildToteboardPayload();
    if (io) {
      io.emit('toteboard_update', payload);
    }

    if (persist) {
      if (typeof saveToteboardState === 'function') {
        saveToteboardState(payload).catch((err) => {
          console.warn('[YT Toteboard] Background save warning:', err.message || err);
        });
      }
      scheduleRecapPersist(immediateRecapSave);
    }

    return payload;
  }

  function clearRecapMaps() {
    giftComboByMessageId.clear();
    countedGiftDrops.clear();
    recentGiftBatches.clear();
    processedMessageIds.clear();
    recentPaidFingerprints.clear();
    viewerStats.clear();
    supporterTotals.superchats.clear();
    supporterTotals.tips.clear();
    supporterTotals.gifted.clear();
    supporterTotals.jewels.clear();
    firstChatter = null;
    lastChatter = null;
  }

  async function recordShortcutTip({ amount, donor = 'Supporter' }) {
    const numAmount = parseFloat(amount);
    if (!Number.isFinite(numAmount) || numAmount <= 0) {
      throw new Error('Invalid tip amount');
    }

    const state = getToteboardState();
    state.shortcut_donations = Number((Number(state.shortcut_donations || 0) + numAmount).toFixed(2));

    addSupporterTotal(supporterTotals.tips, donor, numAmount, false);
    const viewer = getOrCreateViewer(`tip:${donor}`, donor, false);
    viewer.tipsAmount = Number((viewer.tipsAmount + numAmount).toFixed(2));

    return broadcastState(true, true);
  }

  async function recordDonationAdjustment({ type, amount, donor = 'Supporter', giftedCount = 0 }) {
    const state = getToteboardState();
    const numAmount = parseFloat(amount) || 0;

    if (type === 'superchat' && numAmount > 0) {
      state.superchats = Number((Number(state.superchats || 0) + numAmount).toFixed(2));
      addSupporterTotal(supporterTotals.superchats, donor, numAmount, false);
      const viewer = getOrCreateViewer(`sc:${donor}`, donor, false);
      viewer.superchatsAmount = Number((viewer.superchatsAmount + numAmount).toFixed(2));
    } else if (type === 'donation' && numAmount > 0) {
      state.shortcut_donations = Number((Number(state.shortcut_donations || 0) + numAmount).toFixed(2));
      addSupporterTotal(supporterTotals.tips, donor, numAmount, false);
      const viewer = getOrCreateViewer(`tip:${donor}`, donor, false);
      viewer.tipsAmount = Number((viewer.tipsAmount + numAmount).toFixed(2));
    } else if (type === 'jewel') {
      const jewelDelta = Math.max(1, parseInt(numAmount || 1, 10) || 1);
      state.jewels = Math.max(0, Math.round(Number(state.jewels || 0) + jewelDelta));
      addSupporterTotal(supporterTotals.jewels, donor, jewelDelta, true);
      const viewer = getOrCreateViewer(`jewel:${donor}`, donor, false);
      viewer.jewelsAmount += jewelDelta;
    } else if (type === 'member') {
      const explicitGift = Math.max(0, parseInt(giftedCount || 0, 10) || 0);
      const count = Math.max(1, explicitGift || parseInt(amount || 1, 10) || 1);
      state.members = Math.round(Number(state.members || 0) + count);
      if (explicitGift > 0) {
        addSupporterTotal(supporterTotals.gifted, donor, explicitGift, true);
        const viewer = getOrCreateViewer(`gift:${donor}`, donor, false);
        viewer.giftedMembers += explicitGift;
      }
    }

    return broadcastState(true, true);
  }

  async function resetShiftStats() {
    clearRecapMaps();

    const state = getToteboardState();
    state.shortcut_donations = 0;
    state.superchats = 0;
    state.members = 0;
    state.jewels = 0;

    if (typeof saveToteboardState === 'function') {
      await saveToteboardState(buildToteboardPayload());
    }
    await persistRecapNow();

    if (io) {
      io.emit('shift_reset');
      io.emit('toteboard_update', buildToteboardPayload());
    }
  }

  function handleLiveChatMessage(msg) {
    if (!msg || !msg.snippet) return false;

    const messageId = msg.id;
    const snippet = msg.snippet;
    const type = snippet.type;

    if (type !== 'giftEvent' && rememberMessageId(messageId)) {
      return false;
    }

    const author = msg.authorDetails || {};
    const channelId = snippet.authorChannelId || author.channelId || author.displayName || 'viewer';
    const displayName = author.displayName || 'Viewer';
    const isModerator = Boolean(author.isChatModerator);
    const state = getToteboardState();
    let changed = false;

    if (type === 'textMessageEvent') {
      const text = String(snippet.textMessageDetails?.messageText || '').trim();
      if (!text) return false;

      if (!firstChatter) {
        firstChatter = displayName;
      }
      lastChatter = displayName;

      const viewer = getOrCreateViewer(channelId, displayName, isModerator);
      viewer.messages += 1;
      changed = true;

      if (text.startsWith('!')) {
        const cmd = text.split(/\s+/)[0].toLowerCase();
        viewer.commands += 1;
        viewer.favoriteCommands[cmd] = (viewer.favoriteCommands[cmd] || 0) + 1;
      } else if (GREETING_REGEX.test(text) || /@\w+/.test(text)) {
        viewer.greetings += 1;
      }
    } else if (type === 'superChatEvent' || type === 'superStickerEvent') {
      const details = snippet.superChatDetails || snippet.superStickerDetails || {};
      const amountMicros = Number(details.amountMicros || 0);
      const dollars = amountMicros > 0 ? Number((amountMicros / 1000000).toFixed(2)) : 0;
      const fp = `${type}:${channelId}:${amountMicros}:${snippet.publishedAt || ''}`;

      if (dollars > 0 && !isDuplicatePaidFingerprint(fp)) {
        console.log('[YT Paid Event]', type, messageId, displayName, `$${dollars}`, snippet.publishedAt || '');
        state.superchats = Number((Number(state.superchats || 0) + dollars).toFixed(2));
        addSupporterTotal(supporterTotals.superchats, displayName, dollars, false);

        const viewer = getOrCreateViewer(channelId, displayName, isModerator);
        viewer.superchatsAmount = Number((viewer.superchatsAmount + dollars).toFixed(2));
        changed = true;
      }
    } else if (type === 'newSponsorEvent' || type === 'memberMilestoneChatEvent') {
      const fp = `${type}:${channelId}:${snippet.publishedAt || ''}`;
      if (!isDuplicatePaidFingerprint(fp)) {
        console.log('[YT Membership Event]', type, messageId, displayName, snippet.publishedAt || '');
        state.members = Math.round(Number(state.members || 0) + 1);
        getOrCreateViewer(channelId, displayName, isModerator);
        changed = true;
      }
    } else if (type === 'membershipGiftingEvent') {
      const details = snippet.membershipGiftingDetails || {};
      const rawCount =
        details.giftMembershipsCount ??
        details.giftMembershipCount ??
        details.count ??
        1;
      const count = Math.max(1, parseInt(rawCount, 10) || 1);
      const fp = `${type}:${channelId}:${count}:${snippet.publishedAt || ''}`;

      if (!isDuplicatePaidFingerprint(fp)) {
        console.log('[YT Membership Event]', type, messageId, displayName, `count=${count}`, snippet.publishedAt || '');
        if (messageId) {
          countedGiftDrops.add(String(messageId));
        }
        markGiftBatchCounted(channelId, count);

        state.members = Math.round(Number(state.members || 0) + count);
        addSupporterTotal(supporterTotals.gifted, displayName, count, true);

        const viewer = getOrCreateViewer(channelId, displayName, isModerator);
        viewer.giftedMembers += count;
        changed = true;
      }
    } else if (type === 'giftMembershipReceivedEvent') {
      const details = snippet.giftMembershipReceivedDetails || {};
      const parentGiftId = details.associatedMembershipGiftingMessageId
        ? String(details.associatedMembershipGiftingMessageId)
        : '';

      if (parentGiftId && countedGiftDrops.has(parentGiftId)) {
        return false;
      }
      if (!parentGiftId && wasRecentGiftBatchCounted(channelId, 1, 60_000)) {
        return false;
      }

      const fp = `${type}:${channelId}:${parentGiftId || snippet.publishedAt || ''}`;
      if (!isDuplicatePaidFingerprint(fp, 30_000)) {
        console.log('[YT Membership Event]', type, messageId, displayName, `parent=${parentGiftId}`);
        state.members = Math.round(Number(state.members || 0) + 1);
        getOrCreateViewer(channelId, displayName, isModerator);
        changed = true;
      }
    } else if (type === 'giftEvent' && messageId) {
      const giftDetails = snippet.giftDetails || {};
      const jewelsAmount = Math.max(0, parseInt(giftDetails.jewelsAmount || 0, 10) || 0);
      const comboCount = Math.max(1, parseInt(giftDetails.comboCount || 1, 10) || 1);
      const totalJewels = jewelsAmount * comboCount;

      const prevJewels = giftComboByMessageId.get(messageId) || 0;
      const deltaJewels = totalJewels - prevJewels;

      if (deltaJewels !== 0) {
        giftComboByMessageId.set(messageId, totalJewels);
        state.jewels = Math.max(0, Math.round(Number(state.jewels || 0) + deltaJewels));
        addSupporterTotal(supporterTotals.jewels, displayName, deltaJewels, true);

        const viewer = getOrCreateViewer(channelId, displayName, isModerator);
        viewer.jewelsAmount = Math.max(0, viewer.jewelsAmount + deltaJewels);
        changed = true;
      }
    }

    return changed;
  }

  async function resolveLiveChatIdFromVideoId(videoId) {
    const cleanId = String(videoId || '').trim();
    if (!cleanId) throw new Error('Missing videoId');

    const url = new URL('https://www.googleapis.com/youtube/v3/videos');
    url.searchParams.set('part', 'liveStreamingDetails');
    url.searchParams.set('id', cleanId);

    const headers = await getAuthHeaders();
    if (!headers.Authorization && apiKey) {
      url.searchParams.set('key', apiKey);
    }

    let res = await fetch(url.toString(), { headers });
    if (res.status === 401) {
      invalidateAccessToken();
      const retryHeaders = await getAuthHeaders();
      res = await fetch(url.toString(), { headers: retryHeaders });
    }

    const data = await res.json();
    if (!res.ok) {
      throw new Error(`YouTube videos.list error (${res.status}): ${JSON.stringify(data)}`);
    }

    const chatId = data?.items?.[0]?.liveStreamingDetails?.activeLiveChatId;
    if (!chatId) {
      throw new Error('No activeLiveChatId found for this broadcast');
    }
    return chatId;
  }

  async function findActiveOrUpcomingBroadcast() {
    const headers = await getAuthHeaders();
    if (!headers.Authorization) {
      throw new Error('OAuth credentials required to query liveBroadcasts');
    }

    const statusesToCheck = ['active', 'upcoming'];

    for (const status of statusesToCheck) {
      const url = new URL('https://www.googleapis.com/youtube/v3/liveBroadcasts');
      url.searchParams.set('part', 'id,snippet,status');
      url.searchParams.set('broadcastStatus', status);
      url.searchParams.set('maxResults', '10');

      let res = await fetch(url.toString(), { headers });
      if (res.status === 401) {
        invalidateAccessToken();
        const retryHeaders = await getAuthHeaders();
        res = await fetch(url.toString(), { headers: retryHeaders });
      }

      const data = await res.json();
      if (!res.ok) {
        throw new Error(`YouTube liveBroadcasts.list (${status}) error (${res.status}): ${JSON.stringify(data)}`);
      }

      const items = Array.isArray(data.items) ? data.items : [];
      if (items.length > 0) {
        if (status === 'upcoming') {
          items.sort((a, b) => {
            const tA = new Date(a?.snippet?.scheduledStartTime || 0).getTime();
            const tB = new Date(b?.snippet?.scheduledStartTime || 0).getTime();
            return tA - tB;
          });
        }

        const chosen = items[0];
        const videoId = chosen.id;
        const activeChat = await resolveLiveChatIdFromVideoId(videoId);

        return {
          status,
          videoId,
          title: chosen?.snippet?.title || '',
          scheduledStartTime: chosen?.snippet?.scheduledStartTime || null,
          activeLiveChatId: activeChat
        };
      }
    }

    return null;
  }

  async function streamLoop() {
    while (isRunning && activeLiveChatId) {
      abortController = new AbortController();
      let pollDelayMs = 8000;

      try {
        const headers = await getAuthHeaders();
        const url = new URL('https://www.googleapis.com/youtube/v3/liveChat/messages');
        url.searchParams.set('liveChatId', activeLiveChatId);
        url.searchParams.set('part', 'id,snippet,authorDetails');
        url.searchParams.set('maxResults', '200');
        if (nextPageToken) {
          url.searchParams.set('pageToken', nextPageToken);
        }
        if (!headers.Authorization && apiKey) {
          url.searchParams.set('key', apiKey);
        }

        const res = await fetch(url.toString(), {
          headers,
          signal: abortController.signal
        });

        if (res.status === 401) {
          console.warn('[YT Chat Poll] 401 Unauthorized — refreshing OAuth token...');
          invalidateAccessToken();
          await new Promise((r) => setTimeout(r, 1000));
          continue;
        }

        if (!res.ok) {
          const errText = await res.text();
          console.error('[YT Chat Poll] HTTP error:', res.status, errText);
          await new Promise((r) => setTimeout(r, 8000));
          continue;
        }

        const data = await res.json();

        if (data.pollingIntervalMillis) {
          pollDelayMs = Math.max(8000, Number(data.pollingIntervalMillis));
        }

        if (Array.isArray(data.items) && data.items.length > 0) {
          let anyChanged = false;
          for (const item of data.items) {
            if (handleLiveChatMessage(item)) {
              anyChanged = true;
            }
          }
          if (anyChanged) {
            console.log(`[YT Chat Poll] Counted ${data.items.length} item(s)`);
            await broadcastState(true, false);
          }
        }

        if (data.nextPageToken) {
          nextPageToken = data.nextPageToken;
        }
      } catch (err) {
        if (!isRunning || err.name === 'AbortError') break;
        const msg = String(err && err.message ? err.message : err);
        if (msg.includes('backed off after invalid_grant')) {
          pollDelayMs = 60_000;
        } else {
          console.error('[YT Chat Poll] Error, retrying:', msg);
          pollDelayMs = 8000;
        }
      }

      if (!isRunning) break;
      await new Promise((r) => {
        reconnectTimer = setTimeout(r, pollDelayMs);
      });
    }

    isRunning = false;
    await persistRecapNow();
  }

  function startStream(liveChatId, { resetPrevious = 'auto' } = {}) {
    const cleanChatId = String(liveChatId).trim();
    stopStream();

    const isNewBroadcast = Boolean(lastBroadcastChatId && lastBroadcastChatId !== cleanChatId);
    const shouldReset = resetPrevious === true || (resetPrevious !== false && isNewBroadcast);
    if (shouldReset) {
      clearRecapMaps();
    }

    activeLiveChatId = cleanChatId;
    lastBroadcastChatId = cleanChatId;
    nextPageToken = null;
    isRunning = true;
    scheduleRecapPersist(true);
    streamLoop();
    return {
      activeLiveChatId,
      running: true,
      resetPreviousApplied: shouldReset
    };
  }

  function stopStream() {
    isRunning = false;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (abortController) {
      abortController.abort();
      abortController = null;
    }
    scheduleRecapPersist(true);
  }

  function getRecapData(topN = 5) {
    const viewers = Array.from(viewerStats.values());
    const humanViewers = viewers.filter((v) => !isBotViewer(v));
    const chatParticipants = humanViewers.filter((v) => v.messages > 0);
    const totalMessages = viewers.reduce((sum, v) => sum + Number(v.messages || 0), 0);
    const totalCommands = viewers.reduce((sum, v) => sum + Number(v.commands || 0), 0);

    const moderators = humanViewers
      .filter((v) => v.isModerator && (v.messages > 0 || v.commands > 0 || v.greetings > 0))
      .sort((a, b) => Number(b.messages || 0) - Number(a.messages || 0))
      .map((v) => v.name);

    const sortBy = (fn, pool = humanViewers) =>
      [...pool]
        .filter((v) => fn(v) > 0)
        .sort((a, b) => fn(b) - fn(a))
        .slice(0, topN);

    return {
      activeLiveChatId: activeLiveChatId || lastBroadcastChatId,
      running: isRunning,
      uniqueChatters: chatParticipants.length,
      totalMessages,
      totalCommands,
      firstChatter,
      lastChatter,
      moderators,
      totals: buildToteboardPayload(),
      topChatters: sortBy((v) => v.messages, humanViewers).map((v) => ({
        name: v.name,
        messages: v.messages
      })),
      topGreeters: sortBy((v) => v.greetings, humanViewers).map((v) => ({
        name: v.name,
        greetings: v.greetings
      })),
      topToyPlayers: sortBy((v) => v.commands, humanViewers).map((v) => ({
        name: v.name,
        commands: v.commands,
        favoriteCommands: v.favoriteCommands
      })),
      topSuperchatters: serializeLeaderboard(supporterTotals.superchats, false, topN),
      topTippers: serializeLeaderboard(supporterTotals.tips, false, topN),
      topGifters: serializeLeaderboard(supporterTotals.gifted, true, topN),
      topJewelGifters: serializeLeaderboard(supporterTotals.jewels, true, topN)
    };
  }

  const ready = initPersistedRecap();

  return {
    ready,
    startStream,
    stopStream,
    resolveLiveChatIdFromVideoId,
    findActiveOrUpcomingBroadcast,
    recordShortcutTip,
    recordDonationAdjustment,
    resetShiftStats,
    buildToteboardPayload,
    getRecapData
  };
}

module.exports = { createYouTubeChatTracker };
