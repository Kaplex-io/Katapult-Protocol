// bot/services/spotlight-alert.js
// Handles incoming spotlight alerts from n8n: downloads PFP,
// generates dual-reference art via Gemini, posts to Telegram group.

const { supabase } = require('../lib/supabase');
const { safeFetch } = require('../lib/safeFetch');
const { generateImage } = require('../lib/gemini-service');
const { getTier, getRandomPrompt, getMilestonePrompt, getNewMilestone, formatCount } = require('../lib/spotlight-tiers');

const MAX_BATCH = 5; // max art alerts per poll cycle per token

// ─── PFP Download ───────────────────────────────────────────────────────────

async function downloadPfpBase64(pfpUrl) {
  if (!pfpUrl) return null;
  try {
    // Twitter PFP: replace _normal with _400x400 for higher resolution
    const hiResUrl = pfpUrl.replace(/_normal\.(jpg|jpeg|png|webp)/i, '_400x400.$1');
    const response = await safeFetch(hiResUrl);
    if (!response.ok) return null;
    const buf = await response.arrayBuffer();
    return Buffer.from(buf).toString('base64');
  } catch (err) {
    console.warn('[SPOTLIGHT] PFP download failed:', err.message);
    return null;
  }
}

// ─── Art Generation ─────────────────────────────────────────────────────────

async function generateSpotlightArt(tier, mascotDescription, mascotBase64, pfpBase64, meta = null) {
  const promptTemplate = getRandomPrompt(tier);
  if (!promptTemplate) return null;

  const prompt = promptTemplate.replace(/\{mascot\}/g, mascotDescription || 'a stylized cyberpunk mascot character');

  const referenceImages = [];
  if (pfpBase64) {
    referenceImages.push({ base64: pfpBase64, mimeType: 'image/jpeg' });
  }
  if (mascotBase64) {
    referenceImages.push({ base64: mascotBase64, mimeType: 'image/png' });
  }

  console.log(`[SPOTLIGHT] Generating T${tier} art with ${referenceImages.length} reference image(s)`);
  return generateImage(prompt, { referenceImages, retries: 2, meta });
}

async function generateMilestoneArt(mascotDescription, mascotBase64, milestoneCount, meta = null) {
  const promptTemplate = getMilestonePrompt();
  const prompt = promptTemplate
    .replace(/\{mascot\}/g, mascotDescription || 'a stylized cyberpunk mascot character')
    .replace(/\{count\}/g, formatCount(milestoneCount));

  const referenceImages = mascotBase64 ? [{ base64: mascotBase64, mimeType: 'image/png' }] : [];
  console.log(`[SPOTLIGHT] Generating milestone art for ${formatCount(milestoneCount)} followers`);
  return generateImage(prompt, { referenceImages, retries: 2, meta });
}

// ─── Message Formatting ─────────────────────────────────────────────────────

