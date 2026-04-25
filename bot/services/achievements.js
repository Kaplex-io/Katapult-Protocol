// bot/services/achievements.js
// Achievement badge system
//
// Badges earned by user actions — shown on /my dashboard
// Checked after votes, art generation, and other actions
//
// Badge list:
//   FIRST_VOTE — Cast your first vote
//   VOTER_10 — Cast 10 votes
//   VOTER_50 — Cast 50 votes
//   VOTER_100 — Cast 100 votes
//   ART_COLLECTOR — Hearted 5 art cards
//   ART_CREATOR — Generated 10 art cards
//   EARLY_SUPPORTER — Voted for a token within 24h of listing
//   STREAK_3 — Voted 3 days in a row
//   STREAK_7 — Voted 7 days in a row
//   STREAK_30 — Voted 30 days in a row
//   REFERRER — Referred 3+ users
//   WHALE_REFERRER — Referred 10+ users
//   PREMIUM — Subscribed to any tier
//   TOKEN_OWNER — Listed a token
//   RAFFLE_WINNER — Won a raffle

const { supabase } = require('../lib/supabase');

// Look up @username from users table, fallback to "user"
async function resolveUserTag(telegramUserId) {
  try {
    const { data } = await supabase
      .from('users')
      .select('telegram_username')
      .eq('telegram_user_id', telegramUserId)
      .single();
    if (data?.telegram_username) return `@${data.telegram_username}`;
  } catch (e) { console.warn('[ACHIEVEMENTS] user tag lookup fallback:', e.message); }
  return 'Someone';
}

const BADGES = {
  FIRST_VOTE:      { emoji: '🗳️', name: 'First Vote', desc: 'Cast your first vote' },
  VOTER_10:        { emoji: '🔥', name: 'On Fire', desc: 'Cast 10 votes' },
  VOTER_50:        { emoji: '⚡', name: 'Power Voter', desc: 'Cast 50 votes' },
  VOTER_100:       { emoji: '💎', name: 'Diamond Voter', desc: 'Cast 100 votes' },
  ART_COLLECTOR:   { emoji: '🔥', name: 'Art Collector', desc: 'Fired 5 art cards' },
  ART_CREATOR:     { emoji: '🎨', name: 'Art Creator', desc: 'Generated 10 art cards' },
  EARLY_SUPPORTER: { emoji: '🌅', name: 'Early Supporter', desc: 'Voted within 24h of listing' },
  STREAK_3:        { emoji: '🔗', name: '3-Day Streak', desc: 'Voted 3 days in a row' },
  STREAK_7:        { emoji: '🏆', name: '7-Day Streak', desc: 'Voted 7 days in a row' },
  STREAK_30:       { emoji: '👑', name: '30-Day Streak', desc: 'Voted 30 days straight' },
  REFERRER:        { emoji: '🤝', name: 'Referrer', desc: 'Referred 3+ users' },
  WHALE_REFERRER:  { emoji: '🐋', name: 'Whale Referrer', desc: 'Referred 10+ users' },
  PREMIUM:         { emoji: '💎', name: 'Premium', desc: 'Subscribed to Katapult' },
  TOKEN_OWNER:     { emoji: '📝', name: 'Token Owner', desc: 'Listed a token' },
  RAFFLE_WINNER:   { emoji: '🎟️', name: 'Raffle Winner', desc: 'Won a raffle' },
  VOTER_500:       { emoji: '🌟', name: 'Star Voter', desc: 'Cast 500 votes' },
  VOTER_1000:      { emoji: '🏛️', name: 'Vote Legend', desc: 'Cast 1,000 votes' },
  TOP_VOTER:       { emoji: '🥇', name: 'Top Voter', desc: 'Held #1 voter spot for a token' },
  TAKEOVER_KING:   { emoji: '⚔️', name: 'Takeover King', desc: 'Triggered 5 takeover announcements' },
  DAILY_WARRIOR:   { emoji: '🎯', name: 'Daily Warrior', desc: 'Voted every day for a full week' },
  NIGHT_OWL:       { emoji: '🦉', name: 'Night Owl', desc: 'Voted between midnight and 5am UTC' },
  EARLY_BIRD:      { emoji: '🐦', name: 'Early Bird', desc: 'Voted within 5min of daily reset' },
  KINGMAKER:       { emoji: '👑', name: 'Kingmaker', desc: 'Your vote pushed a token into top 3' },
  RALLY_STARTER:   { emoji: '📣', name: 'Rally Starter', desc: 'First vote of the day for a token' },
  WHALE_VOTE:      { emoji: '🐋', name: 'Whale Voter', desc: 'Cast 20+ votes in 24 hours' },
  LUCKY_777:       { emoji: '🍀', name: 'Lucky 777', desc: 'Cast the 777th vote on a token' },
  VOTE_1000:       { emoji: '🏟️', name: 'Thousandth Vote', desc: 'Cast a token\'s 1,000th vote' },
  VOTE_10K:        { emoji: '⭐', name: '10K Legend', desc: 'Cast a token\'s 10,000th vote' },
  REIGN_3:         { emoji: '🔥', name: 'Hot Seat', desc: 'Held #1 voter spot for 3 days straight' },
  REIGN_7:         { emoji: '👑', name: 'Weekly King', desc: 'Held #1 voter spot for 7 days straight' },
  REIGN_14:        { emoji: '💎', name: 'Untouchable', desc: 'Held #1 voter spot for 14 days straight' },
  REIGN_30:        { emoji: '🏛️', name: 'Legendary Reign', desc: 'Held #1 voter spot for 30 days straight' },
  PODIUM_3:        { emoji: '🥉', name: 'Podium Streak', desc: 'Top 3 voter for 3 days straight' },
  PODIUM_7:        { emoji: '🏆', name: 'Podium Regular', desc: 'Top 3 voter for 7 days straight' },
};

