/**
 * nft-logo-scanner.js
 * Scans an NFT base image via Claude Haiku 4.5 to determine which
 * trait slots are available based on the character's anatomy,
 * existing accessories, and composition.
 *
 * Capability vocabulary matches the nft_atoms.requires field.
 */

let _anthropic = null;

function getAnthropic() {
  if (!_anthropic) {
    const Anthropic = require('@anthropic-ai/sdk');
    _anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  }
  return _anthropic;
}

const ALL_TRAIT_SLOTS = [
  'headwear', 'eyewear', 'mouth_object', 'neckwear', 'torso_overlay',
  'held_object', 'skin_effect', 'background_scene', 'background_minimal',
  'atmospheric_effect', 'border_frame', 'texture_overlay',
];

const ALL_CAPABILITIES = [
  'has_head', 'has_face', 'has_visible_hands', 'has_visible_torso',
  'has_neck_area', 'has_shoulders', 'has_arms',
  'is_full_character', 'is_abstract_symbol',
];

const SAFE_DEFAULT = {
  has_head: true,
  has_face: true,
  has_visible_hands: false,
  has_visible_torso: true,
  has_neck_area: true,
  has_shoulders: true,
  has_arms: false,
  is_full_character: false,
  is_abstract_symbol: false,
  species_type: 'other',
  existing_accessories: [],
  occupied_categories: [],
  occupied_body_parts: [],
  available_trait_slots: ALL_TRAIT_SLOTS,
};

/**
 * Scan an NFT base image to determine trait slot capabilities.
 * @param {string} imageBase64 - Base64-encoded image
 * @returns {Promise<Object>} Capability flags + available trait slots
 */
async function scanLogoCapabilities(imageBase64) {
  if (!imageBase64) return { ...SAFE_DEFAULT };

  const mimeType = imageBase64.startsWith('/9j/') ? 'image/jpeg' : 'image/png';

  try {
    const result = await getAnthropic().messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 800,
      messages: [{
        role: 'user',
        content: [
          {
            type: 'image',
            source: { type: 'base64', media_type: mimeType, data: imageBase64 },
          },
          {
            type: 'text',
            text: `Analyze this character image and return a JSON object. Be aggressive about identifying what the character ALREADY has so we don't duplicate or layer awkwardly.

Return JSON with these fields:
- has_head: boolean
- has_face: boolean (has visible eyes+mouth area)
- has_visible_hands: boolean
- has_visible_torso: boolean
- has_neck_area: boolean
- has_shoulders: boolean
- has_arms: boolean
- is_full_character: boolean (full body vs head-only portrait)
- is_abstract_symbol: boolean (logo/symbol vs character)
- species_type: string (human, animal-specify, creature, abstract)
- existing_accessories: array of strings — list EVERY accessory/garment already visible (e.g. "sunglasses", "gold chain necklace", "gray t-shirt", "coffee mug in right hand", "baseball cap"). Be exhaustive.
- occupied_categories: array of category names from [${ALL_TRAIT_SLOTS.join(', ')}] that the character ALREADY has filled (e.g. if wearing sunglasses include "eyewear"; if holding a cup include "held_object"; if wearing a chain include "neckwear"; if wearing a shirt include "torso_overlay"). These categories should be EXCLUDED from variation.
- occupied_body_parts: array of body part labels already in use, from [face_upper, face_lower, head_top, head_sides, forehead, mouth_interior, neck, shoulders, torso, arms, left_hand, right_hand, both_hands, raised_hand]. Use viewer perspective (left = left side of image).
- available_trait_slots: array of category names from [${ALL_TRAIT_SLOTS.join(', ')}] where adding something makes visual sense AND the slot is not already occupied. Exclude any category present in occupied_categories.

Return ONLY the JSON object, no commentary, no markdown fences.`,
          },
        ],
      }],
    });

    let text = result.content?.[0]?.text?.trim();
    if (!text) return { ...SAFE_DEFAULT };

    // Strip markdown fences if present
    text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

    const parsed = JSON.parse(text);

    // Validate and coerce fields
    for (const cap of ALL_CAPABILITIES) {
      if (typeof parsed[cap] !== 'boolean') parsed[cap] = SAFE_DEFAULT[cap];
    }
    if (!Array.isArray(parsed.available_trait_slots)) parsed.available_trait_slots = ALL_TRAIT_SLOTS;
    if (!Array.isArray(parsed.existing_accessories)) parsed.existing_accessories = [];
    if (!Array.isArray(parsed.occupied_categories)) parsed.occupied_categories = [];
    if (!Array.isArray(parsed.occupied_body_parts)) parsed.occupied_body_parts = [];

    // Filter available_trait_slots to only valid values
    parsed.available_trait_slots = parsed.available_trait_slots.filter(s => ALL_TRAIT_SLOTS.includes(s));
    parsed.occupied_categories = parsed.occupied_categories.filter(s => ALL_TRAIT_SLOTS.includes(s));

    // Hard guarantee: any occupied_category cannot appear in available_trait_slots
    parsed.available_trait_slots = parsed.available_trait_slots.filter(
      s => !parsed.occupied_categories.includes(s)
    );

    // Derive has_teeth from has_face + not abstract
    parsed.has_teeth = parsed.has_face && !parsed.is_abstract_symbol;

    console.log(`[NFT-SCAN] Capabilities: slots=${parsed.available_trait_slots.length}, species=${parsed.species_type}, existing=${parsed.existing_accessories.join(',') || 'none'}, occupied_cats=${parsed.occupied_categories.join(',') || 'none'}, occupied_body=${parsed.occupied_body_parts.join(',') || 'none'}`);
    return parsed;
  } catch (err) {
    console.warn('[NFT-SCAN] Logo capability scan failed, using defaults:', err.message);
    return { ...SAFE_DEFAULT };
  }
}

module.exports = { scanLogoCapabilities, ALL_TRAIT_SLOTS, ALL_CAPABILITIES };
