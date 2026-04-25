/**
 * video-tier-intensity.js
 * Tier Intensity Scaling for Video Buy Alerts
 * 
 * Instead of writing unique T1/T2 scene prompts for every scene,
 * this module provides intensity modifiers that scale any scene prompt
 * from subtle (T1) to reality-breaking (T4).
 * 
 * THREE LAYERS:
 *   1. Tone prefix — sets overall energy/mood instruction for Gemini
 *   2. Intensity bias — tells combo engine which environment/energy/text intensities to prefer
 *   3. Text pool — tier-appropriate alert text (already in video-engine-v2.js)
 *   4. Camera restriction — lower tiers get smoother/calmer camera defaults
 * 
 * USAGE:
 *   const { getTierIntensity } = require('./video-tier-intensity');
 *   const intensity = getTierIntensity(tier);
 *   // intensity.tonePrefix → prepend to scene prompt
 *   // intensity.intensityOrder → pass to pickCombo
 *   // intensity.cameraDefault → override for free users
 *   // intensity.promptModifiers → additional Gemini instructions
 */

// ─── Tone Prefixes ──────────────────────────────────────────────────────────────
// Prepended to the scene prompt to set the overall energy level.
// The scene prompt (e.g. "mascot riding a rocket") stays the same,
// but the tone prefix tells Gemini HOW to render it.

const TIER_TONE_PREFIX = {
  1: [
    'Subtle and understated composition.',
    'Clean, minimal energy with restrained visual effects.',
    'The scene feels calm but confident — a quiet flex, not an explosion.',
    'Colors are muted and sophisticated. Lighting is soft and cinematic.',
    'The subject is present and powerful but not in action — standing ready, observing, arriving.',
    'This is a whisper of power, not a shout.',
  ].join(' '),

  2: [
    'Moderate energy with building momentum.',
    'The scene has motion and purpose but has not peaked yet.',
    'Power is accumulating, gathering, coiling — the moment before the release.',
    'Colors are richer than T1 but not fully saturated. Lighting has contrast.',
    'The subject is engaged, leaning in, preparing. Muscles tensed, eyes locked.',
    'Environmental effects are present but controlled — wind, sparks, glow.',
    'Something big is coming. This is the buildup.',
  ].join(' '),

  3: [
    'Epic and dramatic composition at maximum visual impact.',
    'This is the moment of peak action — explosive energy, dramatic scale.',
    'Colors are fully saturated and vibrant. Lighting is dramatic with strong contrast.',
    'The subject is in full action — striking, launching, charging, unleashing.',
    'Environmental effects are intense — debris, energy waves, particle storms.',
    'The viewer should feel the impact. This is a cinematic action shot.',
  ].join(' '),

  4: [
    'Reality-breaking cosmic scale. MAXIMUM EPIC.',
    'This transcends normal — divine power, universe-altering force.',
    'Nothing is subtle. Everything is turned to 11.',
    'Colors are hyper-saturated with supernatural glow. Lighting is godlike — rays, auras, nuclear.',
    'The subject is at the absolute peak of their power — transcendent, colossal, unstoppable.',
    'Environmental effects are catastrophic — reality cracking, shockwaves, cosmic phenomena.',
    'The viewer should feel like the universe just changed. This is the biggest moment imaginable.',
  ].join(' '),
};

// ─── Intensity Order (for combo picker) ─────────────────────────────────────────
// Controls which environment/energy/text style intensity levels are preferred.
// The combo picker sorts options by this order, biasing toward the front.

const TIER_INTENSITY_ORDER = {
  1: ['low', 'medium', 'high', 'extreme'],       // calm environments first
  2: ['medium', 'high', 'low', 'extreme'],        // moderate first
  3: ['high', 'extreme', 'medium', 'low'],         // epic first (current T3 behavior)
  4: ['extreme', 'high', 'medium', 'low'],         // maximum first (current T4 behavior)
};

// ─── Combo Picker Bias ──────────────────────────────────────────────────────────
// How aggressively the combo picker biases toward the preferred intensity.
// Higher = more likely to pick the top-ranked intensity option.

const TIER_PICKER_BIAS = {
  1: 0.3,   // gentle bias — still allows variety
  2: 0.4,   // moderate bias
  3: 0.6,   // strong bias toward epic (current behavior)
  4: 0.7,   // very strong bias toward extreme
};

