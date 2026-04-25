/**
 * nft-trait-engine.js
 * NFT V3 atom engine — samples trait atoms from DB, resolves conflicts
 * via body-part occupation + state machine + hero constraints, and
 * assembles the final Gemini prompt with strict character lock language.
 *
 * See: NFT-V3-ENGINE-SPEC-FOR-CC.txt Sections 4, 5, 7
 */

let _supabase = null;
function getSupabase() {
  if (!_supabase) _supabase = require('../lib/supabase').supabase;
  return _supabase;
}

const themes = require('../config/nft-themes.json');

// ─── Constants ──────────────────────────────────────────────────────────────────

const CATEGORIES = [
  'headwear', 'eyewear', 'mouth_object', 'neckwear', 'torso_overlay',
  'held_object', 'skin_effect', 'background_scene', 'background_minimal',
  'atmospheric_effect', 'border_frame', 'texture_overlay',
];

// Compositional order for prompt assembly (Section 7)
const COMPOSITION_ORDER = [
  'background_scene',
  'background_minimal',  // mutually exclusive with background_scene
  'skin_effect',         // character-modifying chaos atoms
  'torso_overlay',
  'neckwear',
  'headwear',
  'eyewear',
  'mouth_object',
  'held_object',
  'atmospheric_effect',
  'border_frame',
  'texture_overlay',
];

// Piece-rarity weighted matrix for atom tier selection (Section 4)
const TIER_MATRIX = {
  common:    { common: 0.85, uncommon: 0.13, rare: 0.02, legendary: 0.00 },
  uncommon:  { common: 0.40, uncommon: 0.45, rare: 0.13, legendary: 0.02 },
  rare:      { common: 0.15, uncommon: 0.30, rare: 0.45, legendary: 0.10 },
  legendary: { common: 0.00, uncommon: 0.20, rare: 0.40, legendary: 0.40 },
};

const TIER_ORDER = ['common', 'uncommon', 'rare', 'legendary'];

// Atmosphere/background caps per piece rarity (Section 5)
const ATMOSPHERE_CAP = { common: 1, uncommon: 2, rare: 3, legendary: 4 };
const BACKGROUND_CAP = { common: 1, uncommon: 1, rare: 2, legendary: 3 };

// Hero weight scaling by collection size (Section 4)
function heroWeight(collectionSize) {
  if (collectionSize <= 10) return 5;
  if (collectionSize <= 25) return 3;
  if (collectionSize <= 50) return 2;
  return 1;
}

// ─── Strict Reference Mode Language ─────────────────────────────────────────────
// Mode 1 (Strict Compositor) prompt blocks. Each lock targets a distinct axis
// — identity, pose, style, framing — so we can tune one without touching the
// others. Mode 2 (Baseline Sanitizer) lives in nft-baseline-sanitizer.js and
// produces a cleaned baseline that then feeds back into Mode 1.

const IDENTITY_LOCK = `IDENTITY LOCK — the character in the reference image is the mascot for this collection. Across every piece in this collection, the mascot must remain the SAME character: same species, same face shape, same eye shape and position, same mouth shape and position, same body proportions, same color palette, same signature markings (stripes, spots, scars, glow effects, ear tips, tail shape). The character's identity is the constant variable.`;

const POSE_LOCK = `POSE LOCK — output must preserve the EXACT pose from the reference image: same body angle, same head tilt, same arm positions, same paw/hand positions, same tail position, same expression, same mouth state (open/closed), same ear positions. Do not redraw the pose to react to atoms. Do not change the body orientation. The pose is fixed; atoms are composited onto the existing pose.`;

const STYLE_LOCK = `STYLE LOCK — match the reference image's exact rendering style. If the reference uses flat color fills with no outlines, output flat color fills with no outlines. If the reference uses thick black outlines, use thick black outlines. Do not add cross-hatching, ink work, halftones, grunge textures, weathered effects, sepia tones, painted textures, or any rendering medium not present in the reference. Do not desaturate. Do not shift the color palette.`;

