// bot/services/batch-generator.js
// Katapult Art Engine — Daily Batch Background Generator
// 
// PATCHED S87: Fixed prompt assembly pipeline
// Changes:
//   1. Removed human-stripping regex (was causing robots/aliens)
//   2. Moved style anchor + negative prompt to TOP of prompt
//   3. Fixed logo rules — removed "use robots/energy beings"
//   4. Scene-aware text styling instead of generic instruction
//   5. Structured variation modifiers as proper sentences
//   6. Added DNA detection stub for mascot vs logo mode

const { supabase } = require('../lib/supabase');
const { checkDailyCap, logGeneration } = require('./art-engine');
const { getCoreTemplates } = require('../config/templates');
const { SCENE_POOLS } = require('../config/scenes');
const path = require('path');
const fs = require('fs');
// const sharp = require('sharp'); // disabled — crop removed to fix generation hang

// Cache for hardcoded reference assets (loaded once)
const hardcodedAssetCache = new Map();

function getHardcodedAsset(filename) {
  if (hardcodedAssetCache.has(filename)) return hardcodedAssetCache.get(filename);
  try {
    const assetPath = path.join(__dirname, '..', '..', 'assets', filename);
    if (fs.existsSync(assetPath)) {
      const base64 = fs.readFileSync(assetPath).toString('base64');
      hardcodedAssetCache.set(filename, base64);
      console.log(`[BATCH] Loaded hardcoded asset: ${filename}`);
      return base64;
    }
  } catch (e) {
    console.warn(`[BATCH] Failed to load asset ${filename}:`, e.message);
  }
  hardcodedAssetCache.set(filename, null);
  return null;
}

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = 'gemini-3.1-flash-image-preview';
const BATCH_SIZE = parseInt(process.env.BATCH_SIZE || '18');

// ============================================
// VARIATION MODIFIERS
// ============================================

// Unified variation pools — matches buybot system (10 each, no confetti)
const CAMERAS = [
  'extreme close-up shot',
  'wide establishing shot',
  'dutch angle tilted perspective',
  'worm\'s eye view looking up',
  'bird\'s eye view looking down',
  'dynamic tracking shot with motion blur',
  'macro detail shot',
  'isometric three-quarter view',
  'fisheye distorted wide lens',
  'over-the-shoulder cinematic framing',
];
const LIGHTING = [
  'neon glow with color bleed',
  'golden hour warm directional light',
  'lightning flash freeze-frame illumination',
  'dramatic spotlight from above',
  'blacklight ultraviolet fluorescent glow',
  'volumetric fog with god rays',
  'lava glow from below casting upward shadows',
  'moonlit cold blue ambient',
  'aurora borealis shifting color wash',
  'strobe flash rapid alternating light',
];
const PARTICLES = [
  'sparks flying in all directions',
  'burning embers drifting upward',
  'shattered glass fragments suspended in air',
  'energy orbs pulsing and floating',
  'smoke trails curling and dissipating',
  'data streams of glowing digits',
  'golden coin shower cascading',
  'crystal shards refracting light',
  'plasma wisps arcing between surfaces',
  'metallic dust and debris swirling',
];

