/**
 * subscription.js
 * Central subscription gating for Katapult Protocol
 *
 * Two tracks:
 *   - Group subscriptions (entity_type: 'group', entity_id: chat_id)
 *   - User subscriptions (entity_type: 'user', entity_id: user_id)
 *
 * Everything defaults to 'free'. This module is the SINGLE SOURCE OF TRUTH
 * for what tier a group or user is on and what features they can access.
 */

const { supabase } = require('./supabase');

// ─── Tier Cache ─────────────────────────────────────────────────────────────────
// Cache tier lookups for 5 minutes to avoid spamming Supabase on every command

const tierCache = new Map();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

function getCacheKey(entityType, entityId) {
  return `${entityType}:${entityId}`;
}

function getCachedTier(entityType, entityId) {
  const key = getCacheKey(entityType, entityId);
  const cached = tierCache.get(key);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    return cached.tier;
  }
  return null;
}

function setCachedTier(entityType, entityId, tier) {
  const key = getCacheKey(entityType, entityId);
  tierCache.set(key, { tier, timestamp: Date.now() });
}

function clearCache(entityType, entityId) {
  const key = getCacheKey(entityType, entityId);
  tierCache.delete(key);
}

// ─── Tier Lookup ────────────────────────────────────────────────────────────────

/**
 * Get the subscription tier for a group (by chat_id)
 * @param {number} chatId - Telegram chat ID
 * @returns {Promise<string>} 'free', 'standard', or 'premium'
 */
async function getGroupTier(chatId) {
  const cached = getCachedTier('group', chatId);
  if (cached) return cached;

  try {
    // Query ALL active (non-expired) subs for this group — supports boost stacking
    const { data, error } = await supabase
      .from('subscriptions')
      .select('tier, expires_at')
      .eq('entity_type', 'group')
      .eq('entity_id', chatId)
      .gt('expires_at', new Date().toISOString());

    if (error || !data || data.length === 0) {
      setCachedTier('group', chatId, 'free');
      return 'free';
    }

    // Return highest active tier (premium > standard > free)
    const tierRank = { premium: 2, standard: 1, free: 0 };
    const best = data.reduce((a, b) =>
      (tierRank[a.tier] || 0) >= (tierRank[b.tier] || 0) ? a : b
    );

    setCachedTier('group', chatId, best.tier);
    return best.tier;
  } catch (err) {
    console.error('[SUB] Error fetching group tier:', err.message);
    return 'free';
  }
}

/**
 * Get the subscription tier for a user (by user_id)
 * @param {number} userId - Telegram user ID
 * @returns {Promise<string>} 'free', 'standard', or 'premium'
 */
async function getUserTier(userId) {
  const cached = getCachedTier('user', userId);
  if (cached) return cached;

  try {
    const { data, error } = await supabase
      .from('subscriptions')
      .select('tier, expires_at')
      .eq('entity_type', 'user')
      .eq('entity_id', userId)
      .single();

    if (error || !data) {
      setCachedTier('user', userId, 'free');
      return 'free';
    }

    if (data.expires_at && new Date(data.expires_at) < new Date()) {
      setCachedTier('user', userId, 'free');
      return 'free';
    }

    setCachedTier('user', userId, data.tier);
    return data.tier;
  } catch (err) {
    console.error('[SUB] Error fetching user tier:', err.message);
    return 'free';
  }
}

/**
 * Get the effective tier — the HIGHER of group tier and user tier.
 * A premium user in a free group still gets premium personal features.
 * A free user in a premium group gets premium group features.
 *
 * @param {number} chatId - Telegram chat ID
 * @param {number} userId - Telegram user ID
 * @returns {Promise<string>} 'free', 'standard', or 'premium'
 */
// DEPRECATED: Use getGroupTier or getUserTier directly.
// This picks the higher of group vs user which is wrong for
// features that are strictly group-level or user-portable.
// Kept for backward compat only.
async function getEffectiveTier(chatId, userId) {
  const tierRank = { free: 0, standard: 1, premium: 2 };

  const [groupTier, userTier] = await Promise.all([
    getGroupTier(chatId),
    getUserTier(userId),
  ]);

  return tierRank[userTier] >= tierRank[groupTier] ? userTier : groupTier;
}

