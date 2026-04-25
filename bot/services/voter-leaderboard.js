// bot/services/voter-leaderboard.js
// Per-token voter leaderboard with takeover announcements
//
// Tracks who's voting the most for each token
// When someone takes a top 3 spot, auto-posts a hype announcement to the group
// /voters TICKER — show top voters for a token
//
// Data comes from the votes table — no new tables needed

const { supabase } = require('../lib/supabase');

// In-memory cache of top 3 per token (refreshed on each vote)
// Map<listingId, { first: userId, second: userId, third: userId }>
const topVotersCache = new Map();

/**
 * Get top voters for a listing (rolling 24h or all-time)
 * @param {string} listingId
 * @param {string} period - '24h' or 'all'
 * @param {number} limit
 * @param {number} [activeVoterId] - voter who just voted (wins ties)
 */
async function getTopVoters(listingId, period = '24h', limit = 10, activeVoterId = null) {
  let query = supabase
    .from('votes')
    .select('telegram_user_id')
    .eq('listing_id', listingId);

  if (period === '24h') {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    query = query.gte('created_at', since);
  }

  const { data: votes } = await query;
  if (!votes || votes.length === 0) return [];

  // Count votes per user
  const counts = {};
  for (const v of votes) {
    counts[v.telegram_user_id] = (counts[v.telegram_user_id] || 0) + 1;
  }

  // Sort by count descending, ties broken by active voter first
  const sorted = Object.entries(counts)
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1]; // higher count first
      // Tie: active voter (who just voted) wins
      if (activeVoterId) {
        if (parseInt(a[0]) === activeVoterId) return -1;
        if (parseInt(b[0]) === activeVoterId) return 1;
      }
      return 0;
    })
    .slice(0, limit)
    .map(([userId, count], idx) => ({
      telegram_user_id: parseInt(userId),
      vote_count: count,
      rank: idx + 1,
    }));

  return sorted;
}

/**
 * Check if a new vote caused a top 3 takeover
 * Returns takeover info or null
 */
async function checkTakeover(listingId, voterId) {
  const topVoters = await getTopVoters(listingId, '24h', 5, voterId);
  if (topVoters.length === 0) return null;

  const newTop3 = {
    first: topVoters[0]?.telegram_user_id || null,
    second: topVoters[1]?.telegram_user_id || null,
    third: topVoters[2]?.telegram_user_id || null,
  };

  // First time seeing this listing after restart — fetch pre-vote state from DB
  // so takeovers that happen on the first vote post-restart still fire correctly
  if (!topVotersCache.has(listingId)) {
    // Get top voters BEFORE this vote by excluding the last hour of the active voter
    // This approximates the state before the current vote
    const preVoteTop = await getTopVoters(listingId, '24h', 3);
    const baseline = {
      first: preVoteTop[0]?.telegram_user_id || null,
      second: preVoteTop[1]?.telegram_user_id || null,
      third: preVoteTop[2]?.telegram_user_id || null,
    };
    topVotersCache.set(listingId, baseline);
  }
  const previousTop3 = topVotersCache.get(listingId);

  // Update cache
  topVotersCache.set(listingId, newTop3);

  // Check if the voter just entered or moved up in top 3
  const voterRank = topVoters.find(v => v.telegram_user_id === voterId);
  if (!voterRank || voterRank.rank > 3) return null;

  // Was this person already in this position?
  const positions = ['first', 'second', 'third'];
  const posKey = positions[voterRank.rank - 1];
  if (previousTop3[posKey] === voterId) return null; // Same person, same spot — no takeover

  // Check if they were in a lower position before
  const wasInTop3 = Object.values(previousTop3).includes(voterId);
  const movedUp = wasInTop3;

  // Reclaim: voter previously held a higher or equal spot, lost it, now takes it back
  // We detect this by checking if the person they're displacing had displaced them last time
  const previousVoterPos = positions.findIndex(p => previousTop3[p] === voterId);
  const reclaimed = previousVoterPos !== -1 && previousVoterPos > (voterRank.rank - 1);

  // Margin between 1st and 2nd
  const first = topVoters[0];
  const second = topVoters[1];
  const margin = (first && second) ? first.vote_count - second.vote_count : null;

  // First blood: very first voter for this token
  const firstBlood = topVoters.length === 1 && voterRank.vote_count === 1;

  return {
    voterId,
    rank: voterRank.rank,
    voteCount: voterRank.vote_count,
    movedUp,
    reclaimed,
    previousHolder: previousTop3[posKey],
    margin,
    firstBlood,
  };
}

