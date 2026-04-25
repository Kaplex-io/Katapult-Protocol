// bot/lib/prompt-tier-map.js
// Maps alert tier → prompt intensity tier so the top active tier always gets T4 (most epic)

const TIER_MAP = {
  2: { 1: [1, 2], 2: [3, 4] },  // Both tiers get variety from two intensity levels
  3: { 1: 1, 2: 3, 3: 4 },
  4: { 1: 1, 2: 2, 3: 3, 4: 4 },
};

/**
 * Maps an alert tier to a prompt intensity tier based on how many tiers are active.
 * The top active tier ALWAYS maps to T4 prompts (most epic).
 * The bottom active tier maps to T1 or T2.
 *
 * @param {number} alertTier - The tier this buy landed in (1-based, within tiersActive range)
 * @param {number} tiersActive - How many tiers the group has (2, 3, or 4)
 * @returns {number} - The prompt tier to use (1-4)
 */
function mapPromptTier(alertTier, tiersActive) {
  const map = TIER_MAP[tiersActive] || TIER_MAP[4];
  const mapped = map[alertTier] || alertTier;
  // If mapped to an array, randomly pick one (e.g. free top tier → T3 or T4)
  if (Array.isArray(mapped)) return mapped[Math.floor(Math.random() * mapped.length)];
  return mapped;
}

module.exports = { mapPromptTier };
