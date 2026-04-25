// Public stub. NFT trait catalog (style + trait prompts used in NFT v1
// generation) is not included in this demo repo.
// See docs/nft-system.md for architecture details.
function notIncluded(method) {
  throw new Error(`[katapult-public] NFT traits method '${method}' not included in public demo. See docs/nft-system.md`);
}
const RARITY_PRESETS = {
  standard: { common: 60, uncommon: 25, rare: 12, legendary: 3 },
};
const RARITY_EMOJI = { common: '⬜', uncommon: '🟩', rare: '🟦', legendary: '🟨' };
const RARITY_LABEL = { common: 'Common', uncommon: 'Uncommon', rare: 'Rare', legendary: 'Legendary' };
module.exports = {
  BASE_STYLES: [],
  PREMIUM_STYLES: [],
  RARITY_PRESETS,
  RARITY_EMOJI,
  RARITY_LABEL,
  getAllStyles: () => [],
  getStyleById: () => notIncluded('getStyleById'),
  rollTraits: () => notIncluded('rollTraits'),
  buildTraitPrompt: () => notIncluded('buildTraitPrompt'),
  buildMetadata: () => notIncluded('buildMetadata'),
};
