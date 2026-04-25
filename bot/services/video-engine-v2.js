/**
 * video-engine-v2.js
 * Video Prompt Engine for Buybot Alerts
 * 
 * 5 scene types, each with:
 *   - T3 (Whale) and T4 (Mega Whale) prompt variants
 *   - Baked optimal camera direction per scene
 *   - Alternative camera options (Standard/Premium unlock)
 *   - Mascot DNA integration via {mascot} placeholder
 *   - Tier-appropriate text baked into prompts
 *   - Logo sent as image reference to Gemini (existing pipeline)
 * 
 * SCENE PHILOSOPHY:
 *   Every scene is the FROZEN MOMENT BEFORE — action about to happen.
 *   Grok animates the release. The still frame is the tension.
 *   Camera directions are precise motion language Grok handles well.
 *   Text (BIG BUY, WHALE ALERT etc.) is baked into both still + video prompts.
 * 
 * TIER GATING:
 *   Free: Pick scene, camera auto-assigned (best for that scene)
 *   Standard: Pick scene + choose from 2-3 camera options
 *   Premium: All scenes, all cameras, intelligent scan recommendations
 */

const { getRandomVariant, getRandomArchetype, TIER_TEXT, TIER_TEXT_LOWER } = require('../lib/video-scene-variants');
const { isMascotType } = require('../lib/mascot-utils');

function getRandomText(tier) {
  const pool = TIER_TEXT[tier] || TIER_TEXT_LOWER[tier] || TIER_TEXT[3];
  return pool[Math.floor(Math.random() * pool.length)];
}

// ─── Regen Limits (from central subscription module) ────────────────────────────

const { getDailyLimits } = require('../lib/subscription');

function getRegenLimits(subscriptionTier) {
  const limits = getDailyLimits(subscriptionTier || 'free', 'group');
  return {
    artPerTier: limits.artGens,
    videoStills: limits.videoStillRegens,
    videoRegens: limits.videoRegens,
  };
}

// Backward compat — callers may reference REGEN_LIMITS directly
const REGEN_LIMITS = {
  free: getRegenLimits('free'),
  standard: getRegenLimits('standard'),
  premium: getRegenLimits('premium'),
};

// ─── Mood Options (Premium) ─────────────────────────────────────────────────────

const MOOD_OPTIONS = [
  { id: 'cyberpunk', label: '🌆 Cyberpunk', moods: ['tech', 'dark'] },
  { id: 'wealth',    label: '💰 Wealth/Flex', moods: ['wealth', 'light'] },
  { id: 'cosmic',    label: '🌌 Cosmic', moods: ['cosmic'] },
  { id: 'military',  label: '⚔️ Military', moods: ['military', 'dark'] },
  { id: 'fire',      label: '🔥 Dark/Fire', moods: ['fire', 'dark'] },
  { id: 'random',    label: '🎲 Random', moods: null },
];

function getMoodOptions() { return MOOD_OPTIONS; }

function getMoodButtons(tier) {
  return [
    MOOD_OPTIONS.slice(0, 2).map(m => ({ text: m.label, callback_data: `vmood:${m.id}:${tier}` })),
    MOOD_OPTIONS.slice(2, 4).map(m => ({ text: m.label, callback_data: `vmood:${m.id}:${tier}` })),
    MOOD_OPTIONS.slice(4, 6).map(m => ({ text: m.label, callback_data: `vmood:${m.id}:${tier}` })),
  ];
}

// ─── Camera Directions ──────────────────────────────────────────────────────────
//
// Each direction is a precise camera instruction that Grok handles reliably.
// Grok excels at: smooth camera movement, lighting shifts, slow zoom
// Grok struggles with: complex particle VFX, rapid cuts, multiple characters moving independently

