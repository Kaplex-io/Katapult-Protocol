// bot/services/voter-reign.js
// Daily snapshot of top 3 voters per token + reign streak achievements.
//
// Runs once per day (shortly after midnight UTC, after votes_today resets).
// Snapshots the PREVIOUS day's top 3 voters per active token into
// voter_reign_snapshots, then checks consecutive-day streaks and awards
// achievements at milestones (3, 7, 14, 30 days).

const { supabase } = require('../lib/supabase');
const { getTopVoters } = require('./voter-leaderboard');
const { awardBadge, BADGES } = require('./achievements');

const REIGN_MILESTONES = [
  { days: 3, badge: 'REIGN_3' },
  { days: 7, badge: 'REIGN_7' },
  { days: 14, badge: 'REIGN_14' },
  { days: 30, badge: 'REIGN_30' },
];

const PODIUM_MILESTONES = [
  { days: 3, badge: 'PODIUM_3' },
  { days: 7, badge: 'PODIUM_7' },
];

async function snapshotAndCheck(bot) {
  console.log('[REIGN] Starting daily voter reign snapshot...');

  const snapshotDate = yesterdayUTC();

  const alreadyRan = await checkAlreadyRan(snapshotDate);
  if (alreadyRan) {
    console.log(`[REIGN] Already snapshotted for ${snapshotDate}, skipping.`);
    return;
  }

  const { data: listings } = await supabase
    .from('token_listings')
    .select('id, token_ticker, group_chat_id')
    .in('status', ['active', 'low_score']);

  if (!listings || listings.length === 0) {
    console.log('[REIGN] No active listings, skipping.');
    return;
  }

  let snapshotCount = 0;
  let badgesAwarded = 0;

  for (const listing of listings) {
    try {
      // all-time top 3 gives a more stable picture than 24h rolling
      const topVoters = await getTopVoters(listing.id, 'all', 3);
      if (topVoters.length === 0) continue;

      // Insert snapshot rows
      const rows = topVoters.map(v => ({
        listing_id: listing.id,
        telegram_user_id: String(v.telegram_user_id),
        rank: v.rank,
        vote_count: v.vote_count,
        snapshot_date: snapshotDate,
      }));

      const { error } = await supabase
        .from('voter_reign_snapshots')
        .upsert(rows, { onConflict: 'listing_id,rank,snapshot_date' });

      if (error) {
        console.warn(`[REIGN] Snapshot insert failed for ${listing.token_ticker}:`, error.message);
        continue;
      }
      snapshotCount += rows.length;

      // Check reign streaks for #1 voter
      const topVoter = topVoters[0];
      const reignDays = await countConsecutiveDays(listing.id, topVoter.telegram_user_id, 1, snapshotDate);

      for (const m of REIGN_MILESTONES) {
        if (reignDays >= m.days) {
          const awarded = await awardBadge(topVoter.telegram_user_id, m.badge);
          if (awarded) {
            badgesAwarded++;
            await announceReignMilestone(bot, listing, topVoter.telegram_user_id, m.days, m.badge);
          }
        }
      }

      // Check podium streaks for all top 3
      for (const voter of topVoters) {
        const podiumDays = await countConsecutivePodiumDays(listing.id, voter.telegram_user_id, snapshotDate);
        for (const m of PODIUM_MILESTONES) {
          if (podiumDays >= m.days) {
            const awarded = await awardBadge(voter.telegram_user_id, m.badge);
            if (awarded) badgesAwarded++;
          }
        }
      }
    } catch (err) {
      console.warn(`[REIGN] Error processing ${listing.token_ticker}:`, err.message);
    }
  }

  console.log(`[REIGN] Complete — ${snapshotCount} snapshots, ${badgesAwarded} badges awarded.`);
}

async function countConsecutiveDays(listingId, userId, rank, fromDate) {
  const { data } = await supabase
    .from('voter_reign_snapshots')
    .select('snapshot_date')
    .eq('listing_id', listingId)
    .eq('telegram_user_id', String(userId))
    .eq('rank', rank)
    .lte('snapshot_date', fromDate)
    .order('snapshot_date', { ascending: false })
    .limit(60);

  if (!data || data.length === 0) return 0;

  let streak = 0;
  let expected = new Date(fromDate + 'T00:00:00Z');

  for (const row of data) {
    const rowDate = new Date(row.snapshot_date + 'T00:00:00Z');
    if (rowDate.getTime() === expected.getTime()) {
      streak++;
      expected = new Date(expected.getTime() - 86400000);
    } else {
      break;
    }
  }

  return streak;
}

