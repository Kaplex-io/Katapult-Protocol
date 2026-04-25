// bot/services/buy-alerts.js
// Buy alert processor — tier logic, velocity detection, Telegram alert dispatch
// Polling loop picks up buy_events written by Vercel webhook handler

const { getAdapter } = require('../adapters/telegram/singleton');
const { chan, asInteraction, compatActionsFromInlineKeyboard, guildFromChat, userFromId } = require('../adapters/telegram/compat');
const { supabase } = require('../lib/supabase');
const { renderBuyCard } = require('./buy-card');
const { checkVideoEligibility, getCachedVideo, setCooldown: setVideoCooldown } = require('./video-generator');
const { EMOJI, ce, boltRow } = require('../lib/custom-emoji');

function escapeHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const TRENDING_CHANNEL_ID = process.env.TRENDING_CHANNEL_ID || '@KatapultTrending';

// ── Deduplication — prevent same event processed twice ──
const _processedEvents = new Set();
const DEDUP_TTL_MS = 120_000; // keep IDs for 2 minutes

function isDuplicate(eventId) {
  if (_processedEvents.has(eventId)) return true;
  _processedEvents.add(eventId);
  setTimeout(() => _processedEvents.delete(eventId), DEDUP_TTL_MS);
  return false;
}

// ── Instant-first alert throttle (rate-based) ──
const alertWindows = new Map(); // key: groupId_tokenAddress → { startedAt, count, timestamps }

const THROTTLE_CONFIG = {
  cardCooldownMs: 2000,  // minimum 2s gap between art cards (even if send is faster)
  tickerThreshold: 3,    // ticker becomes visible after 3+ buys absorbed into it
};

// Track last art card sent per group+token
const lastCardSent = new Map(); // key: groupId_tokenAddress → timestamp
// Track active sends — prevents overlapping video/card sends
const activeSends = new Set(); // key: groupId_tokenAddress

// ── Live Buy Ticker ──
// One auto-updating message per group+token that aggregates all T1 buy activity
const liveTickers = new Map(); // key: groupId_tokenAddress → ticker state
const recentlyCompletedWaves = new Map(); // key: groupId_tokenAddress → completion timestamp
const POST_WAVE_COOLDOWN_MS = 15_000; // block new cards/waves after a wave completes (15s — tune up once flow feels right)

function getLiveTicker(groupId, tokenAddress) {
  const key = `${groupId}_${tokenAddress}`;
  return liveTickers.get(key);
}

function createOrUpdateTicker(groupId, tokenAddress, opts) {
  const { usdAmount, solAmount, buyerWallet, ticker } = opts;
  const key = `${groupId}_${tokenAddress}`;
  let t = liveTickers.get(key);
  if (!t || (Date.now() - t.startedAt > 300_000)) {
    // New ticker or old one expired (5 min idle)
    t = {
      startedAt: Date.now(),
      messageId: null,
      ticker,
      totalUsd: 0,
      totalSol: 0,
      buyCount: 0,
      wallets: new Map(), // wallet → { usd, count }
      biggestBuy: 0,
      biggestWallet: '',
      lastUpdated: 0,
      updateTimer: null,
      freezeTimer: null,
      price: null,
      mcap: null,
      priceChange: null,
    };
    liveTickers.set(key, t);
  }

  t.totalUsd += Number(usdAmount) || 0;
  t.totalSol += Number(solAmount) || 0;
  t.buyCount++;
  if (!t.recentAmounts) t.recentAmounts = [];
  t.recentAmounts.push(Number(usdAmount) || 0);
  if (Number(usdAmount) > t.biggestBuy) {
    t.biggestBuy = Number(usdAmount);
    t.biggestWallet = buyerWallet || '';
    t.biggestBuyData = { sol_amount: solAmount, usd_amount: usdAmount, buyer_wallet: buyerWallet };
  }

  // Track latest notable buy (T2+) for the in-wave "LATEST WHALE" flash line.
  // Whales that would've printed their own card during the wave get surfaced here instead.
  if (opts.isWhale) {
    t._latestWhale = { usd: Number(usdAmount) || 0, wallet: buyerWallet || '', ts: Date.now() };
  }

  const shortW = buyerWallet ? `${buyerWallet.slice(0, 4)}...${buyerWallet.slice(-4)}` : 'anon';
  const existing = t.wallets.get(shortW) || { usd: 0, count: 0 };
  existing.usd += Number(usdAmount) || 0;
  existing.count++;
  t.wallets.set(shortW, existing);

  return t;
}

// Returns wave stage info — used both for the message text AND the media-gating decision
function getWaveStage(t) {
  // Stage is purely count-based — how many distinct buys are piling in. A
  // single huge whale buy no longer fast-forwards the wave through stages;
  // the whale gets crowned via the Biggest line + its own card/tier upgrade,
  // but the wave itself only escalates when actual buying frequency ramps.
  const count = t.buyCount;
  if (count >= 40) return { key: 'FULL_SEND',  idx: 5 };
  if (count >= 22) return { key: 'ON_FIRE',    idx: 4 };
  if (count >= 12) return { key: 'PUMPING',    idx: 3 };
  if (count >= 6)  return { key: 'HEATING_UP', idx: 2 };
  if (count >= 3)  return { key: 'BREWING',    idx: 1 };
  return                  { key: 'BUBBLING',   idx: 0 };
}

// Media only attaches once the wave has earned it — at PUMPING and above
function waveShouldShowMedia(t) {
  return getWaveStage(t).idx >= 3;
}

