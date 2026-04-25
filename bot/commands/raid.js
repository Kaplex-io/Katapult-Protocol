// bot/commands/raid.js
// /raid <x-post-url> — main raid command handler.
// Admin/Mod starts a raid, bot posts card + CTA, manages lifecycle.

const { supabase } = require('../lib/supabase');
const { isAdmin } = require('../lib/admin-check');
const { getGroupTier, getRaidLimits } = require('../lib/subscription');
const { isWhitelisted } = require('../lib/whitelist');
const { extractTweetId } = require('../services/raid-card');
const {
  initRaidState,
  getActiveRaid,
  fireRaidCard,
  startRefireTimer,
  startExpireTimer,
  startEngagementPoller,
  expireRaid,
} = require('../services/raid-engine');
const { fireRaidCta } = require('../services/raid-cta-fire');

// ── URL validation ──────────────────────────────────────────────────────────
function isValidTweetUrl(url) {
  return /^https?:\/\/(twitter\.com|x\.com)\/\w+\/status\/\d+/.test(url);
}

// ── /raid <url> — main entry ────────────────────────────────────────────────
async function handleRaid(bot, msg, args) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const isGroup = msg.chat.type === 'group' || msg.chat.type === 'supergroup';

  if (!isGroup) {
    return bot.sendMessage(chatId, '⚔️ Raids work in groups. Add me to a group and run /raid there!');
  }

  // Subcommands
  if (args?.length && args[0]) {
    const sub = args[0].toLowerCase();
    if (sub === 'help')                   return handleRaidHelp(bot, msg);
    if (sub === 'end' || sub === 'stop')  return handleRaidStop(bot, msg);
    if (sub === 'stats')                  return handleRaidStats(bot, msg);
    if (sub === 'leaderboard' || sub === 'lb') return handleRaidLeaderboard(bot, msg);
    if (sub === 'streak')                 return handleRaidStreak(bot, msg);
  }

  // Admin/mod check
  const admin = await isAdmin(bot, chatId, userId);
  if (!admin) {
    return bot.sendMessage(chatId, '⚠️ Only admins and mods can start raids.');
  }

  // Check for active raid
  if (getActiveRaid(chatId)) {
    return bot.sendMessage(chatId, '⚔️ A raid is already active! End it with /raid end');
  }

  // Parse tweet URL from args
  const url = args?.find(a => isValidTweetUrl(a));
  if (!url) {
    return bot.sendMessage(chatId,
      '⚔️ <b>Start a Raid</b>\n\nUsage: <code>/raid &lt;tweet-url&gt;</code>\n\nPaste an X/Twitter post URL to start.',
      { parse_mode: 'HTML' }
    );
  }

  const tweetId = extractTweetId(url);
  if (!tweetId) {
    return bot.sendMessage(chatId, '❌ Could not extract tweet ID from that URL.');
  }

  // Check daily limit (whitelisted users bypass)
  const groupTier = await getGroupTier(chatId);
  const limits = getRaidLimits(groupTier);
  const whitelisted = isWhitelisted(userId);

  if (limits.raids_per_day > 0 && !whitelisted) {
    const today = new Date().toISOString().split('T')[0];
    const { count } = await supabase
      .from('raid_events')
      .select('id', { count: 'exact', head: true })
      .eq('group_id', String(chatId))
      .gte('created_at', `${today}T00:00:00Z`);
    if (count >= limits.raids_per_day) {
      return bot.sendMessage(chatId,
        `❌ Daily raid limit reached (${limits.raids_per_day}/day). /upgrade for more!`
      );
    }
  }

  // Cooldown check (free tier, whitelisted bypass)
  if (limits.cooldown_min > 0 && !whitelisted) {
    const cutoff = new Date(Date.now() - limits.cooldown_min * 60 * 1000).toISOString();
    const { data: recent } = await supabase
      .from('raid_events')
      .select('id')
      .eq('group_id', String(chatId))
      .gte('created_at', cutoff)
      .limit(1);
    if (recent?.length) {
      return bot.sendMessage(chatId,
        `⏱ Cooldown: wait ${limits.cooldown_min} minutes between raids. /upgrade to remove.`
      );
    }
  }

  // Get raid config (wizard presets)
  const { data: config } = await supabase
    .from('raid_config')
    .select('*')
    .eq('group_id', String(chatId))
    .single();

  // Get listing for ticker + mascot context
  const { data: listing } = await supabase
    .from('token_listings')
    .select('id, token_ticker, contract_address, mascot_description, mascot_type, logo_cached_base64')
    .eq('group_chat_id', String(chatId))
    .in('status', ['active', 'low_score'])
    .limit(1)
    .single();

  const theme = config?.theme || 'war_room';
  const timerMinutes = config?.default_timer || 60;
  const expiresAt = new Date(Date.now() + timerMinutes * 60 * 1000);
  const refireSeconds = config?.refire_interval_seconds || 300;

  const thresholds = {
    likes: config?.default_target_likes || null,
    reposts: config?.default_target_rts || null,
    replies: config?.default_target_replies || null,
    views: config?.default_target_views || null,
  };

  // Create DB row
  const { data: raid, error: dbErr } = await supabase
    .from('raid_events')
    .insert({
      group_id: String(chatId),
      listing_id: listing?.id || null,
      target_x_post_url: url,
      tweet_urls: [url],
      ticker: listing?.token_ticker || '',
      status: 'active',
      current_stage: 1,
      theme,
      timer_minutes: timerMinutes,
      thresholds,
      refire_interval_seconds: refireSeconds,
      image_or_video_per_tier: config?.image_or_video_per_tier || {},
      started_by: String(userId),
      expires_at: expiresAt.toISOString(),
    })
    .select()
    .single();

  if (dbErr || !raid) {
    console.error('[RAID] DB insert failed:', dbErr?.message);
    return bot.sendMessage(chatId, '❌ Failed to create raid. Try again.');
  }

  // Initialize in-memory state
  const state = initRaidState(raid);

  // Fire initial raid card (T1)
  await fireRaidCard(bot, state, false);

  // Fire CTA card below the raid card
  fireRaidCta(bot, String(chatId), raid.id, state.messageId, {
    ticker: listing?.token_ticker || '',
    mascotDescription: listing?.mascot_description || null,
    mascotType: listing?.mascot_type || null,
    logoBase64: listing?.logo_cached_base64 || null,
  }).catch(e => console.warn('[RAID] CTA fire failed:', e.message));

  // Start timers
  startRefireTimer(bot, state);
  startExpireTimer(bot, state);
  startEngagementPoller(bot, state);

  console.log(`[RAID] Started in group ${chatId}: ${url} theme=${theme} timer=${timerMinutes}m`);
}