// ─── Camera Defaults Per Tier ───────────────────────────────────────────────────
// When camera is auto-assigned (free users), lower tiers get smoother/calmer moves.

const TIER_CAMERA_DEFAULTS = {
  1: 'slow_orbit',       // calm, observational
  2: 'slow_orbit',       // still smooth, building
  3: 'epic_pullback',    // dramatic reveal
  4: 'epic_pullback',    // maximum impact reveal
};

// ─── Scene Prompt Modifiers ─────────────────────────────────────────────────────
// Additional instructions appended to the scene prompt per tier.
// These adjust the subject's pose and the "moment" being captured.

const TIER_SUBJECT_MODIFIERS = {
  1: [
    'The character is in a calm, confident stance — standing tall, arms at sides or crossed.',
    'No active destruction or impact happening yet.',
    'The scene is the quiet moment of arrival or observation.',
    'Environmental destruction is minimal — the power is implied, not expressed.',
  ].join(' '),

  2: [
    'The character is preparing for action — leaning forward, gripping, tensing.',
    'Energy is visibly building around them but has not released.',
    'Small environmental reactions: cracks forming, objects beginning to lift, light gathering.',
    'The scene captures the last moment before the big move.',
  ].join(' '),

  3: [
    'The character is in full dynamic action — mid-strike, mid-launch, mid-impact.',
    'Energy is releasing with visible force and environmental reaction.',
    'The scene captures the peak moment of the action.',
  ].join(' '),

  4: [
    'The character is at god-tier power — transcendent, colossal, beyond mortal scale.',
    'Energy release is catastrophic and reality-altering.',
    'The scene captures a moment that changes everything — this is the event horizon.',
    'Scale is cosmic. Impact is planetary. Power is absolute.',
  ].join(' '),
};

// ─── Video Animation Modifiers ──────────────────────────────────────────────────
// Additional instructions for the Grok animation prompt per tier.
// Controls how much motion and chaos the animation should have.

const TIER_ANIMATION_MODIFIERS = {
  1: [
    'Animation should be slow, smooth, and subtle.',
    'Minimal environmental movement — gentle particle drift, soft lighting shifts.',
    'Camera moves at a leisurely pace. The mood is contemplative power.',
    'No explosions, no impacts, no sudden movements.',
  ].join(' '),

  2: [
    'Animation has moderate pacing with building tension.',
    'Environmental elements show increasing activity — particles accelerating, light intensifying.',
    'Camera moves with purpose, slightly faster than T1.',
    'Energy is gathering but the big moment is still approaching.',
  ].join(' '),

  3: [
    'Animation is dynamic and impactful.',
    'The main action happens — the slam, the launch, the impact.',
    'Environmental reaction is dramatic — shockwaves, debris, light bursts.',
    'Camera moves are confident and cinematic.',
  ].join(' '),

  4: [
    'Animation is MAXIMUM intensity.',
    'The action is apocalyptic — reality breaks, shockwaves expand, everything reacts.',
    'Environmental destruction is total and awe-inspiring.',
    'Camera movement is dramatic and epic — the scale is overwhelming.',
    'This should feel like the most epic 6 seconds ever animated.',
  ].join(' '),
};

// ─── Allowed Text Styles Per Tier ───────────────────────────────────────────────
// Lower tiers should use cleaner, more restrained text styles.
// Higher tiers get the flashier options.

const TIER_TEXT_STYLE_FILTERS = {
  1: [
    // Clean, minimal, elegant
    'cinematic_title_card',
    'gold_foil_stamp',
    'trophy_engraving',
    'razor_etched',
    'carbon_fiber_inlay',
    'embossed_metal_plate',
    'minted_coin_face',
  ],
  2: [
    // Above plus some medium-intensity options
    'cinematic_title_card',
    'gold_foil_stamp',
    'trophy_engraving',
    'razor_etched',
    'carbon_fiber_inlay',
    'embossed_metal_plate',
    'minted_coin_face',
    'chrome_metallic_3d',
    'laser_cut_steel',
    'blockchain_etched',
    'chain_link',
    'liquid_gold_pour',
    'welded_steel',
  ],
  3: null, // no filter — all text styles available
  4: null, // no filter — all text styles available
};