const FRAMING_LOCK_FULL_BODY = `FRAMING LOCK — output must show the full body of the mascot exactly as framed in the reference image. Do NOT crop to shoulders-up or portrait framing. Show the entire character including legs, tail, and any pose extremities visible in the reference.`;

const FRAMING_LOCK_PORTRAIT = `FRAMING LOCK — output must use shoulders-up portrait framing matching the reference image. Do NOT zoom out to show full body.`;

const COMPOSITING_DIRECTIVE = `COMPOSITING DIRECTIVE — atoms listed below are visual elements composited onto the reference mascot. Add them as overlays without modifying the underlying mascot. Eyewear sits in front of the eyes; eyes remain visible behind/around frames. Mouth objects sit in front of the mouth; mouth shape stays unchanged. Headwear sits on top of the head between the ears; head shape and ears unchanged. Neckwear wraps the neck; head and torso unchanged. Torso overlays cover the torso; body shape unchanged underneath. Treat this as layered sticker compositing, not character reinterpretation.`;

const FINAL_REMINDER = `FINAL CHECK — the output must be the reference mascot with the listed atoms added on top. Do not include text, watermarks, logos, signatures, or written words. Do not add stylistic effects (cross-hatching, grunge, halftones, ink wash) not present in the reference. Square 1:1 aspect ratio.`;

// Atom-fragment normalizer: strips style/medium phrases that leak into the
// prompt and bias Gemini away from the reference. Runs at prompt-build time
// so we don't have to rewrite all 3,840 atoms in the seed.
const STYLE_LEAK_PHRASES = [
  { match: /\brendered in grayscale\b/gi, replace: 'in muted color' },
  { match: /\brendered as pure black shadow\b/gi, replace: 'as a dark silhouette' },
  { match: /\brendered as\b/gi, replace: 'shaped as' },
  { match: /\bdrawn as\b/gi, replace: 'shaped as' },
  { match: /\bsilhouette style\b/gi, replace: '' },
  { match: /\bink wash\b/gi, replace: 'soft color wash' },
  { match: /\bink brushstroke\b/gi, replace: 'soft brushstroke' },
  { match: /\bink smudge\b/gi, replace: 'shadow' },
  { match: /\bink spill stain\b/gi, replace: 'dark stain' },
  { match: /\bblack ink\b/gi, replace: 'dark color' },
  { match: /\bwatercolor wash\b/gi, replace: 'soft color wash' },
  { match: /\bposterization\b/gi, replace: 'soft tonal banding' },
  { match: /\bcross-?hatching\b/gi, replace: '' },
  { match: /\bweathered\b/gi, replace: '' },
  { match: /\bvintage\b/gi, replace: '' },
  { match: /\bretro\b/gi, replace: '' },
  { match: /\baged patina\b/gi, replace: '' },
];

function normalizeAtomFragment(fragment) {
  if (typeof fragment !== 'string') return fragment;
  let cleaned = fragment;
  for (const { match, replace } of STYLE_LEAK_PHRASES) {
    cleaned = cleaned.replace(match, replace);
  }
  cleaned = cleaned.replace(/\s+/g, ' ').replace(/\s+,/g, ',').replace(/,\s*,/g, ',').trim();
  return cleaned;
}

// Surface scanner output to Gemini so the model knows what's already in the
// reference (don't duplicate, don't invent missing parts, match framing).
function buildBaselineFacts(capabilities) {
  if (!capabilities || typeof capabilities !== 'object') return '';

  const facts = [];

  if (capabilities.is_full_character) {
    facts.push('full body visible (legs, tail, full silhouette)');
  } else if (capabilities.has_face && !capabilities.has_visible_torso) {
    facts.push('shoulders-up portrait framing');
  } else if (capabilities.has_visible_torso) {
    facts.push('3/4 body shot, head and torso visible');
  }

  if (capabilities.has_visible_hands) {
    facts.push('hands visible in frame');
  } else {
    facts.push('NO visible hands in frame — do not invent hands; do not place objects in hands');
  }

  if (Array.isArray(capabilities.existing_accessories) && capabilities.existing_accessories.length > 0) {
    facts.push(`already wearing: ${capabilities.existing_accessories.join(', ')} — these are part of the locked mascot, not the atoms`);
  }

  if (capabilities.species_type && capabilities.species_type !== 'other') {
    facts.push(`species: ${capabilities.species_type}`);
  }

  if (facts.length === 0) return '';
  return `BASELINE FACTS — the reference image shows: ${facts.join('; ')}.`;
}