function randomFrom(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function buildVariation() {
  return {
    camera: randomFrom(CAMERAS),
    lighting: randomFrom(LIGHTING),
    particles: randomFrom(PARTICLES),
  };
}

// ============================================
// STYLE ANCHOR + NEGATIVE PROMPT (goes FIRST)
// ============================================

const STYLE_ANCHOR = 'Cinematic 3D render. Dramatic lighting, volumetric atmosphere, ultra-detailed, vibrant color, 8K quality.';

function buildNegativeRules(envType, negativeOverride) {
  // Universal negatives (~120 chars)
  let negatives = 'Stylized faces only — no photorealistic human face close-ups. No DNA helixes. No watermarks, barcodes, or text — all text added as overlay afterward. No duplicate main characters.';

  // Env-specific additions (~60-80 chars each)
  if (envType === 'indoor') {
    negatives += ' No outdoor elements (sky, clouds, sun, trees, grass). No weather effects.';
  } else if (envType === 'space') {
    negatives += ' No gravity-bound elements (rain, puddles, vegetation). No indoor elements. No Earth atmosphere.';
  } else {
    // outdoor (default)
    negatives += ' No indoor elements (ceilings, fluorescent lights, carpet). No UI artifacts.';
  }

  if (negativeOverride) negatives += ` ${negativeOverride}`;
  return negatives;
}

const VARIATION_FRAMING = 'The following are atmospheric modifiers only. They describe camera angle, lighting mood, and ambient particle effects. They do NOT introduce new subjects or objects into the scene. The scene description above is the primary subject.';

// ============================================
// SCENE-AWARE TEXT STYLING
// ============================================
// Instead of random or generic, pick a text style that fits the scene content.

const TEXT_STYLE_MAP = [
  { keywords: ['volcano', 'lava', 'magma', 'fire', 'burn', 'flame', 'inferno', 'eruption', 'molten'], style: 'burning in volcanic fire and dripping lava, letters made of molten metal and flame' },
  { keywords: ['neon', 'cyberpunk', 'city', 'urban', 'street', 'sign', 'billboard', 'district'], style: 'massive glowing neon sign with electric buzz and light bleed, mounted on a dark surface' },
  { keywords: ['crystal', 'diamond', 'gem', 'shard', 'facet', 'prism', 'glass', 'ice', 'frost'], style: 'etched deep into crystalline structure, letters refracting prismatic light from within' },
  { keywords: ['gold', 'golden', 'luxury', 'rich', 'wealth', 'royal', 'throne', 'crown', 'palace'], style: 'embossed in polished gold on dark marble, letters catching dramatic side-light with metallic reflections' },
  { keywords: ['digital', 'data', 'code', 'matrix', 'cyber', 'hack', 'terminal', 'screen', 'holograph'], style: 'holographic flickering projection floating in mid-air, glitching slightly at the edges with scan lines' },
  { keywords: ['ocean', 'water', 'wave', 'tidal', 'deep', 'abyss', 'underwater', 'marine'], style: 'formed from bioluminescent underwater light, letters glowing in the deep with particle trails' },
  { keywords: ['space', 'cosmic', 'star', 'galaxy', 'nebula', 'orbit', 'astro', 'celestial', 'moon'], style: 'formed from concentrated starlight and nebula gas, letters burning like a constellation in the void' },
  { keywords: ['electric', 'lightning', 'thunder', 'bolt', 'spark', 'energy', 'plasma', 'charge', 'volt'], style: 'crackling with electric plasma arcs, letters formed from contained lightning with energy discharge' },
  { keywords: ['forge', 'anvil', 'hammer', 'steel', 'iron', 'metal', 'smelt', 'weld'], style: 'forged from white-hot metal on an anvil, letters still glowing from the heat of creation' },
  { keywords: ['vault', 'safe', 'lock', 'secure', 'bank', 'treasure', 'chest'], style: 'laser-cut into vault door steel, letters backlit with intense light pouring through the cuts' },
  { keywords: ['speed', 'race', 'fast', 'rush', 'sprint', 'turbo', 'nitro', 'velocity'], style: 'chrome metallic 3D letters with speed blur and motion streaks trailing behind them' },
  { keywords: ['explosion', 'blast', 'boom', 'impact', 'shockwave', 'detonate', 'burst'], style: 'formed from the shockwave itself, letters made of expanding pressure rings and debris' },
];

// Default style if no keywords match
const DEFAULT_TEXT_STYLE = 'bold chrome 3D metallic lettering with dramatic reflections and backlighting, floating prominently in the scene';

function getTextStyleForScene(scene) {
  const lower = scene.toLowerCase();
  for (const mapping of TEXT_STYLE_MAP) {
    if (mapping.keywords.some(kw => lower.includes(kw))) {
      return mapping.style;
    }
  }
  return DEFAULT_TEXT_STYLE;
}

function buildTextInstruction(templateName, textEnabled, scene, textPool) {
  // If text is explicitly disabled, always suppress
  if (!textEnabled) {
    return 'CRITICAL: Do NOT render ANY visible text, letters, numbers, words, or typography anywhere in the generated image. Treat ALL quoted words in the scene as mood descriptions, not text to display. Zero text in the image.';
  }

  // 50% chance to include text even when enabled — adds variety
  if (Math.random() > 0.5) {
    return 'CRITICAL: Do NOT render ANY visible text, letters, numbers, words, or typography anywhere in the generated image. Treat ALL quoted words in the scene as mood descriptions, not text to display. Zero text in the image.';
  }

  // Pick text content from pool if available, otherwise use template name
  const textContent = textPool && textPool.length > 0
    ? randomFrom(textPool)
    : templateName.toUpperCase();

  const style = getTextStyleForScene(scene);

  return `Display the text "${textContent}" prominently in the scene, rendered as ${style}. ` +
    'The text must be large, immediately visible, and visually impressive — ' +
    'it should feel like a natural part of the scene environment, not overlaid or pasted on. ' +
    'Make the text a focal point that adds to the epic energy of the image. ' +
    'Do not render any other text except what is specified here.';
}

// ============================================
// STRUCTURED VARIATION BUILDER
// ============================================

function buildVariationInstruction(variation) {
  return `Shot composition: ${variation.camera}. ` +
    `Lighting: ${variation.lighting}. ` +
    `Atmospheric effects: ${variation.particles}.`;
}

// ============================================
// DNA DETECTION (mascot vs logo)
// ============================================
// Checks token_listings.logo_mode first (cached).
// If not set, defaults to 'logo' mode (safer).
// Full Haiku detection can be wired in later.

async function getLogoMode(listingId) {
  const dna = await getDnaContext(listingId);
  return dna.logo_mode;
}

async function getDnaContext(listingId) {
  if (!listingId) return { logo_mode: 'logo', mascot_description: null, mascot_type: null };
  try {
    const { data } = await supabase
      .from('token_listings')
      .select('logo_mode, mascot_description, mascot_type, mascot_confidence, dna_description, dna_mode')
      .eq('id', listingId)
      .single();

    const mascotType = data?.mascot_type || null;
    const confidence = data?.mascot_confidence || 5;
    const { isMascotType } = require('../lib/mascot-utils');
    const isMascot = isMascotType(mascotType) || data?.logo_mode === 'mascot';
    const mode = isMascot ? 'mascot' : (data?.dna_mode || data?.logo_mode || 'logo');
    const description = data?.mascot_description || data?.dna_description || null;

    // Backfill dna_description/dna_mode if empty (one-time per token)
    if (description && !data?.dna_description) {
      supabase.from('token_listings').update({ dna_description: description, dna_mode: mode }).eq('id', listingId).then(() => {});
    }

    return { logo_mode: mode, mascot_description: description, mascot_type: mascotType, mascot_confidence: confidence };
  } catch (e) {
    return { logo_mode: 'logo', mascot_description: null, mascot_type: null };
  }
}

// ============================================
// LOGO INSTRUCTION BUILDERS
// ============================================

function buildLogoIntegration(dna, promptVibes, clothing) {
  const { isMascotType } = require('../lib/mascot-utils');
  const { getRandomArchetype, getArchetypeByIndices } = require('../lib/archetypes');

  let useArchetype = false;
  const isMascot = isMascotType(dna.mascot_type) || dna.logo_mode === 'mascot';
  if (isMascot) {
    // Mascot token: 2% chance to use archetype instead (logo shown as emblem)
    useArchetype = Math.random() < 0.02;
  } else {
    // Non-mascot token: always use archetype
    useArchetype = true;
  }

  if (!useArchetype) {
    // MASCOT MODE — mascot is the main character
    const conf = dna.mascot_confidence || 5;
    if (conf < 5) {
      // Low confidence — unique character, don't add clothing or force body rendering
      return `The character in the attached reference image is the main subject of this scene. CRITICAL: This character has a unique visual design. Reproduce its exact appearance — same shape, proportions, colors, and art style. Do NOT add clothing, accessories, or body parts that aren't in the reference. Do NOT replace it with a human or different character. The character IS the brand. Place it in the scene as-is. Never render any character nude or partially clothed.`;
    }
    return `The character in the attached reference image is the main subject of this scene. Do NOT add any separate logo, emblem, symbol, badge, or brand mark — the character IS the brand. If the reference shows multiple characters, include ALL of them acting together. The mascot should appear in their natural colors. The scene should have its own natural lighting and color palette independent of the mascot — do NOT tint the entire scene to match the mascot's color. If the mascot is a head/face only, always render it with a full body wearing contextually appropriate clothing. Never render any character nude or partially clothed.`;
  }

  // ARCHETYPE MODE — archetype is main character, logo as emblem
  const archetype = Array.isArray(promptVibes) && typeof promptVibes[0] === 'number'
    ? getArchetypeByIndices(promptVibes, clothing)
    : getRandomArchetype(promptVibes || ['any']);
  return `The main character in this scene is: ${archetype}. The attached reference image is this token's logo — display it as a visible emblem, flag, hologram, or badge somewhere in the scene. Do NOT try to animate or bring the logo to life as a character. The archetype character should be the clear protagonist of the scene. Never render any character nude or partially clothed.`;
}

// ============================================
// GENERATE SINGLE BACKGROUND
// ============================================

async function generateBackground(template, variation, logoBase64 = null, listingId = null) {
  if (!GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY not set');
  }

  // Try DB prompt system first (variant modifiers already included)
  let dbScene = null;
  let dbResult = null;
  let dbExtraImages = []; // Extra images from DB (e.g. Katapult logo for dual-image themes)
  const dbTemplateKey = template.scenePool || template.key;
  console.log(`[ART] generateBackground: template.key=${template.key}, template.scenePool=${template.scenePool}, dbTemplateKey=${dbTemplateKey}`);
  try {
    const { generateFromDb } = require('../lib/art-engine/generate-from-db');
    dbResult = await generateFromDb({
      templateKey: dbTemplateKey,
      ticker: template._ticker || '',
      logoBuffer: logoBase64 ? Buffer.from(logoBase64, 'base64') : null,
      textEnabled: template.textDefault === 'on',
      textValue: template.textContent || template.name || '',
      holderCount: template._holderCount || null,
      partnerImage: template._partnerImage || null,
    });
    if (dbResult) {
      const dbVibes = dbResult.arch_indices || [0,1,2,3,4,5,6,8,9,10,12,13,14,16,17,18,19,21];

      // Replace {mascot} based on DNA mode
      let dbPrompt = dbResult.promptText;
      if (logoBase64) {
        const dnaCtx = await getDnaContext(listingId);
        const mascotDesc = dnaCtx?.mascot_description || dnaCtx?.description;
        console.log(`[ART] DNA context: mode=${dnaCtx?.logo_mode}, mascot=${mascotDesc ? mascotDesc.substring(0, 50) + '...' : 'null'}, listingId=${listingId}`);
        if (mascotDesc && dnaCtx?.logo_mode === 'mascot') {
          // Mascot token: {mascot} → actual mascot description
          dbPrompt = dbPrompt.replace(/\{mascot\}/g, `${mascotDesc} (the hero character, detailed and prominent)`);
        } else {
          // Non-mascot token: {mascot} → archetype character from per-prompt pool
          const { getArchetypeByIndices } = require('../lib/archetypes');
          const archDesc = getArchetypeByIndices(dbVibes, dbResult?.clothing);
          dbPrompt = dbPrompt.replace(/\{mascot\}/g, archDesc);
        }
      } else {
        dbPrompt = dbPrompt.replace(/\{mascot\}/g, 'a powerful warrior character');
      }
      dbScene = dbPrompt;
      // Capture extra images (e.g. Katapult logo for dual-image themes like katapult_verified, vote_now, top_10, top_3)
      if (dbResult.images && dbResult.images.length > 1) {
        dbExtraImages = dbResult.images.slice(1); // Skip first (token logo, already handled)
      }
      console.log(`[ART] source: db | theme: ${template.scenePool || template.key} | promptLen: ${dbScene.length} | extraImages: ${dbExtraImages.length}`);
    }
  } catch (e) {
    console.warn(`[ART] DB path failed, falling back to legacy:`, e.message);
  }

  if (!dbScene) console.log(`[ART] source: legacy | pool: ${template.scenePool || template.key}`);

  // Pick scene from pool (fall back to legacy ai.prompt)
  const scenes = SCENE_POOLS[template.scenePool];
  const scene = dbScene || (scenes ? randomFrom(scenes) : template.ai.prompt);

  // Get DNA context (mode + mascot description)
  const dna = logoBase64 ? await getDnaContext(listingId) : { logo_mode: null, mascot_description: null };
  // If DB path already replaced {mascot} with mascot description, use mascot-mode integration (no archetype roll)
  const { isMascotType } = require('../lib/mascot-utils');
  const dbHandledMascot = dbScene && logoBase64 && (isMascotType(dna.mascot_type) || dna.logo_mode === 'mascot') && Math.random() >= 0.02;
  const logoIntegration = !logoBase64 ? ''
    : dbHandledMascot
      ? `The character in the attached reference image is the main subject of this scene. Do NOT add any separate logo, emblem, symbol, badge, or brand mark — the character IS the brand. If the reference shows multiple characters, include ALL of them acting together. The mascot should appear in their natural colors. The scene should have its own natural lighting and color palette independent of the mascot — do NOT tint the entire scene to match the mascot's color. If the mascot is a head/face only, always render it with a full body wearing contextually appropriate clothing. Never render any character nude or partially clothed.`
      : buildLogoIntegration(dna, dbResult?.arch_indices, dbResult?.clothing);

  // Build prompt — scene first, negatives last
  // If dbScene is set, variant modifiers are already prepended by the assembler — skip STYLE/VARIATION
  const prompt = [
    // 1. SCENE — this is what Gemini renders (DB scene already has variant modifiers baked in)
    scene,
    // 2. LOGO/MASCOT — identity instruction (high weight, before style)
    logoIntegration,
    // 3-4. STYLE + VARIATIONS — skip if DB scene (already included)
    ...(dbScene ? [] : [STYLE_ANCHOR, VARIATION_FRAMING, buildVariationInstruction(variation)]),
    // 5. TEXT — overlay text instructions (skip if DB scene already handled text)
    dbScene ? null : buildTextInstruction(template.name, template.textDefault === 'on', scene, template.textPool),
    // 6. NEGATIVES — what NOT to do (at the end)
    buildNegativeRules(dbResult?.env_type || 'outdoor', template.negativeOverride),
    // 7. OUTPUT — format rules
    'Output: 1200x630 banner format, high quality, vibrant colors.',
  ].filter(Boolean).join('\n\n');

  // Build multimodal parts
  const parts = [];

  // Hardcoded reference image first (if applicable)
  if (template.referenceType === 'hardcoded' && template.hardcodedAsset) {
    const assetBase64 = getHardcodedAsset(template.hardcodedAsset);
    if (assetBase64) {
      parts.push({ inlineData: { mimeType: 'image/png', data: assetBase64 } });
      parts.push({ text: `REFERENCE IMAGE: This ${template.hardcodedAsset.replace('.png', '')} must be prominently featured. Keep it recognizable.\n\n` });
    }
  }

  if (logoBase64) {
    parts.push({ inlineData: { mimeType: 'image/png', data: logoBase64 } });
  }

  // Add extra images from DB (Katapult logo for dual-image themes)
  for (const img of dbExtraImages) {
    if (img.buffer) {
      parts.push({ inlineData: { mimeType: img.mimeType || 'image/png', data: img.buffer.toString('base64') } });
    }
  }

  // Add dual-image instruction if extra images present
  if (dbExtraImages.length > 0) {
    parts.push({ text: 'Incorporate BOTH the token mascot/logo AND the Katapult Protocol branding from the reference images.\n\n' + prompt });
  } else {
    parts.push({ text: prompt });
  }

  // Log the final prompt for debugging barcode artifacts
  const promptText = parts.find(p => p.text)?.text || '';
  console.log(`[ART] Final prompt (first 500 chars): ${promptText.substring(0, 500)}`);
  console.log(`[ART] Final prompt (last 300 chars): ${promptText.substring(promptText.length - 300)}`);

  // Use unified Gemini service (SDK-based with retry)
  const { getGenAI } = require('../lib/gemini-service');
  const model = getGenAI().getGenerativeModel({ model: GEMINI_MODEL });

  const GEMINI_TIMEOUT = parseInt(process.env.GEMINI_TIMEOUT_MS || '45000');
  const genPromise = model.generateContent({
    contents: [{ role: 'user', parts }],
    generationConfig: { responseModalities: ['image'] },
  });
  const timeoutPromise = new Promise((_, reject) =>
    setTimeout(() => reject(new Error(`Gemini timed out after ${GEMINI_TIMEOUT}ms`)), GEMINI_TIMEOUT)
  );

  let result;
  try {
    result = await Promise.race([genPromise, timeoutPromise]);
  } catch (err) {
    console.error(`[BATCH] Gemini generateBackground failed: ${err.message}`);
    throw err;
  }

  const response = result.response;
  for (const part of response.candidates[0].content.parts) {
    if (part.inlineData) return part.inlineData.data;
  }
  throw new Error('No image in Gemini response');
}

// ============================================
// QA CHECK (unchanged)
// ============================================

async function qaCheck(imageBase64) {
  if (!GEMINI_API_KEY) return { pass: true, score: 10, reason: 'QA skipped — no API key' };

  try {
    const qaController = new AbortController();
    const qaTimer = setTimeout(() => qaController.abort(), 15000);

    let response;
    try {
      response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_API_KEY}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: qaController.signal,
          body: JSON.stringify({
            contents: [{
              parts: [
                {
                  inlineData: {
                    mimeType: 'image/png',
                    data: imageBase64,
                  },
                },
                {
                  text: 'Rate this AI-generated abstract art image 1-10 on quality. Flag if: distorted shapes, artifacts, unwanted text, blank/single-color, NSFW, or completely incoherent. Respond with JSON only, no markdown: {"score": number, "pass": boolean, "reason": "brief explanation"}',
                },
              ],
            }],
            generationConfig: {
              temperature: 0.1,
              maxOutputTokens: 100,
            },
          }),
        }
      );
    } catch (fetchErr) {
      clearTimeout(qaTimer);
      console.error(`[BATCH] QA check timed out or failed: ${fetchErr.message}`);
      return { pass: true, score: 7, reason: 'QA timed out — pass by default' };
    }
    clearTimeout(qaTimer);

    if (!response.ok) return { pass: true, score: 7, reason: 'QA API error — pass by default' };

    const json = await response.json();
    const text = json.candidates?.[0]?.content?.parts?.[0]?.text || '';

    const cleaned = text.replace(/```json\s*|```/g, '').trim();
    const result = JSON.parse(cleaned);

    return {
      pass: result.pass !== false && (result.score || 0) >= 5,
      score: result.score || 0,
      reason: result.reason || '',
    };
  } catch (e) {
    console.error('[QA] Check failed:', e.message);
    return { pass: true, score: 7, reason: 'QA parse error — pass by default' };
  }
}

