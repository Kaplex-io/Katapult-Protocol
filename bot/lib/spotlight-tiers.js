// bot/lib/spotlight-tiers.js
// Tier thresholds and prompt templates for Katapult Spotlight

// ─── Tier thresholds ────────────────────────────────────────────────────────

const TIERS = {
  TEXT:      { id: 0, min: 100,   max: 499,   badge: '👀', label: 'Notable' },
  T1:       { id: 1, min: 500,   max: 4999,  badge: '⭐', label: 'Spotlight' },
  T2:       { id: 2, min: 5000,  max: 24999, badge: '🔥', label: 'Epic' },
  T3:       { id: 3, min: 25000, max: Infinity, badge: '👑', label: 'Legendary' },
};

function getTier(followerCount) {
  if (followerCount >= TIERS.T3.min) return TIERS.T3;
  if (followerCount >= TIERS.T2.min) return TIERS.T2;
  if (followerCount >= TIERS.T1.min) return TIERS.T1;
  if (followerCount >= TIERS.TEXT.min) return TIERS.TEXT;
  return null; // below threshold — no alert
}

// ─── Follower milestones ────────────────────────────────────────────────────

const MILESTONES = [100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000, 100000];

function getNewMilestone(previousCount, currentCount) {
  for (let i = MILESTONES.length - 1; i >= 0; i--) {
    if (currentCount >= MILESTONES[i] && previousCount < MILESTONES[i]) {
      return MILESTONES[i];
    }
  }
  return null;
}

// ─── Art prompt templates ───────────────────────────────────────────────────
// Each tier has multiple variants for variety.  The placeholders:
//   {mascot} — replaced with the token's DNA mascot description
// Reference images are passed separately as inlineData to Gemini.

const PROMPTS = {
  1: [
    'Two characters meeting in a neon-lit cyberpunk alley. Character 1 is inspired by the first reference image. Character 2 is {mascot}. They clasp hands as new allies, emerald green energy flowing between them. Cinematic lighting, clean composition, celebration energy. Dark cyberpunk aesthetic, square 1:1 aspect ratio.',
    'A celebratory scene in a futuristic plaza. On one side, a figure inspired by the first reference image. On the other, {mascot}. They stand together as allies, holographic confetti and teal light swirling around them. Cinematic lighting, moderate intensity, dark cyberpunk aesthetic, square 1:1 aspect ratio.',
    'Two characters facing each other on a neon bridge over a digital river. Character 1 draws from the first reference image. Character 2 is {mascot}. Green energy arcs between their outstretched hands. Clean, vibrant, celebratory mood. Dark cyberpunk aesthetic, square 1:1 aspect ratio.',
    'A neon-lit rooftop meeting between two figures. One inspired by the first reference image, the other is {mascot}. They bump fists as sparks of emerald light fly. City skyline glowing behind them. Cinematic lighting, dark cyberpunk aesthetic, square 1:1 aspect ratio.',
  ],
  2: [
    'An epic alliance forming between two powerful figures in a dramatic cyberpunk arena. Figure 1 draws from the first reference image. Figure 2 is {mascot}. Lightning and energy crackling between them as they join forces. Dramatic god rays, particle effects, intense cinematic atmosphere. Dark cyberpunk aesthetic, square 1:1 aspect ratio.',
    'Two titans standing in a storm of digital energy. Titan 1 is inspired by the first reference image. Titan 2 is {mascot}. Their powers surge and combine, sending shockwaves across a neon-lit battlefield. Dramatic volumetric lighting, epic scale. Dark cyberpunk aesthetic, square 1:1 aspect ratio.',
    'A cinematic face-off turned alliance in a towering cyberpunk cathedral. On one side, a warrior inspired by the first reference image. On the other, {mascot}. They raise their arms together as golden and teal energy explodes outward. God rays, dramatic shadows. Dark cyberpunk aesthetic, square 1:1 aspect ratio.',
    'Two legendary figures in a cyberpunk colosseum. Figure 1 embodies the first reference image. Figure 2 is {mascot}. Electric arcs and neon fire swirl as they unite. Crowd silhouettes in the background cheering. Dramatic atmosphere, cinematic. Dark cyberpunk aesthetic, square 1:1 aspect ratio.',
  ],
  3: [
    'A legendary convergence of two titans in a cosmic cyberpunk cathedral of light. Titan 1 embodies the first reference image. Titan 2 is {mascot}. Reality warps around them as their powers combine. Golden and emerald energy, volumetric light, epic scale, the most dramatic scene imaginable. Dark cyberpunk aesthetic, square 1:1 aspect ratio.',
    'Two god-like figures ascending in a vortex of cosmic energy. One channels the essence of the first reference image. The other is {mascot}. Stars and nebulae swirl between them as their alliance reshapes the universe. Maximum intensity, legendary scale, volumetric lighting. Dark cyberpunk aesthetic, square 1:1 aspect ratio.',
    'The ultimate union — two cosmic titans merging power in an infinite neon void. Titan 1 is inspired by the first reference image. Titan 2 is {mascot}. Space-time fractures around them, golden light exploding outward, reality bending at the seams. Maximum dramatic intensity. Dark cyberpunk aesthetic, square 1:1 aspect ratio.',
  ],
  milestone: [
    'A triumphant celebration scene — {mascot} standing atop a glowing pedestal in a neon cyberpunk city. Holographic numbers "{count}" floating above. Confetti, fireworks, golden light radiating outward. Epic celebration energy. Dark cyberpunk aesthetic, square 1:1 aspect ratio.',
    '{mascot} raising a fist in victory as a massive holographic counter displays "{count}". Neon fireworks explode in the background of a cyberpunk skyline. Celebration energy, volumetric light, epic scale. Dark cyberpunk aesthetic, square 1:1 aspect ratio.',
  ],
};

function getRandomPrompt(tier) {
  const variants = PROMPTS[tier];
  if (!variants || variants.length === 0) return null;
  return variants[Math.floor(Math.random() * variants.length)];
}

function getMilestonePrompt() {
  const variants = PROMPTS.milestone;
  return variants[Math.floor(Math.random() * variants.length)];
}

function formatCount(n) {
  if (n >= 100000) return `${(n / 1000).toFixed(0)}K`;
  if (n >= 10000) return `${(n / 1000).toFixed(1)}K`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(n);
}

module.exports = {
  TIERS,
  getTier,
  MILESTONES,
  getNewMilestone,
  PROMPTS,
  getRandomPrompt,
  getMilestonePrompt,
  formatCount,
};
