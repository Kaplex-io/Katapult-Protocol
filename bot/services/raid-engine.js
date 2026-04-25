// bot/services/raid-engine.js
// Raid engine v2 — manages active raids, tier progression, refire, expire.
// In-memory state for active raids, DB for persistence.

const { supabase } = require('../lib/supabase');
const { getRaidStage, STAGE_LABELS } = require('../config/raid-themes');
const { getGroupTier, getRaidLimits } = require('../lib/subscription');
const { EMOJI, ce } = require('../lib/custom-emoji');

function escapeHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
const { assembleRaidPrompt } = require('../lib/raid-assembler');
const { buildRaidCardCaption, buildRaidCardButtons, extractTweetId } = require('./raid-card');
const { compositeRaidCard, compositeClosingCard, TIER_COLORS } = require('./raid-card-compositor');
const { buildClosingCardCaption, buildClosingCardButtons } = require('./raid-closing-card');
const { verifyRaid } = require('./raid-verifier');
const { getRaidArt } = require('./raid-art-pool');
const { awardJoinXP, awardRaidEndXP } = require('./raid-xp');

// ── Active raids in memory ──────────────────────────────────────────────────
const activeRaids = new Map(); // key: groupId → raid state

// Refire + expire + poll timers
const refireTimers = new Map(); // key: raidId → interval handle
const expireTimers = new Map(); // key: raidId → timeout handle
const pollTimers = new Map();   // key: raidId → interval handle

const POLL_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const TWITTERAPI_BASE = 'https://api.twitterapi.io/twitter';
const TWITTERAPI_KEY = process.env.TWITTERAPI_KEY || process.env.TWITTER_API_KEY || '';

/**
 * Initialize a raid in memory after DB insert
 */
function initRaidState(raid) {
  const state = {
    raidId: raid.id,
    groupId: String(raid.group_id),
    ticker: raid.ticker || '',
    theme: raid.theme || 'war_room',
    targetUrl: raid.target_x_post_url,
    currentTier: raid.current_stage || 1,
    raiderCount: raid.raider_count || 0,
    messageId: raid.pinned_message_id || null,
    mediaType: raid.pinned_message_id ? 'photo' : 'text', // if pinned, it was a photo card
    thresholds: raid.thresholds || {},
    refireSeconds: raid.refire_interval_seconds || 300,
    expiresAt: new Date(raid.expires_at).getTime(),
    startedAt: new Date(raid.created_at).getTime(),
    listingId: raid.listing_id,
    imageOrVideoPerTier: raid.image_or_video_per_tier || {},
    recentJoiners: [], // last 5 usernames for social proof
    selfReportedEngagement: { likes: 0, reposts: 0, replies: 0 }, // live self-reported counts
  };
  activeRaids.set(state.groupId, state);
  return state;
}

function getActiveRaid(groupId) {
  return activeRaids.get(String(groupId)) || null;
}

// ── Tier thresholds (raider count) ──────────────────────────────────────────
const TIER_RAIDER_THRESHOLDS = [0, 1, 6, 16, 31, 51]; // index = tier

function getTierForRaiderCount(count) {
  for (let t = 5; t >= 1; t--) {
    if (count >= TIER_RAIDER_THRESHOLDS[t]) return t;
  }
  return 1;
}