function buildWaveMessage(t, footerOverride) {
  const count = t.buyCount;
  const stage = getWaveStage(t);

  // Stage label + header emojis
  const STAGE_META = {
    BUBBLING:   { label: 'BUBBLING',   header: '⚡' },
    BREWING:    { label: 'BREWING',    header: '⚡⚡' },
    HEATING_UP: { label: 'HEATING UP', header: '⚡⚡⚡⚡' },
    PUMPING:    { label: 'PUMPING',    header: '⚡⚡⚡⚡⚡⚡⚡' },
    ON_FIRE:    { label: 'ON FIRE',    header: '🔥🔥🔥🔥🔥🔥🔥🔥🔥' },
    FULL_SEND:  { label: 'FULL SEND',  header: '🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀' },
  };
  const stageLabel = STAGE_META[stage.key].label;

  // Build stacking volume line — shows recent buys accumulating
  const recentAmounts = t.recentAmounts || [];
  const stackLine = recentAmounts.slice(-6).map(a => `$${formatMC(a)}`).join(' → ');

  // Momentum bar — longer, fills across stages
  const bars = Math.min(count, 20);
  const bar = '▓'.repeat(bars) + '░'.repeat(Math.max(20 - bars, 0));

  // Progress bar to next stage — shows up top so pinned preview reads as
  // "how far from the next boss fight". At FULL SEND (no next), show totals.
  const STAGE_THRESHOLDS_BY_IDX = [
    { nextKey: 'BREWING',    need: 3 },
    { nextKey: 'HEATING UP', need: 6 },
    { nextKey: 'PUMPING',    need: 12 },
    { nextKey: 'ON FIRE',    need: 22 },
    { nextKey: 'FULL SEND',  need: 40 },
    null, // FULL SEND has no next
  ];
  const nextInfo = STAGE_THRESHOLDS_BY_IDX[stage.idx];
  // Animated emoji for the next stage — lets the "→ NEXT" callout pop.
  const NEXT_STAGE_EMOJI_BY_IDX = [
    ce(EMOJI.bolt, '⚡'),   // 0 BUBBLING → BREWING
    ce(EMOJI.bolt, '⚡'),   // 1 BREWING → HEATING UP
    ce(EMOJI.fire, '🔥'),   // 2 HEATING UP → PUMPING
    ce(EMOJI.fire, '🔥'),   // 3 PUMPING → ON FIRE
    ce(EMOJI.rocket, '🚀'), // 4 ON FIRE → FULL SEND
  ];
  let progressLine;
  if (nextInfo) {
    const prevFloor = [0, 3, 6, 12, 22, 40][stage.idx];
    const span = nextInfo.need - prevFloor;
    const done = Math.min(count - prevFloor, span);
    const remaining = Math.max(nextInfo.need - count, 0);
    const slots = 12;
    const filled = Math.round((done / span) * slots);
    const progBar = '▓'.repeat(filled) + '░'.repeat(Math.max(slots - filled, 0));
    const nextTag = NEXT_STAGE_EMOJI_BY_IDX[stage.idx];
    progressLine = `<code>${progBar}</code>  ${remaining} more → ${nextTag} <b>${nextInfo.nextKey}</b>`;
  } else {
    // FULL SEND — show absolute totals and "unlocked" marker
    progressLine = `<code>▓▓▓▓▓▓▓▓▓▓▓▓</code>  ${ce(EMOJI.rocket, '🚀')} <b>FULL SEND UNLOCKED</b> · ${count} buys`;
  }

  const bigW = t.biggestWallet ? `<code>${t.biggestWallet.slice(0, 4)}...${t.biggestWallet.slice(-4)}</code>` : '';

  // Emoji row grows dramatically — each stage roughly doubles so the visual
  // screams "more buys are pouring in". Each new buy *within* a stage adds more
  // emojis, so you watch the row physically grow as the wave heats up.
  const STAGE_FLOOR = [0, 3, 6, 12, 22, 40];      // min buyCount for each stage
  const STAGE_BASE  = [3, 10, 20, 40, 80, 140];   // row size at stage entry
  const STAGE_EXTRA_PER_BUY = [3, 3, 3, 3, 3, 2];
  const STAGE_EXTRA_CAP     = [10, 15, 25, 40, 50, 60];
  const buysInStage = Math.max(count - STAGE_FLOOR[stage.idx], 0);
  const base = STAGE_BASE[stage.idx];
  const extra = Math.min(buysInStage * STAGE_EXTRA_PER_BUY[stage.idx], STAGE_EXTRA_CAP[stage.idx]);
  const emojiCount = Math.min(base + extra, 200);
  // Lightning through PUMPING, fire at ON FIRE, all rockets at FULL SEND.
  // Animate the row with custom emojis (tg-emoji tags ~54 chars each) while
  // the count is small enough to fit in the message/caption budget. Once the
  // row grows big enough to blow past Telegram's limits (4096 text / 1024
  // caption), switch to plain Unicode so the wall can still be massive.
  const likelyCaption = stage.idx >= 3; // PUMPING+ always has media attached
  const rowCharBudget = likelyCaption ? 450 : 3000; // safety margin under Telegram limits
  const useAnimated = emojiCount * 54 < rowCharBudget;
  // Row emoji: lightning through HEATING UP, fire at PUMPING+ (including FULL
  // SEND). Rocket stays reserved for the peak banner in the summary — swapping
  // the row to rockets mid-wave creates visual jank at the #40 crossover.
  let rowEmojiStr;
  if (stage.idx >= 3)  rowEmojiStr = useAnimated ? ce(EMOJI.fire, '🔥') : '🔥';
  else                 rowEmojiStr = useAnimated ? ce(EMOJI.bolt, '⚡') : '⚡';
  const emojiRow = rowEmojiStr.repeat(emojiCount);

  // Top header: stage-matched animated emoji clusters flanking "$TICKER BUY FRENZY".
  // The emoji count + type implicitly conveys stage, so no redundant text label.
  const stageEmojiTag = stage.idx === 5 ? ce(EMOJI.rocket, '🚀')
    : stage.idx >= 3 ? ce(EMOJI.fire, '🔥')
    : ce(EMOJI.bolt, '⚡');
  const headerCluster = stageEmojiTag.repeat(Math.min(1 + Math.floor(stage.idx / 2) + 1, 3));
  let text = `${headerCluster} <b>$${escapeHtml(t.ticker)} BUY FRENZY</b> ${headerCluster}\n`;
  text += `${progressLine}\n\n`;
  text += `${emojiRow}\n\n`;
  if (stackLine) text += `${ce(EMOJI.money, '💰')} ${stackLine}\n`;
  text += `${ce(EMOJI.barChart, '📊')} <b>${count}</b> buys stacking — <b>$${formatMC(t.totalUsd)}</b> total\n`;
  if (t.biggestBuy > 0) text += `${ce(EMOJI.whale, '🐋')} Biggest: $${formatMC(t.biggestBuy)} by ${bigW}\n`;

  text += `\n${bar}\n`;
  // Dynamic footer — escalates with stage from calm entry to climactic peak.
  const STAGE_FOOTERS = {
    BUBBLING:   'Buys pouring in...',
    BREWING:    'Buys accelerating...',
    HEATING_UP: 'Buy pressure rising...',
    PUMPING:    'Demand surging...',
    ON_FIRE:    'Chart melting up...',
    FULL_SEND:  'God candle loading...',
  };
  const stageFooterText = STAGE_FOOTERS[stage.key] || 'Buys stacking...';
  const footer = footerOverride || `${ce(EMOJI.bolt, '⚡')} ${stageFooterText}`;
  text += `\n<i>${footer}</i>`;
  return text;
}

function buildWaveSummary(t) {
  const elapsed = Math.round((Date.now() - t.startedAt) / 1000);
  const timeLabel = elapsed < 60 ? `${elapsed}s` : `${Math.floor(elapsed / 60)}m ${elapsed % 60}s`;

  // Peak stage — getWaveStage at final state is the peak (stage only ascends).
  // Peak banner emojis use animated custom emojis for extra polish.
  const peakStage = getWaveStage(t);
  const aBolt = ce(EMOJI.bolt, '⚡');
  const aFire = ce(EMOJI.fire, '🔥');
  const aRocket = ce(EMOJI.rocket, '🚀');
  const PEAK_BANNERS = {
    BUBBLING:   `${aBolt} BUBBLING`,
    BREWING:    `${aBolt}${aBolt} BREWING`,
    HEATING_UP: `${aBolt}${aBolt}${aBolt}${aBolt} HEATING UP`,
    PUMPING:    `${aFire}${aFire}${aFire}${aFire}${aFire} PUMPING`,
    ON_FIRE:    `${aFire} ON FIRE ${aFire}`,
    FULL_SEND:  `${aRocket} FULL SEND ${aRocket}`,
  };
  const peakBanner = PEAK_BANNERS[peakStage.key];

  // Summary emoji row matches the peak stage — animated custom emojis, capped
  // at a count that stays under Telegram's caption-length limit once combined
  // with the rest of the summary body (title, peak banner, top buyers, etc.)
  let summaryEmojiTag;
  if (peakStage.idx === 5)      summaryEmojiTag = ce(EMOJI.rocket, '🚀');
  else if (peakStage.idx === 4) summaryEmojiTag = ce(EMOJI.fire,   '🔥');
  else                          summaryEmojiTag = ce(EMOJI.bolt,   '⚡');
  const summaryRowCount = Math.min(7 + peakStage.idx, 11); // 7–11 animated emojis
  const summaryRow = summaryEmojiTag.repeat(summaryRowCount);

  const topBuyers = [...t.wallets.entries()]
    .sort((a, b) => b[1].usd - a[1].usd)
    .slice(0, 3)
    .map(([w, d], i) => `${['🥇','🥈','🥉'][i]} <code>${w}</code> — $${formatMC(d.usd)} (${d.count} buy${d.count > 1 ? 's' : ''})`)
    .join('\n');

  const bigW = t.biggestWallet ? `<code>${t.biggestWallet.slice(0, 4)}...${t.biggestWallet.slice(-4)}</code>` : '';

  let text = `${summaryRow}\n\n`;
  // Pad the title with more bolts on each side so it visually balances with
  // the emoji row above. Telegram HTML has no text-align, so symmetric padding
  // is the closest we get to "centered."
  const bolt = ce(EMOJI.bolt, '⚡');
  const pad = bolt.repeat(5);
  text += `${pad} <b>$${escapeHtml(t.ticker)} FRENZY COMPLETE</b> ${pad}\n`;
  text += `<i>Peaked at: ${peakBanner}</i>\n\n`;
  text += `${ce(EMOJI.money, '💰')} <b>$${formatMC(t.totalUsd)}</b> total (${t.totalSol.toFixed(2)} SOL) in ${timeLabel}\n`;
  text += `${ce(EMOJI.barChart, '📊')} ${t.buyCount} buys from ${t.wallets.size} wallets\n`;
  if (t.biggestBuy > 0) text += `${ce(EMOJI.whale, '🐋')} Biggest: $${formatMC(t.biggestBuy)} by ${bigW}\n`;
  if (topBuyers) {
    text += `\n━━━━━━ 🏆 TOP BUYERS ━━━━━━\n`;
    text += `${topBuyers}\n`;
    text += `━━━━━━━━━━━━━━━━━━━━━━━━\n`;
  }
  text += `\n<i>${ce(EMOJI.bolt, '⚡')} Powered by Katapult Protocol</i>`;
  return text;
}