const CAMERA_DIRECTIONS = {
  natural: {
    id: 'natural',
    label: '✨ Natural',
    description: 'AI chooses the best animation — subtle, cinematic motion',
    tier_required: 'free',
    prompt: `Bring this image to life with subtle, cinematic motion. The subject should move naturally — breathing, shifting weight, hair or clothing flowing, expression subtly changing. Environmental effects animate organically: particles drift, light flickers, fog swirls, energy pulses. Keep the camera mostly static with only the slightest drift or breathing motion. Preserve the original composition and framing. Do not dramatically change the scene — enhance it with life and movement. Smooth, high quality, 6 seconds, 24fps.`,
  },
  epic_pullback: {
    id: 'epic_pullback',
    label: '🎬 Epic Pullback',
    description: 'Camera starts tight, slowly pulls back revealing full epic scale',
    tier_required: 'free', // available to all
    prompt: `The camera begins in a tight close-up on the central subject, then executes a slow, dramatic dolly zoom out over 6 seconds. As the camera pulls back, the full scale of the environment is gradually revealed — the background expands, depth layers emerge, and the true epic scope becomes apparent. Smooth continuous motion, no cuts. Cinematic 24fps. Lighting intensifies slightly as more of the scene is revealed. The text element stays visible and grows more prominent as the camera retreats.`,
  },
  slow_orbit: {
    id: 'slow_orbit',
    label: '🔄 Slow Orbit',
    description: 'Camera slowly circles around the subject — reveals all angles',
    tier_required: 'free', // available to all
    prompt: `The camera executes a slow 180-degree orbit around the central subject over 6 seconds, moving from the current angle clockwise. The subject stays centered and sharp while the background shifts with parallax depth. Atmospheric elements (fog, particles, light) drift naturally with the rotation. Lighting transitions smoothly as new angles catch different light sources. Steady, hypnotic, cinematic movement. Professional steadicam quality. The text element rotates with the scene maintaining readability.`,
  },
  dramatic_push: {
    id: 'dramatic_push',
    label: '🎯 Dramatic Push-In',
    description: 'Camera slowly pushes toward the subject — intensity builds',
    tier_required: 'standard',
    prompt: `The camera pushes in slowly and deliberately toward the central subject over 6 seconds. Depth of field narrows progressively — background blurs as foreground sharpens. The subject grows larger in frame, intensity building with each moment. Lighting brightens and warms as we approach. Atmospheric elements part around the camera's path. The movement feels inevitable, like being drawn toward power. Subtle rack focus shift at the halfway point. The text element grows closer and more imposing.`,
  },
  sweeping_pan: {
    id: 'sweeping_pan',
    label: '📐 Sweeping Pan',
    description: 'Smooth lateral camera sweep across the full scene',
    tier_required: 'standard',
    prompt: `The camera executes a smooth lateral dolly movement from left to right across the full scene over 6 seconds. Parallax layers create rich depth — foreground elements pass quickly while the background scrolls slowly. The central subject is revealed mid-sweep and the camera slightly slows as it passes them, creating a natural focal moment. Environmental details emerge progressively. Professional tracking shot quality, buttery smooth motion. Atmospheric lighting shifts subtly across the horizontal plane.`,
  },
  rising_crane: {
    id: 'rising_crane',
    label: '🏗️ Rising Crane',
    description: 'Camera lifts upward from ground level — godlike perspective',
    tier_required: 'premium',
    prompt: `The camera begins at ground level looking slightly upward, then executes a vertical crane rise over 6 seconds, lifting smoothly while tilting down to keep the subject in frame. The perspective shifts from intimate ground-level to commanding aerial view. The environment below shrinks, revealing the full scope and scale. Sky and atmosphere become more prominent. The subject transitions from towering over the viewer to being seen from above — a shift from awe to omniscience. Clouds and atmospheric haze add depth to the vertical movement. The text element is visible throughout, maintaining dramatic impact.`,
  },
};

// ─── Scene Definitions ──────────────────────────────────────────────────────────
//
// Each scene has:
//   - still_prompt: What Gemini generates (the frozen moment)
//   - video_prompt: Additional context for Grok (what should happen in the animation)
//   - optimal_camera: Best camera direction for this scene
//   - alt_cameras: Other directions that work (for Standard/Premium)
//   - {mascot}: replaced with DNA scan description
//   - {text}: replaced with tier-appropriate text (MASSIVE BUY etc.)
//   - {ticker}: replaced with $TOKEN

