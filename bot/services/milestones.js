// bot/services/milestones.js
// Market Cap Milestone Cards
// Monitors token price changes and auto-posts celebratory AI art cards
// when tokens hit growth milestones (25%, 50%, 100%, 200%, 500%, 1000%)
//
// Runs on health cron cycle (every 6 hours) — checks market cap vs baseline
// Posts to token's group chat + @KatapultTrending channel

const { supabase } = require('../lib/supabase');
const { compositeCard, cacheTokenLogo } = require('./art-engine');
const { generateWithQA, buildVariation } = require('./batch-generator');
const { getTemplate } = require('../config/templates');
const { ce, EMOJI } = require('../lib/custom-emoji');

function escapeHtml(text) {
  return String(text).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

const CHANNEL_ID = process.env.TRENDING_CHANNEL_ID || '@KatapultTrending';
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID || process.env.OWNER_USER_ID || '0';

// Milestone thresholds — percentage growth from baseline market cap
const MILESTONES = [
  { pct: 25,   label: '25% PUMP',    emoji: '📈', templatePool: ['pump_it', 'lfg', 'lets_go'] },
  { pct: 50,   label: '50% PUMP',    emoji: '🔥', templatePool: ['pump_it', 'bull_run', 'ape_in'] },
  { pct: 100,  label: '2X PUMP',     emoji: '🚀', templatePool: ['to_the_moon', 'lfg', 'bull_run'] },
  { pct: 200,  label: '3X PUMP',     emoji: '💎', templatePool: ['diamond_hands', 'to_the_moon', 'ath'] },
  { pct: 500,  label: '5X PUMP',     emoji: '🌙', templatePool: ['to_the_moon', 'ath', 'generational'] },
  { pct: 1000, label: '10X PUMP',    emoji: '👑', templatePool: ['ath', 'generational', 'victory_lap'] },
];

/**
 * Check all active listings for milestone achievements
 * Called from health cron or manually via /admin_milestones
 */
async function checkMilestones(bot) {
  console.log('[MILESTONES] Checking for milestone achievements...');

  try {
    // Get all active listings with health data
    const { data: listings } = await supabase
      .from('token_listings')
      .select('id, token_name, token_ticker, logo_cached_base64, logo_type, group_chat_id, token_health(katapult_score, market_cap, liquidity_usd)')
      .in('status', ['active'])
      .not('token_health', 'is', null);

    if (!listings || listings.length === 0) return { checked: 0, milestones: 0 };

    let milestonesHit = 0;

    for (const listing of listings) {
      const health = listing.token_health?.[0];
      if (!health || !health.market_cap) continue;

      const currentMcap = health.market_cap;

      // Get baseline market cap (stored on first health scan)
      const { data: baseline } = await supabase
        .from('milestone_baselines')
        .select('baseline_mcap, last_milestone_pct')
        .eq('listing_id', listing.id)
        .single();

      if (!baseline) {
        // First time seeing this token — set baseline
        await supabase.from('milestone_baselines').insert({
          listing_id: listing.id,
          baseline_mcap: currentMcap,
          last_milestone_pct: 0,
        });
        continue;
      }

      const growthPct = ((currentMcap - baseline.baseline_mcap) / baseline.baseline_mcap) * 100;
      const lastHit = baseline.last_milestone_pct || 0;

      // Find the highest milestone we've crossed that we haven't posted yet
      let newMilestone = null;
      for (let i = MILESTONES.length - 1; i >= 0; i--) {
        if (growthPct >= MILESTONES[i].pct && MILESTONES[i].pct > lastHit) {
          newMilestone = MILESTONES[i];
          break;
        }
      }

      if (!newMilestone) continue;

      // We hit a new milestone!
      console.log(`[MILESTONES] $${listing.token_ticker} hit ${newMilestone.label} (${growthPct.toFixed(0)}% growth)`);

      // Update last milestone
      await supabase
        .from('milestone_baselines')
        .update({ last_milestone_pct: newMilestone.pct, last_milestone_at: new Date().toISOString() })
        .eq('listing_id', listing.id);

      // Post milestone card
      try {
        await postMilestoneCard(bot, listing, newMilestone, currentMcap, growthPct);
        milestonesHit++;
      } catch (e) {
        console.error(`[MILESTONES] Card post failed for $${listing.token_ticker}:`, e.message);
      }
    }

    console.log(`[MILESTONES] Checked ${listings.length} tokens, ${milestonesHit} milestones hit`);
    return { checked: listings.length, milestones: milestonesHit };
  } catch (e) {
    console.error('[MILESTONES] Check failed:', e.message);
    return { checked: 0, milestones: 0 };
  }
}

/**
 * Generate and post a milestone celebration card
 */
async function postMilestoneCard(bot, listing, milestone, currentMcap, growthPct) {
  // Pick random template from milestone pool
  const templateKey = milestone.templatePool[Math.floor(Math.random() * milestone.templatePool.length)];
  const template = getTemplate(templateKey);
  if (!template) return;

  // Ensure logo is cached
  let logoBase64 = listing.logo_cached_base64;
  if (!logoBase64 && listing.logo_url) {
    logoBase64 = await cacheTokenLogo(listing.id, listing.logo_url);
  }

  if (!logoBase64) return; // Can't generate without logo

  // Generate art
  template.logoType = listing.logo_type || 'auto';
  const variation = buildVariation();
  const genResult = await generateWithQA(template, variation, logoBase64);
  if (!genResult || !genResult.imageBase64) return;

  const artBuffer = Buffer.from(genResult.imageBase64, 'base64');
  const score = listing.token_health?.[0]?.katapult_score || null;

  const cardData = {
    ticker: listing.token_ticker,
    tokenName: listing.token_name,
    votes: 0,
    rank: null,
    score,
    badge: score >= 80 ? 'gold' : score >= 60 ? 'verified' : null,
    logoBase64,
  };

  // Premium = true (no watermark on milestone cards)
  const imageBuffer = await compositeCard(template, cardData, artBuffer, null);

  // Peak-tier milestones (5X / 10X) get animated lightning bolts — reserved for
  // the rare, headline-worthy moments so bolts keep meaning in the rest of the UI.
  const isPeak = milestone.pct >= 500;
  const aBolt = ce(EMOJI.bolt, '⚡');
  const boltPre = isPeak ? `${aBolt} ` : '';
  const boltPost = isPeak ? ` ${aBolt}` : '';
  const tickerSafe = escapeHtml(listing.token_ticker);
  const labelSafe = escapeHtml(milestone.label);
  const caption =
    `${boltPre}${milestone.emoji} <b>$${tickerSafe} — ${labelSafe}!</b>${boltPost}\n\n` +
    `Market cap growth: +${growthPct.toFixed(0)}%\n` +
    `Score: ${score || '—'}\n\n` +
    `🗳 Vote: @KatapultLaunchBot`;

  // Post to token's group if available
  if (listing.group_chat_id) {
    try {
      await bot.sendPhoto(listing.group_chat_id, imageBuffer, {
        caption,
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [
              { text: '🗳 Vote', callback_data: `vote_${listing.id}` },
              { text: '🎨 More Art', callback_data: `artmenu_${listing.token_ticker}` },
            ],
          ],
        },
      });
    } catch (e) {
      console.warn(`[MILESTONES] Group post failed for ${listing.group_chat_id}:`, e.message);
    }
  }

  // Post to trending channel
  try {
    await bot.sendPhoto(CHANNEL_ID, imageBuffer, {
      caption,
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [
            { text: '🗳 Vote Now', url: 'https://t.me/KatapultLaunchBot?start=vote' },
            { text: '📝 Submit Token', url: 'https://t.me/KatapultLaunchBot?start=submit' },
          ],
        ],
      },
    });
  } catch (e) {
    console.warn('[MILESTONES] Channel post failed:', e.message);
  }
}

module.exports = { checkMilestones, MILESTONES };