async function postOrUpdateTicker(bot, groupId, tokenAddress, t, dex) {
  // Update price data
  if (dex?.price) t.price = dex.price;
  if (dex?.mcap) t.mcap = dex.mcap;
  if (dex?.priceChange24h !== null) t.priceChange = dex.priceChange24h;

  // Mutex: if another call is mid-create for this ticker, bail (prevents races
  // during the sendVideo/sendPhoto upload window spawning duplicate waves)
  if (t._creating) {
    console.log(`[WAVE] Post skipped — create in flight for $${t.ticker}`);
    return;
  }

  // Rate-limit backoff — if Telegram 429'd us recently, skip edits until it clears
  if (t._backoffUntil && Date.now() < t._backoffUntil) {
    const remaining = Math.ceil((t._backoffUntil - Date.now()) / 1000);
    console.log(`[WAVE] Post skipped — rate-limit backoff ${remaining}s left for $${t.ticker}`);
    return;
  }

  const text = buildWaveMessage(t);
  const shouldShowMedia = waveShouldShowMedia(t);
  const currentStageIdx = getWaveStage(t).idx;

  // Stage crossover: whenever the wave crosses into a higher stage, re-post
  // the message so it bubbles back to the bottom of the chat instead of
  // getting buried under active chatter. Drops the old message and the create
  // branch below sends a fresh one with updated state. Text→media transition
  // (PUMPING crossover) also gets a 3-beat buildup drumroll before the swap.
  let pendingDeleteOfOldText = null;
  let iSetCreating = false;
  const stageJumped = t._lastStageIdx !== undefined && currentStageIdx > t._lastStageIdx;
  const textToMediaSwap = t.messageId && t._mediaType === 'text' && shouldShowMedia;

  if (textToMediaSwap) {
    console.log(`[WAVE] Stage upgrade: text → media buildup for $${t.ticker}`);
    t._creating = true;
    iSetCreating = true;

    const BUILDUP_BEATS = [
      `${ce(EMOJI.bolt, '⚡')} Surging...`,
      `${ce(EMOJI.bolt, '⚡')}${ce(EMOJI.bolt, '⚡')} Building...`,
      `${ce(EMOJI.fire, '🔥')} Breakout...`,
    ];
    for (const beat of BUILDUP_BEATS) {
      try {
        const beatText = buildWaveMessage(t, beat);
        await getAdapter().editMessage(chan(groupId), String(t.messageId), { text: beatText, raw: true });
      } catch (_) { /* swallow — buildup is best-effort */ }
      await new Promise(r => setTimeout(r, 500));
    }

    pendingDeleteOfOldText = t.messageId;
    t.messageId = null;
    t._mediaType = null;
  } else if (stageJumped && t.messageId && currentStageIdx === 5) {
    // Only repost at FULL SEND — the climax. Text→media at PUMPING already
    // has its own repost via the buildup branch above. Everything else just
    // edits the existing wave message in place to keep the flow calm.
    console.log(`[WAVE] FULL SEND crossover — reposting for $${t.ticker}`);
    pendingDeleteOfOldText = t.messageId;
    t.messageId = null; // falls into create branch below
  }

  try {
    if (!t.messageId) {
      if (!iSetCreating) {
        t._creating = true;
        iSetCreating = true;
      }
      // Post wave — text-only until the wave earns media (PUMPING+), then attach video/art
      let waveMedia = null;
      let mediaType = 'text';

      if (shouldShowMedia && t._heroConfig) {
        const waveTier = t._waveTier || t._heroConfig.tiers_active || 2;
        const hasVideo = t._heroConfig.video_enabled && (t._heroConfig.video_tiers || []).includes(waveTier);

        if (hasVideo) {
          // Try video first (top tier)
          try {
            const videoBuffer = await getCachedVideo(groupId, t._heroConfig.token_address || tokenAddress, waveTier);
            if (videoBuffer) {
              waveMedia = videoBuffer;
              mediaType = 'video';
            }
          } catch (_) {}
        }

        // Fall back to art card
        if (!waveMedia && t._heroListing?.id) {
          try {
            const { getArtForListing } = require('./buy-card');
            const artResult = await getArtForListing(t._heroListing.id, waveTier) || await getArtForListing(t._heroListing.id, 1);
            if (artResult?.buffer) {
              waveMedia = artResult.buffer;
              mediaType = 'photo';
            }
          } catch (_) {}
        }
      }

      // TODO Phase 2: migrate Buy Frenzy to startLiveDisplay/updateLiveDisplay/endLiveDisplay
      if (mediaType === 'video') {
        const msg = await getAdapter().sendAlertCard(chan(groupId), { image: { buffer: waveMedia, filename: 'video.mp4', mimeType: 'video/mp4' }, caption: text, extraOpts: { supports_streaming: true } });
        t.messageId = msg.message_id;
        t._mediaType = 'video';
      } else if (mediaType === 'photo') {
        const msg = await getAdapter().sendAlertCard(chan(groupId), { image: { buffer: waveMedia, filename: 'card.png', mimeType: 'image/png' }, caption: text });
        t.messageId = msg.message_id;
        t._mediaType = 'photo';
      } else {
        const msg = await getAdapter().sendAnnouncement(chan(groupId), { text, raw: true });
        t.messageId = msg.message_id;
        t._mediaType = 'text';
      }
      console.log(`[WAVE] Created wave for $${t.ticker} in ${groupId} (msg ${t.messageId}, media: ${mediaType})`);
      t._creating = false;

      // Stage-upgrade: old text wave is now redundant — remove it after new one is up.
      if (pendingDeleteOfOldText) {
        getAdapter().deleteMessage(chan(groupId), String(pendingDeleteOfOldText)).catch(() => {});
      }
    } else {
      // Edit existing wave — caption for photo/video, text for text-only
      if (t._mediaType === 'photo' || t._mediaType === 'video') {
        await getAdapter()._bot.editMessageCaption(text, {
          chat_id: groupId,
          message_id: t.messageId,
          parse_mode: 'HTML',
        }); // TODO Phase 2: adapter.editCaption()
      } else {
        await getAdapter().editMessage(chan(groupId), String(t.messageId), { text, raw: true });
      }
    }
    t.lastUpdated = Date.now();
    // Record the stage we just rendered so we can detect crossovers on the next tick
    t._lastStageIdx = currentStageIdx;
  } catch (e) {
    // Only release the _creating lock if THIS call set it. An edit-path call
    // that fails (e.g. "message not found" because a concurrent creator just
    // deleted+replaced it) must NOT clear the concurrent creator's lock.
    if (iSetCreating) t._creating = false;
    if (e.message?.includes('message is not modified')) {
      // Content unchanged — no action needed, keep messageId
    } else if (e.message?.includes('message to edit not found') || e.message?.includes('message can\'t be edited')) {
      t.messageId = null; // will create fresh on next update
    } else if (e.message?.includes('429 Too Many Requests')) {
      // Telegram rate-limited us. Parse the retry-after hint and set a ticker-
      // local backoff so subsequent edit/send attempts skip until it clears.
      // Wave state is preserved — we just stop spamming Telegram for a bit.
      const match = e.message.match(/retry after (\d+)/);
      const retrySecs = match ? parseInt(match[1], 10) : 30;
      t._backoffUntil = Date.now() + retrySecs * 1000;
      console.warn(`[TICKER] Rate-limited (429) — backing off ${retrySecs}s for $${t.ticker}`);
    } else {
      console.warn(`[TICKER] Update failed:`, e.message);
    }
  }

  // Auto-refresh every 3s — batches multiple buys into one edit to stay under
  // Telegram's rate limit (~1 edit/sec per message). Visually this reads as
  // "3 buys just landed" instead of 3 separate ticks, which feels more dramatic.
  clearTimeout(t.updateTimer);
  t.updateTimer = setTimeout(async () => {
    if (t.buyCount <= (t._lastPostedCount || 0)) return;
    if (t._backoffUntil && Date.now() < t._backoffUntil) return; // skip during backoff
    t._lastPostedCount = t.buyCount;
    const freshDex = await getDexData(tokenAddress);
    await postOrUpdateTicker(bot, groupId, tokenAddress, t, freshDex);
  }, 3_000);

  // Wave ends after 10s of no new buys — post hero card + summary
  clearTimeout(t.freezeTimer);
  t.freezeTimer = setTimeout(async () => {
    clearTimeout(t.updateTimer);
    const key = `${groupId}_${tokenAddress}`;

    if (t.buyCount >= 3 || t.totalUsd >= 200) {
      try {
        // Edit the wave message into the final summary
        const summary = buildWaveSummary(t);
        if (t.messageId) {
          if (t._mediaType === 'photo' || t._mediaType === 'video') {
            await getAdapter()._bot.editMessageCaption(summary, {
              chat_id: groupId,
              message_id: t.messageId,
              parse_mode: 'HTML',
            }).catch(() => {}); // TODO Phase 2: adapter.editCaption()
          } else {
            await getAdapter().editMessage(chan(groupId), String(t.messageId), { text: summary, raw: true }).catch(() => {});
          }
        }

        // Wave is formally over — drop the ticker entry now so the hero card
        // below can pass the sendFullBuyCard abort gate (it refuses to send
        // while a wave is visible for the same group+token).
        liveTickers.delete(key);

        // Hero moment — send the biggest buy's art card or video as the climax
        if (t._heroEvent && t._heroListing && t._heroConfig) {
          try {
            const heroData = t._heroEvent;
            console.log(`[WAVE] Hero card: $${t.ticker} biggest buy $${t.biggestBuy}`);
            await sendFullBuyCard(bot, heroData);
          } catch (e) {
            console.warn(`[WAVE] Hero card failed:`, e.message);
          }
        }

        console.log(`[WAVE] Wave complete for $${t.ticker}: ${t.buyCount} buys, $${t.totalUsd.toFixed(0)} volume`);
      } catch (e) {
        console.warn(`[WAVE] Summary failed:`, e.message);
      }
    } else {
      // Wave never reached the minimum-display threshold; still need to clear state
      liveTickers.delete(key);
    }

    // Mark this (group, token) as recently completed — blocks new cards/waves for POST_WAVE_COOLDOWN_MS
    recentlyCompletedWaves.set(key, Date.now());
    setTimeout(() => {
      if ((recentlyCompletedWaves.get(key) || 0) <= Date.now() - POST_WAVE_COOLDOWN_MS) {
        recentlyCompletedWaves.delete(key);
      }
    }, POST_WAVE_COOLDOWN_MS + 1000);
  }, 20_000);
}