// ─── Theme Helpers ──────────────────────────────────────────────────────────────

function getTheme(slug) {
  return themes.find(t => t.slug === slug) || themes[0];
}

function getAllThemes() {
  return themes;
}

// ─── Weighted Random ────────────────────────────────────────────────────────────

function weightedPick(items, weightFn) {
  const total = items.reduce((sum, item) => sum + weightFn(item), 0);
  if (total === 0) return items[0];
  let roll = Math.random() * total;
  for (const item of items) {
    roll -= weightFn(item);
    if (roll <= 0) return item;
  }
  return items[items.length - 1];
}

/** Roll an atom tier from the piece-rarity weighted matrix. */
function rollAtomTier(pieceRarity) {
  const row = TIER_MATRIX[pieceRarity] || TIER_MATRIX.common;
  const roll = Math.random();
  let cumulative = 0;
  for (const tier of TIER_ORDER) {
    cumulative += row[tier];
    if (roll < cumulative) return tier;
  }
  return 'common';
}

// ─── Core: Sample Atoms for a Piece ─────────────────────────────────────────────

/**
 * Sample trait atoms from DB for one NFT piece.
 *
 * @param {Object} opts
 * @param {string} opts.pieceRarity - 'common'|'uncommon'|'rare'|'legendary'
 * @param {Object} opts.capabilities - from scanLogoCapabilities
 * @param {string[]} opts.categoriesEnabled - which categories the admin enabled
 * @param {Object} opts.chaosSettings - { enabled: boolean, categories?: string[] }
 * @param {number} opts.collectionSize - for hero weight scaling
 * @param {Set<string>} opts.heroesUsed - hero atom IDs already used in this collection
 * @param {boolean} opts.preserveCharacter - if true, reject overrides_character_lock atoms
 * @param {string} opts.backgroundStyle - 'scene'|'minimal'|'mixed' (default 'scene')
 * @returns {Promise<{atoms: Object[], traits: Object}>}
 */