// ─── Allowed Energy/Particles Per Tier ──────────────────────────────────────────

const TIER_ENERGY_FILTERS = {
  1: [
    // Calm, subtle particles only
    'golden_ember_rain',
    'diamond_dust',
    'gold_leaf_flutter',
    'stardust_trail',
    'molten_gold_drops',
    'dollar_sign_particles',
    'data_stream_ribbons',
    'volumetric_god_rays',
    'binary_rain',
    'circuit_board_glow',
  ],
  2: [
    // Above plus medium-intensity
    'golden_ember_rain',
    'diamond_dust',
    'gold_leaf_flutter',
    'stardust_trail',
    'molten_gold_drops',
    'dollar_sign_particles',
    'data_stream_ribbons',
    'volumetric_god_rays',
    'binary_rain',
    'circuit_board_glow',
    'matrix_code_rain',
    'coin_particle_storm',
    'fire_embers_rising',
    'energy_rings',
    'magnetic_field_lines',
    'blockchain_blocks',
    'firework_burst_freeze',
    'volcanic_ash_snow',
  ],
  3: null, // no filter — all energies available
  4: null, // no filter — all energies available
};

// ─── Main Export Function ────────────────────────────────────────────────────────

/**
 * Get all intensity configuration for a given tier
 * 
 * @param {number} tier - 1, 2, 3, or 4
 * @returns {Object} Complete intensity config for this tier
 */
function getTierIntensity(tier) {
  // Clamp tier to 1-4
  const t = Math.max(1, Math.min(4, tier || 3));

  return {
    tier: t,

    // Prepend to scene prompt
    tonePrefix: TIER_TONE_PREFIX[t],

    // Append to scene prompt
    subjectModifier: TIER_SUBJECT_MODIFIERS[t],

    // For combo picker
    intensityOrder: TIER_INTENSITY_ORDER[t],
    pickerBias: TIER_PICKER_BIAS[t],

    // Camera default for free users
    cameraDefault: TIER_CAMERA_DEFAULTS[t],

    // Animation modifier for Grok prompt
    animationModifier: TIER_ANIMATION_MODIFIERS[t],

    // Whitelist filters (null = no filter, all allowed)
    textStyleFilter: TIER_TEXT_STYLE_FILTERS[t],
    energyFilter: TIER_ENERGY_FILTERS[t],
  };
}

/**
 * Apply tier intensity to a scene prompt
 * Wraps the base scene prompt with tier-appropriate tone and modifiers
 * 
 * @param {string} scenePrompt - The base scene prompt (from SCENES[].still_prompt)
 * @param {number} tier - 1-4
 * @returns {string} - Modified prompt with tier intensity applied
 */
function applyTierIntensity(scenePrompt, tier) {
  const intensity = getTierIntensity(tier);

  return [
    `INTENSITY LEVEL: ${['SUBTLE', 'BUILDING', 'EPIC', 'MAXIMUM'][intensity.tier - 1]}`,
    '',
    intensity.tonePrefix,
    '',
    scenePrompt,
    '',
    intensity.subjectModifier,
  ].join('\n');
}

/**
 * Apply tier intensity to a Grok animation prompt
 * 
 * @param {string} videoPrompt - The base animation prompt
 * @param {number} tier - 1-4
 * @returns {string} - Modified animation prompt
 */
function applyAnimationIntensity(videoPrompt, tier) {
  const intensity = getTierIntensity(tier);

  return [
    videoPrompt,
    '',
    `Animation intensity: ${intensity.animationModifier}`,
  ].join('\n');
}

// ─── Exports ────────────────────────────────────────────────────────────────────

module.exports = {
  // Main getter
  getTierIntensity,

  // Prompt wrappers
  applyTierIntensity,
  applyAnimationIntensity,

  // Individual configs (for direct access)
  TIER_TONE_PREFIX,
  TIER_INTENSITY_ORDER,
  TIER_PICKER_BIAS,
  TIER_CAMERA_DEFAULTS,
  TIER_SUBJECT_MODIFIERS,
  TIER_ANIMATION_MODIFIERS,
  TIER_TEXT_STYLE_FILTERS,
  TIER_ENERGY_FILTERS,
};