async function countConsecutivePodiumDays(listingId, userId, fromDate) {
  const { data } = await supabase
    .from('voter_reign_snapshots')
    .select('snapshot_date')
    .eq('listing_id', listingId)
    .eq('telegram_user_id', String(userId))
    .lte('rank', 3)
    .lte('snapshot_date', fromDate)
    .order('snapshot_date', { ascending: false })
    .limit(60);

  if (!data || data.length === 0) return 0;

  // Dedupe by date (user might have multiple rank entries on same day if schema allows)
  const dates = [...new Set(data.map(r => r.snapshot_date))];

  let streak = 0;
  let expected = new Date(fromDate + 'T00:00:00Z');

  for (const d of dates) {
    const rowDate = new Date(d + 'T00:00:00Z');
    if (rowDate.getTime() === expected.getTime()) {
      streak++;
      expected = new Date(expected.getTime() - 86400000);
    } else {
      break;
    }
  }

  return streak;
}

async function announceReignMilestone(bot, listing, userId, days, badgeKey) {
  if (!listing.group_chat_id) return;

  const badge = BADGES[badgeKey];
  if (!badge) return;

  const { data: user } = await supabase
    .from('users')
    .select('telegram_username, first_name')
    .eq('telegram_user_id', userId)
    .single();

  const name = user?.telegram_username
    ? `@${user.telegram_username.replace(/_/g, '\\_')}`
    : user?.first_name || 'Someone';

  const hypeLines = {
    3: [
      `${name} has held #1 for $${listing.token_ticker} for 3 days — *Hot Seat!* 🔥`,
      `3-day reign! ${name} is on fire for $${listing.token_ticker} 🔥`,
    ],
    7: [
      `👑 ${name} has ruled $${listing.token_ticker} for a full week — *Weekly King!*`,
      `One whole week at #1 for $${listing.token_ticker}! 👑 ${name} is the *Weekly King*`,
    ],
    14: [
      `💎 ${name} — 14 days at #1 for $${listing.token_ticker}. *Untouchable.*`,
      `Two weeks straight! 💎 ${name} is *Untouchable* on $${listing.token_ticker}`,
    ],
    30: [
      `🏛️ A full month. ${name} is the *Legendary Reign* holder for $${listing.token_ticker}. Respect.`,
      `30 days at #1. 🏛️ ${name} has achieved *Legendary Reign* for $${listing.token_ticker}`,
    ],
  };

  const lines = hypeLines[days] || [`${badge.emoji} ${name} held #1 for ${days} days on $${listing.token_ticker}!`];
  const pick = arr => arr[Math.floor(Math.random() * arr.length)];

  const text = `🏅 *Reign Achievement Unlocked!*\n\n${pick(lines)}\n\nCan anyone dethrone them?`;

  try {
    await bot.sendMessage(listing.group_chat_id, text, {
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          [
            { text: `🗳 Vote for $${listing.token_ticker}`, callback_data: `vote_${listing.id}` },
            { text: '🏆 Voter Board', callback_data: `voters_${listing.token_ticker}` },
          ],
        ],
      },
    });
  } catch (e) {
    console.warn('[REIGN] Milestone announcement failed:', e.message);
  }
}

// Get current reign streak for a user on a listing (for display on leaderboard)
async function getReignStreak(listingId, userId, rank) {
  const today = todayUTC();
  const yesterday = yesterdayUTC();

  // Check from yesterday (latest completed snapshot) backwards
  return countConsecutiveDays(listingId, userId, rank, yesterday);
}

// Get all top-3 reign streaks for a listing (batch, for leaderboard display)
async function getReignStreaks(listingId) {
  const yesterday = yesterdayUTC();

  // Get latest snapshot for this listing
  const { data } = await supabase
    .from('voter_reign_snapshots')
    .select('telegram_user_id, rank')
    .eq('listing_id', listingId)
    .eq('snapshot_date', yesterday);

  if (!data || data.length === 0) return new Map();

  const streaks = new Map();
  for (const row of data) {
    const days = await countConsecutiveDays(listingId, row.telegram_user_id, row.rank, yesterday);
    if (days >= 2) {
      streaks.set(String(row.telegram_user_id), { rank: row.rank, days });
    }
  }

  return streaks;
}

function todayUTC() {
  return new Date().toISOString().split('T')[0];
}

function yesterdayUTC() {
  return new Date(Date.now() - 86400000).toISOString().split('T')[0];
}

async function checkAlreadyRan(date) {
  const { count } = await supabase
    .from('voter_reign_snapshots')
    .select('*', { count: 'exact', head: true })
    .eq('snapshot_date', date);
  return (count || 0) > 0;
}

// Schedule: run daily at 00:15 UTC (after votes_today reset at 00:00)
function scheduleReignCron(bot) {
  const run = () => snapshotAndCheck(bot).catch(e => console.error('[REIGN] Cron error:', e.message));

  const now = new Date();
  const next = new Date(now);
  next.setUTCHours(0, 15, 0, 0);
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);

  const msUntilFirst = next - now;
  const minsUntil = Math.round(msUntilFirst / 60000);
  console.log(`[REIGN] Scheduled daily voter reign snapshot at 00:15 UTC (first run in ${minsUntil} min)`);

  setTimeout(() => {
    run();
    setInterval(run, 24 * 60 * 60 * 1000);
  }, msUntilFirst);
}

module.exports = {
  snapshotAndCheck,
  scheduleReignCron,
  getReignStreak,
  getReignStreaks,
};