async function sampleAtomsForPiece({
  pieceRarity,
  capabilities = {},
  categoriesEnabled = CATEGORIES,
  chaosSettings = { enabled: false },
  collectionSize = 25,
  heroesUsed = new Set(),
  preserveCharacter = true,
  backgroundStyle = 'scene',
}) {
  const supabase = getSupabase();

  // Trust categoriesEnabled as authoritative — the wizard already showed the
  // user which slots the scanner flagged as occupied (with 🔒) and let them
  // explicitly override. Re-applying capabilities filters here would silently
  // undo every override and is what caused only texture_overlay + bg to render.
  let activeCategories = [...categoriesEnabled];

  // Background style is the one filter that still belongs here — bg choice
  // lives in its own wizard step (Step 5), not the category toggle step.
  if (backgroundStyle === 'scene') {
    activeCategories = activeCategories.filter(c => c !== 'background_minimal');
  } else if (backgroundStyle === 'minimal') {
    activeCategories = activeCategories.filter(c => c !== 'background_scene');
  } else if (backgroundStyle === 'mixed') {
    const useMinimal = Math.random() < 0.5;
    activeCategories = activeCategories.filter(c =>
      useMinimal ? c !== 'background_scene' : c !== 'background_minimal'
    );
  } else if (backgroundStyle === 'none') {
    activeCategories = activeCategories.filter(c => c !== 'background_scene' && c !== 'background_minimal');
  }

  if (activeCategories.length === 0) return { atoms: [], traits: {} };

  // Track constraints as we accept atoms within this piece. We do NOT pre-seed
  // from capabilities.occupied_body_parts — pre-seeding would block atoms in
  // user-overridden categories (e.g. a Viking helmet rejected because the scan
  // marked `head` occupied). Atom-vs-atom conflicts within the piece still
  // work via the body_parts/covers/removes checks in validateAtom().
  const occupiedBodyParts = new Set();
  const coveredBodyParts = new Set();
  const removedBodyParts = new Set();
  const establishedStates = new Set();
  const acceptedAtoms = [];
  const traits = {};

  let atmosphereCount = 0;
  let backgroundCount = 0;

  const atmoCap = ATMOSPHERE_CAP[pieceRarity] || 1;
  const bgCap = BACKGROUND_CAP[pieceRarity] || 1;
  const hWeight = heroWeight(collectionSize);

  for (const category of activeCategories) {
    // Roll atom tier from piece-rarity matrix
    const atomTier = rollAtomTier(pieceRarity);

    // Determine chaos eligibility for this category
    const chaosAllowed = chaosSettings.enabled && (
      !chaosSettings.categories || chaosSettings.categories.includes(category)
    );

    // Query candidates from DB. When preserveCharacter is on (Mode 1 default)
    // we filter overrides_character_lock=false at the SQL layer so chaos
    // atoms that would force a full redraw never enter the pool.
    let baseQuery = supabase
      .from('nft_atoms')
      .select('*')
      .eq('category', category)
      .eq('tier', atomTier)
      .order('weight', { ascending: false });
    if (preserveCharacter) baseQuery = baseQuery.eq('overrides_character_lock', false);

    let { data: candidates } = await baseQuery;
    if (!candidates) candidates = [];

    if (candidates.length === 0) {
      // Fallback: try every other tier (highest first) before giving up.
      const tierFallbackOrder = [...TIER_ORDER].reverse();
      for (const tier of tierFallbackOrder) {
        if (tier === atomTier) continue;
        let fbQuery = supabase
          .from('nft_atoms')
          .select('*')
          .eq('category', category)
          .eq('tier', tier);
        if (preserveCharacter) fbQuery = fbQuery.eq('overrides_character_lock', false);
        const { data: fb } = await fbQuery;
        if (fb && fb.length > 0) {
          candidates.push(...fb);
          break;
        }
      }
      if (candidates.length === 0) {
        console.warn(`[NFT-ENGINE] No atoms available for category=${category} at any tier — skipping`);
        continue;
      }
    }

    // Filter by chaos pool
    const pool = candidates.filter(a => chaosAllowed ? true : !a.is_chaos);
    if (pool.length === 0) {
      console.warn(`[NFT-ENGINE] Category ${category} pool is chaos-only and chaos is disabled — skipping`);
      continue;
    }

    // Try up to 20 times to find a valid atom
    let picked = null;
    for (let attempt = 0; attempt < 20; attempt++) {
      const candidate = weightedPick(pool, a => {
        if (a.is_hero) return hWeight;
        return a.weight || 10;
      });

      if (validateAtom(candidate, {
        capabilities, acceptedAtoms, occupiedBodyParts, coveredBodyParts,
        removedBodyParts, establishedStates, heroesUsed, preserveCharacter,
        atmosphereCount, backgroundCount, atmoCap, bgCap, pieceRarity,
      })) {
        picked = candidate;
        break;
      }
    }

    if (!picked) continue;

    // Accept atom — update constraint tracking
    acceptedAtoms.push(picked);
    traits[category] = picked.label;

    for (const bp of (picked.body_parts || [])) occupiedBodyParts.add(bp);
    for (const bp of (picked.covers || [])) coveredBodyParts.add(bp);
    for (const bp of (picked.removes || [])) removedBodyParts.add(bp);
    for (const st of (picked.states_requires || [])) establishedStates.add(st);

    if ((picked.body_parts || []).includes('atmosphere')) atmosphereCount++;
    if ((picked.body_parts || []).includes('background')) backgroundCount++;
    if (picked.is_hero) heroesUsed.add(picked.id);
  }

  // Enforce minimum tier floor (Section 4, step 5)
  // If floor not met, force the last category slot to sample directly at required tier
  if (!meetsTierFloor(acceptedAtoms, pieceRarity) && acceptedAtoms.length > 0) {
    const lastAtom = acceptedAtoms[acceptedAtoms.length - 1];
    const lastCategory = lastAtom.category;
    console.log(`[NFT-ENGINE] Tier floor not met for ${pieceRarity} piece — forcing ${lastCategory} to ${pieceRarity} tier`);

    const chaosAllowed = chaosSettings.enabled && (
      !chaosSettings.categories || chaosSettings.categories.includes(lastCategory)
    );

    const { data: forcedCandidates } = await supabase
      .from('nft_atoms')
      .select('*')
      .eq('category', lastCategory)
      .eq('tier', pieceRarity);

    const forcedPool = (forcedCandidates || []).filter(a => chaosAllowed ? true : !a.is_chaos);

    if (forcedPool.length > 0) {
      // Remove the last atom's constraint tracking
      for (const bp of (lastAtom.body_parts || [])) occupiedBodyParts.delete(bp);
      for (const bp of (lastAtom.covers || [])) coveredBodyParts.delete(bp);
      for (const bp of (lastAtom.removes || [])) removedBodyParts.delete(bp);
      if ((lastAtom.body_parts || []).includes('atmosphere')) atmosphereCount--;
      if ((lastAtom.body_parts || []).includes('background')) backgroundCount--;

      // Try to find a valid forced atom
      let forcedPick = null;
      for (let attempt = 0; attempt < 20; attempt++) {
        const candidate = weightedPick(forcedPool, a => a.weight || 10);
        if (validateAtom(candidate, {
          capabilities, acceptedAtoms: acceptedAtoms.slice(0, -1), occupiedBodyParts,
          coveredBodyParts, removedBodyParts, establishedStates, heroesUsed,
          preserveCharacter, atmosphereCount, backgroundCount, atmoCap, bgCap, pieceRarity,
        })) {
          forcedPick = candidate;
          break;
        }
      }

      if (forcedPick) {
        acceptedAtoms[acceptedAtoms.length - 1] = forcedPick;
        traits[lastCategory] = forcedPick.label;
        // Re-add constraint tracking
        for (const bp of (forcedPick.body_parts || [])) occupiedBodyParts.add(bp);
        for (const bp of (forcedPick.covers || [])) coveredBodyParts.add(bp);
        for (const bp of (forcedPick.removes || [])) removedBodyParts.add(bp);
        if (forcedPick.is_hero) heroesUsed.add(forcedPick.id);
        console.log(`[NFT-ENGINE] Tier floor enforced: swapped ${lastAtom.id} → ${forcedPick.id} (${forcedPick.tier})`);
      } else {
        console.warn(`[NFT-ENGINE] Tier floor enforcement failed: no valid ${pieceRarity} atom found in ${lastCategory}`);
      }
    }
  }

  return {
    atoms: acceptedAtoms.map(a => ({
      id: a.id,
      category: a.category,
      label: a.label,
      fragment: a.fragment,
      tier: a.tier,
      is_chaos: a.is_chaos,
      is_hero: a.is_hero,
      safety_risk: a.safety_risk,
    })),
    traits,
  };
}

