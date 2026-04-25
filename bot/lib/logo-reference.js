// bot/lib/logo-reference.js
// Builds the LOGO REFERENCE prompt instruction based on mascot confidence.
// Used by raid wizard, batch-generator, welcome-pack, and video stills.
//
// High confidence (7+): text description drives the character, reference is supplementary
// Medium confidence (4-6): balanced — use reference but keep scene flexibility
// Low confidence (1-3): reference image is king, minimal text description

const { isMascotType } = require('./mascot-utils');

/**
 * Build the logo reference instruction for a Gemini prompt.
 *
 * @param {Object} opts
 * @param {string} opts.mascotType - 'character', 'animal', 'abstract', etc.
 * @param {string} opts.mascotDescription - Text description from DNA scan
 * @param {number} opts.confidence - Reproducibility score 1-10 from DNA scan
 * @param {boolean} [opts.hasLogo=true] - Whether a logo reference image is attached
 * @returns {string} Prompt instruction to prepend
 */
function buildLogoReference({ mascotType, mascotDescription, confidence, hasLogo = true }) {
  if (!hasLogo) return '';

  const conf = confidence || 5;
  const isMascot = isMascotType(mascotType);

  if (!isMascot) {
    // Non-mascot (text logo, abstract symbol) — always use as emblem
    return 'LOGO REFERENCE: The attached image is this token\'s logo — display it as a visible emblem, flag, hologram, or badge somewhere in the scene. Do NOT try to animate or bring the logo to life as a character.';
  }

  // Mascot token — vary instruction based on confidence
  if (conf >= 7) {
    // High confidence — text description is reliable, use it
    return `LOGO REFERENCE: The attached image is this token's mascot. ${mascotDescription}. Integrate the mascot into the scene as the hero character. Use the reference image for visual guidance but follow the scene description for pose, action, and context.`;
  }

  if (conf >= 4) {
    // Medium confidence — balance text and reference
    return `LOGO REFERENCE: The attached image is this token's mascot. The character's appearance must closely match the reference image — use it as the primary guide for the character's design, proportions, colors, and style. Place this character into the scene described below as the hero/protagonist. Do NOT deviate from the character's visual design.`;
  }

  // Low confidence (1-3) — reference image is everything, but scene still matters
  return `LOGO REFERENCE: The attached image is this token's mascot. CRITICAL: This character has a unique visual design that cannot be described in text. You MUST reproduce the character's exact appearance from the reference image — same shape, same proportions, same colors, same art style. Do NOT interpret or reimagine the character. Copy its visual design precisely and place it into the scene described below. IMPORTANT: The scene description below is the PRIMARY directive — follow it exactly for setting, environment, props, and action. The character just needs to look right while doing what the scene says.`;
}

module.exports = { buildLogoReference };
