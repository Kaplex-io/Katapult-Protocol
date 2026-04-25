const { getLeaderboard } = require('../services/listings');
const { getTrendingTokens } = require('../services/boosts');
const { RANK_EMOJI, formatNumber, truncateAddress } = require('../lib/helpers');
const { supabase } = require('../lib/supabase');

async function handleLeaderboard(bot, msg, type = 'today') {
  const chatId = msg.chat?.id || msg.message?.chat?.id;
  const listings = await getLeaderboard(type, 10);

  if (!listings.length) {
    return bot.sendMessage(chatId, '📭 No tokens listed yet. Be the first — /submit');
  }

  const title = type === 'today' ? '🔥 Trending (24h)' : '👑 All-Time Top 10';
  const voteField = type === 'today' ? 'votes_today' : 'votes_all_time';

  let text = `*${title}*\n\n`;

  // trending tokens at top (today only)
  if (type === 'today') {
    const trending = await getTrendingTokens(5);
    if (trending.length) {
      const medals = ['🥇', '🥈', '🥉', '4️⃣', '5️⃣'];
      text += '🔥 *TRENDING*\n';
      trending.forEach((t, i) => {
        text += `  ${medals[i]} $${t.token_ticker} — ${Math.round(t.boost_score)} pts\n`;
      });
      text += '\n';
    }
  }

  for (let i = 0; i < listings.length; i++) {
    const l = listings[i];
    const emoji = RANK_EMOJI[i] || `${i + 1}.`;
    const score = l.token_health?.[0]?.katapult_score;
    const scoreBadge = score ? ` | KS: ${score}` : '';

    // Badge logic — gold/verified from DB, plus low score warning
    let badge = '';
    if (l.badge === 'gold') badge = ' 🏆';
    else if (l.badge === 'verified') badge = ' ✅';

    // Tier 2: Low score warning badge
    if (score && score < 30) badge = ' ⚠️';

    text += `${emoji} *$${l.token_ticker}*${badge} — ${formatNumber(l[voteField])} votes${scoreBadge}\n`;
    text += `    \`${truncateAddress(l.contract_address)}\`\n`;
  }

  text += `\n_Updated: ${new Date().toUTCString().slice(0, 16)}_`;

  // Context-aware bottom row — groups with tokens get Upgrade, others get Submit
  let bottomRow = [
    { text: '🗳 Vote Now', callback_data: 'vote_pick' },
    { text: '📝 Submit Token', url: 'https://t.me/KatapultLaunchBot?start=submit' },
  ];
  if (chatId < 0) {
    try {
      const { data: groupListing } = await supabase
        .from('token_listings')
        .select('id')
        .eq('group_chat_id', String(chatId))
        .in('status', ['active', 'low_score'])
        .single();
      if (groupListing) {
        bottomRow = [
          { text: '🗳 Vote Now', callback_data: 'vote_pick' },
          { text: '💎 Upgrade', callback_data: 'sub_menu' },
        ];
      }
    } catch (e) { console.warn('[LEADERBOARD] group listing check failed:', e.message); }
  }

  const keyboard = {
    inline_keyboard: [
      [
        {
          text: type === 'today' ? '🔥 24h ●' : '🔥 24h',
          callback_data: 'leaderboard_today',
        },
        {
          text: type === 'alltime' ? '👑 All-Time ●' : '👑 All-Time',
          callback_data: 'leaderboard_alltime',
        },
      ],
      bottomRow,
      [{ text: '⚡ Boost Token', callback_data: 'boost_pick' }],
    ],
  };

  // if this is a callback query edit, use editMessageText
    if (msg.message) {
    try {
      await bot.editMessageText(text, {
        chat_id: msg.message.chat.id,
        message_id: msg.message.message_id,
        parse_mode: 'Markdown',
        reply_markup: keyboard,
      });
    } catch (e) {
      console.log('[LB] Edit failed, sending new message:', e.message);
      try {
        await bot.sendMessage(msg.message.chat.id, text, {
          parse_mode: 'Markdown',
          reply_markup: keyboard,
        });
      } catch (e2) {
        console.error('[LB] Send also failed:', e2.message);
      }
    }
    return bot.answerCallbackQuery(msg.id).catch(e => console.warn('[LEADERBOARD] callback answer failed:', e.message));
  }

    return bot.sendMessage(chatId, text, {
    parse_mode: 'Markdown',
    reply_markup: keyboard,
  }).catch(() => {
    return bot.sendMessage(chatId, text, { reply_markup: keyboard });
  });
}

module.exports = { handleLeaderboard };