// ── Join handling (SMASH THE RAID button) ────────────────────────────────────
async function handleRaidJoin(bot, query) {
  const data = query.data; // raid_join:<raidId>
  const raidId = data.split(':')[1];
  const userId = String(query.from.id);
  const username = query.from.username || query.from.first_name || '';
  const groupId = String(query.message.chat.id);

  const state = activeRaids.get(groupId);
  if (!state || state.raidId !== raidId) {
    return bot.answerCallbackQuery(query.id, { text: 'This raid has ended.' });
  }

  // Check if already joined
  const { data: existing } = await supabase
    .from('raid_participants')
    .select('id')
    .eq('raid_id', raidId)
    .eq('user_id', userId)
    .single();

  if (existing) {
    return bot.answerCallbackQuery(query.id, { text: '✅ Already in! Use the buttons above to smash the post.' });
  }

  // Record join
  await supabase
    .from('raid_participants')
    .insert({
      raid_id: raidId,
      user_id: userId,
      username,
      x_handle: username, // best guess — can be updated later
    });

  state.raiderCount++;

  // Award join XP + check badges
  const xpResult = await awardJoinXP(userId, groupId, username, state.startedAt).catch(e => {
    console.warn('[RAID-XP] Join XP failed:', e.message);
    return null;
  });

  // Track recent joiners for social proof on the card
  state.recentJoiners.push(username);
  if (state.recentJoiners.length > 5) state.recentJoiners.shift();

  // Check tier progression
  const newTier = getTierForRaiderCount(state.raiderCount);
  const tierChanged = newTier > state.currentTier;

  if (tierChanged) {
    state.currentTier = newTier;
    await supabase
      .from('raid_events')
      .update({ current_stage: newTier, raider_count: state.raiderCount })
      .eq('id', raidId);

    // Tier escalation hype announcement
    const newLabel = STAGE_LABELS[newTier] || 'UNKNOWN';
    const hypeEmoji = ce(EMOJI.bolt, '⚡').repeat(newTier * 2);
    bot.sendMessage(groupId,
      `${hypeEmoji}\n` +
      `${ce(EMOJI.fire, '🔥')} <b>TIER ${newTier} — ${newLabel}!</b>\n` +
      `${state.raiderCount} raiders and climbing!\n` +
      `${hypeEmoji}`,
      { parse_mode: 'HTML' }
    ).catch(() => {});

    // Fire new tier art
    await fireRaidCard(bot, state, true);
  } else {
    await supabase
      .from('raid_events')
      .update({ raider_count: state.raiderCount })
      .eq('id', raidId);

    // Update the pinned card caption with new raider count
    updatePinnedCard(bot, state).catch(() => {});
  }

  const stageLabel = STAGE_LABELS[state.currentTier] || 'ASSEMBLING';
  let msg = tierChanged
    ? `🚀 JOINED! T${state.currentTier} — ${stageLabel}!`
    : `⚡ JOINED! (${state.raiderCount} raiders)`;

  if (xpResult) {
    msg += ` +${xpResult.xp} XP`;
    if (xpResult.newBadges.length > 0) {
      msg += ` | ${xpResult.newBadges.map(b => `${b.emoji} ${b.name}`).join(', ')}`;
    }
  }

  return bot.answerCallbackQuery(query.id, { text: msg, show_alert: xpResult?.newBadges?.length > 0 });
}

// ── Self-report action handler (Like/Repost/Comment buttons) ────────────────
async function handleRaidAction(bot, query) {
  const parts = query.data.split(':'); // raid_act:like:raidId
  const action = parts[1]; // like, repost, comment
  const raidId = parts[2];
  const userId = String(query.from.id);
  const groupId = String(query.message.chat.id);

  const state = activeRaids.get(groupId);
  if (!state || state.raidId !== raidId) {
    return bot.answerCallbackQuery(query.id, { text: 'This raid has ended.' });
  }

  // Check if user has joined the raid
  const { data: participant } = await supabase
    .from('raid_participants')
    .select('id, actions')
    .eq('raid_id', raidId)
    .eq('user_id', userId)
    .single();

  if (!participant) {
    return bot.answerCallbackQuery(query.id, { text: '⚔️ Join the raid first!', show_alert: true });
  }

  // Map callback action to DB field
  const actionMap = { like: 'like', repost: 'rt', comment: 'reply' };
  const engagementMap = { like: 'likes', repost: 'reposts', comment: 'replies' };
  const dbKey = actionMap[action];
  const engKey = engagementMap[action];

  if (!dbKey) return bot.answerCallbackQuery(query.id, { text: 'Unknown action.' });

  // Check if already reported
  const currentActions = participant.actions || {};
  if (currentActions[dbKey]) {
    return bot.answerCallbackQuery(query.id, { text: `✅ Already recorded your ${action}!` });
  }

  // Record the action
  currentActions[dbKey] = true;
  await supabase
    .from('raid_participants')
    .update({ actions: currentActions })
    .eq('id', participant.id);

  // Update in-memory engagement count
  if (engKey && state.selfReportedEngagement) {
    state.selfReportedEngagement[engKey]++;
  }

  // Update the pinned card with new engagement
  updatePinnedCard(bot, state).catch(() => {});

  const labels = { like: '❤️ Like', repost: '🔄 Repost', comment: '💬 Comment' };
  return bot.answerCallbackQuery(query.id, { text: `${labels[action] || action} recorded!` });
}

