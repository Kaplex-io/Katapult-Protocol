// bot/commands/status.js
// /mystatus (DMs) + /groupstatus (groups) — subscription info + daily usage

const { supabase } = require('../lib/supabase');
const { getUserTier, getGroupTier, getDailyUsage, getDailyLimits } = require('../lib/subscription');

function daysUntil(dateStr) {
  const diff = new Date(dateStr) - new Date();
  return Math.max(0, Math.ceil(diff / (1000 * 60 * 60 * 24)));
}

const TIER_EMOJI = { free: '🆓', standard: '⭐', premium: '👑' };

async function handleMyStatus(bot, msg) {
  if (msg.chat.type !== 'private') {
    return bot.sendMessage(msg.chat.id, '📩 Use /mystatus in DMs with me.');
  }

  const userId = msg.from.id;
  const tier = await getUserTier(userId);
  const usage = await getDailyUsage('user', userId);
  const limits = getDailyLimits(tier, 'user');

  const { data: sub } = await supabase
    .from('subscriptions')
    .select('*')
    .eq('entity_type', 'user')
    .eq('entity_id', userId)
    .neq('tier', 'free')
    .gt('expires_at', new Date().toISOString())
    .order('expires_at', { ascending: false })
    .limit(1)
    .single();

  const expiryLine = sub?.expires_at
    ? `Expires: ${new Date(sub.expires_at).toLocaleDateString()} (${daysUntil(sub.expires_at)} days left)`
    : 'Expires: —';

  const lines = [
    `👤 <b>Your Subscription</b>`,
    ``,
    `Tier: ${TIER_EMOJI[tier]} ${tier.charAt(0).toUpperCase() + tier.slice(1)}`,
    expiryLine,
    ``,
    `<b>Daily Usage Today:</b>`,
    `🎨 Art: ${usage.artGens}/${limits.artGens}`,
  ];

  if (limits.videoStillRegens > 0) lines.push(`🎬 Video stills: ${usage.videoStillRegens}/${limits.videoStillRegens}`);
  if (limits.videoRegens > 0) lines.push(`📹 Videos: ${usage.videoRegens}/${limits.videoRegens}`);
  lines.push(``);
  lines.push(tier === 'free' ? `💎 Upgrade: /premium` : `🔄 Renew: /premium`);

  await bot.sendMessage(msg.chat.id, lines.join('\n'), { parse_mode: 'HTML' });
}

async function handleGroupStatus(bot, msg) {
  if (msg.chat.type === 'private') {
    return bot.sendMessage(msg.chat.id, '📩 Use /groupstatus in a group.');
  }

  // Check admin
  try {
    const member = await bot.getChatMember(msg.chat.id, msg.from.id);
    if (!['administrator', 'creator'].includes(member.status)) {
      return bot.sendMessage(msg.chat.id, '⚠️ Only admins can check group status.');
    }
  } catch (_) {
    return bot.sendMessage(msg.chat.id, '⚠️ Couldn\'t verify admin status.');
  }

  const chatId = msg.chat.id;
  const tier = await getGroupTier(chatId);
  const usage = await getDailyUsage('group', chatId);
  const limits = getDailyLimits(tier, 'group');

  // Fetch all active subs (including boosts)
  const { data: subs } = await supabase
    .from('subscriptions')
    .select('*')
    .eq('entity_type', 'group')
    .eq('entity_id', chatId)
    .gt('expires_at', new Date().toISOString())
    .neq('tier', 'free');

  const primarySub = subs?.[0];
  const expiryLine = primarySub?.expires_at
    ? `Expires: ${new Date(primarySub.expires_at).toLocaleDateString()} (${daysUntil(primarySub.expires_at)} days left)`
    : 'Expires: —';

  const paidByLine = primarySub?.paid_by
    ? `Paid by: user ${primarySub.paid_by} (${primarySub.amount_sol} SOL)`
    : '';

  let boostLines = '';
  if (subs && subs.length > 1) {
    boostLines = '\n<b>Active Boosts:</b>\n' + subs.slice(1).map(s =>
      `🚀 User ${s.paid_by} — ${s.tier} until ${new Date(s.expires_at).toLocaleDateString()}`
    ).join('\n') + '\n';
  }

  const lines = [
    `🏢 <b>Group Subscription</b>`,
    ``,
    `Tier: ${TIER_EMOJI[tier]} ${tier.charAt(0).toUpperCase() + tier.slice(1)}`,
    expiryLine,
    paidByLine,
    boostLines,
    `<b>Daily Usage Today:</b>`,
    `🎨 Art: ${usage.artGens}/${limits.artGens}`,
    `🎬 Video stills: ${usage.videoStillRegens}/${limits.videoStillRegens}`,
    `📹 Videos: ${usage.videoRegens}/${limits.videoRegens}`,
    ``,
    tier === 'free' ? `💎 Upgrade: /upgrade` : `🔄 Renew: /upgrade`,
  ];

  await bot.sendMessage(msg.chat.id, lines.filter(Boolean).join('\n'), { parse_mode: 'HTML' });
}

module.exports = { handleMyStatus, handleGroupStatus };
