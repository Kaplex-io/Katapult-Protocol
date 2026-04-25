// bot/services/raid-verifier.js
// Bulk engagement verification at raid end via TwitterAPI.io.
// ONE call per raid. Matches raid_participants against tweet engagement lists.

const { supabase } = require('../lib/supabase');
const { extractTweetId } = require('./raid-card');

const TWITTERAPI_BASE = 'https://api.twitterapi.io/twitter';
const TWITTERAPI_KEY = process.env.TWITTERAPI_KEY || process.env.TWITTER_API_KEY || '';

// XP values
const BASE_XP = 100;
const PER_ACTION_XP = 100; // per verified action (max 3 = +300)

// Badges
const BADGE_FRONTLINER = '🏅 Frontliner'; // 3/3 verified

/**
 * Verify a completed raid's engagement against TwitterAPI.io
 * @param {Object} raid - raid row from DB
 * @returns {{ verified: number, unverified: number, engagement: Object }}
 */
async function verifyRaid(raid) {
  const tweetId = extractTweetId(raid.target_x_post_url);
  if (!tweetId) {
    console.warn('[RAID-VERIFY] No tweet ID extractable from:', raid.target_x_post_url);
    return fallbackResult(raid);
  }

  if (!TWITTERAPI_KEY) {
    console.warn('[RAID-VERIFY] No TwitterAPI key configured, skipping verification');
    return fallbackResult(raid);
  }

  // Fetch engagement data — ONE bulk call via advanced_search endpoint
  // Endpoint: GET /twitter/tweet/advanced_search?query=url:{tweet_url}
  // Strip query params from URL for cleaner matching
  const cleanUrl = raid.target_x_post_url.split('?')[0].replace(/\/$/, '');
  let tweetData;
  try {
    const searchUrl = `${TWITTERAPI_BASE}/tweet/advanced_search?query=${encodeURIComponent(`url:${cleanUrl}`)}`;
    const res = await fetch(searchUrl, {
      headers: { 'X-API-Key': TWITTERAPI_KEY },
    });
    if (!res.ok) {
      console.warn(`[RAID-VERIFY] TwitterAPI returned ${res.status}`);
      return fallbackResult(raid);
    }
    const body = await res.json();
    // Response shape: { tweets: [...] } or { data: [...] } — find the matching tweet
    const tweets = body.tweets || body.data || [];
    tweetData = Array.isArray(tweets)
      ? tweets.find(t => t.id === tweetId || t.id_str === tweetId) || tweets[0]
      : tweets;
    if (!tweetData) {
      console.warn('[RAID-VERIFY] No tweet found in search results');
      return fallbackResult(raid);
    }
  } catch (e) {
    console.warn('[RAID-VERIFY] TwitterAPI call failed:', e.message);
    return fallbackResult(raid);
  }

  // Extract engagement counts — handle multiple response shapes
  const engagement = {
    likes: tweetData.favorite_count || tweetData.like_count || 0,
    reposts: tweetData.retweet_count || 0,
    replies: tweetData.reply_count || 0,
    views: tweetData.views_count || tweetData.impression_count || tweetData.views?.count || 0,
  };

  // Extract who engaged (if available — depends on API response)
  const likedBy = new Set((tweetData.liked_by || []).map(u => (u.screen_name || u.username || '').toLowerCase()));
  const retweetedBy = new Set((tweetData.retweeted_by || []).map(u => (u.screen_name || u.username || '').toLowerCase()));
  const repliedBy = new Set((tweetData.replied_by || []).map(u => (u.screen_name || u.username || '').toLowerCase()));

  // Load raid participants
  const { data: participants } = await supabase
    .from('raid_participants')
    .select('*')
    .eq('raid_id', raid.id);

  if (!participants?.length) {
    return { verified: 0, unverified: 0, engagement, topRaiders: [] };
  }

  let verifiedCount = 0;
  let unverifiedCount = 0;

  for (const p of participants) {
    const handle = p.x_handle?.toLowerCase();
    if (!handle) {
      unverifiedCount++;
      continue;
    }

    const vLike = likedBy.has(handle);
    const vRepost = retweetedBy.has(handle);
    const vReply = repliedBy.has(handle);
    const verifiedActions = [vLike, vRepost, vReply].filter(Boolean).length;
    const xp = verifiedActions > 0 ? BASE_XP + verifiedActions * PER_ACTION_XP : 0;
    const badges = [];
    if (verifiedActions >= 3) badges.push(BADGE_FRONTLINER);

    if (verifiedActions > 0) verifiedCount++;
    else unverifiedCount++;

    await supabase
      .from('raid_participants')
      .update({
        verified_like: vLike,
        verified_repost: vRepost,
        verified_reply: vReply,
        xp_earned: xp,
        badges_earned: badges,
      })
      .eq('id', p.id);
  }

  // Get top 3 for closing card
  const { data: topRaiders } = await supabase
    .from('raid_participants')
    .select('*')
    .eq('raid_id', raid.id)
    .order('xp_earned', { ascending: false })
    .limit(3);

  return { verified: verifiedCount, unverified: unverifiedCount, engagement, topRaiders: topRaiders || [] };
}

/**
 * Fallback when API is unavailable — still count joins, no verification
 */
async function fallbackResult(raid) {
  const { count } = await supabase
    .from('raid_participants')
    .select('*', { count: 'exact', head: true })
    .eq('raid_id', raid.id);

  // Award base XP to all participants (honor system)
  await supabase
    .from('raid_participants')
    .update({ xp_earned: BASE_XP })
    .eq('raid_id', raid.id)
    .eq('xp_earned', 0);

  const { data: topRaiders } = await supabase
    .from('raid_participants')
    .select('*')
    .eq('raid_id', raid.id)
    .order('joined_at', { ascending: true })
    .limit(3);

  return {
    verified: 0,
    unverified: count || 0,
    engagement: { likes: 0, reposts: 0, replies: 0, views: 0 },
    topRaiders: topRaiders || [],
  };
}

module.exports = { verifyRaid, BASE_XP, PER_ACTION_XP, BADGE_FRONTLINER };