// ── Load recent joiners from DB (survives restarts) ────────────────────────
async function loadRecentJoiners(raidId) {
  const { data } = await supabase
    .from('raid_participants')
    .select('username')
    .eq('raid_id', raidId)
    .order('joined_at', { ascending: false })
    .limit(5);

  return (data || []).map(r => r.username).filter(Boolean).reverse();
}

// ── Update pinned card caption (live raider count) ─────────────────────────
async function updatePinnedCard(bot, state) {
  if (!state.messageId) return;

  const remaining = Math.max(0, state.expiresAt - Date.now());
  const minutesRemaining = Math.ceil(remaining / 60000);

  const caption = buildRaidCardCaption(
    { ticker: state.ticker, target_x_post_url: state.targetUrl },
    {
      raiderCount: state.raiderCount,
      thresholds: state.thresholds,
      engagement: state.mergedEngagement || state.selfReportedEngagement || {},
      minutesRemaining,
      recentJoiners: await loadRecentJoiners(state.raidId),
    }
  );

  const eng = state.mergedEngagement || state.selfReportedEngagement || {};
  const buttons = buildRaidCardButtons(state.targetUrl, state.raidId, true, eng);

  // Try caption first (works for photo cards) — fall back to text if needed
  const tryCaption = async () => {
    await bot.editMessageCaption(caption, {
      chat_id: state.groupId,
      message_id: state.messageId,
      parse_mode: 'HTML',
      reply_markup: buttons,
    });
  };

  const tryText = async () => {
    await bot.editMessageText(caption, {
      chat_id: state.groupId,
      message_id: state.messageId,
      parse_mode: 'HTML',
      reply_markup: buttons,
      disable_web_page_preview: true,
    });
  };

  try {
    // Prefer the mediaType hint, but fall through if it's wrong
    if (state.mediaType === 'text') {
      try {
        await tryText();
      } catch (e) {
        if (/no text in the message to edit/i.test(e.message)) {
          state.mediaType = 'photo'; // self-correct
          await tryCaption();
        } else {
          throw e;
        }
      }
    } else {
      try {
        await tryCaption();
      } catch (e) {
        if (/there is no caption in the message/i.test(e.message)) {
          state.mediaType = 'text'; // self-correct
          await tryText();
        } else {
          throw e;
        }
      }
    }
  } catch (e) {
    // "message is not modified" is fine — happens when caption hasn't actually changed
    if (!/not modified/i.test(e.message)) {
      console.warn('[RAID-ENGINE] Card update failed:', e.message);
    }
  }
}