// ─── Feature Gating ─────────────────────────────────────────────────────────────
// NOTE: Not all gates are actively checked yet.
// art_cat2/3/4 → superseded by THEME_TIER_MAP (Task 3)
// text_toggle → wired by Task 8
const FEATURE_GATES = {
  video_generation:    { free: true,  standard: true,  premium: true },
  art_cat2:            { free: false, standard: true,  premium: true },
  art_cat3:            { free: false, standard: true,  premium: true },
  art_cat4:            { free: false, standard: false, premium: true },
  text_toggle:         { free: true,  standard: true,  premium: true },
  rotating_pool:       { free: false, standard: true,  premium: true },
  tier_4_config:       { free: false, standard: true,  premium: true },
  watermark_free:      { free: false, standard: true,  premium: true },
  raid_xp:             { free: false, standard: true,  premium: true },
  raid_targets:        { free: false, standard: true,  premium: true },
  raid_leaderboard:    { free: false, standard: true,  premium: true },
  raid_theme_picker:   { free: false, standard: true,  premium: true },
  raid_multi_tweet:    { free: false, standard: true,  premium: true },
  nft_collection:      { free: false, standard: true,  premium: true },
  nft_events:          { free: false, standard: true,  premium: true },
  nft_rarity:          { free: false, standard: false, premium: true },
  nft_metadata:        { free: false, standard: false, premium: true },
  nft_premium_styles:  { free: false, standard: false, premium: true },
};

/**
 * Check if a feature is available at a given tier
 * @param {string} tier - 'free', 'standard', or 'premium'
 * @param {string} feature - Feature key from FEATURE_GATES
 * @returns {boolean}
 */
function canUseFeature(tier, feature) {
  return FEATURE_GATES[feature]?.[tier] || false;
}

// ─── Daily Limits ───────────────────────────────────────────────────────────────

const DAILY_LIMITS = {
  group: {
    free:     { artGens: 3,  videoStillRegens: 5,  videoRegens: 1 },
    standard: { artGens: 5,  videoStillRegens: 10, videoRegens: 5 },
    premium:  { artGens: 10, videoStillRegens: 20, videoRegens: 10 },
  },
  user: {
    free:     { artGens: 0,  videoStillRegens: 0,  videoRegens: 0 },
    standard: { artGens: 15, videoStillRegens: 5,  videoRegens: 3 },
    premium:  { artGens: 30, videoStillRegens: 10, videoRegens: 5 },
  },
};

// ─── Buybot Pool Limits (per tier) ─────────────────────────────────────────────

const POOL_LIMITS = {
  group: {
    free:     { imagePerTier: 4,   videoPerTier: 1,  videoTiersAllowed: 1 },
    standard: { imagePerTier: 20,  videoPerTier: 5,  videoTiersAllowed: 4 },
    premium:  { imagePerTier: 100, videoPerTier: 15, videoTiersAllowed: 4 },
  },
};

// ─── Raid Limits ──────────────────────────────────────────────────────────────

const RAID_LIMITS = {
  free:     { raids_per_day: 2,  cooldown_min: 30, themes: 1, tweets_per_raid: 1, art_per_tier: 1, video_per_tier: 0, regens_per_tier: 3,  xp: false, targets: false, leaderboard: false },
  standard: { raids_per_day: 5,  cooldown_min: 0,  themes: 3, tweets_per_raid: 2, art_per_tier: 4, video_per_tier: 1, regens_per_tier: 5,  xp: true,  targets: true,  leaderboard: true  },
  premium:  { raids_per_day: -1, cooldown_min: 0,  themes: -1, tweets_per_raid: 5, art_per_tier: 10, video_per_tier: 3, regens_per_tier: 10, xp: true, targets: true,  leaderboard: true  },
};

function getRaidLimits(groupTier) {
  return RAID_LIMITS[groupTier] || RAID_LIMITS.free;
}

// ─── Art/Vote Card Pool Limits (total, not per tier) ───────────────────────────

const ART_POOL_LIMITS = {
  free: 10,
  standard: 30,
  premium: 100,
};

function getPoolLimit(groupTier, mode) {
  const limits = POOL_LIMITS.group[groupTier] || POOL_LIMITS.group.free;
  return mode === 'video' ? limits.videoPerTier : limits.imagePerTier;
}

function getArtPoolLimit(tier) {
  return ART_POOL_LIMITS[tier] || ART_POOL_LIMITS.free;
}

function getVideoTiersAllowed(groupTier) {
  const limits = POOL_LIMITS.group[groupTier] || POOL_LIMITS.group.free;
  return limits.videoTiersAllowed;
}

// ─── Combined Art Limit (group allocation + user bonus) ─────────────────────────

