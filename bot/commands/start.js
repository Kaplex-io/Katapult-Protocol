// bot/commands/start.js
// First impression — clean, branded, two clear CTAs

const { getOrCreateUser } = require('../services/users');
const { supabase } = require('../lib/supabase');

async function handleStart(bot, msg) {
  const user = await getOrCreateUser(msg.from);
  const chatId = msg.chat.id;
  const firstName = msg.from?.first_name || 'fren';

  // Get quick stats for social proof
  let tokenCount = 0;
  let totalVotes = 0;
  try {
    const { count: tc } = await supabase
      .from('token_listings')
      .select('*', { count: 'exact', head: true })
      .in('status', ['active', 'low_score']);
    tokenCount = tc || 0;

    const { count: vc } = await supabase
      .from('votes')
      .select('*', { count: 'exact', head: true });
    totalVotes = vc || 0;
  } catch (e) { console.warn('[START] stats fetch:', e.message); }

  const statsLine = tokenCount > 0
    ? `📊 ${tokenCount} tokens listed · ${totalVotes} votes cast\n\n`
    : '';

  const text =
    `🚀 *Welcome to Katapult, ${firstName}!*\n\n` +
    `The launchpad for Solana token communities.\n` +
    `Submit your token → get scored → community votes → AI art cards → trending.\n\n` +
    `${statsLine}` +
    `🎨 AI-generated hype cards & cinematic video clips\n` +
    `🛡️ On-chain security scoring\n` +
    `🎟️ Raffles, achievements, voter leaderboards\n` +
    `🎬 9 video scenes with Director mode\n` +
    `💎 Premium tiers with SOL payments\n\n` +
    `_Get started below or type /help for all commands._`;

  const keyboard = {
    inline_keyboard: [
      [
        { text: '➕ Add to Your Group', url: `https://t.me/KatapultLaunchBot?startgroup=true&admin=delete_messages+restrict_members+pin_messages+invite_users` },
        { text: '🗳 Vote Now', callback_data: 'vote_pick' },
      ],
      [
        { text: '📋 Leaderboard', callback_data: 'leaderboard_today' },
        { text: '💎 Subscribe', callback_data: 'sub_menu' },
      ],
    ],
  };

  return bot.sendMessage(chatId, text, {
    parse_mode: 'Markdown',
    reply_markup: keyboard,
  });
}

module.exports = { handleStart };