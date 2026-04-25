// bot/lib/upsell.js
// Contextual upgrade prompt messages — shown when users hit limits or locked features

const UPSELL = {
  artLimit: (current, limit) =>
    `⚠️ Daily art limit reached (${current}/${limit}).\n\n` +
    `💎 Upgrade for more:\n` +
    `⭐ Standard — 5/day (0.5 SOL/mo)\n` +
    `👑 Premium — 10/day (1.0 SOL/mo)\n\n` +
    `/upgrade`,

  videoLocked: () =>
    `🎬 Video generation requires a subscription.\n\n` +
    `⭐ Standard — 6 scenes, 10 videos/week (0.15 SOL/mo)\n` +
    `👑 Premium — all 9 scenes + Director mode, 30 videos/week (0.3 SOL/mo)\n\n` +
    `/premium`,

  sceneLocked: (sceneName) =>
    `🔒 ${sceneName} is a Premium scene.\n\n` +
    `👑 Premium unlocks all 9 scenes + Director mode (0.3 SOL/mo)\n\n` +
    `/premium`,

  poolFull: (current, limit) =>
    `📦 Art pool is full (${current}/${limit}).\n\n` +
    `💎 Upgrade for larger pool:\n` +
    `⭐ Standard — 20 per token\n` +
    `👑 Premium — 100 per token\n\n` +
    `/upgrade`,

  categoryLocked: (category, requiredTier) =>
    `🔒 ${category} art requires ${requiredTier} tier.\n\n` +
    `/upgrade`,

  videoLimit: (current, limit) =>
    `⚠️ Weekly video limit reached (${current}/${limit}).\n\n` +
    `💎 Buy a credit pack or upgrade for more weekly credits.\n\n` +
    `/premium`,

  tierLocked: (feature, requiredTier) =>
    `🔒 ${feature} requires ${requiredTier} tier. Use /upgrade to unlock!`,

  moodLocked: () =>
    `🔒 Director mode is a Premium feature.\n\n` +
    `👑 Premium — Director mode + all 9 scenes (0.3 SOL/mo)\n\n` +
    `/premium`,

  cameraLocked: () =>
    `🔒 More camera directions available with Premium. Use /upgrade!`,

  tierConfigLocked: () =>
    `🔒 More tier configs available with Standard+. Use /upgrade!`,

  collabLocked: () =>
    `🔒 Multi-reference collab art requires Premium.\n\n` +
    `👑 Premium — partnership & exchange listing art (1.0 SOL/mo)\n\n` +
    `/upgrade`,
};

module.exports = UPSELL;
