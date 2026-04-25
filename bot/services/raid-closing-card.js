// bot/services/raid-closing-card.js
// Closing card — rendered at raid expire with final stats, top raiders, XP + badges.

const { EMOJI, ce } = require('../lib/custom-emoji');
const { getRaidStage, STAGE_LABELS } = require('../config/raid-themes');
const { formatViews } = require('./raid-card');

function escapeHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Build the closing card caption.
 * @param {Object} raid - raid DB row with stats_final populated
 * @param {Array} topRaiders - top 3 raid_participants rows sorted by XP
 * @param {Object} opts
 * @param {number} opts.totalRaiders
 * @param {number} opts.verifiedCount
 * @param {Object} opts.engagement - final { likes, reposts, replies, views }
 * @param {Object} opts.thresholds - target { likes, reposts, replies, views }
 * @param {number} opts.durationSeconds
 * @returns {string}
 */
function buildClosingCardCaption(raid, topRaiders, opts) {
  const {
    totalRaiders = 0, verifiedCount = 0,
    engagement = {}, thresholds = {},
    durationSeconds = 3600,
    groupTier = 'free',
  } = opts;
  const showXp = groupTier !== 'free';

  const stage = getRaidStage(totalRaiders);
  const ticker = raid.ticker ? escapeHtml(raid.ticker) : '';

  const aBolt = ce(EMOJI.bolt, '⚡');
  const aFire = ce(EMOJI.fire, '🔥');
  const aRocket = ce(EMOJI.rocket, '🚀');

  const peakEmoji = stage.stage >= 5 ? aRocket
    : stage.stage >= 3 ? aFire : aBolt;
  const tierBolts = peakEmoji.repeat(Math.min(stage.stage, 5));

  // Duration
  const mins = Math.floor(durationSeconds / 60);
  const secs = durationSeconds % 60;
  const durationStr = mins >= 60
    ? `${Math.floor(mins / 60)}h ${mins % 60}m`
    : `${mins}m ${secs > 0 ? secs + 's' : ''}`.trim();

  const closingBolts = ce(EMOJI.bolt, '⚡').repeat(10);

  let text = `${closingBolts}\n`;
  text += `${ce(EMOJI.diamond, '💎')} <b>RAID COMPLETE</b>${ticker ? ` — $${ticker}` : ''}\n`;
  text += `${closingBolts}\n\n`;

  text += `Peak tier: ${tierBolts} <b>T${stage.stage} — ${STAGE_LABELS[stage.stage]}</b>\n`;
  text += `Raiders: <b>${totalRaiders}</b>`;
  if (verifiedCount > 0) text += ` (${ce(EMOJI.check, '✅')} ${verifiedCount} verified)`;
  text += `\nDuration: <b>${durationStr}</b>\n`;

  // Final engagement
  const likes = engagement.likes || 0;
  const reposts = engagement.reposts || 0;
  const replies = engagement.replies || 0;
  const views = engagement.views || 0;

  if (likes || reposts || replies || views) {
    text += `\n${ce(EMOJI.chartUp, '📈')} <b>ENGAGEMENT</b>\n`;
    if (likes)   text += `  ${ce(EMOJI.fire, '🔥')} ${likes} likes`;
    if (thresholds.likes) text += ` / ${thresholds.likes} ${likes >= thresholds.likes ? ce(EMOJI.check, '✅') : ''}`;
    if (likes) text += '\n';
    if (reposts) text += `  ${ce(EMOJI.rocket, '🚀')} ${reposts} reposts`;
    if (thresholds.reposts) text += ` / ${thresholds.reposts} ${reposts >= thresholds.reposts ? ce(EMOJI.check, '✅') : ''}`;
    if (reposts) text += '\n';
    if (replies) text += `  ${ce(EMOJI.bolt, '⚡')} ${replies} replies`;
    if (thresholds.replies) text += ` / ${thresholds.replies} ${replies >= thresholds.replies ? ce(EMOJI.check, '✅') : ''}`;
    if (replies) text += '\n';
    if (views) text += `  ${ce(EMOJI.green, '🟢')} ${formatViews(views)} views\n`;
  }

  // Top raiders
  if (topRaiders?.length) {
    text += `\n${ce(EMOJI.fire, '🔥')} <b>TOP RAIDERS</b>\n`;
    const medals = ['🥇', '🥈', '🥉'];
    for (let i = 0; i < topRaiders.length; i++) {
      const r = topRaiders[i];
      const name = r.username ? `@${escapeHtml(r.username)}` : `User ${r.user_id}`;
      const xpTag = showXp && r.xp_earned ? ` +${r.xp_earned} XP` : '';
      text += `${medals[i] || `${i + 1}.`} ${name}${xpTag}\n`;
    }
    if (totalRaiders > topRaiders.length) {
      text += `<i>+ ${totalRaiders - topRaiders.length} more</i>\n`;
    }
    if (!showXp) {
      text += `\n💎 /upgrade to Standard for XP tracking + leaderboards\n`;
    }
  }

  return text;
}

/**
 * Build inline keyboard for closing card
 * @param {string} raidId
 * @param {string} tweetUrl
 * @returns {Object}
 */
function buildClosingCardButtons(raidId, tweetUrl) {
  const rows = [];
  const topRow = [];
  topRow.push({ text: '📊 Full Leaderboard', callback_data: `raid_lb_full:${raidId}` });
  topRow.push({ text: '🔄 Start Another', callback_data: 'raid_start_new' });
  rows.push(topRow);

  if (tweetUrl) {
    rows.push([{ text: '🔗 View Post', url: tweetUrl }]);
  }

  return { inline_keyboard: rows };
}

module.exports = {
  buildClosingCardCaption,
  buildClosingCardButtons,
};
