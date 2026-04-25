// bot/commands/spotlight.js
// /spotlight on|off|status|threshold <n>

const { supabase } = require('../lib/supabase');
const { getGroupTier } = require('../lib/subscription');
const { getUpgradeMessage } = require('../config/tier-limits');
const { TIERS, formatCount } = require('../lib/spotlight-tiers');

async function handleSpotlight(bot, msg, args) {
  const chatId = msg.chat.id;
  const userId = msg.from.id.toString();
  const isGroup = msg.chat.type === 'group' || msg.chat.type === 'supergroup';

  if (!isGroup) {
    return bot.sendMessage(chatId, '⚠️ Run /spotlight in your token\'s group chat.', { parse_mode: 'HTML' });
  }

  // Admin check
  const admins = await bot.getChatAdministrators(chatId);
  const isAdmin = admins.some((a) => a.user.id.toString() === userId);
  if (!isAdmin) {
    return bot.sendMessage(chatId, '⛔ Only admins can configure Spotlight.');
  }

  // Tier check — Standard+ only
  const tier = await getGroupTier(chatId);
  if (tier === 'free') {
    return bot.sendMessage(chatId, getUpgradeMessage('Katapult Spotlight', 'standard'), { parse_mode: 'HTML' });
  }

  // Get listing for this group
  const { data: listing } = await supabase
    .from('token_listings')
    .select('id, token_ticker, twitter_handle')
    .eq('group_chat_id', String(chatId))
    .in('status', ['active', 'low_score'])
    .single();

  if (!listing) {
    return bot.sendMessage(chatId, '❌ No token listing found. Run /list first.', { parse_mode: 'HTML' });
  }

  const sub = args[0]?.toLowerCase();

  // ── /spotlight on ─────────────────────────────────────────────────────────
  if (sub === 'on') {
    if (!listing.twitter_handle) {
      return bot.sendMessage(
        chatId,
        '❌ No X account linked to this token. Add it with /settings → Twitter Handle.',
        { parse_mode: 'HTML' },
      );
    }

    // Upsert spotlight_config
    const { error } = await supabase
      .from('spotlight_config')
      .upsert({
        group_id: String(chatId),
        listing_id: listing.id,
        twitter_handle: listing.twitter_handle,
        enabled: true,
        subscription_tier: tier,
      }, { onConflict: 'group_id' });

    if (error) {
      console.error('[SPOTLIGHT] Enable error:', error.message);
      return bot.sendMessage(chatId, '❌ Failed to enable Spotlight. Try again.', { parse_mode: 'HTML' });
    }

    return bot.sendMessage(
      chatId,
      `🔦 <b>Spotlight enabled!</b>\n\nMonitoring <b>@${escapeHtml(listing.twitter_handle)}</b> for new followers.\n\n` +
      `• Followers with 100-499 → text alert\n` +
      `• Followers with 500+ → AI art celebration\n\n` +
      `<i>Polls every ${tier === 'premium' ? '30' : '60'} minutes.</i>`,
      { parse_mode: 'HTML' },
    );
  }

  // ── /spotlight off ────────────────────────────────────────────────────────
  if (sub === 'off') {
    await supabase
      .from('spotlight_config')
      .update({ enabled: false })
      .eq('group_id', String(chatId));

    return bot.sendMessage(chatId, '🔦 Spotlight disabled.', { parse_mode: 'HTML' });
  }

  // ── /spotlight threshold <n> ──────────────────────────────────────────────
  if (sub === 'threshold') {
    const num = parseInt(args[1], 10);
    if (!num || num < 100) {
      return bot.sendMessage(chatId, '⚠️ Usage: /spotlight threshold 500\nMinimum is 100.', { parse_mode: 'HTML' });
    }

    const { error } = await supabase
      .from('spotlight_config')
      .update({ min_threshold: num })
      .eq('group_id', String(chatId));

    if (error) {
      return bot.sendMessage(chatId, '❌ Failed to update threshold.', { parse_mode: 'HTML' });
    }

    return bot.sendMessage(
      chatId,
      `🔦 Art threshold updated to <b>${formatCount(num)}</b> followers.\nFollowers under this get text-only alerts.`,
      { parse_mode: 'HTML' },
    );
  }

  // ── /spotlight status (default) ───────────────────────────────────────────
  const { data: config } = await supabase
    .from('spotlight_config')
    .select('*')
    .eq('group_id', String(chatId))
    .maybeSingle();

  if (!config || !config.enabled) {
    return bot.sendMessage(
      chatId,
      '🔦 <b>Spotlight is OFF</b>\n\nUse /spotlight on to start monitoring your X account for notable new followers.',
      { parse_mode: 'HTML' },
    );
  }

  // Count recent events
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const { count: recentCount } = await supabase
    .from('spotlight_events')
    .select('id', { count: 'exact', head: true })
    .eq('listing_id', listing.id)
    .gte('created_at', weekAgo);

  const lines = [
    '🔦 <b>Spotlight Status</b>',
    '━━━━━━━━━━━━━━━',
    '',
    `📡 Monitoring: <b>@${escapeHtml(config.twitter_handle)}</b>`,
    `✅ Enabled: <b>Yes</b>`,
    `🎯 Art threshold: <b>${formatCount(config.min_threshold)}+</b> followers`,
    `⏱ Poll frequency: <b>${tier === 'premium' ? '30' : '60'} min</b>`,
    `👥 Last known followers: <b>${formatCount(config.last_known_followers || 0)}</b>`,
    `📊 Alerts this week: <b>${recentCount || 0}</b>`,
    '',
    '<i>Use /spotlight off to disable</i>',
    '<i>Use /spotlight threshold [n] to change art threshold</i>',
  ];

  return bot.sendMessage(chatId, lines.join('\n'), { parse_mode: 'HTML' });
}

function escapeHtml(str) {
  if (!str) return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

module.exports = { handleSpotlight };