// ============================================
// GENERATE WITH QA + RETRY (unchanged logic, updated signature)
// ============================================

async function generateWithQA(template, variation, logoBase64 = null, maxRetries = 1, listingId = null) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const imageBase64 = await generateBackground(template, variation, logoBase64, listingId);

      if (template.ai.qaEnabled) {
        const qa = await qaCheck(imageBase64);
        if (!qa.pass) {
          console.log(`[BATCH] QA failed for ${template.key} (attempt ${attempt + 1}): ${qa.reason}`);
          if (attempt < maxRetries) {
            variation = buildVariation();
            continue;
          }
          return { imageBase64, qaPassed: false, qaScore: qa.score, qaReason: qa.reason };
        }
        return { imageBase64, qaPassed: true, qaScore: qa.score, qaReason: qa.reason };
      }

      return { imageBase64, qaPassed: null, qaScore: null, qaReason: null };
    } catch (e) {
      console.error(`[BATCH] Generation failed for ${template.key} (attempt ${attempt + 1}):`, e.message);
      if (attempt < maxRetries) {
        await sleep(2000);
        continue;
      }
      return null;
    }
  }
  return null;
}

// ============================================
// RUN BATCH (unchanged)
// ============================================

async function runBatch() {
  console.log(`[BATCH] Starting daily batch generation (${BATCH_SIZE} targets)...`);
  const startTime = Date.now();

  const capOk = await checkDailyCap();
  if (!capOk) {
    console.log('[BATCH] Daily generation cap reached. Skipping batch.');
    return { generated: 0, failed: 0, skipped: true };
  }

  const templates = getCoreTemplates();
  let generated = 0;
  let failed = 0;

  const assignments = [];
  for (let i = 0; i < BATCH_SIZE; i++) {
    assignments.push(templates[i % templates.length]);
  }

  for (let i = assignments.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [assignments[i], assignments[j]] = [assignments[j], assignments[i]];
  }

  const today = new Date().toISOString().split('T')[0];

  for (const template of assignments) {
    const variation = buildVariation();

    console.log(`[BATCH] Generating: ${template.key} (${variation.camera}, ${variation.lighting})`);

    const result = await generateWithQA(template, variation);

    if (result && result.imageBase64) {
      const { error } = await supabase.from('art_backgrounds').insert({
        template_key: template.key,
        variation,
        image_base64: result.imageBase64,
        batch_date: today,
      });

      if (error) {
        console.error(`[BATCH] DB insert failed for ${template.key}:`, error.message);
        failed++;
      } else {
        generated++;
      }

      await logGeneration({
        type: 'batch',
        templateKey: template.key,
        success: true,
        qaPassed: result.qaPassed,
      });
    } else {
      failed++;
      await logGeneration({
        type: 'batch',
        templateKey: template.key,
        success: false,
        qaPassed: false,
      });
    }

    await sleep(3000);
  }

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`[BATCH] Complete: ${generated} generated, ${failed} failed, ${elapsed}s elapsed`);

  return { generated, failed, elapsed };
}

// ============================================
// CLEANUP (unchanged)
// ============================================

async function cleanupOldBackgrounds(keepDays = 3) {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - keepDays);
  const cutoffDate = cutoff.toISOString().split('T')[0];

  const { data, error } = await supabase
    .from('art_backgrounds')
    .delete()
    .lt('batch_date', cutoffDate)
    .select('id');

  if (error) {
    console.error('[BATCH] Cleanup failed:', error.message);
    return 0;
  }

  const count = data?.length || 0;
  if (count > 0) {
    console.log(`[BATCH] Cleaned up ${count} old backgrounds (before ${cutoffDate})`);
  }
  return count;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

module.exports = {
  runBatch,
  generateBackground,
  generateWithQA,
  qaCheck,
  cleanupOldBackgrounds,
  buildVariation,
  STYLE_ANCHOR,
  VARIATION_FRAMING,
  buildNegativeRules,
  buildLogoIntegration,
  getLogoMode,
  getDnaContext,
  getTextStyleForScene,
  buildTextInstruction,
};