function getWindow(groupId, tokenAddress) {
  const key = `${groupId}_${tokenAddress}`;
  const now = Date.now();
  let win = alertWindows.get(key);
  if (!win || (now - win.startedAt) >= THROTTLE_CONFIG.windowMs) {
    win = { startedAt: now, count: 0, timestamps: [] };
    alertWindows.set(key, win);
  }
  return win;
}

// Clean expired windows every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [key, win] of alertWindows) {
    if ((now - win.startedAt) > THROTTLE_CONFIG.windowMs * 2) {
      if (win.batchTimer) clearTimeout(win.batchTimer);
      alertWindows.delete(key);
    }
  }
}, 5 * 60 * 1000);

// ── Formatting helpers ──

function formatTokenAmount(amount) {
  if (!amount) return '0';
  return parseFloat(amount).toLocaleString('en-US', { maximumFractionDigits: 2 });
}

function formatPrice(price) {
  if (!price) return '0';
  if (price < 0.0001) return price.toFixed(8);
  if (price < 0.01) return price.toFixed(6);
  if (price < 1) return price.toFixed(4);
  return price.toFixed(2);
}

function formatMC(mc) {
  if (!mc) return '—';
  if (mc >= 1e9) return (mc / 1e9).toFixed(2) + 'B';
  if (mc >= 1e6) return (mc / 1e6).toFixed(2) + 'M';
  if (mc >= 1e3) return (mc / 1e3).toFixed(2) + 'K';
  return mc.toFixed(0);
}

// ── DexPaid check (1-hour cache) ──
const _dexPaidCache = new Map(); // key: contractAddress → { paid: bool, fetchedAt }

