// bot/services/raid-cta-fire.js
// Fires a CTA card (Card A or Card B) after the raid card posts.
// Random 50/50 pick. Always still image, never video.

const { supabase } = require('../lib/supabase');
const { assembleRaidPrompt } = require('../lib/raid-assembler');
const { EMOJI, ce } = require('../lib/custom-emoji');

// CTA caption templates — variety per card type
const CTA_CAPTIONS = {
  get_active: [
    `${ce('5902172654055460877', '⚡')} RAID INCOMING`,
    `${ce('5902172654055460877', '⚡')} GET ACTIVE`,
    `${ce('5902172654055460877', '⚡')} TIME TO MOVE`,
    `${ce('5902172654055460877', '⚡')} LOCK IN`,
    `${ce('5902172654055460877', '⚡')} WAKE UP`,
    `${ce('5902172654055460877', '⚡')} ALL HANDS`,
  ],
  smash_the_raid: [
    `${ce('5911457793528828014', '🚀')} SMASH THE RAID`,
    `💥 HIT THE BUTTON`,
    `${ce('5899988023235317942', '🔥')} LIGHT IT UP`,
    `💥 FULL SEND`,
    `${ce('5911457793528828014', '🚀')} SEND IT`,
    `💥 GO TIME`,
  ],
};

function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

/**
 * Fire a CTA card after the raid card.
 * @param {Object} bot - Telegram bot instance
 * @param {string} groupChatId
 * @param {string} raidId
 * @param {number} raidMessageId - raid card message ID (for reply_to)
 * @param {Object} tokenContext - { ticker, mascotDescription, mascotType }
 * @returns {Promise<string|null>} The CTA card name that fired, or null
 */
async function fireRaidCta(bot, groupChatId, raidId, raidMessageId, tokenContext) {
  // 50/50 roll: get_active vs smash_the_raid
  const availableCards = [];
  const { getCtaSlots } = require('../config/raid-themes');
  if (getCtaSlots('get_active').length > 0) availableCards.push('get_active');
  if (getCtaSlots('smash_the_raid').length > 0) availableCards.push('smash_the_raid');

  if (availableCards.length === 0) {
    console.log('[RAID-CTA] No CTA cards loaded, skipping');
    return null;
  }

  const chosenCard = pick(availableCards);

  // Assemble prompt
  const promptResult = assembleRaidPrompt({
    cta_card: chosenCard,
    tier: null,
    theme: null,
    ticker: tokenContext.ticker,
    mascotDescription: tokenContext.mascotDescription,
    mascotType: tokenContext.mascotType,
  });

  if (!promptResult) {
    console.warn('[RAID-CTA] Failed to assemble CTA prompt');
    return null;
  }

  // Generate image via Gemini pipeline
  try {
    const { generateArt } = require('../commands/buybot-art');
    // generateArt returns raw base64 string, not an object
    const base64 = await generateArt(promptResult.prompt, tokenContext.logoBase64 || null);

    if (!base64) {
      console.warn('[RAID-CTA] Art generation returned no image');
      return chosenCard;
    }

    // Pick a caption
    const captions = CTA_CAPTIONS[chosenCard] || CTA_CAPTIONS.get_active;
    const caption = pick(captions);

    // Post as reply to raid card
    const buf = Buffer.from(base64, 'base64');
    await bot.sendPhoto(groupChatId, buf, {
      caption,
      parse_mode: 'HTML',
      reply_to_message_id: raidMessageId,
    });

    // Store which CTA fired
    await supabase
      .from('raid_events')
      .update({ cta_card_fired: chosenCard })
      .eq('id', raidId);

    console.log(`[RAID-CTA] Fired ${chosenCard} in group ${groupChatId}`);
    return chosenCard;
  } catch (e) {
    console.warn('[RAID-CTA] CTA fire failed:', e.message);
    return null;
  }
}

module.exports = { fireRaidCta };