// ─── Conflict Resolution (Section 5) ────────────────────────────────────────────

function validateAtom(atom, ctx) {
  const {
    capabilities, acceptedAtoms, occupiedBodyParts, coveredBodyParts,
    removedBodyParts, establishedStates, heroesUsed, preserveCharacter,
    atmosphereCount, backgroundCount, atmoCap, bgCap,
  } = ctx;

  // 1. Capability requirements
  for (const req of (atom.requires || [])) {
    if (!capabilities[req]) return false;
  }

  // 1b. Hand requirement — atoms that need a held/raised hand only fire
  // when the scanner actually saw hands. Without this guard, "holding a
  // champagne flute near the lips" gets accepted on a hand-less Pikachu
  // and Gemini hallucinates a hand, drifting the pose.
  if (atom.requires_hand && !capabilities.has_visible_hands) {
    return false;
  }

  // 2. Category conflict
  for (const conflict of (atom.conflicts_with || [])) {
    if (acceptedAtoms.some(a => a.category === conflict)) return false;
    if (acceptedAtoms.some(a => a.id === conflict)) return false;
  }

  // 3. Body part occupation
  for (const bp of (atom.body_parts || [])) {
    if (occupiedBodyParts.has(bp)) return false;
  }

  // 4. Covered regions
  for (const bp of (atom.body_parts || [])) {
    if (coveredBodyParts.has(bp)) return false;
  }

  // 5. Removed regions
  for (const bp of (atom.body_parts || [])) {
    if (removedBodyParts.has(bp)) return false;
  }

  // 6. State conflicts
  for (const st of (atom.states_requires || [])) {
    // Check if any established state contradicts
    const opposites = {
      mouth_open: 'mouth_closed', mouth_closed: 'mouth_open',
      eyes_open: 'eyes_closed', eyes_closed: 'eyes_open',
      calm_expression: 'aggressive_expression', aggressive_expression: 'calm_expression',
    };
    if (opposites[st] && establishedStates.has(opposites[st])) return false;
  }
  for (const st of (atom.states_prohibits || [])) {
    if (establishedStates.has(st)) return false;
  }

  // 7. Hero constraint — max 1 per collection per category
  if (atom.is_hero && heroesUsed.has(atom.id)) return false;

  // 8. Atmosphere cap
  if ((atom.body_parts || []).includes('atmosphere') && atmosphereCount >= atmoCap) return false;

  // 9. Background cap
  if ((atom.body_parts || []).includes('background') && backgroundCount >= bgCap) return false;

  // 10. Character lock override
  if (atom.overrides_character_lock && preserveCharacter) return false;

  return true;
}