async function checkDexPaid(contractAddress) {
  const cached = _dexPaidCache.get(contractAddress);
  if (cached && Date.now() - cached.fetchedAt < 3600000) return cached.paid;
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${contractAddress}`);
    const data = await res.json();
    const pair = data?.pairs?.[0];
    const paid = !!(pair?.profile?.url || pair?.info?.imageUrl);
    _dexPaidCache.set(contractAddress, { paid, fetchedAt: Date.now() });
    return paid;
  } catch (err) {
    return false;
  }
}

// ── Caption builder (v3 — clean grouped layout, HTML parse mode) ──

function buildBuyCaption({ tier, ticker: rawTicker, solAmount, usdAmount, score, holderCount, velocityLabel, contractAddress, buyerWallet, price, mcap, priceChange24h, tokensReceived, dexPaid, isTrendingKing }) {
  const ticker = escapeHtml(rawTicker);

  const tierLabel = { 1: 'Nibble', 2: 'Bag', 3: 'Whale', 4: 'Mega Whale' }[tier] || 'Buy';

  // Bolt row — scaled by SOL amount (3x), the visual impact hook
  let caption = `${boltRow(solAmount)}\n\n`;

  // Header — bolt flanks on all tiers
  caption += `${ce(EMOJI.bolt, '⚡')} <b>$${ticker} ${tierLabel}!</b> ${ce(EMOJI.bolt, '⚡')}\n`;

  // Badges line (only if there are badges)
  const badges = [];
  if (isTrendingKing) badges.push('👑 #1 TRENDING');
  if (dexPaid) badges.push(`${ce(EMOJI.check, '✅')} DEXPAID`);
  if (tier >= 3) badges.push(`${ce(EMOJI.whale, '🐋')} WHALE`);
  if (velocityLabel) badges.push(`${ce(EMOJI.rocket, '🚀')} ${velocityLabel.replace(/^[^\w]*/, '').trim()}`);
  if (badges.length > 0) caption += `${badges.join(' · ')}\n`;

  caption += '\n';

  // Trade data
  const usdStr = usdAmount != null ? Number(usdAmount).toFixed(2) : '?';
  const solStr = solAmount != null ? Number(solAmount).toFixed(4) : '?';
  caption += `${ce(EMOJI.money, '💰')} Spent: <b>$${usdStr}</b> (${solStr} SOL)\n`;
  if (tokensReceived) {
    caption += `${ce(EMOJI.bill, '💵')} Got: ${formatTokenAmount(tokensReceived)} ${ticker}\n`;
  }

  // Market context
  if (price) caption += `${ce(EMOJI.chartUp, '📈')} Price: $${formatPrice(Number(price))}\n`;
  caption += `${ce(EMOJI.diamond, '💎')} MC: $${formatMC(mcap)}`;
  if (priceChange24h !== null && priceChange24h !== undefined) {
    const changeEmoji = priceChange24h >= 0 ? ce(EMOJI.green, '🟢') : ce(EMOJI.red, '🔴');
    caption += ` · 24h: ${changeEmoji} ${priceChange24h >= 0 ? '+' : ''}${Number(priceChange24h).toFixed(2)}%`;
  }
  caption += '\n';

  caption += '\n';

  // Buyer + community
  if (buyerWallet) {
    const shortW = `${buyerWallet.slice(0, 4)}...${buyerWallet.slice(-4)}`;
    caption += `${ce(EMOJI.person, '👤')} <a href="https://solscan.io/account/${buyerWallet}">${shortW}</a>`;
  }
  if (holderCount) caption += ` · ${Number(holderCount).toLocaleString()} holders`;
  caption += '\n';

  // Score
  if (score !== null && score !== undefined) {
    caption += `${ce(EMOJI.bolt, '⚡')} Score: ${score}/100\n`;
  }

  caption += '\n';

  // CA
  if (contractAddress) {
    caption += `${ce(EMOJI.tick, '✔️')} CA: <code>${contractAddress}</code>\n`;
    caption += '\n';
    // Links
    const links = [];
    links.push(`${ce(EMOJI.barChart, '📊')} <a href="https://dexscreener.com/solana/${contractAddress}">Chart</a>`);
    links.push(`${ce(EMOJI.rocket, '🚀')} <a href="https://pump.fun/${contractAddress}">Pump</a>`);
    caption += links.join(' · ') + '\n';
  }

  caption += '\n';
  caption += `${ce(EMOJI.bolt, '⚡')} <i>Powered by Katapult Protocol</i>`;
  return caption;
}

function buildSpreeCaption({ ticker: rawTicker, buys, totalSol, totalUsd, score, holderCount, contractAddress, mcap, priceChange24h }) {
  const ticker = escapeHtml(rawTicker);

  // Bolt row scaled by total SOL in the spree
  let caption = `${boltRow(totalSol)}\n\n`;

  caption += `${ce(EMOJI.bolt, '⚡')} <b>$${ticker} BUYING SPREE!</b> ${ce(EMOJI.bolt, '⚡')}\n`;
  caption += `${buys.length} buys in 15 seconds!\n\n`;

  for (const b of buys) {
    const shortW = `${b.buyer_wallet.slice(0, 4)}...${b.buyer_wallet.slice(-4)}`;
    caption += `${ce(EMOJI.money, '💰')} <b>$${Number(b.usd_amount || 0).toFixed(2)}</b> (${Number(b.sol_amount).toFixed(4)} SOL) — <a href="https://solscan.io/account/${b.buyer_wallet}">${shortW}</a>\n`;
  }

  caption += `\n${ce(EMOJI.diamond, '💎')} Total: <b>$${Number(totalUsd).toFixed(2)}</b> (${totalSol.toFixed(4)} SOL)\n`;
  caption += `${ce(EMOJI.diamond, '💎')} MC: $${formatMC(mcap)}`;
  if (priceChange24h !== null && priceChange24h !== undefined) {
    const changeEmoji = priceChange24h >= 0 ? ce(EMOJI.green, '🟢') : ce(EMOJI.red, '🔴');
    caption += ` · 24h: ${changeEmoji} ${priceChange24h >= 0 ? '+' : ''}${Number(priceChange24h).toFixed(2)}%`;
  }
  caption += '\n';

  caption += '\n';

  if (score !== null && score !== undefined) caption += `${ce(EMOJI.bolt, '⚡')} Score: ${score}/100`;
  if (holderCount) caption += ` · ${Number(holderCount).toLocaleString()} holders`;
  if (score !== null || holderCount) caption += '\n';

  if (contractAddress) {
    caption += `\n${ce(EMOJI.tick, '✔️')} CA: <code>${contractAddress}</code>\n`;
    caption += '\n';
    const links = [];
    links.push(`${ce(EMOJI.barChart, '📊')} <a href="https://dexscreener.com/solana/${contractAddress}">Chart</a>`);
    links.push(`${ce(EMOJI.rocket, '🚀')} <a href="https://pump.fun/${contractAddress}">Pump</a>`);
    caption += links.join(' · ') + '\n';
  }

  caption += '\n';
  caption += `${ce(EMOJI.bolt, '⚡')} <i>Powered by Katapult Protocol</i>`;
  return caption;
}

async function getTierThresholds(listingId) {
  try {
    const { data: listing } = await supabase
      .from('token_listings')
      .select('group_chat_id, contract_address')
      .eq('id', listingId)
      .single();

    if (listing) {
      let config = null;

      // Try with token_address first
      try {
        const { data: d1 } = await supabase
          .from('buybot_config')
          .select('min_alert_usd, tier2_threshold, tier3_threshold, tier4_threshold, tiers_active')
          .eq('group_id', String(listing.group_chat_id))
          .eq('token_address', listing.contract_address)
          .limit(1);
        config = d1?.[0] || null;
      } catch (_) {}

      // Fallback: group_id only
      if (!config) {
        try {
          const { data: d2 } = await supabase
            .from('buybot_config')
            .select('min_alert_usd, tier2_threshold, tier3_threshold, tier4_threshold, tiers_active')
            .eq('group_id', String(listing.group_chat_id))
            .limit(1);
          config = d2?.[0] || null;
        } catch (_) {}
      }

      if (config) {
        console.log(`[BUY-ALERTS] Thresholds: T1=$${config.min_alert_usd} T2=$${config.tier2_threshold} active=${config.tiers_active}`);
        return {
          t1: parseFloat(config.min_alert_usd) || 5,
          t2: parseFloat(config.tier2_threshold) || 100,
          t3: parseFloat(config.tier3_threshold) || 1000,
          t4: parseFloat(config.tier4_threshold) || 5000,
          tiersActive: config.tiers_active || 4,
          isUsd: true,
        };
      }
      console.warn(`[BUY-ALERTS] No buybot_config found for group ${listing.group_chat_id} — using defaults`);
    }
  } catch (e) { console.warn('[BUY-ALERTS] tier threshold fetch:', e.message); }

  return { t1: 5, t2: 100, t3: 1000, t4: 5000, tiersActive: 4, isUsd: true };
}

// SOL price cache (30s TTL)
let _solPriceCache = { price: 150, fetchedAt: 0 };

async function getSolPrice() {
  const now = Date.now();
  if (now - _solPriceCache.fetchedAt < 30000) return _solPriceCache.price;
  try {
    const res = await fetch(
      'https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd'
    );
    const data = await res.json();
    _solPriceCache = { price: data.solana.usd, fetchedAt: now };
    return data.solana.usd;
  } catch (e) {
    return _solPriceCache.price;
  }
}

function shortenWallet(wallet) {
  if (!wallet || wallet.length < 8) return wallet;
  return `${wallet.slice(0, 4)}...${wallet.slice(-4)}`;
}

// Count buys in sliding time windows to detect streaks
async function checkVelocity(tokenAddress) {
  const windows = [
    { minutes: 15, count: 10, label: '🚀 PUMPING!' },
    { minutes: 10, count: 5, label: '⚡ FOMO alert!' },
    { minutes: 5, count: 3, label: '🔥 Buying spree!' },
  ];

  for (const w of windows) {
    const since = new Date(Date.now() - w.minutes * 60 * 1000).toISOString();
    const { count } = await supabase
      .from('buy_events')
      .select('*', { count: 'exact', head: true })
      .eq('token_address', tokenAddress)
      .gte('created_at', since);

    if ((count || 0) >= w.count) return w.label;
  }
  return null;
}

// Check if wallet has bought this token before
async function isNewHolder(tokenAddress, buyerWallet) {
  try {
    const { count } = await supabase
      .from('buy_events')
      .select('*', { count: 'exact', head: true })
      .eq('token_address', tokenAddress)
      .eq('buyer_wallet', buyerWallet);
    return (count || 0) <= 1; // 1 = this is their first buy (the current one)
  } catch (e) {
    return false;
  }
}

// Fetch DexScreener market data (cached 30s)
let _dexCache = new Map(); // key: contractAddress → { data, fetchedAt }
async function getDexData(contractAddress) {
  const cached = _dexCache.get(contractAddress);
  if (cached && Date.now() - cached.fetchedAt < 30000) return cached.data;
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${contractAddress}`);
    const json = await res.json();
    // Pick the pair with the most liquidity (not just first returned)
    const pair = json.pairs?.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))?.[0];
    const data = {
      price: pair?.priceUsd || null,
      mcap: pair?.marketCap || pair?.fdv || null,
      priceChange24h: pair?.priceChange?.h24 ?? null,
    };
    _dexCache.set(contractAddress, { data, fetchedAt: Date.now() });
    return data;
  } catch (e) {
    return { price: null, mcap: null, priceChange24h: null };
  }
}

