// bot/services/boost-events.js
// Competitive boost announcements — overtakes, defenses, wars, challengers
//
// Called after every boost to check for competitive events and announce them.

const { supabase } = require('../lib/supabase');
const { getTrendingTokens, getTokenBoostScore, HALF_LIFE_HOURS, POINTS_PER_SOL } = require('./boosts');

const TRENDING_CHANNEL_ID = process.env.TRENDING_CHANNEL_ID || '@KatapultTrending';
const DETHRONE_HOURS = 12; // #1 held for this long → dethrone bonus activates
const DETHRONE_MULTIPLIER = 1.5;
const WAR_WINDOW_MS = 60 * 60 * 1000; // 1 hour — if two tokens boost within this window
const WAR_SCORE_GAP = 0.30; // within 30% of each other

// Track #1 holder for dethrone bonus
let currentKing = null; // { listingId, ticker, since: timestamp }
let lastWarAnnouncement = 0; // rate-limit war announcements

/**
 * Call this after every boost activation.
 * Checks for competitive events and posts announcements.
 */
async function checkBoostEvents(bot, boosterTicker, boosterListingId, pointsAdded) {
  try {
    const trending = await getTrendingTokens(5);
    if (trending.length === 0) return;

    const boosterRank = trending.findIndex(t => t.listing_id === boosterListingId);
    const boosterEntry = trending[boosterRank] || null;

    // --- Event 1: Overtake — token just took #1 ---
    if (boosterRank === 0 && currentKing && currentKing.listingId !== boosterListingId) {
      const prevKing = currentKing.ticker;
      await postToTrending(bot,
        `👑 *OVERTAKE!*\n\n` +
        `$${boosterTicker} just dethroned $${prevKing} for #1 Trending!\n` +
        `⚡ ${Math.round(boosterEntry.boost_score)} pts vs ${prevKing}'s decaying score\n\n` +
        `_Will $${prevKing} fight back?_`
      );
      currentKing = { listingId: boosterListingId, ticker: boosterTicker, since: Date.now() };
    }

    // --- Event 2: Defended #1 — already king and boosted again ---
    if (boosterRank === 0 && currentKing && currentKing.listingId === boosterListingId) {
      if (trending.length >= 2) {
        const challenger = trending[1];
        const gap = boosterEntry.boost_score - challenger.boost_score;
        await postToTrending(bot,
          `🛡️ *DEFENDED!*\n\n` +
          `$${boosterTicker} defends #1 Trending (+${pointsAdded} pts)\n` +
          `⚡ ${Math.round(boosterEntry.boost_score)} pts — ${Math.round(gap)} pts ahead of $${challenger.token_ticker}`
        );
      }
      // Update king timestamp (they're still king but boosted again)
      currentKing.since = Date.now();
    }

    // --- Event 3: New Challenger — token enters top 5 for first time ---
    if (boosterRank >= 1 && boosterRank <= 4) {
      // Check if this token was NOT in top 5 before this boost
      // (rough heuristic: if points added is > 80% of their total score, they just entered)
      if (boosterEntry && pointsAdded >= boosterEntry.boost_score * 0.7) {
        await postToTrending(bot,
          `🆕 *NEW CHALLENGER!*\n\n` +
          `$${boosterTicker} just broke into the Trending Top 5!\n` +
          `⚡ ${Math.round(boosterEntry.boost_score)} pts — rank #${boosterRank + 1}`
        );
      }
    }

    // --- Event 4: Boost War — two tokens boosting within 1h of each other, close scores ---
    if (trending.length >= 2 && Date.now() - lastWarAnnouncement > WAR_WINDOW_MS) {
      const warDetected = await detectBoostWar(boosterListingId, trending);
      if (warDetected) {
        const { token1, token2 } = warDetected;
        await postToTrending(bot,
          `⚔️ *BOOST WAR!*\n\n` +
          `$${token1.token_ticker} vs $${token2.token_ticker} — who takes #1?\n\n` +
          `🥇 $${token1.token_ticker} — ${Math.round(token1.boost_score)} pts\n` +
          `🥈 $${token2.token_ticker} — ${Math.round(token2.boost_score)} pts\n\n` +
          `_Gap: only ${Math.round(Math.abs(token1.boost_score - token2.boost_score))} pts!_`
        );
        lastWarAnnouncement = Date.now();
      }
    }

    // --- Update king tracking ---
    if (trending.length > 0) {
      const topToken = trending[0];
      if (!currentKing || currentKing.listingId !== topToken.listing_id) {
        currentKing = { listingId: topToken.listing_id, ticker: topToken.token_ticker, since: Date.now() };
      }
    }
  } catch (e) {
    console.warn('[BOOST-EVENTS] Event check failed:', e.message);
  }
}

