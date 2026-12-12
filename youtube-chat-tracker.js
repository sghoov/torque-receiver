// youtube-chat-tracker.js
// Complete YouTube Live Chat streamer & supporter/recap tracker with automatic OAuth2 token refresh

const GREETING_REGEX =
  /^(hi+|hey+|hello+|yo+|sup+|what'?s up|good (morning|afternoon|evening|night)|rollin'?|we'?re rollin'?|o7|👋|🙌)\b/i;

function createYouTubeChatTracker({
  getToteboardState,
  saveToteboardState,
  io,
  apiKey = process.env.YOUTUBE_API_KEY || '',
  accessToken = process.env.YOUTUBE_OAUTH_ACCESS_TOKEN || ''
}) {
  let activeLiveChatId = null;
  let nextPageToken = null;
  let abortController = null;
  let reconnectTimer = null;
  let isRunning = false;

  // OAuth2 token cache (refreshed automatically via YOUTUBE_REFRESH_TOKEN)
  let cachedAccessToken = accessToken || '';
  let tokenExpiresAt = 0;

  // Track giftEvent combo updates by message.id so combo increments replace rather than double-add
  const giftComboByMessageId = new Map();

  // Per-viewer engagement stats for end-of-stream recap
  const viewerStats = new Map();

  // Per-category supporter totals: { superchats: Map, tips: Map, gifted: Map, jewels: Map }
  const supporterTotals = {
    superchats: new Map(),
    tips: new Map(),
    gifted: new Map(),
    jewels: new Map()
  };

  async function getAuthHeaders() {
    const clientId = process.env.YOUTUBE_CLIENT_ID;
    const clientSecret = process.env.YOUTUBE_CLIENT_SECRET;
    const refreshToken = process.env.YOUTUBE_REFRESH_TOKEN;

    if (!clientId || !clientSecret || !refreshToken) {
      return cachedAccessToken ? { Authorization: `Bearer ${cachedAccessToken}` } : {};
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
        throw new Error(`YouTube OAuth refresh failed: ${JSON.stringify(data)}`);
      }

      cachedAccessToken = data.access_token;
      tokenExpiresAt = Date.now() + Number(data.expires_in || 3600) * 1000;
    }

    return { Authorization: `Bearer ${cachedAccessToken}` };
  }

  function invalidateAccessToken() {
    cachedAccessToken = '';
    tokenExpiresAt = 0;
  }

  function getOrCreateViewer(channelId, displayName = 'Viewer') {
    const safeId = String(channelId || displayName || 'unknown');
    if (!viewerStats.has(safeId)) {
      viewerStats.set(safeId, {
        channelId: safeId,
        name: String(displayName || 'Viewer').trim() || 'Viewer',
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
    return v;
  }

  function addSupporterTotal(categoryMap, name, delta, isInt = false) {
    const cleanName = String(name || 'Supporter').trim() || 'Supporter';
    const numDelta = Number(delta || 0);
    if (!Number.isFinite(numDelta) || numDelta === 0) return;

    const current = categoryMap.get(cleanName) || 0;
    const next = current + numDelta;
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

  async function broadcastState(persist = true) {
    if (persist && typeof saveToteboardState === 'function') {
      await saveToteboardState(getToteboardState());
    }
    const payload = buildToteboardPayload();
    if (io) {
      io.emit('toteboard_update', payload);
    }
    return payload;
  }

  // Record iOS Shortcut / Cash App / Venmo / Zelle / PayPal tips + optional donor name
  async function recordShortcutTip({ amount, donor = 'Supporter' }) {
    const numAmount = parseFloat(amount);
    if (!Number.isFinite(numAmount) || numAmount <= 0) {
      throw new Error('Invalid tip amount');
    }

    const state = getToteboardState();
    state.shortcut_donations = Number((Number(state.shortcut_donations || 0) + numAmount).toFixed(2));

    addSupporterTotal(supporterTotals.tips, donor, numAmount, false);
    const viewer = getOrCreateViewer(`tip:${donor}`, donor);
    viewer.tipsAmount = Number((viewer.tipsAmount + numAmount).toFixed(2));

    return broadcastState(true);
  }

  // Record SE widget or manual adjustments
  async function recordDonationAdjustment({ type, amount, donor = 'Supporter', giftedCount = 0 }) {
    const state = getToteboardState();
    const numAmount = parseFloat(amount) || 0;

    if (type === 'superchat' && numAmount > 0) {
      state.superchats = Number((Number(state.superchats || 0) + numAmount).toFixed(2));
      addSupporterTotal(supporterTotals.superchats, donor, numAmount, false);
      const viewer = getOrCreateViewer(`sc:${donor}`, donor);
      viewer.superchatsAmount = Number((viewer.superchatsAmount + numAmount).toFixed(2));
    } else if (type === 'donation' && numAmount > 0) {
      state.shortcut_donations = Number((Number(state.shortcut_donations || 0) + numAmount).toFixed(2));
      addSupporterTotal(supporterTotals.tips, donor, numAmount, false);
      const viewer = getOrCreateViewer(`tip:${donor}`, donor);
      viewer.tipsAmount = Number((viewer.tipsAmount + numAmount).toFixed(2));
    } else if (type === 'member') {
      const count = Math.max(1, parseInt(giftedCount || amount || 1, 10) || 1);
      state.members = Math.round(Number(state.members || 0) + count);
      if (giftedCount > 0) {
        addSupporterTotal(supporterTotals.gifted, donor, giftedCount, true);
        const viewer = getOrCreateViewer(`gift:${donor}`, donor);
        viewer.giftedMembers += giftedCount;
      }
    }

    return broadcastState(true);
  }

  async function resetShiftStats() {
    giftComboByMessageId.clear();
    viewerStats.clear();
    supporterTotals.superchats.clear();
    supporterTotals.tips.clear();
    supporterTotals.gifted.clear();
    supporterTotals.jewels.clear();

    const state = getToteboardState();
    state.shortcut_donations = 0;
    state.superchats = 0;
    state.members = 0;
    state.jewels = 0;

    if (typeof saveToteboardState === 'function') {
      await saveToteboardState(state);
    }
    if (io) {
      io.emit('shift_reset');
      io.emit('toteboard_update', buildToteboardPayload());
    }
  }

  function handleLiveChatMessage(msg) {
    if (!msg || !msg.snippet) return false;

    const messageId = msg.id;
    const snippet = msg.snippet;
    const author = msg.authorDetails || {};
    const channelId = snippet.authorChannelId || author.channelId || author.displayName || 'viewer';
    const displayName = author.displayName || 'Viewer';
    const type = snippet.type;
    const state = getToteboardState();
    let changed = false;

    if (type === 'textMessageEvent') {
      const text = String(snippet.textMessageDetails?.messageText || '').trim();
      if (!text) return false;

      const viewer = getOrCreateViewer(channelId, displayName);
      viewer.messages += 1;
      changed = true;

      if (text.startsWith('!')) {
        const cmd = text.split(/\s+/)[0].toLowerCase();
        viewer.commands += 1;
        viewer.favoriteCommands[cmd] = (viewer.favoriteCommands[cmd] || 0) + 1;
      } else if (GREETING_REGEX.test(text) || /@\w+/.test(text)) {
        viewer.greetings += 1;
      }
    } else if (type === 'superChatEvent') {
      const details = snippet.superChatDetails || {};
      const amountMicros = Number(details.amountMicros || 0);
      const dollars = amountMicros > 0 ? Number((amountMicros / 1000000).toFixed(2)) : 0;

      if (dollars > 0) {
        state.superchats = Number((Number(state.superchats || 0) + dollars).toFixed(2));
        addSupporterTotal(supporterTotals.superchats, displayName, dollars, false);

        const viewer = getOrCreateViewer(channelId, displayName);
        viewer.superchatsAmount = Number((viewer.superchatsAmount + dollars).toFixed(2));
        changed = true;
      }
    } else if (type === 'superStickerEvent') {
      const details = snippet.superStickerDetails || {};
      const amountMicros = Number(details.amountMicros || 0);
      const dollars = amountMicros > 0 ? Number((amountMicros / 1000000).toFixed(2)) : 0;

      if (dollars > 0) {
        state.superchats = Number((Number(state.superchats || 0) + dollars).toFixed(2));
        addSupporterTotal(supporterTotals.superchats, displayName, dollars, false);

        const viewer = getOrCreateViewer(channelId, displayName);
        viewer.superchatsAmount = Number((viewer.superchatsAmount + dollars).toFixed(2));
        changed = true;
      }
    } else if (type === 'newSponsorEvent') {
      state.members = Math.round(Number(state.members || 0) + 1);
      getOrCreateViewer(channelId, displayName);
      changed = true;
    } else if (type === 'membershipGiftingEvent') {
      const details = snippet.membershipGiftingDetails || {};
      const count = Math.max(1, parseInt(details.giftMembershipsCount || 1, 10) || 1);

      state.members = Math.round(Number(state.members || 0) + count);
      addSupporterTotal(supporterTotals.gifted, displayName, count, true);

      const viewer = getOrCreateViewer(channelId, displayName);
      viewer.giftedMembers += count;
      changed = true;
    } else if (type === 'giftEvent' && messageId) {
      // YouTube reuses message.id across combo increments; replace previous combo value instead of double-counting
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

        const viewer = getOrCreateViewer(channelId, displayName);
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

  function extractJsonObjectsFromBuffer(currentBuffer) {
    const objects = [];
    let startIdx = -1;
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = 0; i < currentBuffer.length; i++) {
      const ch = currentBuffer[i];

      if (escaped) {
        escaped = false;
        continue;
      }

      if (inString) {
        if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
        continue;
      }

      if (ch === '{') {
        if (depth === 0) {
          startIdx = i;
        }
        depth += 1;
      } else if (ch === '}') {
        if (depth > 0) {
          depth -= 1;
          if (depth === 0 && startIdx !== -1) {
            objects.push(currentBuffer.slice(startIdx, i + 1));
            startIdx = -1;
          }
        }
      }
    }

    const remainderStart = startIdx !== -1 ? startIdx : currentBuffer.length;
    const remainingBuffer = currentBuffer.slice(remainderStart).replace(/^[\s,\[\]]+/, '');
    return { objects, remainingBuffer };
  }

  async function streamLoop() {
    while (isRunning && activeLiveChatId) {
      abortController = new AbortController();

      try {
        const headers = await getAuthHeaders();
        const url = new URL('https://youtube.googleapis.com/youtube/v3/liveChat/messages/stream');
        url.searchParams.set('liveChatId', activeLiveChatId);
        url.searchParams.set('part', 'id,snippet,authorDetails');
        url.searchParams.set('maxResults', '75');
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
          console.warn('[YT Chat Stream] 401 Unauthorized — refreshing OAuth token...');
          invalidateAccessToken();
          await new Promise((r) => setTimeout(r, 1000));
          continue;
        }

        if (!res.ok) {
          const errText = await res.text();
          console.error('[YT Chat Stream] HTTP error:', res.status, errText);
          await new Promise((r) => setTimeout(r, 5000));
          continue;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (isRunning) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });

          const { objects, remainingBuffer } = extractJsonObjectsFromBuffer(buffer);
          buffer = remainingBuffer;

          for (const rawObj of objects) {
            try {
              const chunk = JSON.parse(rawObj);
              if (chunk.nextPageToken) {
                nextPageToken = chunk.nextPageToken;
              }
              if (Array.isArray(chunk.items) && chunk.items.length > 0) {
                let anyChanged = false;
                for (const item of chunk.items) {
                  if (handleLiveChatMessage(item)) {
                    anyChanged = true;
                  }
                }
                if (anyChanged) {
                  console.log(`[YT Chat Stream] Processed ${chunk.items.length} item(s)`);
                  await broadcastState(true);
                }
              }
            } catch (parseErr) {
              console.warn('[YT Chat Stream] Failed to parse JSON object:', parseErr.message);
            }
          }
        }
      } catch (err) {
        if (!isRunning || err.name === 'AbortError') break;
        console.error('[YT Chat Stream] Reconnecting after error:', err.message);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }

  function startStream(liveChatId) {
    stopStream();
    activeLiveChatId = String(liveChatId).trim();
    nextPageToken = null;
    isRunning = true;
    streamLoop();
    return { activeLiveChatId, running: true };
  }

  function stopStream() {
    isRunning = false;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (abortController) {
      abortController.abort();
      abortController = null;
    }
  }

  function getRecapData(topN = 5) {
    const viewers = Array.from(viewerStats.values());
    const sortBy = (fn) =>
      [...viewers]
        .filter((v) => fn(v) > 0)
        .sort((a, b) => fn(b) - fn(a))
        .slice(0, topN);

    return {
      activeLiveChatId,
      running: isRunning,
      totals: buildToteboardPayload(),
      topChatters: sortBy((v) => v.messages).map((v) => ({
        name: v.name,
        messages: v.messages
      })),
      topGreeters: sortBy((v) => v.greetings).map((v) => ({
        name: v.name,
        greetings: v.greetings
      })),
      topToyPlayers: sortBy((v) => v.commands).map((v) => ({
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

  return {
    startStream,
    stopStream,
    resolveLiveChatIdFromVideoId,
    recordShortcutTip,
    recordDonationAdjustment,
    resetShiftStats,
    buildToteboardPayload,
    getRecapData
  };
}

module.exports = { createYouTubeChatTracker };