// Process a single buy_event row — buffers for spree detection
async function processBuyEvent(bot, event) {
  const { id, token_address, buyer_wallet, sol_amount, tier, group_id } = event;

  // Dedup — skip if already processed (race condition / duplicate webhook)
  if (isDuplicate(id)) {
    console.log(`[BUY-ALERTS] Skipping duplicate event ${id}`);
    return;
  }

  // Recalculate USD from SOL × live price for 2-decimal precision
  // The webhook may store a rounded value — this ensures $5.53 not $6
  let usd_amount = event.usd_amount;
  if (sol_amount) {
    const solPrice = await getSolPrice();
    const precise = parseFloat((Number(sol_amount) * solPrice).toFixed(2));
    if (precise > 0) usd_amount = precise;
  }

  try {
    // Mark alerted immediately to prevent double-dispatch
    await supabase.from('buy_events').update({ alerted: true }).eq('id', id);

    // Look up buybot config for this group+token
    let config = null;
    try {
      const { data: d1 } = await supabase
        .from('buybot_config')
        .select('*')
        .eq('token_address', token_address)
        .eq('group_id', group_id)
        .eq('enabled', true)
        .limit(1);
      config = d1?.[0] || null;
    } catch (_) {}
    // Fallback: group_id only
    if (!config) {
      try {
        const { data: d2 } = await supabase
          .from('buybot_config')
          .select('*')
          .eq('group_id', group_id)
          .eq('enabled', true)
          .limit(1);
        config = d2?.[0] || null;
      } catch (_) {}
    }

    if (!config) return;
    if (!config.wizard_completed) return;
    if ((usd_amount || 0) < (config.min_alert_usd || 1)) return;

    // Look up token listing
    const { data: listing } = await supabase
      .from('token_listings')
      .select('id, token_name, token_ticker, token_health(katapult_score, holder_count)')
      .eq('contract_address', token_address)
      .single();

    if (!listing) return;

    // Instant-first alert with smart throttle
    const win = getWindow(group_id, token_address);
    win.count++;

    const ticker = listing.token_ticker;
    const health = Array.isArray(listing.token_health) ? listing.token_health[0] : listing.token_health;
    const score = health?.katapult_score ?? null;
    const holderCount = health?.holder_count ?? null;
    const dex = await getDexData(token_address);

    // Dynamic floor — prevent spam on high-cap tokens with low thresholds
    // Floor is the LOWER of: market-cap-based minimum OR the user's T1 threshold
    // This respects user-set thresholds while still protecting against absurdly low values
    const mcap = dex?.mcap || 0;
    const mcapFloor = mcap >= 1_000_000_000 ? 200
      : mcap >= 500_000_000 ? 100
      : mcap >= 100_000_000 ? 50
      : mcap >= 10_000_000 ? 15
      : mcap >= 1_000_000 ? 5
      : 1;
    // Use thresholds directly from the config we already fetched (most reliable — same row, same query)
    const thresholds = {
      t1: parseFloat(config.min_alert_usd) || 5,
      t2: parseFloat(config.tier2_threshold) || 100,
      t3: parseFloat(config.tier3_threshold) || 1000,
      t4: parseFloat(config.tier4_threshold) || 5000,
      tiersActive: config.tiers_active || 4,
    };
    const userT1 = thresholds.t1;
    const dynamicFloor = Math.min(mcapFloor, userT1);
    if ((usd_amount || 0) < dynamicFloor) return;
    const velocityLabel = await checkVelocity(token_address);
    console.log(`[BUY-ALERTS] ${ticker} $${usd_amount} — thresholds: T1=$${thresholds.t1} T2=$${thresholds.t2} active=${thresholds.tiersActive}`);

    let alertTier = tier;
    let effectiveTier = tier;
    // Determine tier from USD amount against USD thresholds
    const buyUsd = usd_amount || 0;
    if (buyUsd >= thresholds.t4 && thresholds.t4 > 0) alertTier = 4;
    else if (buyUsd >= thresholds.t3 && thresholds.t3 > 0) alertTier = 3;
    else if (buyUsd >= thresholds.t2 && thresholds.t2 > 0) alertTier = 2;
    else alertTier = 1;
    // Only use tiers that are active
    const active = thresholds.tiersActive || 4;
    if (alertTier > active) alertTier = active;
    const { mapPromptTier } = require('../lib/prompt-tier-map');
    effectiveTier = mapPromptTier(alertTier, active);

    // Post-wave cooldown: if a wave just finished for this token, silence all
    // alerts (cards AND waves) for 60s so orphan buys don't stack on top.
    const tickerKey = `${group_id}_${token_address}`;
    const lastWaveEnd = recentlyCompletedWaves.get(tickerKey) || 0;
    if (lastWaveEnd && (Date.now() - lastWaveEnd) < POST_WAVE_COOLDOWN_MS) {
      console.log(`[BUY-ALERTS] Post-wave cooldown active for ${ticker} — suppressing ($${usd_amount})`);
      return;
    }

    // Wave-active gate: if a wave is already posted OR mid-creation, suppress
    // individual card sends (even top-tier). All buys feed into the wave only —
    // whales get credited inside the wave caption via the "BIG BUY" flash line.
    const activeWave = liveTickers.get(tickerKey);
    const waveVisible = !!(activeWave && (activeWave.messageId || activeWave._creating));

    // Decide: art card/video or live ticker?
    const isTopTier = alertTier === active;
    const cardKey = tickerKey;
    const isSending = activeSends.has(cardKey);
    const lastCard = lastCardSent.get(cardKey) || 0;
    const timeSinceLastCard = Date.now() - lastCard;
    const minGapReady = timeSinceLastCard >= THROTTLE_CONFIG.cardCooldownMs;

    let sentCard = false;

    if (!waveVisible && !isSending && (isTopTier || minGapReady)) {
      activeSends.add(cardKey);
      try {
        if (isTopTier) {
          console.log(`[BUY-ALERT] Top-tier T${alertTier}/${active} for ${ticker} ($${usd_amount})`);
        } else {
          console.log(`[BUY-ALERT] Card for ${ticker} ($${usd_amount}) — ${Math.round(timeSinceLastCard / 1000)}s gap`);
        }
        await sendFullBuyCard(bot, { event, listing, config, effectiveTier, alertTier, ticker, sol_amount, usd_amount, buyer_wallet, score, holderCount, dex, velocityLabel, group_id, token_address });
        lastCardSent.set(cardKey, Date.now());
        sentCard = true;
      } finally {
        activeSends.delete(cardKey);
      }
    }

    // Feed every buy into the wave tracker. Mark as whale if T2+ so the
    // wave caption can flash a "BIG BUY +$X" line for it.
    const t = createOrUpdateTicker(group_id, token_address, {
      usdAmount: usd_amount,
      solAmount: sol_amount,
      buyerWallet: buyer_wallet,
      ticker,
      isWhale: alertTier >= 2,
    });

    // Always store listing + config ref for wave media
    if (!t._heroListing) t._heroListing = listing;
    if (!t._heroConfig) t._heroConfig = config;
    if (!t._waveTier) t._waveTier = alertTier;

    // Tier upgrade mid-wave — delete old message so it re-sends with new media.
    // Acquire the _creating lock across the delete + null-out so concurrent
    // events during the delete await can't see a "no wave" window and fire
    // their own cards. Released just before postOrUpdateTicker is called so
    // it can re-acquire the lock cleanly inside its create branch.
    if (alertTier > (t._waveTier || 0) && t.messageId) {
      console.log(`[WAVE] Tier upgrade T${t._waveTier}→T${alertTier} — upgrading wave media`);
      t._creating = true;
      try {
        await getAdapter().deleteMessage(chan(group_id), String(t.messageId));
      } catch (_) {}
      t.messageId = null;
      t._mediaType = null;
      t._waveTier = alertTier;
      t._creating = false; // release; postOrUpdateTicker re-acquires inside create branch
    }

    // Track the biggest buy for the hero card at wave end
    if ((usd_amount || 0) >= (t._heroBuyUsd || 0)) {
      t._heroBuyUsd = usd_amount;
      t._heroEvent = { event, listing, config, effectiveTier, alertTier, ticker, sol_amount, usd_amount, buyer_wallet, score, holderCount, dex, velocityLabel, group_id, token_address };
      t._heroListing = listing;
      t._heroConfig = config;
    }

    // Show the wave once enough buys have been absorbed. To avoid hammering
    // Telegram with an edit per buy (which trips 429), only call directly on
    // the FIRST post (wave creation) or if ≥2s have passed since the last
    // edit. Otherwise the 3s auto-refresh timer will batch this buy with the
    // next one into a single edit.
    if (!sentCard) {
      const waveBuysAbsorbed = t.buyCount - (t._lastCardCount || 0);
      if (waveBuysAbsorbed >= THROTTLE_CONFIG.tickerThreshold) {
        const sinceLastEdit = Date.now() - (t.lastUpdated || 0);
        if (!t.messageId || sinceLastEdit >= 2000) {
          await postOrUpdateTicker(bot, group_id, token_address, t, dex);
        }
        // else — let the auto-refresh timer handle it (ticker state was already updated)
      }
    } else {
      t._lastCardCount = t.buyCount;
    }
  } catch (e) {
    console.error('[BUY-ALERTS] processBuyEvent error:', e.message);
    try { await supabase.from('buy_events').update({ alerted: false }).eq('id', id); } catch (e) { console.warn('[BUY-ALERTS] failed to reset alerted flag:', e.message); }
  }
}