// ── Fire/refire raid card ───────────────────────────────────────────────────
async function fireRaidCard(bot, state, isTierUpgrade = false) {
  const remaining = Math.max(0, state.expiresAt - Date.now());
  const minutesRemaining = Math.ceil(remaining / 60000);

  // Reload thresholds from DB (admin may have changed them)
  const { data: raid } = await supabase
    .from('raid_events')
    .select('thresholds, refire_interval_seconds')
    .eq('id', state.raidId)
    .single();
  if (raid) {
    state.thresholds = raid.thresholds || state.thresholds;
    state.refireSeconds = raid.refire_interval_seconds || state.refireSeconds;
  }

  const caption = buildRaidCardCaption(
    { ticker: state.ticker, target_x_post_url: state.targetUrl },
    {
      raiderCount: state.raiderCount,
      thresholds: state.thresholds,
      engagement: state.mergedEngagement || state.selfReportedEngagement || {},
      minutesRemaining,
      recentJoiners: await loadRecentJoiners(state.raidId),
    }
  );

  const eng = state.mergedEngagement || state.selfReportedEngagement || {};
  const buttons = buildRaidCardButtons(state.targetUrl, state.raidId, true, eng);

  // Get art for current tier from pool
  const art = await getRaidArt(state.groupId, state.theme, state.currentTier);

  try {
    let sent;
    if (art?.image_base64) {
      const rawBuf = Buffer.from(art.image_base64, 'base64');

      // Composite HUD overlay onto the art
      let buf;
      try {
        const tierInfo = TIER_COLORS[state.currentTier] || TIER_COLORS[1];
        buf = await compositeRaidCard(rawBuf, {
          ticker: state.ticker,
          tier: state.currentTier,
          tierLabel: tierInfo.label,
        });
      } catch (compErr) {
        console.warn('[RAID-ENGINE] Composite failed, sending raw art:', compErr.message);
        buf = rawBuf;
      }

      sent = await bot.sendPhoto(state.groupId, buf, {
        caption,
        parse_mode: 'HTML',
        reply_markup: buttons,
      });
      state.mediaType = 'photo';
    } else {
      sent = await bot.sendMessage(state.groupId, caption, {
        parse_mode: 'HTML',
        reply_markup: buttons,
        disable_web_page_preview: true,
      });
      state.mediaType = 'text';
    }

    // First card gets pinned; refires don't
    if (!state.messageId) {
      state.messageId = sent.message_id;
      await supabase
        .from('raid_events')
        .update({ pinned_message_id: sent.message_id })
        .eq('id', state.raidId);
      try {
        await bot.pinChatMessage(state.groupId, sent.message_id, { disable_notification: true });
      } catch (e) {
        bot.sendMessage(state.groupId,
          '⚠️ I couldn\'t pin the raid card — give me "Pin Messages" permission so the card stays visible!',
        ).catch(() => {});
      }
    }
  } catch (e) {
    console.warn('[RAID-ENGINE] Card fire failed:', e.message);
  }
}

// ── Start refire timer ──────────────────────────────────────────────────────
function startRefireTimer(bot, state) {
  stopRefireTimer(state.raidId);

  const handle = setInterval(async () => {
    // Check if raid is still active
    const { data: raid } = await supabase
      .from('raid_events')
      .select('status, refire_interval_seconds')
      .eq('id', state.raidId)
      .single();

    if (!raid || raid.status !== 'active') {
      stopRefireTimer(state.raidId);
      return;
    }

    // Update refire interval if admin changed it
    state.refireSeconds = raid.refire_interval_seconds || state.refireSeconds;

    await fireRaidCard(bot, state, false);
  }, (state.refireSeconds || 300) * 1000);

  refireTimers.set(state.raidId, handle);
}

function stopRefireTimer(raidId) {
  const handle = refireTimers.get(raidId);
  if (handle) {
    clearInterval(handle);
    refireTimers.delete(raidId);
  }
}

// ── Start expire timer ──────────────────────────────────────────────────────
function startExpireTimer(bot, state) {
  stopExpireTimer(state.raidId);

  const remaining = Math.max(0, state.expiresAt - Date.now());
  const handle = setTimeout(() => expireRaid(bot, state.groupId, 'expired'), remaining);
  expireTimers.set(state.raidId, handle);
}

function stopExpireTimer(raidId) {
  const handle = expireTimers.get(raidId);
  if (handle) {
    clearTimeout(handle);
    expireTimers.delete(raidId);
  }
}

