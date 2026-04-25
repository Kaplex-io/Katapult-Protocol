// bot/config/tier-limits.js
// Central source of truth for free/standard/premium feature limits
// Used by art wizard, pool management, gating, events, and upload commands

const TIER_LIMITS = {
  free: {
    label: 'Free',
    price_sol: 0,

    // Art pool
    art_slots_per_tier: 1,
    upload_images_per_tier: 1,
    upload_video_mode: 'highest',

    // AI art wizard
    initial_gens_per_tier: 1,
    regens_per_tier: 2,
    regens_rolling_window: null,
    regens_rolling_limit: null,

    // Community art events
    event_submissions_per_user: 3,
    event_raffle_enabled: false,

    // Token gating
    gating_tiers: 0,
    gating_reverify: false,

    // General
    art_credit_on_cards: true,
    health_scoring: true,
    alert_tiers: 4,
    configurable_thresholds: true,

    // Raid system
    raids_per_day: 2,
    raid_cooldown_min: 30,
    raid_themes: 1,
    raid_tweets_per_session: 1,
    raid_art_per_tier: 1,
    raid_video_per_tier: 0,
    raid_regens_per_tier: 3,
    raid_xp: false,
    raid_targets: false,
    raid_leaderboard: false,

    // Spotlight
    spotlight_enabled: false,
    spotlight_max_tier: 0,
    spotlight_poll_minutes: null,
    spotlight_video: false,
  },

  standard: {
    label: 'Standard',
    price_sol: 0.5,

    // Art pool
    art_slots_per_tier: 4,
    upload_images_per_tier: 4,
    upload_video_mode: 'any',

    // AI art wizard
    initial_gens_per_tier: null,
    regens_per_tier: 5,
    regens_rolling_window: 3,
    regens_rolling_limit: 25,

    // Community art events
    event_submissions_per_user: 5,
    event_raffle_enabled: false,

    // Token gating
    gating_tiers: 1,
    gating_reverify: true,

    // General
    art_credit_on_cards: true,
    health_scoring: true,
    alert_tiers: 4,
    configurable_thresholds: true,

    // Raid system
    raids_per_day: 5,
    raid_cooldown_min: 0,
    raid_themes: 3,
    raid_tweets_per_session: 2,
    raid_art_per_tier: 4,
    raid_video_per_tier: 1,
    raid_regens_per_tier: 5,
    raid_xp: true,
    raid_targets: true,
    raid_leaderboard: true,

    // Spotlight
    spotlight_enabled: true,
    spotlight_max_tier: 2,
    spotlight_poll_minutes: 60,
    spotlight_video: false,
  },

  premium: {
    label: 'Premium',
    price_sol: 1.0,

    // Art pool
    art_slots_per_tier: 8,
    upload_images_per_tier: 8,
    upload_video_mode: 'all',

    // AI art wizard
    initial_gens_per_tier: null,
    regens_per_tier: 12,
    regens_rolling_window: 3,
    regens_rolling_limit: 50,

    // Community art events
    event_submissions_per_user: 10,
    event_raffle_enabled: true,

    // Token gating
    gating_tiers: 4,
    gating_reverify: true,

    // General
    art_credit_on_cards: true,
    health_scoring: true,
    alert_tiers: 4,
    configurable_thresholds: true,

    // Raid system
    raids_per_day: -1,
    raid_cooldown_min: 0,
    raid_themes: -1,
    raid_tweets_per_session: 5,
    raid_art_per_tier: 10,
    raid_video_per_tier: 3,
    raid_regens_per_tier: 10,
    raid_xp: true,
    raid_targets: true,
    raid_leaderboard: true,

    // Spotlight
    spotlight_enabled: true,
    spotlight_max_tier: 3,
    spotlight_poll_minutes: 30,
    spotlight_video: true,
  },
};

function getLimitsForConfig(config) {
  if (!config) return TIER_LIMITS.free;
  if (config.premium_tier === 'premium') return TIER_LIMITS.premium;
  if (config.premium_tier === 'standard' || config.is_premium) return TIER_LIMITS.standard;
  return TIER_LIMITS.free;
}

function checkFeature(config, feature) {
  const limits = getLimitsForConfig(config);
  return limits[feature];
}

function getUpgradeMessage(feature, requiredTier) {
  const tier = TIER_LIMITS[requiredTier];
  return (
    `⭐ <b>${feature}</b> requires ${tier.label} (${tier.price_sol} SOL one-time).\n\n` +
    `Use /katapult and tap "Plans & Pricing" to upgrade.`
  );
}

module.exports = {
  TIER_LIMITS,
  getLimitsForConfig,
  checkFeature,
  getUpgradeMessage,
};