// Flush the buffer — post single card or combined spree
// Send a full art buy card — called directly by the throttle system
async function sendFullBuyCard(bot, { event, listing, config, effectiveTier, alertTier, ticker, sol_amount, usd_amount, buyer_wallet, score, holderCount, dex, velocityLabel, group_id, token_address }) {
  const shortWallet = shortenWallet(buyer_wallet);
  const chatId = group_id;

  // Early abort: if a wave is already visible for this (group, token), bail
  // before we spend time rendering. The processBuyEvent gate should have
  // caught this, but state can change between the gate check and this call.
  const tickerKey = `${group_id}_${token_address}`;
  const waveAtStart = liveTickers.get(tickerKey);
  if (waveAtStart && (waveAtStart.messageId || waveAtStart._creating)) {
    console.log(`[BUY-ALERT] Abort card pre-render — wave already visible for ${ticker}`);
    return;
  }

  // Fetch dexPaid in parallel with card render — don't block on it
  let dexPaid = false;
  let cardImage = null;
  const [dexPaidResult, cardResult] = await Promise.allSettled([
    checkDexPaid(token_address),
    renderBuyCard({
      ticker, solAmount: sol_amount, usdAmount: usd_amount,
      buyerWallet: shortWallet, tier: effectiveTier, alertTier: alertTier || effectiveTier, listingId: listing.id,
      velocityLabel, contractAddress: token_address, holderCount, mcap: dex.mcap,
    }),
  ]);
  if (dexPaidResult.status === 'fulfilled') dexPaid = dexPaidResult.value;
  if (cardResult.status === 'fulfilled') cardImage = cardResult.value.image;
  else console.error('[BUY-ALERTS] Card render failed:', cardResult.reason?.message);

  // tokensReceived: not yet stored in buy_events — will be null until column is added
  const tokensReceived = event.token_amount || null;

  // Check if this token is #1 trending (crown badge)
  let isTrendingKing = false;
  try {
    const { getTrendingTokens } = require('./boosts');
    const trending = await getTrendingTokens(1);
    if (trending.length > 0 && trending[0].listing_id === listing.id) {
      isTrendingKing = true;
    }
  } catch (e) { console.warn('[BUY-ALERTS] trending check:', e.message); }

  const caption = buildBuyCaption({
    tier: alertTier || effectiveTier, ticker, solAmount: sol_amount, usdAmount: usd_amount,
    score, holderCount, velocityLabel, contractAddress: token_address,
    buyerWallet: buyer_wallet, price: dex.price, mcap: dex.mcap,
    priceChange24h: dex.priceChange24h, tokensReceived, dexPaid, isTrendingKing,
  });

  // Build inline buttons for buy alerts
  const buyAlertButtons = {
    inline_keyboard: [
      [
        { text: `🗳 Vote for $${ticker}`, callback_data: `vote_${listing.id}` },
        { text: '📊 Chart', url: `https://dexscreener.com/solana/${token_address}` },
      ],
    ],
  };

  // Check for video alert — requires wizard_completed + per-buybot-tier gating
  let videoSent = false;
  const videoCheckTier = alertTier || effectiveTier;
  if (!config.wizard_completed) {
    console.log(`[BUY-ALERTS] Video skipped — wizard not completed for group ${group_id}`);
  } else try {
    const { getGroupTier: getGrpTier } = require('../lib/subscription');
    const grpTier = await getGrpTier(group_id);
    let videoAllowed = false;
    if (grpTier === 'free') {
      // Free: video only on highest active buybot tier
      const activeTiers = config.tiers_active || 4;
      videoAllowed = (videoCheckTier === activeTiers);
    } else {
      // Standard/Premium: check tier media config from buybot_config
      try {
        const { data: bbCfgArr } = await supabase
          .from('buybot_config')
          .select(`tier_${videoCheckTier}_media`)
          .eq('token_address', token_address)
          .eq('group_id', group_id)
          .limit(1);
        const mediaMode = bbCfgArr?.[0]?.[`tier_${videoCheckTier}_media`] || 'image';
        videoAllowed = (mediaMode === 'video');
      } catch (_) {
        // No config or column missing — default to image
        videoAllowed = false;
      }
    }

    const eligResult = videoAllowed
      ? await checkVideoEligibility({ groupId: group_id, tokenAddress: token_address, tier: videoCheckTier })
      : { eligible: false, reason: 'videoAllowed=false' };
    if (!eligResult.eligible && videoAllowed) {
      console.log(`[BUY-ALERTS] Video eligible check failed for ${ticker} T${videoCheckTier}: ${eligResult.reason}`);
    }
    if (eligResult.eligible) {
      // Fetch video + render overlay in parallel (they don't depend on each other)
      const { renderBuyCardOverlay, compositeVideoOverlay } = require('./video-overlay');
      const [videoBuffer, overlayPng] = await Promise.all([
        getCachedVideo(group_id, token_address, videoCheckTier),
        renderBuyCardOverlay({
          ticker, solAmount: sol_amount, usdAmount: usd_amount,
          buyerWallet: shortenWallet(buyer_wallet), tier: alertTier || effectiveTier,
          listingId: listing.id, velocityLabel, contractAddress: token_address,
          holderCount, mcap: dex.mcap,
        }).catch(e => {
          console.error(`[BUY-ALERTS] Overlay render failed for ${ticker}:`, e.message);
          return null;
        }),
      ]);

      if (videoBuffer) {
        let finalVideo = videoBuffer;
        // Composite overlay onto video
        try {
          if (overlayPng) {
            const composited = await compositeVideoOverlay(videoBuffer, overlayPng);
            if (composited) finalVideo = composited;
          }
        } catch (e) {
          console.warn('[BUY-ALERTS] Video overlay failed, sending raw:', e.message);
        }
        // Final abort: skip sending video if a wave formed during our prep
        const waveNowV = liveTickers.get(tickerKey);
        if (waveNowV && (waveNowV.messageId || waveNowV._creating)) {
          console.log(`[BUY-ALERT] Abort video — wave formed during prep for ${ticker}`);
          videoSent = true; // prevent fallback sendPhoto from also firing
          return;
        }
        await getAdapter().sendAlertCard(chan(chatId), { image: { buffer: finalVideo, filename: 'video.mp4', mimeType: 'video/mp4' }, caption, actions: compatActionsFromInlineKeyboard(buyAlertButtons?.inline_keyboard), extraOpts: { supports_streaming: true } });
        console.log(`[BUY-ALERTS] Sent VIDEO for ${ticker} T${alertTier || effectiveTier}`);
        videoSent = true;
      }
    }
  } catch (e) {
    console.error('[BUY-ALERTS] Video failed, falling back to static:', e.message);
  }

  if (!videoSent) {
    // Final abort check: if a wave formed DURING our render/video window, bail.
    // Posting now would land BELOW the wave in chat and push it up.
    const waveNow = liveTickers.get(tickerKey);
    if (waveNow && (waveNow.messageId || waveNow._creating)) {
      console.log(`[BUY-ALERT] Abort card pre-send — wave formed during render for ${ticker}`);
      return;
    }

    // Video tier fallback logic
    const isVideoTier = config.video_enabled && (config.video_tiers || []).includes(videoCheckTier);
    if (isVideoTier && cardImage) {
      // Video on cooldown — fall back to static art card (not text-only)
      console.log(`[BUY-ALERTS] Video tier T${videoCheckTier} on cooldown — falling back to art card`);
      await getAdapter().sendAlertCard(chan(chatId), { image: { buffer: cardImage, filename: 'card.png', mimeType: 'image/png' }, caption, actions: compatActionsFromInlineKeyboard(buyAlertButtons?.inline_keyboard) });
    } else if (cardImage) {
      await getAdapter().sendAlertCard(chan(chatId), { image: { buffer: cardImage, filename: 'card.png', mimeType: 'image/png' }, caption, actions: compatActionsFromInlineKeyboard(buyAlertButtons?.inline_keyboard) });
    } else {
      await getAdapter().sendAnnouncement(chan(chatId), { text: caption, raw: true, actions: compatActionsFromInlineKeyboard(buyAlertButtons?.inline_keyboard) });
    }
  }

  // Post whale buys to trending channel — scaled by market cap, max 1 per token per day
  const whaleMcap = dex?.mcap || 0;
  const whaleMinUsd = whaleMcap >= 1_000_000_000 ? 50000
    : whaleMcap >= 100_000_000 ? 25000
    : whaleMcap >= 10_000_000 ? 10000
    : whaleMcap >= 1_000_000 ? 5000
    : 2500;
  const whaleKey = `whale_trending_${token_address}`;
  const lastWhalePost = global._whaleTrendingCooldowns?.get(whaleKey) || 0;
  if (!global._whaleTrendingCooldowns) global._whaleTrendingCooldowns = new Map();
  const lastWhaleAmount = global._whaleTrendingAmounts?.get(whaleKey) || 0;
  if (!global._whaleTrendingAmounts) global._whaleTrendingAmounts = new Map();
  const cooldownActive = (Date.now() - lastWhalePost) < 24 * 60 * 60 * 1000;
  const whaleEligible = (usd_amount || 0) >= whaleMinUsd && (!cooldownActive || (usd_amount || 0) >= lastWhaleAmount * 2);
  if (whaleEligible) {
    global._whaleTrendingCooldowns.set(whaleKey, Date.now());
    global._whaleTrendingAmounts.set(whaleKey, usd_amount || 0);
    try {
      const TRENDING_CHANNEL_ID = process.env.TRENDING_CHANNEL_ID || '@KatapultTrending';
      const whaleCaption = `🐋 WHALE ALERT\n\n` + caption + `\n\n<i>via @KatapultLaunchBot</i>`;
      const whaleButtons = {
        inline_keyboard: [[
          { text: `🗳 Vote for $${ticker}`, url: 'https://t.me/KatapultLaunchBot?start=vote' },
          { text: '📊 Chart', url: `https://dexscreener.com/solana/${token_address}` },
        ]],
      };

      if (videoSent) {
        // Video was sent to group — re-send to trending too if we have the buffer
        // (video buffer isn't retained, so fall back to photo or text)
        if (cardImage) {
          await getAdapter().sendAlertCard(chan(TRENDING_CHANNEL_ID), { image: { buffer: cardImage, filename: 'card.png', mimeType: 'image/png' }, caption: whaleCaption, actions: compatActionsFromInlineKeyboard(whaleButtons?.inline_keyboard) });
        } else {
          await getAdapter().sendAnnouncement(chan(TRENDING_CHANNEL_ID), { text: whaleCaption, raw: true, actions: compatActionsFromInlineKeyboard(whaleButtons?.inline_keyboard) });
        }
      } else if (cardImage) {
        await getAdapter().sendAlertCard(chan(TRENDING_CHANNEL_ID), { image: { buffer: cardImage, filename: 'card.png', mimeType: 'image/png' }, caption: whaleCaption, actions: compatActionsFromInlineKeyboard(whaleButtons?.inline_keyboard) });
      } else {
        await getAdapter().sendAnnouncement(chan(TRENDING_CHANNEL_ID), { text: whaleCaption, raw: true, actions: compatActionsFromInlineKeyboard(whaleButtons?.inline_keyboard) });
      }
    } catch (e) { console.warn('[BUY-ALERTS] Trending whale post failed:', e.message); }
    console.log(`[BUY-ALERTS] Whale posted to trending: ${ticker} $${usd_amount} (min: $${whaleMinUsd}, MC: $${formatMC(whaleMcap)})`);
  }
}