// ── Engagement poller — fetch real tweet stats every 5 min ─────────────────
function startEngagementPoller(bot, state) {
  if (!TWITTERAPI_KEY) {
    console.warn('[RAID-POLL] TWITTERAPI_KEY not set — engagement polling disabled for this raid');
    return;
  }
  stopEngagementPoller(state.raidId);

  const poll = async () => {
    if (!activeRaids.has(state.groupId)) {
      stopEngagementPoller(state.raidId);
      return;
    }

    const tweetId = extractTweetId(state.targetUrl);
    if (!tweetId) return;

    try {
      const cleanUrl = state.targetUrl.split('?')[0].replace(/\/$/, '');
      const searchUrl = `${TWITTERAPI_BASE}/tweet/advanced_search?query=${encodeURIComponent(`url:${cleanUrl}`)}`;
      const res = await fetch(searchUrl, {
        headers: { 'X-API-Key': TWITTERAPI_KEY },
      });

      if (!res.ok) {
        console.warn(`[RAID-POLL] TwitterAPI returned ${res.status}`);
        return;
      }

      const body = await res.json();
      const tweets = body.tweets || body.data || [];
      const tweetData = Array.isArray(tweets)
        ? tweets.find(t => t.id === tweetId || t.id_str === tweetId) || tweets[0]
        : tweets;

      if (!tweetData) return;

      const polled = {
        likes: tweetData.favorite_count || tweetData.like_count || 0,
        reposts: tweetData.retweet_count || 0,
        replies: tweetData.reply_count || 0,
      };

      // Store polled engagement — use whichever is higher (polled or self-reported)
      state.polledEngagement = polled;
      state.selfReportedEngagement = state.selfReportedEngagement || { likes: 0, reposts: 0, replies: 0 };

      // Merge: show the higher of polled vs self-reported per metric
      const merged = {
        likes: Math.max(polled.likes, state.selfReportedEngagement.likes),
        reposts: Math.max(polled.reposts, state.selfReportedEngagement.reposts),
        replies: Math.max(polled.replies, state.selfReportedEngagement.replies),
      };

      // Update the card with merged engagement
      state.mergedEngagement = merged;
      updatePinnedCard(bot, state).catch(() => {});

      console.log(`[RAID-POLL] Group ${state.groupId}: polled=${JSON.stringify(polled)} self=${JSON.stringify(state.selfReportedEngagement)} merged=${JSON.stringify(merged)}`);
    } catch (e) {
      console.warn('[RAID-POLL] Poll failed:', e.message);
    }
  };

  // First poll after 1 minute, then every 5 minutes
  setTimeout(poll, 60 * 1000);
  const handle = setInterval(poll, POLL_INTERVAL_MS);
  pollTimers.set(state.raidId, handle);
}

function stopEngagementPoller(raidId) {
  const handle = pollTimers.get(raidId);
  if (handle) {
    clearInterval(handle);
    pollTimers.delete(raidId);
  }
}

// ── Expire/stop a raid ──────────────────────────────────────────────────────
async function expireRaid(bot, groupId, reason = 'expired') {
  const state = activeRaids.get(String(groupId));
  if (!state) return;

  stopRefireTimer(state.raidId);
  stopExpireTimer(state.raidId);
  stopEngagementPoller(state.raidId);
  activeRaids.delete(String(groupId));

  // Update DB status
  const status = reason === 'stopped' ? 'stopped' : 'expired';
  await supabase
    .from('raid_events')
    .update({ status, raider_count: state.raiderCount, current_stage: state.currentTier })
    .eq('id', state.raidId);

  // Load full raid row
  const { data: raid } = await supabase
    .from('raid_events')
    .select('*')
    .eq('id', state.raidId)
    .single();

  if (!raid) return;

  // Bulk verify via TwitterAPI.io
  const verification = await verifyRaid(raid);

  // Update stats_final
  await supabase
    .from('raid_events')
    .update({
      stats_final: {
        raiders: state.raiderCount,
        verified: verification.verified,
        engagement: verification.engagement,
      },
      actual_likes: verification.engagement.likes,
      actual_rts: verification.engagement.reposts,
      actual_replies: verification.engagement.replies,
      actual_views: verification.engagement.views,
    })
    .eq('id', state.raidId);

  // Award end-of-raid XP (action XP + tier bonus + badges)
  const xpResults = await awardRaidEndXP(state.raidId, groupId, state.currentTier).catch(e => {
    console.warn('[RAID-XP] End XP award failed:', e.message);
    return [];
  });
  console.log(`[RAID-XP] Awarded end XP to ${xpResults.length} raiders`);

  // Build closing card
  const durationSeconds = Math.round((Date.now() - state.startedAt) / 1000);
  const groupTier = await getGroupTier(groupId);
  const closingCaption = buildClosingCardCaption(raid, verification.topRaiders, {
    totalRaiders: state.raiderCount,
    verifiedCount: verification.verified,
    engagement: verification.engagement,
    thresholds: state.thresholds,
    durationSeconds,
    groupTier,
  });
  const closingButtons = buildClosingCardButtons(state.raidId, state.targetUrl);

  // Get art for final tier
  const art = await getRaidArt(state.groupId, state.theme, state.currentTier);

  try {
    let closingMsg;
    if (art?.image_base64) {
      const rawBuf = Buffer.from(art.image_base64, 'base64');

      // Composite gold "RAID COMPLETE" HUD overlay
      let buf;
      try {
        const peakTierInfo = TIER_COLORS[state.currentTier] || TIER_COLORS[1];
        buf = await compositeClosingCard(rawBuf, {
          ticker: state.ticker,
          tier: state.currentTier,
          tierLabel: peakTierInfo.label,
        });
      } catch (compErr) {
        console.warn('[RAID-ENGINE] Closing composite failed, sending raw:', compErr.message);
        buf = rawBuf;
      }

      closingMsg = await bot.sendPhoto(state.groupId, buf, {
        caption: closingCaption,
        parse_mode: 'HTML',
        reply_markup: closingButtons,
      });
    } else {
      closingMsg = await bot.sendMessage(state.groupId, closingCaption, {
        parse_mode: 'HTML',
        reply_markup: closingButtons,
        disable_web_page_preview: true,
      });
    }

    // Store closing message ID
    await supabase
      .from('raid_events')
      .update({ closing_message_id: closingMsg.message_id })
      .eq('id', state.raidId);

    // Unpin the original raid card
    if (state.messageId) {
      try {
        await bot.unpinChatMessage(state.groupId, { message_id: state.messageId });
      } catch (e) { /* no permission */ }
    }
  } catch (e) {
    console.warn('[RAID-ENGINE] Closing card failed:', e.message);
  }

  console.log(`[RAID] Raid ${reason} in group ${groupId}: ${state.raiderCount} raiders, T${state.currentTier}`);
}

