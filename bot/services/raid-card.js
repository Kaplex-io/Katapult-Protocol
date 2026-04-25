// bot/services/raid-card.js
// Raid card rendering — builds caption + inline keyboard for the live raid card.
// Mirrors the card layout from RAID-BOT-PACKAGE-v1.txt Section 1.

const { EMOJI, ce } = require('../lib/custom-emoji');
const { getRaidStage, STAGE_LABELS } = require('../config/raid-themes');

function escapeHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Extract tweet ID from an X/Twitter URL
 * @param {string} url
 * @returns {string|null}
 */
function extractTweetId(url) {
  if (!url) return null;
  // Match x.com/user/status/1234... or twitter.com/user/status/1234...
  const match = url.match(/(?:twitter\.com|x\.com)\/\w+\/status\/(\d+)/);
  return match ? match[1] : null;
}

/**
 * Build a progress bar string
 * @param {number} current
 * @param {number} target
 * @param {number} width
 * @returns {string}
 */
function buildBar(current, target, width = 8) {
  if (!target) return '░'.repeat(width);
  const ratio = Math.min(current / target, 1);
  const filled = Math.round(ratio * width);
  return '▓'.repeat(filled) + '░'.repeat(Math.max(width - filled, 0));
}

/**
 * Build the raid card caption text (HTML parse mode)
 * @param {Object} raid - raid DB row or in-memory state
 * @param {Object} opts
 * @param {number} opts.raiderCount
 * @param {Object} opts.thresholds - { likes, reposts, replies, views, raiders per tier }
 * @param {Object} opts.engagement - { likes, reposts, replies, views } current counts
 * @param {number} opts.minutesRemaining
 * @returns {string}
 */
function buildRaidCardCaption(raid, opts) {
  const { raiderCount = 0, thresholds = {}, engagement = {}, minutesRemaining = 60, recentJoiners = [] } = opts;
  const stage = getRaidStage(raiderCount);
  const ticker = raid.ticker ? escapeHtml(raid.ticker) : '';
  const tweetUrl = raid.target_x_post_url || '';

  // Tier visual — escalating bolt rows
  const tierBolts = ce(EMOJI.bolt, '⚡').repeat(Math.min(stage.stage * 2, 10));
  const tierLabel = STAGE_LABELS[stage.stage] || 'ASSEMBLING';
  const tierIcon = stage.stage >= 5 ? ce(EMOJI.diamond, '💎') : ce(EMOJI.fire, '🔥');

  // Header
  let text = `${tierBolts}\n`;
  text += `${tierIcon} <b>RAID INCOMING</b>${ticker ? ` — $${ticker}` : ''}\n`;
  text += `${tierBolts}\n\n`;

  // Target
  if (tweetUrl) {
    text += `${ce(EMOJI.chartUp, '📈')} <b>TARGET:</b> <a href="${escapeHtml(tweetUrl)}">View Post</a>\n\n`;
  }

  // Tier + raiders
  const nextThreshold = stage.nextAt || raiderCount;
  text += `${ce(EMOJI.fire, '🔥')} <b>TIER ${stage.stage}/5</b> — ${tierLabel}\n`;
  text += `<code>${buildBar(raiderCount, nextThreshold, 12)}</code> ${raiderCount}/${nextThreshold} raiders\n\n`;

  // Engagement — progress bars scaled by tier
  const likes = engagement.likes || 0;
  const reposts = engagement.reposts || 0;
  const replies = engagement.replies || 0;

  // Base targets scale with tier: T1=1x, T2=2x, T3=3x, T4=4x, T5=5x
  const tierMultiplier = stage.stage || 1;
  const tLikes = (thresholds.likes || 0) * tierMultiplier;
  const tReposts = (thresholds.reposts || 0) * tierMultiplier;
  const tReplies = (thresholds.replies || 0) * tierMultiplier;
  const hasTargets = tLikes || tReposts || tReplies;

  if (hasTargets) {
    const likeHit = tLikes && likes >= tLikes ? ' ✅' : '';
    const repostHit = tReposts && reposts >= tReposts ? ' ✅' : '';
    const replyHit = tReplies && replies >= tReplies ? ' ✅' : '';
    text += `❤️ <code>${buildBar(likes, tLikes, 8)}</code> ${likes}/${tLikes}${likeHit}\n`;
    text += `🔄 <code>${buildBar(reposts, tReposts, 8)}</code> ${reposts}/${tReposts}${repostHit}\n`;
    text += `💬 <code>${buildBar(replies, tReplies, 8)}</code> ${replies}/${tReplies}${replyHit}\n`;
  }

  // Recent joiners — social proof
  if (recentJoiners.length > 0) {
    const names = recentJoiners.map(n => `@${escapeHtml(n)}`).join(', ');
    text += `\n${ce(EMOJI.person, '👤')} ${names}\n`;
  }

  // Timer — urgency colors
  if (minutesRemaining <= 5) {
    text += `\n${ce(EMOJI.red, '🔴')} <b>${minutesRemaining}m</b> — FINAL PUSH!`;
  } else if (minutesRemaining <= 10) {
    text += `\n${ce(EMOJI.red, '🔴')} <b>${minutesRemaining}m</b> remaining`;
  } else {
    text += `\n${ce(EMOJI.green, '🟢')} <b>${minutesRemaining}m</b> remaining`;
  }

  return text;
}

function formatViews(n) {
  if (!n) return '0';
  if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
  return String(n);
}

/**
 * Build the inline keyboard for a raid card
 * @param {string} tweetUrl - Target tweet URL
 * @param {string} raidId - Raid ID for callback data
 * @param {boolean} isAdmin - Show edit button?
 * @returns {Object} Telegram inline_keyboard
 */
function buildRaidCardButtons(tweetUrl, raidId, isAdmin = false, engagement = {}) {
  const tweetId = extractTweetId(tweetUrl);
  const rows = [];

  const likes = engagement.likes || 0;
  const reposts = engagement.reposts || 0;
  const replies = engagement.replies || 0;

  // JOIN THE RAID — registers the user as a raider
  rows.push([
    { text: '⚔️ JOIN THE RAID ⚔️', callback_data: `raid_join:${raidId}` },
  ]);

  // Action buttons — URL intents with live counts from polling
  if (tweetId) {
    rows.push([
      { text: `❤️ Like (${likes})`, url: `https://x.com/intent/like?tweet_id=${tweetId}` },
      { text: `🔄 Repost (${reposts})`, url: `https://x.com/intent/retweet?tweet_id=${tweetId}` },
      { text: `💬 Comment (${replies})`, url: `https://x.com/intent/tweet?in_reply_to=${tweetId}` },
    ]);
  } else if (tweetUrl) {
    rows.push([
      { text: '🔗 Open Post', url: tweetUrl },
    ]);
  }

  // Admin-only edit
  if (isAdmin) {
    rows.push([{ text: '⚙️ Edit', callback_data: `raid_edit:${raidId}` }]);
  }

  return { inline_keyboard: rows };
}

module.exports = {
  buildRaidCardCaption,
  buildRaidCardButtons,
  extractTweetId,
  buildBar,
  formatViews,
};