// ─── Tier Floor Check ───────────────────────────────────────────────────────────

/**
 * Check if a set of atoms meets the tier floor for a given piece rarity.
 */
function meetsTierFloor(atoms, pieceRarity) {
  if (pieceRarity === 'common') return true;
  const tierRank = { common: 0, uncommon: 1, rare: 2, legendary: 3 };
  const requiredRank = tierRank[pieceRarity];
  return atoms.some(a => tierRank[a.tier] >= requiredRank);
}

// ─── Prompt Assembly (Section 7) ─────────────────────────────────────────────────

/**
 * Assemble the final Gemini prompt from theme + atoms + scanner facts.
 *
 * Target: 310-350 words. Compositional ordering matters.
 *
 * @param {Object} opts
 * @param {string} opts.themeSlug - theme slug from nft-themes.json
 * @param {Object[]} opts.atoms - sampled atoms (must have .fragment, .category)
 * @param {string} [opts.collectionName] - e.g. "$CROC Collection"
 * @param {number} [opts.pieceIndex] - piece number in collection
 * @param {number} [opts.totalPieces] - total collection size
 * @param {Object} [opts.capabilities] - scanner output (for BASELINE FACTS + framing pick)
 * @returns {string} Full prompt string
 */
function buildPromptForPiece({ themeSlug, atoms, collectionName, pieceIndex, totalPieces, capabilities }) {
  const theme = getTheme(themeSlug);

  // Sort atoms by compositional order
  const sorted = [...atoms].sort((a, b) => {
    const aIdx = COMPOSITION_ORDER.indexOf(a.category);
    const bIdx = COMPOSITION_ORDER.indexOf(b.category);
    return (aIdx === -1 ? 99 : aIdx) - (bIdx === -1 ? 99 : bIdx);
  });

  const sections = [];

  // 1. BASELINE FACTS — what the reference looks like
  const baselineFacts = buildBaselineFacts(capabilities);
  if (baselineFacts) sections.push(baselineFacts);

  // 2. Identity lock
  sections.push(IDENTITY_LOCK);

  // 3. Pose lock
  sections.push(POSE_LOCK);

  // 4. Style lock — preserves baseline rendering
  sections.push(STYLE_LOCK);

  // 5. Framing lock — depends on baseline
  const isFullBody = capabilities?.is_full_character === true;
  sections.push(isFullBody ? FRAMING_LOCK_FULL_BODY : FRAMING_LOCK_PORTRAIT);

  // 6. Compositing directive
  sections.push(COMPOSITING_DIRECTIVE);

  // 7. Theme vibe (no rendering medium — see nft-themes.json)
  if (theme?.vibe_prefix) sections.push(theme.vibe_prefix);

  // 8. Description intro
  if (collectionName && pieceIndex !== undefined && totalPieces) {
    sections.push(`This is piece #${pieceIndex + 1} of ${totalPieces} in the ${collectionName} collection. Add the following atoms to the locked mascot:`);
  }

  // 9. Atom fragments in compositional order, normalized to strip style leaks
  if (sorted.length > 0) {
    const fragments = sorted.map(a => normalizeAtomFragment(a.fragment));
    const assembled = fragments.join('. Additionally, ');
    sections.push(assembled + '.');
  }

  // 10. Theme vibe close (much shorter than the old style_suffix)
  if (theme?.vibe_suffix) sections.push(theme.vibe_suffix);

  // 11. Final reminder
  sections.push(FINAL_REMINDER);

  const prompt = sections.join('\n\n');

  // Warn if prompt exceeds target length
  const wordCount = prompt.split(/\s+/).length;
  if (wordCount > 500) {
    console.warn(`[NFT-ENGINE] Prompt long: ${wordCount} words (target ~400). Consider trimming fragments.`);
  }

  return prompt;
}