/**
 * Get all badges for a user
 */
async function getUserBadges(telegramUserId) {
  const { data } = await supabase
    .from('user_badges')
    .select('badge_key, earned_at')
    .eq('telegram_user_id', String(telegramUserId));
  return data || [];
}

/**
 * Award a badge (no-op if already earned)
 */
async function awardBadge(telegramUserId, badgeKey) {
  const { data: existing } = await supabase
    .from('user_badges')
    .select('id')
    .eq('telegram_user_id', String(telegramUserId))
    .eq('badge_key', badgeKey)
    .limit(1);

  if (existing && existing.length > 0) return null; // Already has it

  const { data, error } = await supabase
    .from('user_badges')
    .insert({
      telegram_user_id: String(telegramUserId),
      badge_key: badgeKey,
    })
    .select()
    .single();

  if (error) {
    console.warn('[BADGES] Award failed:', error.message);
    return null;
  }

  console.log(`[BADGES] Awarded ${badgeKey} to user ${telegramUserId}`);
  return data;
}

/**
 * Check and award vote-related badges after a vote
 */
async function checkVoteBadges(bot, telegramUserId, chatId, listingId, username) {
  const newBadges = [];

  // Count total votes
  const { count: totalVotes } = await supabase
    .from('votes')
    .select('*', { count: 'exact', head: true })
    .eq('telegram_user_id', telegramUserId);

  if (totalVotes >= 1) {
    const b = await awardBadge(telegramUserId, 'FIRST_VOTE');
    if (b) newBadges.push('FIRST_VOTE');
  }
  if (totalVotes >= 10) {
    const b = await awardBadge(telegramUserId, 'VOTER_10');
    if (b) newBadges.push('VOTER_10');
  }
  if (totalVotes >= 50) {
    const b = await awardBadge(telegramUserId, 'VOTER_50');
    if (b) newBadges.push('VOTER_50');
  }
  if (totalVotes >= 100) {
    const b = await awardBadge(telegramUserId, 'VOTER_100');
    if (b) newBadges.push('VOTER_100');
  }
  if (totalVotes >= 500) {
    const b = await awardBadge(telegramUserId, 'VOTER_500');
    if (b) newBadges.push('VOTER_500');
  }
  if (totalVotes >= 1000) {
    const b = await awardBadge(telegramUserId, 'VOTER_1000');
    if (b) newBadges.push('VOTER_1000');
  }

  // Whale voter — 20+ votes in 24h
  try {
    const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { count: votes24h } = await supabase
      .from('votes')
      .select('*', { count: 'exact', head: true })
      .eq('telegram_user_id', telegramUserId)
      .gte('created_at', since24h);
    if (votes24h >= 20) {
      const b = await awardBadge(telegramUserId, 'WHALE_VOTE');
      if (b) newBadges.push('WHALE_VOTE');
    }
  } catch (e) { console.warn('[ACHIEVEMENTS] whale vote check:', e.message); }

  // Night owl — voted between midnight and 5am UTC
  try {
    const hourUTC = new Date().getUTCHours();
    if (hourUTC >= 0 && hourUTC < 5) {
      const b = await awardBadge(telegramUserId, 'NIGHT_OWL');
      if (b) newBadges.push('NIGHT_OWL');
    }
  } catch (e) { console.warn('[ACHIEVEMENTS] night owl check:', e.message); }

  // Early bird — voted within 5 minutes of midnight UTC reset
  try {
    const now = new Date();
    const minutesPastMidnight = now.getUTCHours() * 60 + now.getUTCMinutes();
    if (minutesPastMidnight < 5) {
      const b = await awardBadge(telegramUserId, 'EARLY_BIRD');
      if (b) newBadges.push('EARLY_BIRD');
    }
  } catch (e) { console.warn('[ACHIEVEMENTS] early bird check:', e.message); }

  // Rally starter — first vote of the day for this token
  try {
    const today = new Date().toISOString().split('T')[0];
    const { count: todayVotes } = await supabase
      .from('votes')
      .select('*', { count: 'exact', head: true })
      .eq('listing_id', listingId)
      .gte('created_at', today + 'T00:00:00Z');
    if (todayVotes === 1) {
      const b = await awardBadge(telegramUserId, 'RALLY_STARTER');
      if (b) newBadges.push('RALLY_STARTER');
    }
  } catch (e) { console.warn('[ACHIEVEMENTS] rally starter check:', e.message); }

  // Early supporter — voted within 24h of listing creation
  try {
    const { data: listing } = await supabase
      .from('token_listings')
      .select('created_at')
      .eq('id', listingId)
      .single();
    if (listing) {
      const listingAge = Date.now() - new Date(listing.created_at).getTime();
      if (listingAge < 24 * 60 * 60 * 1000) {
        const b = await awardBadge(telegramUserId, 'EARLY_SUPPORTER');
        if (b) newBadges.push('EARLY_SUPPORTER');
      }
    }
  } catch (e) { console.warn('[ACHIEVEMENTS] early supporter check:', e.message); }

  // Vote streak check
  try {
    const streak = await calculateVoteStreak(telegramUserId);
    if (streak >= 3) {
      const b = await awardBadge(telegramUserId, 'STREAK_3');
      if (b) newBadges.push('STREAK_3');
    }
    if (streak >= 7) {
      const b = await awardBadge(telegramUserId, 'STREAK_7');
      if (b) newBadges.push('STREAK_7');
    }
    if (streak >= 30) {
      const b = await awardBadge(telegramUserId, 'STREAK_30');
      if (b) newBadges.push('STREAK_30');
    }
  } catch (e) { console.warn('[ACHIEVEMENTS] vote streak check:', e.message); }

  // Token milestone votes (777th / 1,000th / 10,000th all-time vote on a token)
  try {
    const { data: listing } = await supabase
      .from('token_listings')
      .select('votes_all_time, token_ticker')
      .eq('id', listingId)
      .single();
    if (listing) {
      const allTime = listing.votes_all_time || 0;
      if (allTime === 777) {
        const b = await awardBadge(telegramUserId, 'LUCKY_777');
        if (b) newBadges.push('LUCKY_777');
      }
      if (allTime === 1000) {
        const b = await awardBadge(telegramUserId, 'VOTE_1000');
        if (b) newBadges.push('VOTE_1000');
      }
      if (allTime === 10000) {
        const b = await awardBadge(telegramUserId, 'VOTE_10K');
        if (b) newBadges.push('VOTE_10K');
      }
    }
  } catch (e) { console.warn('[ACHIEVEMENTS] token milestone check:', e.message); }

  // Top voter — held #1 spot for any token (check current 24h leaderboard)
  try {
    const { getTopVoters } = require('./voter-leaderboard');
    const topVoters = await getTopVoters(listingId, '24h', 1, telegramUserId);
    if (topVoters.length > 0 && topVoters[0].telegram_user_id === telegramUserId) {
      const b = await awardBadge(telegramUserId, 'TOP_VOTER');
      if (b) newBadges.push('TOP_VOTER');
    }
  } catch (e) { console.warn('[ACHIEVEMENTS] top voter check:', e.message); }

  // Kingmaker — your vote pushed a token into top 3 on the main leaderboard
  try {
    const { getLeaderboard } = require('../services/listings');
    const leaderboard = await getLeaderboard('today', 3);
    const inTop3 = leaderboard.some(t => t.id === listingId);
    if (inTop3) {
      // Check if token was NOT in top 3 before this vote (votes_today was 1 less)
      const currentVotes = leaderboard.find(t => t.id === listingId)?.votes_today || 0;
      if (currentVotes > 0) {
        // Get token at rank 4 — if their votes >= currentVotes-1, this vote was the tipping point
        const top4 = await getLeaderboard('today', 4);
        const rank4 = top4[3];
        if (rank4 && (rank4.votes_today || 0) >= currentVotes - 1) {
          const b = await awardBadge(telegramUserId, 'KINGMAKER');
          if (b) newBadges.push('KINGMAKER');
        }
      }
    }
  } catch (e) { console.warn('[ACHIEVEMENTS] kingmaker check:', e.message); }

  // Daily warrior — voted every day for 7 consecutive days (Mon-Sun)
  try {
    const streak = await calculateVoteStreak(telegramUserId);
    if (streak >= 7) {
      const b = await awardBadge(telegramUserId, 'DAILY_WARRIOR');
      if (b) newBadges.push('DAILY_WARRIOR');
    }
  } catch (e) { console.warn('[ACHIEVEMENTS] daily warrior check:', e.message); }

  // Notify user of new badges
  if (newBadges.length > 0 && chatId) {
    const userTag = username ? `@${username}` : await resolveUserTag(telegramUserId);
    const badgeText = newBadges
      .map(k => `${BADGES[k].emoji} *${BADGES[k].name}* — ${BADGES[k].desc}`)
      .join('\n');
    try {
      await bot.sendMessage(chatId,
        `🏅 *Badge${newBadges.length > 1 ? 's' : ''} Unlocked!*\n${userTag} earned:\n\n${badgeText}`,
        { parse_mode: 'Markdown' }
      );
    } catch (e) { console.warn('[ACHIEVEMENTS] badge notification failed:', e.message); }
  }

  return newBadges;
}