// ── /raid end|stop ──────────────────────────────────────────────────────────
async function handleRaidStop(bot, msg) {
  const chatId = msg.chat.id;
  const admin = await isAdmin(bot, chatId, msg.from.id);
  if (!admin) return bot.sendMessage(chatId, '⚠️ Only admins can stop raids.');

  const state = getActiveRaid(chatId);
  if (!state) return bot.sendMessage(chatId, '📭 No active raid to stop.');

  await expireRaid(bot, chatId, 'stopped');
}

// ── /raid stats ─────────────────────────────────────────────────────────────
async function handleRaidStats(bot, msg) {
  const chatId = msg.chat.id;
  const userId = String(msg.from.id);

  const { data: xp } = await supabase
    .from('raid_xp')
    .select('*')
    .eq('user_id', userId)
    .eq('group_id', String(chatId))
    .single();

  if (!xp) {
    return bot.sendMessage(chatId, '📭 No raid stats yet. Join a raid to get started!');
  }

  let text = `⚔️ <b>Your Raid Stats</b>\n\n`;
  text += `🎖 Title: <b>${xp.title}</b>\n`;
  text += `⚡ Total XP: <b>${xp.total_xp}</b>\n`;
  text += `📊 This week: <b>${xp.weekly_xp}</b>\n`;
  text += `🗡 Raids: <b>${xp.raid_count}</b>\n`;
  text += `🔥 Streak: <b>${xp.streak_days} days</b>`;

  return bot.sendMessage(chatId, text, { parse_mode: 'HTML' });
}