async function getCombinedArtLimit(chatId, userId) {
  const groupTier = await getGroupTier(chatId);
  const userTier = await getUserTier(userId);
  const groupLimit = DAILY_LIMITS.group[groupTier]?.artGens || 3;
  const userBonus = userTier === 'free' ? 0 : (DAILY_LIMITS.user[userTier]?.artGens || 0);
  return groupLimit + userBonus;
}

/**
 * Get daily limits for a tier + entity type
 * @param {string} tier - 'free', 'standard', or 'premium'
 * @param {string} entityType - 'group' or 'user'
 * @returns {Object} { artGens, videoStillRegens, videoRegens, poolSize }
 */
function getDailyLimits(tier, entityType) {
  return DAILY_LIMITS[entityType]?.[tier] || DAILY_LIMITS[entityType]?.free;
}

// ─── Usage Tracking ─────────────────────────────────────────────────────────────

/**
 * Get today's usage for an entity
 * @param {string} entityType - 'group' or 'user'
 * @param {number} entityId - chat_id or user_id
 * @returns {Promise<Object>} { artGens, videoStillRegens, videoRegens }
 */
async function getDailyUsage(entityType, entityId) {
  try {
    const today = new Date().toISOString().split('T')[0];
    const { data, error } = await supabase
      .from('daily_usage')
      .select('art_gens, video_still_regens, video_regens')
      .eq('entity_type', entityType)
      .eq('entity_id', entityId)
      .eq('usage_date', today)
      .single();

    if (error || !data) {
      return { artGens: 0, videoStillRegens: 0, videoRegens: 0 };
    }

    return {
      artGens: data.art_gens || 0,
      videoStillRegens: data.video_still_regens || 0,
      videoRegens: data.video_regens || 0,
    };
  } catch (err) {
    console.error('[SUB] Error fetching daily usage:', err.message);
    return { artGens: 0, videoStillRegens: 0, videoRegens: 0 };
  }
}

/**
 * Increment a usage counter for today
 * @param {string} entityType - 'group' or 'user'
 * @param {number} entityId - chat_id or user_id
 * @param {string} field - 'art_gens', 'video_still_regens', or 'video_regens'
 * @returns {Promise<boolean>} true if increment succeeded
 */
async function incrementUsage(entityType, entityId, field) {
  try {
    const today = new Date().toISOString().split('T')[0];

    // Upsert: create row if it doesn't exist, increment if it does
    const { data: existing } = await supabase
      .from('daily_usage')
      .select('id, ' + field)
      .eq('entity_type', entityType)
      .eq('entity_id', entityId)
      .eq('usage_date', today)
      .single();

    if (existing) {
      const { error } = await supabase
        .from('daily_usage')
        .update({
          [field]: (existing[field] || 0) + 1,
          updated_at: new Date().toISOString(),
        })
        .eq('id', existing.id);
      return !error;
    } else {
      const { error } = await supabase
        .from('daily_usage')
        .insert({
          entity_type: entityType,
          entity_id: entityId,
          usage_date: today,
          [field]: 1,
        });
      return !error;
    }
  } catch (err) {
    console.error('[SUB] Error incrementing usage:', err.message);
    return false;
  }
}

/**
 * Check if an entity can perform an action based on their tier limits
 * @param {string} entityType - 'group' or 'user'
 * @param {number} entityId - chat_id or user_id
 * @param {string} tier - 'free', 'standard', or 'premium'
 * @param {string} action - 'artGens', 'videoStillRegens', or 'videoRegens'
 * @returns {Promise<{allowed: boolean, current: number, limit: number, remaining: number}>}
 */
async function checkLimit(entityType, entityId, tier, action) {
  const limits = getDailyLimits(tier, entityType);
  const limit = limits[action] || 0;

  if (limit === 0) {
    return { allowed: false, current: 0, limit: 0, remaining: 0 };
  }

  const usage = await getDailyUsage(entityType, entityId);
  const current = usage[action] || 0;

  return {
    allowed: current < limit,
    current,
    limit,
    remaining: Math.max(0, limit - current),
  };
}

// ─── Video Scene Gating ─────────────────────────────────────────────────────────

const SCENE_GATES = {
  button_slam:   'free',
  power_up:      'standard',
  meteor_strike: 'standard',
  gold_rush:     'standard',
  rally_cry:     'standard',
  titan_rise:    'premium',
  money_reign:   'premium',
  rocket_launch: 'premium',
};

/**
 * Get available video scenes for a tier
 * @param {string} tier - 'free', 'standard', or 'premium'
 * @returns {string[]} Array of scene IDs
 */
