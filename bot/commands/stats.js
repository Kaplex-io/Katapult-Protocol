// bot/commands/stats.js
// Public token stats dashboard — quick snapshot for community members
// /stats TICKER — votes, rank, art count, score, raffle status, top voters

const { supabase } = require('../lib/supabase');
const { getListingByTicker } = require('../services/listings');
const { getTopVoters } = require('../services/voter-leaderboard');
const { getAdapter } = require('../adapters/telegram/singleton');
const { chan, asInteraction, compatActionsFromInlineKeyboard, guildFromChat, userFromId } = require('../adapters/telegram/compat');

async function handleStats(bot, msg, ticker) {
  try {
  if (ticker && typeof ticker !== 'string') ticker = String(ticker);
  if (!ticker) {
    return getAdapter().sendAnnouncement(chan(msg.chat.id), { text: '📊 *Token Stats*\n\nUsage: `/stats TICKER`\nExample: `/stats CROC`', raw: true });
  }

  const listing = await getListingByTicker(ticker);
  if (!listing) {
    return getAdapter().sendAnnouncement(chan(msg.chat.id), { text: `⚠️ No active listing found for $${ticker.toUpperCase()}` });
  }

  // Get health data
  const score = listing.token_health?.[0]?.katapult_score || null;
  const holders = listing.token_health?.[0]?.holder_count || null;
  const liquidity = listing.token_health?.[0]?.liquidity_usd || null;

  // Get 24h vote count
  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { count: votes24h } = await supabase
    .from('votes')
    .select('*', { count: 'exact', head: true })
    .eq('listing_id', listing.id)
    .gte('created_at', since24h);

  // Get unique voters 24h
  const { data: voterData } = await supabase
    .from('votes')
    .select('telegram_user_id')
    .eq('listing_id', listing.id)
    .gte('created_at', since24h);
  const uniqueVoters = new Set(voterData?.map(v => v.telegram_user_id)).size;

  // Get art count
  const { count: artCount } = await supabase
    .from('promo_cards')
    .select('*', { count: 'exact', head: true })
    .eq('listing_id', listing.id);

  // Get heart count
  let heartCount = 0;
  try {
    const { data: cards } = await supabase
      .from('promo_cards')
      .select('id')
      .eq('listing_id', listing.id);
    if (cards && cards.length > 0) {
      const { count } = await supabase
        .from('card_hearts')
        .select('*', { count: 'exact', head: true })
        .in('promo_card_id', cards.map(c => c.id));
      heartCount = count || 0;
    }
  } catch (e) { console.warn('[STATS] heart count fetch:', e.message); }

  // Check active raffle
  let raffleText = '';
  try {
    const { data: raffle } = await supabase
      .from('raffles')
      .select('prize, ends_at')
      .eq('listing_id', listing.id)
      .eq('status', 'active')
      .gt('ends_at', new Date().toISOString())
      .limit(1)
      .single();
    if (raffle) {
      const hoursLeft = Math.max(0, Math.round((new Date(raffle.ends_at) - Date.now()) / (1000 * 60 * 60)));
      raffleText = `\n🎟️ *Active Raffle:* ${raffle.prize} (${hoursLeft}h left)`;
    }
  } catch (e) { console.warn('[STATS] raffle check:', e.message); }

  // Top 3 voters
  const topVoters = await getTopVoters(listing.id, '24h', 3);
  let voterText = '';
  if (topVoters.length > 0) {
    const rankEmoji = ['🥇', '🥈', '🥉'];
    const userIds = topVoters.map(v => String(v.telegram_user_id));
    const { data: users } = await supabase
      .from('users')
      .select('telegram_user_id, telegram_username, first_name')
      .in('telegram_user_id', userIds);
    const userMap = new Map((users || []).map(u => [String(u.telegram_user_id), u]));

    voterText = '\n\n*Top Voters (24h):*\n';
    for (const v of topVoters) {
      const u = userMap.get(String(v.telegram_user_id));
      const name = u?.telegram_username ? `@${u.telegram_username.replace(/_/g, '\\_')}` : (u?.first_name || 'Anon').replace(/[_*[\]()~`>#+\-=|{}.!]/g, '\\$&');
      voterText += `${rankEmoji[v.rank - 1]} ${name} — ${v.vote_count} votes\n`;
    }
  }

  // Score badge
  let scoreLine = '';
  if (score !== null) {
    const bar = '█'.repeat(Math.round(score / 10)) + '░'.repeat(10 - Math.round(score / 10));
    let emoji = '🔴';
    if (score >= 80) emoji = '🟢';
    else if (score >= 60) emoji = '🟡';
    else if (score >= 40) emoji = '🟠';
    scoreLine = `${emoji} *Score:* ${score}/100 ${bar}\n`;
  }

  // Format numbers
  const fmt = (n) => {
    if (!n) return '—';
    if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
    if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
    return String(n);
  };

  const text =
        `📊 *$${listing.token_ticker} — ${(listing.token_name || '').replace(/[_*[\]()~`>#+\-=|{}.!]/g, '\\$&')}*\n\n` +

    scoreLine +
    `🗳 *Votes (24h):* ${votes24h || 0} from ${uniqueVoters} voters\n` +
    `🗳 *All-time:* ${listing.votes_all_time || 0}\n` +
    `🎨 *Art generated:* ${artCount || 0}\n` +
    `🔥 *Fires:* ${heartCount || 0}\n` +
    (holders ? `👥 *Holders:* ${fmt(holders)}\n` : '') +
    (liquidity ? `💧 *Liquidity:* $${fmt(liquidity)}\n` : '') +
    raffleText +
    voterText;

  const keyboard = {
    inline_keyboard: [
      [
        { text: `🗳 Vote`, callback_data: `vote_${listing.id}` },
        { text: '🎨 Art', callback_data: `artmenu_${listing.token_ticker}` },
      ],
      [
        { text: '🏆 All Voters', callback_data: `voters_${listing.token_ticker}` },
        { text: '📋 Leaderboard', callback_data: 'leaderboard_today' },
      ],
    ],
  };

  return getAdapter().sendAnnouncement(chan(msg.chat.id), { text, raw: true, actions: compatActionsFromInlineKeyboard(keyboard.inline_keyboard) });
  } catch (e) {
    console.error('[STATS] Error:', e.message);
    return getAdapter().sendAnnouncement(chan(msg.chat.id), { text: '⚠️ Failed to load stats. Try again.' });
  }
}

module.exports = { handleStats };