// ── Raid art from pool ──────────────────────────────────────────────────────
// Extracted to avoid circular dependency — simple DB lookup

// ── Boot recovery — restore active raids from DB ────────────────────────────
async function restoreActiveRaids(bot) {
  try {
    const { data: raids } = await supabase
      .from('raid_events')
      .select('*')
      .eq('status', 'active')
      .order('created_at', { ascending: false });

    if (!raids?.length) {
      console.log('[RAID-BOOT] No active raids to restore');
      return;
    }

    let restored = 0;
    let expired = 0;
    const seenGroups = new Set();

    for (const raid of raids) {
      const groupId = String(raid.group_id);
      const expiresAt = new Date(raid.expires_at).getTime();

      // Only restore the latest raid per group — expire older duplicates
      if (seenGroups.has(groupId)) {
        await supabase.from('raid_events').update({ status: 'expired' }).eq('id', raid.id);
        console.log(`[RAID-BOOT] Expired duplicate raid ${raid.id} in group ${groupId}`);
        expired++;
        continue;
      }
      seenGroups.add(groupId);

      // Already expired while bot was down — expire it now
      if (expiresAt <= Date.now()) {
        const state = initRaidState(raid);
        console.log(`[RAID-BOOT] Expiring stale raid in group ${groupId} (was due ${raid.expires_at})`);
        await expireRaid(bot, state.groupId, 'expired');
        expired++;
        continue;
      }

      // Still active — restore in-memory state and restart timers
      const state = initRaidState(raid);
      startRefireTimer(bot, state);
      startExpireTimer(bot, state);
      startEngagementPoller(bot, state);

      const remaining = Math.ceil((expiresAt - Date.now()) / 60000);
      console.log(`[RAID-BOOT] Restored raid in group ${raid.group_id}: T${state.currentTier}, ${state.raiderCount} raiders, ${remaining}m remaining`);
      restored++;
    }

    console.log(`[RAID-BOOT] Done — ${restored} restored, ${expired} expired`);
  } catch (e) {
    console.error('[RAID-BOOT] Failed to restore raids:', e.message);
  }
}

module.exports = {
  activeRaids,
  initRaidState,
  getActiveRaid,
  handleRaidJoin,
  handleRaidAction,
  fireRaidCard,
  startRefireTimer,
  startExpireTimer,
  startEngagementPoller,
  expireRaid,
  restoreActiveRaids,
  getTierForRaiderCount,
  TIER_RAIDER_THRESHOLDS,
};