// ─── Piece Rarity Determination ─────────────────────────────────────────────────

const TIER_RANK = { common: 0, uncommon: 1, rare: 2, legendary: 3 };
const TIER_BY_RANK = ['common', 'uncommon', 'rare', 'legendary'];

/** Piece inherits the highest tier among its atoms. */
function determinePieceRarity(atomsArray) {
  if (!atomsArray || atomsArray.length === 0) return 'common';
  let maxRank = 0;
  for (const atom of atomsArray) {
    const rank = TIER_RANK[atom.tier] || 0;
    if (rank > maxRank) maxRank = rank;
  }
  return TIER_BY_RANK[maxRank];
}

// ─── Rarity Distribution Helpers ────────────────────────────────────────────────

const DEFAULT_RARITY_DIST = { common: 0.60, uncommon: 0.25, rare: 0.10, legendary: 0.05 };

/**
 * Calculate how many pieces of each rarity in a collection.
 */
function calculateRarityBuckets(totalPieces, distribution) {
  const dist = distribution || DEFAULT_RARITY_DIST;
  const buckets = {};
  let remaining = totalPieces;

  for (let i = TIER_ORDER.length - 1; i >= 0; i--) {
    const r = TIER_ORDER[i];
    if (i === 0) {
      buckets[r] = Math.max(0, remaining);
    } else {
      buckets[r] = Math.min(remaining, Math.max(1, Math.round(totalPieces * (dist[r] || 0))));
      remaining -= buckets[r];
    }
  }

  return buckets;
}

/**
 * Build a shuffled array of per-slot rarities.
 */
function buildSlotRarities(totalPieces, distribution) {
  const buckets = calculateRarityBuckets(totalPieces, distribution);
  const pool = [];
  for (const r of TIER_ORDER) {
    for (let i = 0; i < buckets[r]; i++) pool.push(r);
  }
  // Fisher-Yates shuffle
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool;
}

module.exports = {
  sampleAtomsForPiece,
  buildPromptForPiece,
  determinePieceRarity,
  meetsTierFloor,
  calculateRarityBuckets,
  buildSlotRarities,
  getTheme,
  getAllThemes,
  IDENTITY_LOCK,
  POSE_LOCK,
  STYLE_LOCK,
  FRAMING_LOCK_FULL_BODY,
  FRAMING_LOCK_PORTRAIT,
  COMPOSITING_DIRECTIVE,
  FINAL_REMINDER,
  buildBaselineFacts,
  normalizeAtomFragment,
  CATEGORIES,
  COMPOSITION_ORDER,
  TIER_MATRIX,
  DEFAULT_RARITY_DIST,
};