const SCENES = {

  // ═══════════════════════════════════════════════════════════════
  // FREE TIER
  // ═══════════════════════════════════════════════════════════════
  button_slam: {
    id: 'button_slam',
    label: 'Button Slam',
    description: 'Mascot smashes a giant BUY button — impact explosion',
    icon: '💰',
    premium_only: false,
    optimal_camera: 'epic_pullback',
    alt_cameras: ['dramatic_push', 'slow_orbit'],
  },

  // ═══════════════════════════════════════════════════════════════
  // STANDARD TIER
  // ═══════════════════════════════════════════════════════════════
  power_up: {
    id: 'power_up',
    label: 'Power Up',
    description: 'Mascot charging with energy — aura explosion imminent',
    icon: '⚡',
    premium_only: false,
    optimal_camera: 'epic_pullback',
    alt_cameras: ['slow_orbit', 'dramatic_push'],
  },
  meteor_strike: {
    id: 'meteor_strike',
    label: 'Meteor Strike',
    description: 'Mascot rides a flaming meteor — devastating impact',
    icon: '☄️',
    premium_only: false,
    optimal_camera: 'dramatic_push',
    alt_cameras: ['epic_pullback', 'slow_orbit'],
  },
  gold_rush: {
    id: 'gold_rush',
    label: 'Gold Rush',
    description: 'Mascot leading a stampede of golden bulls through a city',
    icon: '🐂',
    premium_only: false,
    optimal_camera: 'sweeping_pan',
    alt_cameras: ['epic_pullback', 'dramatic_push'],
  },
  rally_cry: {
    id: 'rally_cry',
    label: 'Rally Cry',
    description: 'Mascot leads an army of clones — community takeover',
    icon: '⚔️',
    premium_only: false,
    optimal_camera: 'sweeping_pan',
    alt_cameras: ['epic_pullback', 'rising_crane'],
  },

  // ═══════════════════════════════════════════════════════════════
  // PREMIUM TIER
  // ═══════════════════════════════════════════════════════════════
  titan_rise: {
    id: 'titan_rise',
    label: 'Titan Rise',
    description: 'Mascot towers over a city as a colossus — raw power radiating',
    icon: '🏙️',
    premium_only: true,
    optimal_camera: 'slow_orbit',
    alt_cameras: ['rising_crane', 'epic_pullback'],
  },
  money_reign: {
    id: 'money_reign',
    label: 'Money Reign',
    description: 'Wealth flex — throne, vault, yacht, diamond hands energy',
    icon: '💎',
    premium_only: true,
    optimal_camera: 'slow_orbit',
    alt_cameras: ['epic_pullback', 'dramatic_push'],
  },
  rocket_launch: {
    id: 'rocket_launch',
    label: 'Rocket Launch',
    description: 'Mascot rides a rocket — liftoff to the moon',
    icon: '🚀',
    premium_only: true,
    optimal_camera: 'rising_crane',
    alt_cameras: ['epic_pullback', 'sweeping_pan'],
  },
};

// ─── Intelligent Image Scan ─────────────────────────────────────────────────────

/**
 * Scan an approved still frame with structured analysis for video direction
 * Returns JSON with composition data that drives camera recommendations
 * 
 * @param {string} imageBase64 - The approved still frame
 * @returns {Promise<Object>} - Structured scan data
 */
