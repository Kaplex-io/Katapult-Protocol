const { supabase } = require('../lib/supabase');
const { ce, EMOJI } = require('../lib/custom-emoji');

function escapeHtml(text) {
  return String(text).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

const RANK_EMOJI = ['🥇', '🥈', '🥉', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];

function formatNumber(n) {
  return n?.toLocaleString() || '0';
}

async function postDailyLeaderboard(bot) {
  const channelId = process.env.LEADERBOARD_CHANNEL_ID;
  if (!channelId) {
    console.log('No LEADERBOARD_CHANNEL_ID set, skipping daily post');
    return;
  }

  const { data: listings } = await supabase
    .from('token_listings')
    .select('id, token_name, token_ticker, contract_address, votes_today, votes_all_time, badge')
    .in('status', ['active', 'low_score'])
    .order('votes_today', { ascending: false })
    .limit(10);

  if (!listings || listings.length === 0) {
    console.log('No listings to post');
    return;
  }

  const today = new Date().toISOString().split('T')[0];
  const { count: totalVotes } = await supabase
    .from('votes')
    .select('*', { count: 'exact', head: true })
    .eq('vote_date', today);

  const { count: totalUsers } = await supabase
    .from('users')
    .select('*', { count: 'exact', head: true });

  const date = new Date().toLocaleDateString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
  });

  // Animated bolt for the #1 line — Premium users see it pulse, others see plain ⚡.
  const aBolt = ce(EMOJI.bolt, '⚡');

  let text = `🚀 <b>KATAPULT DAILY TOP 10</b>\n📅 ${date}\n\n`;

  for (let i = 0; i < listings.length; i++) {
    const l = listings[i];
    const emoji = RANK_EMOJI[i] || `${i + 1}.`;
    const badge = l.badge === 'gold' ? ' 🏆' : l.badge === 'verified' ? ' ✅' : '';
    const bolt = i === 0 ? ` ${aBolt}${aBolt}` : '';
    text += `${emoji} <b>$${escapeHtml(l.token_ticker)}</b>${badge} — ${formatNumber(l.votes_today)} votes${bolt}\n`;
  }

  text += `\n📊 ${formatNumber(totalVotes || 0)} votes cast today`;
  text += `\n👥 ${formatNumber(totalUsers || 0)} total users`;
  text += `\n\n🗳 Vote now: @KatapultLaunchBot`;

  try {
    await bot.sendMessage(channelId, text, {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [[
          { text: '🗳 Vote Now', url: 'https://t.me/KatapultLaunchBot' },
          { text: '📝 Submit Token', url: 'https://t.me/KatapultLaunchBot?start=submit' },
        ]],
      },
    });
    console.log('Daily leaderboard posted to channel');
  } catch (err) {
    console.error('Failed to post daily leaderboard:', err.message);
  }

  try {
    await supabase.rpc('reset_daily_votes');
    console.log('Daily votes reset');
  } catch (err) {
    console.error('Failed to reset daily votes:', err.message);
  }
}

function scheduleDailyPost(bot) {
  function msUntilMidnightUTC() {
    const now = new Date();
    const midnight = new Date(now);
    midnight.setUTCHours(24, 0, 0, 0);
    return midnight.getTime() - now.getTime();
  }

  function scheduleNext() {
    const ms = msUntilMidnightUTC();
    console.log(`Next daily post in ${Math.round(ms / 1000 / 60)} minutes`);
    setTimeout(async () => {
      await postDailyLeaderboard(bot);
      scheduleNext();
    }, ms);
  }

  scheduleNext();
}

module.exports = { postDailyLeaderboard, scheduleDailyPost };