/**
 * Format and send a takeover announcement to the group
 */
async function announceTakeover(bot, listing, takeover) {
  if (!listing.group_chat_id) return;

  // Get voter info
  const { data: voter } = await supabase
    .from('users')
    .select('telegram_username, first_name')
    .eq('telegram_user_id', takeover.voterId)
    .single();

  const voterName = voter?.telegram_username
    ? `@${voter.telegram_username.replace(/_/g, '\\_')}`
    : voter?.first_name || 'Anonymous';

  const rankEmoji = ['🥇', '🥈', '🥉'][takeover.rank - 1];
  const rankLabel = ['1st', '2nd', '3rd'][takeover.rank - 1];
  const pick = arr => arr[Math.floor(Math.random() * arr.length)];

  // First blood — very first voter for this token
  if (takeover.firstBlood) {
    const text =
      `🗳 *FIRST VOTER!* ${voterName} sets the pace for $${listing.token_ticker}!\n\n` +
      `The leaderboard is wide open. Who's next?`;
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
      console.warn('[VOTERS] First blood announcement failed:', e.message);
    }
    return;
  }

  // Get displaced person's name (if someone was bumped)
  let displaceText = '';
  if (takeover.previousHolder && takeover.previousHolder !== takeover.voterId) {
    const { data: displaced } = await supabase
      .from('users')
      .select('telegram_username, first_name')
      .eq('telegram_user_id', takeover.previousHolder)
      .single();

    const displacedName = displaced?.telegram_username
      ? `@${displaced.telegram_username.replace(/_/g, '\\_')}`
      : displaced?.first_name || 'someone';

    const droppedTo = ['2nd', '3rd', '4th'][takeover.rank - 1] || 'down';
    displaceText = takeover.movedUp
      ? ` — overtaking ${displacedName} who drops to ${droppedTo}!`
      : ` — pushing ${displacedName} down to ${droppedTo}!`;
  }

  // Position-specific hype lines
  let hypeLines;
  if (takeover.reclaimed) {
    // Reclaim — they took back a spot they lost
    hypeLines = [
      `${rankEmoji} *REVENGE!* ${voterName} reclaims ${rankLabel} for $${listing.token_ticker}!`,
      `${rankEmoji} *THEY'RE BACK!* ${voterName} takes back ${rankLabel} for $${listing.token_ticker}!`,
    ];
  } else if (takeover.rank === 1) {
    hypeLines = [
      `${rankEmoji} *DETHRONED!* ${voterName} seizes the crown for $${listing.token_ticker}!`,
      `${rankEmoji} *NEW KING!* ${voterName} claims the throne for $${listing.token_ticker}!`,
      `${rankEmoji} *TAKEOVER!* ${voterName} takes 1st for $${listing.token_ticker}!`,
    ];
  } else if (takeover.rank === 2) {
    hypeLines = [
      `${rankEmoji} *CHALLENGER!* ${voterName} moves into 2nd for $${listing.token_ticker}!`,
      `${rankEmoji} *CLOSING IN!* ${voterName} takes 2nd for $${listing.token_ticker}!`,
      `${rankEmoji} *RIGHT BEHIND!* ${voterName} claims 2nd for $${listing.token_ticker}!`,
    ];
  } else {
    hypeLines = [
      `${rankEmoji} *PODIUM!* ${voterName} fights into 3rd for $${listing.token_ticker}!`,
      `${rankEmoji} *TOP 3!* ${voterName} earns a podium spot for $${listing.token_ticker}!`,
      `${rankEmoji} *SHAKEUP!* ${voterName} takes 3rd for $${listing.token_ticker}!`,
    ];
  }

  const hype = pick(hypeLines);

  // Close race callout
  let marginText = '';
  if (takeover.margin !== null && takeover.margin <= 1 && takeover.rank <= 2) {
    marginText = takeover.margin === 0
      ? `\n⚔️ 1st and 2nd are TIED — who wants it more?`
      : `\n⚔️ Only 1 vote separates 1st and 2nd!`;
  }

  // Rotating CTAs
  const ctas = [
    'Can you take the crown? Vote now!',
    'The leaderboard is wide open.',
    'One vote could change everything.',
    "Who's next?",
  ];

  const text =
    `${hype}${displaceText}\n\n` +
    `🗳 ${takeover.voteCount} votes in 24h${marginText}\n\n` +
    pick(ctas);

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
    console.warn('[VOTERS] Takeover announcement failed:', e.message);
  }
}