/**
 * Check heart-related badges
 */
async function checkHeartBadges(bot, telegramUserId, chatId, username) {
  const { count } = await supabase
    .from('card_hearts')
    .select('*', { count: 'exact', head: true })
    .eq('telegram_user_id', telegramUserId);

  if (count >= 5) {
    const b = await awardBadge(telegramUserId, 'ART_COLLECTOR');
    if (b && chatId) {
      const userTag = username ? `@${username}` : await resolveUserTag(telegramUserId);
      try {
        await bot.sendMessage(chatId,
          `🏅 *Badge Unlocked!*\n${userTag} earned:\n\n${BADGES.ART_COLLECTOR.emoji} *${BADGES.ART_COLLECTOR.name}* — ${BADGES.ART_COLLECTOR.desc}`,
          { parse_mode: 'Markdown' }
        );
      } catch (e) { console.warn('[ACHIEVEMENTS] heart badge notification:', e.message); }
    }
  }
}

/**
 * Check art generation badges
 */
async function checkArtBadges(bot, telegramUserId, chatId, username) {
  const { count } = await supabase
    .from('art_generation_log')
    .select('*', { count: 'exact', head: true })
    .eq('telegram_user_id', String(telegramUserId));

  if (count >= 10) {
    const b = await awardBadge(telegramUserId, 'ART_CREATOR');
    if (b && chatId) {
      const userTag = username ? `@${username}` : await resolveUserTag(telegramUserId);
      try {
        await bot.sendMessage(chatId,
          `🏅 *Badge Unlocked!*\n${userTag} earned:\n\n${BADGES.ART_CREATOR.emoji} *${BADGES.ART_CREATOR.name}* — ${BADGES.ART_CREATOR.desc}`,
          { parse_mode: 'Markdown' }
        );
      } catch (e) { console.warn('[ACHIEVEMENTS] art badge notification:', e.message); }
    }
  }
}

