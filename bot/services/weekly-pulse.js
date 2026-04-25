// bot/services/weekly-pulse.js
// Community Health Pulse — weekly auto-post to token groups
//
// Every Sunday at 12:00 UTC, posts a summary to each active group:
//   - Votes this week
//   - New voters
//   - Art generated
//   - Hearts given
//   - Score change
//   - Top 3 voters
//
// Also callable via /admin_pulse

const { supabase } = require('../lib/supabase');
const { getTopVoters } = require('./voter-leaderboard');

/**
 * Generate and post weekly pulse to all active groups
 */
async function postWeeklyPulse(bot) {
  const { data: listings } = await supabase
    .from('token_listings')
    .select('id, token_ticker, token_name, group_chat_id, votes_all_time')
    .in('status', ['active', 'low_score'])
    .not('group_chat_id', 'is', null);

  if (!listings || listings.length === 0) {
    console.log('[PULSE] No active listings with groups');
    return { posted: 0 };
  }

  const since7d = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  let posted = 0;

  for (const listing of listings) {
    try {
      // Votes this week
      const { count: weekVotes } = await supabase
        .from('votes')
        .select('*', { count: 'exact', head: true })
        .eq('listing_id', listing.id)
        .gte('created_at', since7d);

      // Unique voters this week
      const { data: voterData } = await supabase
        .from('votes')
        .select('telegram_user_id')
        .eq('listing_id', listing.id)
        .gte('created_at', since7d);
      const uniqueVoters = new Set(voterData?.map(v => v.telegram_user_id)).size;

      // Art generated this week
      const { count: artCount } = await supabase
        .from('promo_cards')
        .select('*', { count: 'exact', head: true })
        .eq('listing_id', listing.id)
        .gte('created_at', since7d);

      // Hearts this week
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
            .in('promo_card_id', cards.map(c => c.id))
            .gte('created_at', since7d);
          heartCount = count || 0;
        }
      } catch (e) { console.warn('[PULSE] heart count fetch:', e.message); }

      // Current score
      const { data: health } = await supabase
        .from('token_health')
        .select('katapult_score')
        .eq('listing_id', listing.id)
        .single();
      const score = health?.katapult_score || null;

      // Top 3 voters (7 day period — use alltime since we're looking at the week)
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

        voterText = '\n*Top Voters:*\n';
        for (const v of topVoters) {
          const u = userMap.get(String(v.telegram_user_id));
          const name = u?.telegram_username ? `@${u.telegram_username}` : u?.first_name || 'Anon';
          voterText += `${rankEmoji[v.rank - 1]} ${name} — ${v.vote_count} votes\n`;
        }
      }

      // Skip if no activity
      if ((weekVotes || 0) === 0 && (artCount || 0) === 0) continue;

      // Trend arrows
      const voteArrow = (weekVotes || 0) > 0 ? '📈' : '📉';

      const text =
        `📊 *Weekly Pulse — $${listing.token_ticker}*\n\n` +
        `${voteArrow} *Votes:* ${weekVotes || 0} from ${uniqueVoters} voters\n` +
        `🎨 *Art generated:* ${artCount || 0}\n` +
        `🔥 *Fires:* ${heartCount}\n` +
        (score ? `🛡️ *Katapult Score:* ${score}/100\n` : '') +
        `🗳 *All-time votes:* ${listing.votes_all_time || 0}\n` +
        voterText +
        `\n_Keep the momentum going! /vote ${listing.token_ticker}_`;

      await bot.sendMessage(listing.group_chat_id, text, {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [
              { text: `🗳 Vote`, callback_data: `vote_${listing.id}` },
              { text: '🎨 Art', callback_data: `artmenu_${listing.token_ticker}` },
            ],
          ],
        },
      });

      posted++;
    } catch (e) {
      console.warn(`[PULSE] Failed for $${listing.token_ticker}:`, e.message);
    }
  }

  console.log(`[PULSE] Posted ${posted} weekly pulses`);
  return { posted };
}

/**
 * Schedule weekly pulse — Sunday 12:00 UTC
 */
function scheduleWeeklyPulse(bot) {
  const checkInterval = 60 * 1000;
  let lastPulseWeek = null;

  setInterval(async () => {
    const now = new Date();
    const utcDay = now.getUTCDay(); // 0 = Sunday
    const utcHour = now.getUTCHours();
    const utcMin = now.getUTCMinutes();
    const weekNum = Math.floor(now.getTime() / (7 * 24 * 60 * 60 * 1000));

    if (utcDay === 0 && utcHour === 12 && utcMin === 0 && lastPulseWeek !== weekNum) {
      lastPulseWeek = weekNum;
      console.log('[PULSE] Running weekly pulse...');
      await postWeeklyPulse(bot);
    }
  }, checkInterval);

  console.log('[PULSE] Scheduled weekly pulse for Sundays at 12:00 UTC');
}

module.exports = {
  postWeeklyPulse,
  scheduleWeeklyPulse,
};