/**
 * Detect if a boost war is happening — two tokens both boosted within 1h, within 30% score
 */
async function detectBoostWar(justBoostedId, trending) {
  if (trending.length < 2) return null;

  const top2 = trending.slice(0, 2);
  const [t1, t2] = top2;

  // Check score gap
  const gap = Math.abs(t1.boost_score - t2.boost_score);
  const avgScore = (t1.boost_score + t2.boost_score) / 2;
  if (avgScore === 0 || gap / avgScore > WAR_SCORE_GAP) return null;

  // Check if both tokens were boosted recently (within 1h)
  const cutoff = new Date(Date.now() - WAR_WINDOW_MS).toISOString();
  const { data: recentBoosts } = await supabase
    .from('boost_slots')
    .select('listing_id')
    .in('listing_id', [t1.listing_id, t2.listing_id])
    .gt('started_at', cutoff);

  if (!recentBoosts) return null;
  const recentIds = new Set(recentBoosts.map(b => b.listing_id));
  if (recentIds.has(t1.listing_id) && recentIds.has(t2.listing_id)) {
    return { token1: t1, token2: t2 };
  }

  return null;
}

/**
 * Check if dethrone bonus is active (king held #1 for 12+ hours)
 */
function isDethroneActive() {
  if (!currentKing) return null;
  const hoursHeld = (Date.now() - currentKing.since) / (1000 * 60 * 60);
  if (hoursHeld >= DETHRONE_HOURS) {
    return {
      ticker: currentKing.ticker,
      listingId: currentKing.listingId,
      hoursHeld: Math.round(hoursHeld),
      multiplier: DETHRONE_MULTIPLIER,
    };
  }
  return null;
}

/**
 * Get daily trending recap for the daily brief
 */
async function getDailyTrendingRecap() {
  const trending = await getTrendingTokens(5);
  if (trending.length === 0) return null;

  // Get total boost volume in last 24h
  const cutoff24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { data: dayBoosts } = await supabase
    .from('boost_slots')
    .select('amount_paid, listing_id')
    .gt('started_at', cutoff24h);

  const totalVolume = (dayBoosts || []).reduce((sum, b) => sum + (b.amount_paid || 0), 0);
  const boostCount = (dayBoosts || []).length;

  // Count unique tokens boosted
  const uniqueTokens = new Set((dayBoosts || []).map(b => b.listing_id)).size;

  // Count overtakes (rough: number of distinct listing_ids that were #1 today)
  // This is approximated since we don't persist king history yet

  return {
    champion: trending[0],
    trending,
    totalVolume,
    boostCount,
    uniqueTokens,
  };
}

/**
 * Format trending recap for daily brief
 */
// Returns HTML-formatted text (daily-brief.js sends with parse_mode: 'HTML').
function formatTrendingRecap(recap) {
  if (!recap) return '';

  const { ce, EMOJI } = require('../lib/custom-emoji');
  const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const aBolt = ce(EMOJI.bolt, '⚡');

  let text = `🏆 <b>Trending Recap</b>\n`;
  text += `👑 Champion: <b>$${esc(recap.champion.token_ticker)}</b> — ${Math.round(recap.champion.boost_score)} pts\n`;
  if (recap.boostCount > 0) {
    text += `${aBolt} ${recap.boostCount} boosts · ${recap.uniqueTokens} tokens · ${recap.totalVolume.toFixed(2)} SOL volume\n`;
  }

  const medals = ['🥇', '🥈', '🥉', '4️⃣', '5️⃣'];
  if (recap.trending.length > 1) {
    text += `\n`;
    recap.trending.forEach((t, i) => {
      text += `${medals[i]} $${esc(t.token_ticker)} — ${Math.round(t.boost_score)} pts\n`;
    });
  }
  text += '\n';
  return text;
}

async function postToTrending(bot, text) {
  try {
    await bot.sendMessage(TRENDING_CHANNEL_ID, text, { parse_mode: 'Markdown' });
  } catch (e) {
    console.warn('[BOOST-EVENTS] Failed to post to trending channel:', e.message);
  }
}

module.exports = {
  checkBoostEvents,
  isDethroneActive,
  getDailyTrendingRecap,
  formatTrendingRecap,
  DETHRONE_MULTIPLIER,
};