// Polling loop — call startBuyAlertPoller(bot) once from index.js
function startBuyAlertPoller(bot) {
  console.log('[BUY-ALERTS] Poller started (5s interval)');

  setInterval(async () => {
    try {
      const { data: events } = await supabase
        .from('buy_events')
        .select('*')
        .eq('alerted', false)
        .not('group_id', 'is', null)
        .order('created_at', { ascending: true })
        .limit(10);

      if (!events || events.length === 0) return;

      for (const event of events) {
        await processBuyEvent(bot, event);
      }
    } catch (e) {
      console.error('[BUY-ALERTS] Poller error:', e.message);
    }
  }, 5000);
}

// ── Webhook retry poller — re-register failed webhooks every 5 minutes ──
function startWebhookRetryPoller() {
  const { getAdapter } = require('../lib/chains');
  const WEBHOOK_BASE_URL = process.env.WEBHOOK_BASE_URL || 'https://usekaplex.com';

  setInterval(async () => {
    try {
      // Find configs with missing webhooks — join to token_listings for chain info
      const { data: configs } = await supabase
        .from('buybot_config')
        .select('id, token_address, group_id')
        .eq('enabled', true)
        .is('webhook_id', null);

      if (!configs || configs.length === 0) return;

      console.log(`[WEBHOOK-RETRY] Found ${configs.length} configs with missing webhooks`);

      for (const config of configs) {
        try {
          // Look up the chain for this token
          const { data: listing } = await supabase.from('token_listings').select('chain').eq('contract_address', config.token_address).limit(1).single();
          const chain = listing?.chain || 'solana';
          const adapter = getAdapter(chain);
          const webhookUrl = `${WEBHOOK_BASE_URL}/api/webhooks/buy?chain=${chain}`;
          const webhookId = await adapter.createBuyWebhook({ tokenAddress: config.token_address, webhookUrl });
          await supabase
            .from('buybot_config')
            .update({ webhook_id: webhookId, updated_at: new Date().toISOString() })
            .eq('id', config.id);
          console.log(`[WEBHOOK-RETRY] Registered ${chain} webhook ${webhookId} for group ${config.group_id}`);
        } catch (e) {
          console.warn(`[WEBHOOK-RETRY] Failed for group ${config.group_id}:`, e.message);
        }
      }
    } catch (e) {
      console.error('[WEBHOOK-RETRY] Poller error:', e.message);
    }
  }, 5 * 60 * 1000); // every 5 minutes
}

module.exports = { processBuyEvent, startBuyAlertPoller, startWebhookRetryPoller };
