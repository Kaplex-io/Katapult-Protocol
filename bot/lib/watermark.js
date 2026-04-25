// bot/lib/watermark.js
// Watermark module — applies Katapult logo watermark for free tier users

const { getUserTier, getGroupTier, canUseFeature } = require('./subscription');
const { watermarkRawArt } = require('../services/art-engine');

/**
 * Apply watermark if user is on free tier (no watermark_free feature).
 * Checks both user tier and group tier — either being paid skips watermark.
 */
async function applyWatermarkIfNeeded(imageBuffer, chatId, userId) {
  try {
    // Check user's personal tier
    const userTier = await getUserTier(userId);
    if (canUseFeature(userTier, 'watermark_free')) return imageBuffer;

    // Check group tier (if in a group)
    if (chatId && chatId < 0) {
      const groupTier = await getGroupTier(chatId);
      if (canUseFeature(groupTier, 'watermark_free')) return imageBuffer;
    }

    // Free tier — apply watermark
    return await watermarkRawArt(imageBuffer);
  } catch (e) {
    console.warn('[WATERMARK] Failed, returning raw:', e.message);
    return imageBuffer;
  }
}

module.exports = { applyWatermarkIfNeeded };
