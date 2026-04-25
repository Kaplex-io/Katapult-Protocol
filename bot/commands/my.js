// bot/commands/my.js
// User dashboard — stats, referral, listed tokens, recent activity

const { supabase } = require('../lib/supabase');
const { getOrCreateUser } = require('../services/users');

async function handleMy(bot, msg) {
  const chatId = msg.chat.id;
  const userId = msg.from?.id || msg.chat?.id;

  const user = await getOrCreateUser(msg.from || { id: userId });
  if (!user) return bot.sendMessage(chatId, '⚠️ Please /start first.');

  // Get user's listed tokens
  const { data: listings } = await supabase
    .from('token_listings')
    .select('token_ticker, votes_today, votes_all_time, status')
    .eq('telegram_user_id', String(userId))
    .order('created_at', { ascending: false })
    .limit(5);

  // Get today's art usage
  const today = new Date().toISOString().split('T')[0];
  const { count: artToday } = await supabase
    .from('art_usage')
    .select('*', { count: 'exact', head: true })
    .eq('telegram_user_id', String(userId))
    .gte('created_at', `${today}T00:00:00Z`);

  // Get active boosts
  const { count: boostCount } = await supabase
    .from('boost_slots')
    .select('*', { count: 'exact', head: true })
    .eq('buyer_telegram_id', String(userId))
    .eq('active', true)
    .gt('expires_at', new Date().toISOString());

  // Check subscription tier
  let subTier = null;
  try {
    const { getUserTier } = require('../lib/subscription');
    const tier = await getUserTier(userId);
    subTier = tier !== 'free' ? tier : null;
  } catch (e) { console.warn('[MY] subscription check:', e.message); }

  const isPremium = boostCount > 0 || !!subTier;

  // Get badges
  let badgeLine = '';
  try {
    const { getUserBadges, formatBadgesDisplay } = require('../services/achievements');
    const badges = await getUserBadges(userId);
    if (badges.length > 0) {
      badgeLine = `🏅 ${formatBadgesDisplay(badges)}\n`;
    }
  } catch (e) { console.warn('[MY] badge fetch:', e.message); }

  // Get streak
  let streakLine = '';
  try {
    const { data: streakUser } = await supabase
      .from('users')
      .select('vote_streak')
      .eq('telegram_user_id', String(userId))
      .single();
    if (streakUser?.vote_streak >= 2) {
      const s = streakUser.vote_streak;
      const emoji = s >= 30 ? '👑' : s >= 14 ? '🔥🔥🔥' : s >= 7 ? '🔥🔥' : '🔥';
      streakLine = `${emoji} *Vote streak:* ${s} days\n`;
    }
  } catch (e) { console.warn('[MY] streak fetch:', e.message); }

  let text = `📊 *Your Katapult Dashboard*\n\n`;

  // Status
  text += isPremium ? '💎 Status: *Premium*\n' : '🆓 Status: Free\n';
  text += `🗳 Total votes cast: *${user.total_votes || 0}*\n`;
  text += `📝 Tokens listed: *${user.tokens_listed || 0}*\n`;
  text += `🎨 Art today: *${artToday || 0}* / ${isPremium ? '∞' : '3'}\n`;
  text += streakLine;
  text += badgeLine;

  // Listed tokens
  if (listings && listings.length > 0) {
    text += '\n*Your Tokens:*\n';
    for (const l of listings) {
      const statusIcon = l.status === 'active' ? '🟢' : l.status === 'low_score' ? '🟡' : '🔴';
      text += `${statusIcon} $${l.token_ticker} — ${l.votes_today || 0} today / ${l.votes_all_time || 0} all-time\n`;
    }
  }

  const keyboard = {
    inline_keyboard: [
      [
        { text: '📋 Leaderboard', callback_data: 'leaderboard_today' },
        { text: '🗳 Vote', callback_data: 'vote_pick' },
      ],
      [
        { text: '💎 Upgrade', callback_data: 'sub_menu' },
      ],
    ],
  };

  return bot.sendMessage(chatId, text, {
    parse_mode: 'Markdown',
    reply_markup: keyboard,
  });
}

module.exports = { handleMy };