function escapeHtml(str) {
  if (!str) return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function buildFollowerCaption(username, displayName, followerCount, ticker, tier) {
  const tierInfo = getTier(followerCount);
  const badge = tierInfo ? tierInfo.badge : '👀';
  const countStr = formatCount(followerCount);

  return [
    '🔦 <b>KATAPULT SPOTLIGHT</b>',
    '━━━━━━━━━━━━━━━',
    '',
    `${badge} <b>${escapeHtml(displayName || username)}</b> just followed <b>$${escapeHtml(ticker)}</b>!`,
    `👥 ${countStr} followers`,
    `🔗 x.com/${escapeHtml(username)}`,
  ].join('\n');
}

function buildMilestoneCaption(ticker, milestoneCount) {
  return [
    '🎉 <b>FOLLOWER MILESTONE</b>',
    '━━━━━━━━━━━━━━━',
    '',
    `<b>$${escapeHtml(ticker)}</b> just hit <b>${formatCount(milestoneCount)}</b> followers on X!`,
  ].join('\n');
}

// ─── Main Alert Handler ─────────────────────────────────────────────────────

async function handleSpotlightAlert(bot, payload) {
  const {
    listing_id,
    group_id,
    follower_username,
    follower_display_name,
    follower_count,
    follower_pfp_url,
    follower_x_id,
    tier: tierNum,
  } = payload;

  // Fetch token info
  const { data: listing } = await supabase
    .from('token_listings')
    .select('token_ticker, mascot_description, mascot_type, logo_cached_base64')
    .eq('id', listing_id)
    .single();

  if (!listing) {
    console.error('[SPOTLIGHT] Listing not found:', listing_id);
    return { success: false, error: 'listing_not_found' };
  }

  const ticker = listing.token_ticker;

  // Dedup check
  const { data: existing } = await supabase
    .from('spotlight_events')
    .select('id')
    .eq('listing_id', listing_id)
    .eq('follower_x_id', follower_x_id)
    .maybeSingle();

  if (existing) {
    console.log(`[SPOTLIGHT] Dedup: ${follower_username} already recorded for ${ticker}`);
    return { success: true, dedup: true };
  }

  // Store event
  await supabase.from('spotlight_events').insert({
    listing_id,
    group_id: String(group_id),
    follower_x_id,
    follower_username,
    follower_display_name,
    follower_count,
    follower_pfp_url,
    tier: tierNum,
    notified: false,
  });

  // Text-only alert (tier 0: 100-499 followers)
  if (tierNum === 0) {
    const text = `👀 <b>SPOTLIGHT</b> — @${escapeHtml(follower_username)} (${formatCount(follower_count)} followers) just followed <b>$${escapeHtml(ticker)}</b>`;
    await bot.sendMessage(group_id, text, { parse_mode: 'HTML' });
    await supabase.from('spotlight_events')
      .update({ notified: true })
      .eq('listing_id', listing_id)
      .eq('follower_x_id', follower_x_id);
    console.log(`[SPOTLIGHT] Text alert sent for @${follower_username} → $${ticker}`);
    return { success: true, type: 'text' };
  }

  // Art alert (tiers 1-3)
  try {
    const pfpBase64 = await downloadPfpBase64(follower_pfp_url);
    const artBase64 = await generateSpotlightArt(
      tierNum,
      listing.mascot_description,
      listing.logo_cached_base64,
      pfpBase64,
      {
        call_site: 'spotlight_alert',
        caller_id: String(listing_id),
        caller_type: 'webhook',
        endpoint: '/api/spotlight/alert',
        params: { tier: tierNum, follower_x_id, follower_count },
      },
    );

    if (!artBase64) {
      // Fallback to text if art generation fails
      const caption = buildFollowerCaption(follower_username, follower_display_name, follower_count, ticker, tierNum);
      await bot.sendMessage(group_id, caption, { parse_mode: 'HTML' });
    } else {
      const imageBuffer = Buffer.from(artBase64, 'base64');
      const caption = buildFollowerCaption(follower_username, follower_display_name, follower_count, ticker, tierNum);
      await bot.sendPhoto(group_id, imageBuffer, { caption, parse_mode: 'HTML' });
    }

    // Update event as notified + store file_id if we have art
    await supabase.from('spotlight_events')
      .update({ notified: true })
      .eq('listing_id', listing_id)
      .eq('follower_x_id', follower_x_id);

    console.log(`[SPOTLIGHT] T${tierNum} art alert sent for @${follower_username} → $${ticker}`);
    return { success: true, type: 'art', tier: tierNum };
  } catch (err) {
    console.error(`[SPOTLIGHT] Art generation failed for @${follower_username}:`, err.message);
    // Fallback to text
    const caption = buildFollowerCaption(follower_username, follower_display_name, follower_count, ticker, tierNum);
    await bot.sendMessage(group_id, caption, { parse_mode: 'HTML' });
    await supabase.from('spotlight_events')
      .update({ notified: true })
      .eq('listing_id', listing_id)
      .eq('follower_x_id', follower_x_id);
    return { success: true, type: 'text_fallback', error: err.message };
  }
}

// ─── Milestone Alert ────────────────────────────────────────────────────────

async function handleMilestoneAlert(bot, payload) {
  const { listing_id, group_id, milestone, current_count } = payload;

  const { data: listing } = await supabase
    .from('token_listings')
    .select('token_ticker, mascot_description, logo_cached_base64')
    .eq('id', listing_id)
    .single();

  if (!listing) return { success: false, error: 'listing_not_found' };

  try {
    const artBase64 = await generateMilestoneArt(
      listing.mascot_description,
      listing.logo_cached_base64,
      milestone,
      {
        call_site: 'spotlight_alert',
        caller_id: String(listing_id),
        caller_type: 'webhook',
        endpoint: '/api/spotlight/alert:milestone',
        params: { milestone, current_count },
      },
    );

    const caption = buildMilestoneCaption(listing.token_ticker, milestone);

    if (artBase64) {
      const imageBuffer = Buffer.from(artBase64, 'base64');
      await bot.sendPhoto(group_id, imageBuffer, { caption, parse_mode: 'HTML' });
    } else {
      await bot.sendMessage(group_id, caption, { parse_mode: 'HTML' });
    }

    // Update last_known_followers in spotlight_config
    await supabase.from('spotlight_config')
      .update({ last_known_followers: current_count })
      .eq('listing_id', listing_id);

    console.log(`[SPOTLIGHT] Milestone ${formatCount(milestone)} alert sent for $${listing.token_ticker}`);
    return { success: true, milestone };
  } catch (err) {
    console.error('[SPOTLIGHT] Milestone art failed:', err.message);
    const caption = buildMilestoneCaption(listing.token_ticker, milestone);
    await bot.sendMessage(group_id, caption, { parse_mode: 'HTML' });
    return { success: true, type: 'text_fallback', error: err.message };
  }
}

// ─── Batch Handler (called by webhook endpoint) ─────────────────────────────

async function handleSpotlightBatch(bot, alerts) {
  // Sort by follower count descending, cap at MAX_BATCH
  const sorted = [...alerts].sort((a, b) => b.follower_count - a.follower_count);
  const toProcess = sorted.slice(0, MAX_BATCH);
  const overflow = sorted.length - toProcess.length;

  const results = [];
  for (const alert of toProcess) {
    const result = await handleSpotlightAlert(bot, alert);
    results.push(result);
  }

  // Overflow summary
  if (overflow > 0 && toProcess.length > 0) {
    const { listing_id, group_id } = toProcess[0];
    const { data: listing } = await supabase
      .from('token_listings')
      .select('token_ticker')
      .eq('id', listing_id)
      .single();
    if (listing) {
      await bot.sendMessage(
        group_id,
        `👀 <i>...and ${overflow} more notable follow${overflow > 1 ? 's' : ''} detected for $${escapeHtml(listing.token_ticker)}</i>`,
        { parse_mode: 'HTML' },
      );
    }
  }

  return results;
}

module.exports = {
  handleSpotlightAlert,
  handleMilestoneAlert,
  handleSpotlightBatch,
  downloadPfpBase64,
  generateSpotlightArt,
  MAX_BATCH,
};