function getAvailableScenes(tier) {
  const tierRank = { free: 0, standard: 1, premium: 2 };
  const userRank = tierRank[tier] || 0;

  return Object.entries(SCENE_GATES)
    .filter(([_, gate]) => tierRank[gate] <= userRank)
    .map(([sceneId]) => sceneId);
}

/**
 * Check if a specific scene is available at a tier
 * @param {string} tier
 * @param {string} sceneId
 * @returns {boolean}
 */
function canUseScene(tier, sceneId) {
  const tierRank = { free: 0, standard: 1, premium: 2 };
  const gate = SCENE_GATES[sceneId];
  if (!gate) return false;
  return tierRank[tier] >= tierRank[gate];
}

// ─── Art Category Gating ────────────────────────────────────────────────────────

const ART_CATEGORY_GATES = {
  vote_raid:   'free',
  community:   'standard',
  milestones:  'premium',
  collab:      'premium',
};

/**
 * Get available art categories for a tier
 * @param {string} tier
 * @returns {string[]} Array of category IDs
 */
function getAvailableArtCategories(tier) {
  const tierRank = { free: 0, standard: 1, premium: 2 };
  const userRank = tierRank[tier] || 0;

  return Object.entries(ART_CATEGORY_GATES)
    .filter(([_, gate]) => tierRank[gate] <= userRank)
    .map(([catId]) => catId);
}

// ─── Per-Theme Gating ──────────────────────────────────────────────────────────

const THEME_TIER_MAP = {
  // FREE (6 themes)
  diamond_hands: 'free',
  to_the_moon: 'free',
  lfg: 'free',
  community_strong: 'free',
  katapult_verified: 'free',
  hodl: 'free',
  // STANDARD (15 themes)
  whale_alert: 'standard',
  bull_run: 'standard',
  bear_trap: 'standard',
  buy_the_dip: 'standard',
  ath: 'standard',
  gigachad: 'standard',
  ape_in: 'standard',
  dev_based: 'standard',
  when_lambo: 'standard',
  smash_the_raid: 'standard',
  gm: 'standard',
  gn: 'standard',
  welcome_telegram: 'standard',
  lets_get_active: 'standard',
  vote_now: 'standard',
  // PREMIUM (7 themes)
  airdrop: 'premium',
  hundred_votes: 'premium',
  top_10: 'premium',
  top_3: 'premium',
  holder_milestone: 'premium',
  partnership: 'premium',
  exchange_listing: 'premium',
};

function canUseTheme(tier, themeSlug) {
  const tierRank = { free: 0, standard: 1, premium: 2 };
  const required = THEME_TIER_MAP[themeSlug] || 'free';
  return tierRank[tier] >= tierRank[required];
}

// ─── Pricing ────────────────────────────────────────────────────────────────────

const PRICING = {
  group: {
    free:     { sol: 0,    label: 'Free' },
    standard: { sol: 0.5,  label: 'Standard — 0.5 SOL/month' },
    premium:  { sol: 1.0,  label: 'Premium — 1.0 SOL/month' },
  },
  user: {
    free:     { sol: 0,    label: 'Free' },
    standard: { sol: 0.15, label: 'Standard — 0.15 SOL/month' },
    premium:  { sol: 0.3,  label: 'Premium — 0.3 SOL/month' },
  },
};

const REVENUE_WALLET = process.env.RECEIVING_WALLET; // validated at startup in index.js

// ─── Exports ────────────────────────────────────────────────────────────────────

module.exports = {
  // Tier lookups
  getGroupTier,
  getUserTier,
  getEffectiveTier,

  // Feature gating
  canUseFeature,
  FEATURE_GATES,

  // Limits
  getDailyLimits,
  DAILY_LIMITS,
  getCombinedArtLimit,

  // Pool limits
  POOL_LIMITS,
  getPoolLimit,
  getArtPoolLimit,
  ART_POOL_LIMITS,
  getVideoTiersAllowed,

  // Usage tracking
  getDailyUsage,
  incrementUsage,
  checkLimit,

  // Scene gating
  getAvailableScenes,
  canUseScene,
  SCENE_GATES,

  // Art category gating
  getAvailableArtCategories,
  ART_CATEGORY_GATES,

  // Per-theme gating
  canUseTheme,
  THEME_TIER_MAP,

  // Pricing
  PRICING,
  REVENUE_WALLET,

  // Raid limits
  RAID_LIMITS,
  getRaidLimits,

  // Cache management
  clearCache,
};