async function scanImageIntelligent(imageBase64) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set');

  const rawBase64 = imageBase64.startsWith('data:')
    ? imageBase64.split(',')[1]
    : imageBase64;

  // Auto-detect MIME
  const mimeType = rawBase64.startsWith('/9j/') ? 'image/jpeg'
    : rawBase64.startsWith('R0lGOD') ? 'image/gif'
    : rawBase64.startsWith('UklGR') ? 'image/webp'
    : 'image/png';

  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 400,
      messages: [{
        role: 'user',
        content: [
          {
            type: 'image',
            source: { type: 'base64', media_type: mimeType, data: rawBase64 },
          },
          {
            type: 'text',
            text: `Analyze this image for video animation. Return ONLY valid JSON, no markdown, no backticks:

{
  "description": "2-3 sentence scene description in present tense",
  "subject_position": "left|center|right",
  "subject_scale": "small|medium|large|fills_frame",
  "depth_layers": 1-5,
  "energy_level": "calm|building|intense|explosive",
  "has_text": true/false,
  "text_content": "any visible text in the image",
  "environment": "city|landscape|space|abstract|indoor|battlefield",
  "best_cameras": ["camera1", "camera2", "camera3"],
  "animation_focus": "what specific element should move or change first"
}

For best_cameras, choose from: epic_pullback, slow_orbit, dramatic_push, sweeping_pan, rising_crane
Rank by what would look best animating THIS specific image.`,
          },
        ],
      }],
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Haiku scan failed (${response.status}): ${errText}`);
  }

  const data = await response.json();
  const text = (data.content[0]?.text || '').trim().replace(/```json|```/g, '');

  try {
    const parsed = JSON.parse(text);
    console.log('[VIDEO-ENGINE] Scan result:', JSON.stringify(parsed).substring(0, 200));
    return parsed;
  } catch (e) {
    // Fallback if Haiku doesn't return clean JSON
    console.warn('[VIDEO-ENGINE] Scan JSON parse failed, using defaults');
    return {
      description: 'A dramatic cinematic scene with a central character',
      subject_position: 'center',
      subject_scale: 'large',
      depth_layers: 3,
      energy_level: 'intense',
      has_text: false,
      text_content: '',
      environment: 'abstract',
      best_cameras: ['epic_pullback', 'slow_orbit', 'dramatic_push'],
      animation_focus: 'central subject energy and movement',
    };
  }
}

// ─── Prompt Assembly ────────────────────────────────────────────────────────────

/**
 * Build the Gemini still frame prompt for a scene
 * 
 * @param {string} sceneId - One of the SCENES keys (button_slam, power_up, meteor_strike, etc.)
 * @param {number} tier - 3 or 4 (or 1-2 for Premium users)
 * @param {Object} tokenData
 * @param {string} tokenData.mascotDescription - From DNA scan
 * @param {string} tokenData.mascotType - 'mascot' or 'abstract'
 * @param {string} tokenData.ticker - Token ticker
 * @returns {string} - Complete Gemini prompt for still frame generation
 */
function buildStillPrompt(sceneId, tier, tokenData, originalTier, { preferSimple = false } = {}) {
  // originalTier: the user's requested tier (for text selection when variant tier is clamped)
  // preferSimple: prefer has_environment:false variants (cleaner for demos)
  const textTier = originalTier || tier;
  const scene = SCENES[sceneId];
  if (!scene) {
    console.warn(`[VIDEO-ENGINE] Unknown scene "${sceneId}", falling back to button_slam`);
    return buildStillPrompt('button_slam', tier, tokenData, textTier, { preferSimple });
  }

  // Get a random variant for this scene + tier from the variant library
  const variant = getRandomVariant(sceneId, tier, { preferSimple });

  if (!variant) {
    // Fallback: try button_slam T3 if scene/tier combo doesn't exist
    console.warn(`[VIDEO-ENGINE] No variant for scene="${sceneId}" tier=${tier}, falling back`);
    const fallback = getRandomVariant('button_slam', 3);
    if (!fallback) throw new Error('No variants available at all');
    return buildStillPromptFromVariant(fallback, tier, tokenData, 'button_slam', textTier);
  }

  return buildStillPromptFromVariant(variant, tier, tokenData, sceneId, textTier);
}

function buildStillPromptFromVariant(variant, tier, tokenData, sceneId, textTier) {
  // textTier allows using a different tier for text selection (e.g. original tier when variant tier was clamped)
  const effectiveTextTier = textTier || tier;
  let prompt = variant.prompt;

  // Replace {mascot} — character tokens get description, logo tokens get archetype
  const isCharacter = isMascotType(tokenData.mascotType);

  if (isCharacter) {
    const mascotRef = `${tokenData.mascotDescription || "the token's mascot character (shown in the attached logo image)"} (the hero character, detailed and prominent). If the attached logo contains multiple characters or mascots, include ALL of them in the scene acting together. Do not focus on only one — every character in the logo should be present and prominent`;
    prompt = prompt.replace(/\{mascot\}/g, mascotRef);
  } else {
    // Logo token — use random archetype from the variant library
    const archetype = getRandomArchetype(tokenData.ticker);
    prompt = prompt.replace(/\{mascot\}/g, archetype);
  }

  // Replace {ticker}
  prompt = prompt.replace(/\{ticker\}/g, `$${tokenData.ticker}`);

  // Handle {text} with probability: T1=30%, T2=50%, T3=80%, T4=100%
  const textChance = { 1: 0.3, 2: 0.5, 3: 0.8, 4: 1.0 };
  const includeText = Math.random() < (textChance[effectiveTextTier] || 0.8);

  if (includeText) {
    const text = getRandomText(effectiveTextTier);
    prompt = prompt.replace(/\{text\}/g, text);
  } else {
    // Strip {text} and the sentence containing it
    prompt = prompt.replace(/[^.]*\{text\}[^.]*/g, '');
    prompt = prompt.replace(/\s{2,}/g, ' ').trim();
  }

  // Apply combo engine (environment + energy + text style) if variant needs it
  const { pickComboForVariant } = require('./video-combo-engine');
  const combo = pickComboForVariant(variant, tier);
  if (combo) {
    prompt = applyCombo(prompt, combo);
  }

  // Add quality suffix
  prompt += ' Highly detailed digital art, cinematic composition, 8K quality, dramatic atmosphere. Square format 1:1 aspect ratio.';

  // Add negative rules
  prompt += ' Do not render photorealistic close-up human faces. No DNA helixes. No confetti. No watermarks.';

  return prompt;
}

function applyCombo(basePrompt, combo) {
  let parts = [basePrompt];

  if (combo.environment) {
    parts.push(`ENVIRONMENT: ${combo.environment.prompt}`);
  }
  if (combo.energy) {
    parts.push(`ATMOSPHERIC EFFECTS: ${combo.energy.prompt}`);
  }
  if (combo.textStyle) {
    parts.push(`TEXT RENDERING STYLE: ${combo.textStyle.prompt}`);
  }

  return parts.join(' ');
}

/**
 * Build the Grok Imagine animation prompt
 * Combines: scene video_prompt + camera direction + scan context
 * 
 * @param {string} sceneId - Scene type
 * @param {number} tier - 3 or 4
 * @param {string} cameraId - Camera direction ID
 * @param {Object} scanData - Output from scanImageIntelligent()
 * @param {Object} tokenData - Token data with mascotDescription, ticker
 * @returns {string} - Complete Grok prompt
 */
function buildVideoPrompt(sceneId, tier, cameraId, scanData, tokenData) {
  const camera = CAMERA_DIRECTIONS[cameraId];
  if (!camera) throw new Error(`Invalid camera "${cameraId}"`);

  // Build scene action from scan data instead of old baked video_prompt
  const mascotRef = isMascotType(tokenData.mascotType)
    ? tokenData.mascotDescription
    : `a powerful figure bearing the ${tokenData.mascotDescription} emblem`;

  const text = scanData.text_content || getRandomText(tier);

  // Use scan description as the video action context
  const sceneAction = `Animate this scene: ${scanData.description}. The central figure is ${mascotRef}. The text "${text}" and "$${tokenData.ticker}" should remain visible and dynamic throughout the animation.`;

  const { applyAnimationIntensity } = require('./video-tier-intensity');
  let fullPrompt = [
    `Scene context from the source image: ${scanData.description}`,
    '',
    `Animation action: ${sceneAction}`,
    '',
    `Camera movement: ${camera.prompt}`,
    '',
    `Key animation focus: ${scanData.animation_focus}`,
    '',
    'Style: Cinematic, high quality, smooth motion, dramatic lighting. 24fps. No jarring cuts. Maintain visual consistency with the source image.',
  ].join('\n');

  fullPrompt = applyAnimationIntensity(fullPrompt, tier);

  console.log(`[VIDEO-ENGINE] Built video prompt — scene: ${sceneId}, camera: ${cameraId}, tier: ${tier}, length: ${fullPrompt.length}`);
  return fullPrompt;
}

/**
 * Build video prompt with custom camera text (Premium only)
 * Same as buildVideoPrompt but uses a user-provided camera instruction
 */
function buildVideoPromptCustomCamera(sceneId, tier, customCameraText, scanData, tokenData) {
  const mascotRef = isMascotType(tokenData.mascotType)
    ? tokenData.mascotDescription
    : `a powerful figure bearing the ${tokenData.mascotDescription} emblem`;
  const text = scanData?.text_content || getRandomText(tier);

  const sceneAction = `Animate this scene: ${scanData?.description || 'A dramatic cinematic scene'}. The central figure is ${mascotRef}. The text "${text}" and "$${tokenData.ticker}" should remain visible and dynamic throughout the animation.`;

  const { applyAnimationIntensity } = require('./video-tier-intensity');
  let fullPrompt = [
    `Scene context from the source image: ${scanData?.description || 'A dramatic cinematic scene'}`,
    '',
    `Animation action: ${sceneAction}`,
    '',
    `Camera movement (custom): ${customCameraText}`,
    '',
    `Key animation focus: ${scanData?.animation_focus || 'central subject energy and movement'}`,
    '',
    'Style: Cinematic, high quality, smooth motion, dramatic lighting. 24fps.',
  ].join('\n');

  fullPrompt = applyAnimationIntensity(fullPrompt, tier);
  console.log(`[VIDEO-ENGINE] Built custom camera prompt — scene: ${sceneId}, tier: ${tier}, camera: "${customCameraText.substring(0, 50)}..."`);
  return fullPrompt;
}

// ─── Scene Selection Helpers ────────────────────────────────────────────────────

/**
 * Get available scenes for a subscription tier
 * 
 * @param {string} subscriptionTier - 'free', 'standard', 'premium'
 * @returns {Object[]} - Array of scene metadata
 */
function getAvailableScenes(subscriptionTier) {
  const { canUseScene, SCENE_GATES } = require('../lib/subscription');

  return Object.entries(SCENES).map(([id, scene]) => {
    const gate = SCENE_GATES[id] || 'premium';
    const locked = !canUseScene(subscriptionTier, id);

    return {
      id,
      label: scene.label,
      description: scene.description,
      icon: scene.icon,
      locked,
      lockReason: locked ? (gate === 'premium' ? '👑 Premium' : '⭐ Standard') : null,
    };
  });
}

/**
 * Get available camera directions for a scene + subscription tier
 * 
 * @param {string} sceneId
 * @param {string} subscriptionTier - 'free', 'standard', 'premium'
 * @returns {Object[]} - Array of camera options (locked ones included with locked flag)
 */
function getAvailableCameras(sceneId, subscriptionTier) {
  const scene = SCENES[sceneId];
  if (!scene) return [];

  // All cameras relevant to this scene (optimal + alts)
  const relevantIds = [scene.optimal_camera, ...scene.alt_cameras];
  // Add any cameras not already included
  const allIds = [...new Set([...relevantIds, ...Object.keys(CAMERA_DIRECTIONS)])];

  return allIds.map(camId => {
    const cam = CAMERA_DIRECTIONS[camId];
    if (!cam) return null;

    let locked = false;
    if (cam.tier_required === 'standard' && subscriptionTier === 'free') locked = true;
    if (cam.tier_required === 'premium' && subscriptionTier !== 'premium') locked = true;

    return {
      id: cam.id,
      label: cam.label,
      description: cam.description,
      locked,
      isOptimal: camId === scene.optimal_camera,
      lockReason: locked ? (cam.tier_required === 'premium' ? '👑 Premium' : '⭐ Standard') : null,
    };
  }).filter(Boolean);
}

/**
 * Get the auto-assigned camera for free users
 * 
 * @param {string} sceneId
 * @returns {string} - Camera direction ID
 */
function getDefaultCamera(sceneId) {
  return 'natural';
}

// ─── Telegram Button Builders ───────────────────────────────────────────────────

/**
 * Build scene selection buttons for the wizard
 * 
 * @param {string} tokenAddress
 * @param {number} tier
 * @returns {Array} - Inline keyboard rows
 */
function getSceneButtons(tokenAddress, tier, subscriptionTier = 'free') {
  // Free: no picker — return null (caller auto-assigns button_slam)
  if (subscriptionTier === 'free') return null;

  const available = getAvailableScenes(subscriptionTier);
  const rows = [];

  // 2 per row — show locked scenes with lock indicator
  for (let i = 0; i < available.length; i += 2) {
    const row = [];
    for (let j = i; j < Math.min(i + 2, available.length); j++) {
      const s = available[j];
      const scene = SCENES[s.id];
      if (s.locked) {
        row.push({
          text: `${s.lockReason} ${scene.label}`,
          callback_data: `vlock:${s.lockReason.includes('Premium') ? 'Premium' : 'Standard'}`,
        });
      } else {
        row.push({
          text: `${scene.icon} ${scene.label}`,
          callback_data: `vscene:${s.id}:${tier}`,
        });
      }
    }
    rows.push(row);
  }

  // Random option
  rows.push([{
    text: '🎲 Surprise Me',
    callback_data: `vscene:random:${tier}`,
  }]);

  return rows;
}

/**
 * Build camera direction buttons for the wizard
 * 
 * @param {string} sceneId
 * @param {number} tier
 * @param {string} subscriptionTier - 'free', 'standard', 'premium'
 * @param {string[]} [recommendedIds] - From intelligent scan
 * @returns {Array} - Inline keyboard rows
 */
function getCameraButtons(sceneId, tier, subscriptionTier, recommendedIds) {
  // Free: no picker — return null (caller auto-assigns optimal camera)
  if (subscriptionTier === 'free') return null;

  const cameras = getAvailableCameras(sceneId, subscriptionTier);
  const rows = [];
  let lockedCount = 0;

  for (const cam of cameras) {
    if (cam.locked) {
      lockedCount++;
      continue;
    }
    let text = cam.label;
    if (cam.isOptimal) text = `⭐ ${text}`;
    if (recommendedIds && recommendedIds.includes(cam.id)) text = `🎯 ${text}`;

    rows.push([{
      text,
      callback_data: `vcam:${cam.id}:${sceneId}:${tier}`,
    }]);
  }

  // Premium: custom camera text input
  if (subscriptionTier === 'premium') {
    rows.push([{ text: '✍️ Custom direction', callback_data: `vcam_custom:${sceneId}:${tier}` }]);
  }

  // Upsell row if there are locked directions
  if (lockedCount > 0) {
    rows.push([{ text: `🔒 ${lockedCount} more direction${lockedCount > 1 ? 's' : ''} → Upgrade`, callback_data: 'vlock:Standard' }]);
  }

  return rows;
}

// ─── Exports ────────────────────────────────────────────────────────────────────

module.exports = {
  // Scenes
  SCENES,
  CAMERA_DIRECTIONS,

  // Core builders
  buildStillPrompt,
  buildVideoPrompt,
  buildVideoPromptCustomCamera,
  getRandomText,

  // Intelligent scan
  scanImageIntelligent,

  // Selection helpers
  getAvailableScenes,
  getAvailableCameras,
  getDefaultCamera,

  // Telegram buttons
  getSceneButtons,
  getCameraButtons,
};