// ── /raid leaderboard ───────────────────────────────────────────────────────
async function handleRaidLeaderboard(bot, msg) {
  const chatId = msg.chat.id;

  const { data: leaders } = await supabase
    .from('raid_xp')
    .select('*')
    .eq('group_id', String(chatId))
    .order('weekly_xp', { ascending: false })
    .limit(10);

  if (!leaders?.length) {
    return bot.sendMessage(chatId, '📭 No raid activity yet.');
  }

  const medals = ['🥇', '🥈', '🥉', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];
  let text = `⚔️ <b>Weekly Top Raiders</b>\n\n`;
  for (let i = 0; i < leaders.length; i++) {
    const l = leaders[i];
    const name = l.username ? `@${l.username}` : l.user_id.slice(0, 8);
    text += `${medals[i]} <b>${name}</b> — ${l.weekly_xp} XP (${l.raid_count} raids)\n`;
  }

  return bot.sendMessage(chatId, text, { parse_mode: 'HTML' });
}

// ── /raid streak ────────────────────────────────────────────────────────────
async function handleRaidStreak(bot, msg) {
  const chatId = msg.chat.id;

  const { data } = await supabase
    .from('raid_events')
    .select('created_at')
    .eq('group_id', String(chatId))
    .in('status', ['completed', 'expired', 'stopped'])
    .order('created_at', { ascending: false })
    .limit(60);

  if (!data?.length) {
    return bot.sendMessage(chatId, '📭 No raids yet. Start one with /raid!');
  }

  const raidDates = new Set(data.map(r => new Date(r.created_at).toISOString().split('T')[0]));
  let streak = 0;
  let d = new Date();
  d.setHours(0, 0, 0, 0);

  // Allow today to not have a raid yet
  if (!raidDates.has(d.toISOString().split('T')[0])) {
    d.setDate(d.getDate() - 1);
  }

  while (raidDates.has(d.toISOString().split('T')[0])) {
    streak++;
    d.setDate(d.getDate() - 1);
  }

  if (streak === 0) {
    return bot.sendMessage(chatId, '📭 No raid streak. Raid daily to build one!');
  }

  return bot.sendMessage(chatId, `🔥 <b>Raid streak: ${streak} days!</b>`, { parse_mode: 'HTML' });
}

// ── /raid help ─────────────────────────────────────────────────────────────
async function handleRaidHelp(bot, msg) {
  const text =
    `⚔️ <b>Raid Bot Commands</b>\n\n` +
    `<b>Start & Manage</b>\n` +
    `<code>/raid &lt;tweet-url&gt;</code> — Start a raid\n` +
    `<code>/raid end</code> — End the active raid\n` +
    `<code>/raid setup</code> — Set up raid art + settings\n\n` +
    `<b>Stats & Progress</b>\n` +
    `<code>/raid stats</code> — Your personal raid stats\n` +
    `<code>/raid leaderboard</code> — Weekly top raiders\n` +
    `<code>/raid streak</code> — Group raid streak\n\n` +
    `<b>Art Management</b>\n` +
    `<code>/raidart manage</code> — Browse & manage raid art pool\n\n` +
    `<b>How Raids Work</b>\n` +
    `1. Admin posts <code>/raid &lt;tweet-url&gt;</code>\n` +
    `2. Bot drops a raid card with your token's art\n` +
    `3. Members tap Join → Like, Repost, Comment\n` +
    `4. Art escalates through 5 tiers as raiders join\n` +
    `5. Raid ends on timer or <code>/raid end</code>`;

  return bot.sendMessage(msg.chat.id, text, { parse_mode: 'HTML' });
}

module.exports = {
  handleRaid,
  handleRaidStop,
  handleRaidStats,
  handleRaidLeaderboard,
  handleRaidStreak,
  handleRaidHelp,
};