/**
 * Build a gradient progress bar from red → green
 * Length proportional to votes relative to leader
 */
function buildGradientBar(votes, maxVotes, rank, totalRanks) {
  const maxLen = 10;
  const len = Math.max(1, Math.round((votes / Math.max(maxVotes, 1)) * maxLen));
  const block = rank <= Math.ceil(totalRanks / 2) ? '🟩' : '🟥';
  return block.repeat(len);
}

/**
 * Format voter leaderboard message
 */
async function formatVoterLeaderboard(listing, period = '24h') {
  const topVoters = await getTopVoters(listing.id, period, 10);

  if (topVoters.length === 0) {
    return `🏆 *Top Voters — $${listing.token_ticker}*\n\nNo votes yet! Be the first: /vote ${listing.token_ticker}`;
  }

  const rankEmoji = ['🥇', '🥈', '🥉'];
  const periodLabel = period === '24h' ? '24h' : 'All-Time';

  // Fetch reign streaks for top 3 + personal vote streaks
  let reignStreaks = new Map();
  try {
    const { getReignStreaks } = require('./voter-reign');
    reignStreaks = await getReignStreaks(listing.id);
  } catch (e) { /* table may not exist yet */ }

  let text = `🏆 *Top Voters — $${listing.token_ticker} (${periodLabel})*\n\n`;

  // Fetch all user info in one query
  const userIds = topVoters.map(v => v.telegram_user_id);
  const { data: users } = await supabase
    .from('users')
    .select('telegram_user_id, telegram_username, first_name')
    .in('telegram_user_id', userIds);

  const userMap = new Map((users || []).map(u => [String(u.telegram_user_id), u]));

  // Batch-fetch personal vote streaks for top voters
  const { calculateVoteStreak } = require('./achievements');
  const voteStreaks = new Map();
  for (const voter of topVoters.slice(0, 5)) {
    try {
      const streak = await calculateVoteStreak(voter.telegram_user_id);
      if (streak >= 3) voteStreaks.set(String(voter.telegram_user_id), streak);
    } catch (e) { /* ignore */ }
  }

  for (const voter of topVoters) {
    const user = userMap.get(String(voter.telegram_user_id));
    const name = user?.telegram_username
            ? `@${user.telegram_username}`
      : user?.first_name || `User`;

    const emoji = rankEmoji[voter.rank - 1] || `${voter.rank}.`;
    const bar = buildGradientBar(voter.vote_count, topVoters[0].vote_count, voter.rank, topVoters.length);

    // Reign indicator (e.g. "🔥3" = 3-day reign at this rank)
    const reign = reignStreaks.get(String(voter.telegram_user_id));
    const reignTag = reign ? ` 🔥${reign.days}` : '';

    // Personal vote streak (e.g. "🔗12d" = voted 12 days straight)
    const personalStreak = voteStreaks.get(String(voter.telegram_user_id));
    const streakTag = personalStreak ? ` 🔗${personalStreak}d` : '';

    text += `${emoji} *${name}* — ${voter.vote_count} votes${reignTag}${streakTag}\n`;
    text += `    ${bar}\n`;
  }

  text += `\n_Total voters: ${topVoters.length}${topVoters.length >= 10 ? '+' : ''}_`;

  return text;
}

module.exports = {
  getTopVoters,
  checkTakeover,
  announceTakeover,
  formatVoterLeaderboard,
};