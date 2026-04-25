/**
 * nft-baseline-sanitizer.js
 * Mode 2 — Baseline Sanitizer for NFT v3.
 *
 * Strategy: REDRAW the character cleanly without listed accessories,
 * rather than surgical edit. Gemini handles "regenerate without X"
 * more reliably than "remove X".
 *
 * Risk: redraw may drift slightly from original. Caller is expected
 * to offer a "redo strip" button.
 */

const { generateImage } = require('../lib/gemini-service');

const SANITIZER_TIMEOUT = 50000;

// Friendly category labels for the sanitize prompt.
const CATEGORY_LABELS = {
  headwear: 'all headwear (hats, helmets, caps, headbands, crowns, hoods)',
  eyewear: 'all eyewear (glasses, sunglasses, goggles, masks over eyes)',
  mouth_object: 'all mouth objects (cigarettes, pipes, food, drinks, items in mouth)',
  neckwear: 'all neckwear (necklaces, chains, scarves, ties, collars)',
  torso_overlay: 'all torso clothing (shirts, jackets, vests, hoodies, armor)',
  held_object: 'all held objects (anything in the hands)',
  skin_effect: 'all skin effects (tattoos, scars, glow, texture overlays)',
  background_scene: 'the background scene (replace with clean white background)',
  background_minimal: 'the background pattern (replace with clean white background)',
  atmospheric_effect: 'all atmospheric effects (smoke, sparks, particles, weather)',
  border_frame: 'any border or frame around the image',
  texture_overlay: 'any texture overlay or paper grain',
};

function buildSanitizePrompt(categoriesToStrip) {
  const stripList = categoriesToStrip
    .map(c => CATEGORY_LABELS[c] || c)
    .filter(Boolean);

  if (stripList.length === 0) {
    throw new Error('No categories selected for stripping');
  }

  return [
    `Generate a clean baseline version of the character in the reference image.`,
    ``,
    `KEEP IDENTICAL TO REFERENCE:`,
    `• Character species, face shape, eyes, mouth, body proportions`,
    `• Color palette and signature markings`,
    `• Exact pose: body angle, head tilt, arm position, tail position, expression`,
    `• Framing: same crop and composition as reference`,
    `• Rendering style: same line work, same color fills, same overall art style`,
    ``,
    `REMOVE FROM THE OUTPUT:`,
    ...stripList.map(s => `• ${s}`),
    ``,
    `The output should look like the same character drawn by the same artist on the same day, just without the listed items. Clean white background. No text, watermarks, logos. Square 1:1 aspect ratio.`,
  ].join('\n');
}

async function sanitizeBaseline(baseImageBase64, categoriesToStrip, meta = null) {
  const prompt = buildSanitizePrompt(categoriesToStrip);

  const cleanedBase64 = await generateImage(prompt, {
    referenceImages: [{ base64: baseImageBase64 }],
    timeout: SANITIZER_TIMEOUT,
    meta: meta || undefined,
  });

  return cleanedBase64;
}

module.exports = {
  sanitizeBaseline,
  buildSanitizePrompt,
  CATEGORY_LABELS,
};