/**
 * Calculate consecutive days with at least 1 vote
 */
async function calculateVoteStreak(telegramUserId) {
  // Get distinct vote dates (last 60 days)
  const since = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
  const { data: votes } = await supabase
    .from('votes')
    .select('created_at')
    .eq('telegram_user_id', telegramUserId)
    .gte('created_at', since)
    .order('created_at', { ascending: false });

  if (!votes || votes.length === 0) return 0;

  // Get unique dates
  const dates = [...new Set(votes.map(v => v.created_at.split('T')[0]))].sort().reverse();

  // Count consecutive days from today
  const today = new Date().toISOString().split('T')[0];
  const yesterday = new Date(Date.now() - 86400000).toISOString().split('T')[0];

  // Streak must include today or yesterday
  if (dates[0] !== today && dates[0] !== yesterday) return 0;

  let streak = 1;
  for (let i = 1; i < dates.length; i++) {
    const prev = new Date(dates[i - 1]);
    const curr = new Date(dates[i]);
    const diff = (prev - curr) / 86400000;
    if (diff === 1) {
      streak++;
    } else {
      break;
    }
  }

  return streak;
}

/**
 * Format badges for display on /my
 */
function formatBadgesDisplay(badges) {
  if (!badges || badges.length === 0) return '';
  return badges
    .map(b => BADGES[b.badge_key]?.emoji || '🏅')
    .join(' ');
}

/**
 * Format full badge list for display
 */
function formatBadgesList(badges) {
  if (!badges || badges.length === 0) return '_No badges yet. Start voting!_';
  return badges
    .map(b => {
      const def = BADGES[b.badge_key];
      if (!def) return null;
      return `${def.emoji} *${def.name}* — ${def.desc}`;
    })
    .filter(Boolean)
    .join('\n');
}

module.exports = {
  BADGES,
  getUserBadges,
  awardBadge,
  checkVoteBadges,
  checkHeartBadges,
  checkArtBadges,
  calculateVoteStreak,
  formatBadgesDisplay,
  formatBadgesList,
};