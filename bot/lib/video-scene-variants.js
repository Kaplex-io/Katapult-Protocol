// Public stub. Video scene variants library not included in this demo repo.
// See docs/architecture.md for an overview.
function notIncluded(method) {
  throw new Error(`[katapult-public] Video scene variant '${method}' not included in public demo. See docs/architecture.md`);
}
module.exports = {
  getRandomVariant: () => notIncluded('getRandomVariant'),
  getRandomArchetype: () => notIncluded('getRandomArchetype'),
  TIER_TEXT: {},
  TIER_TEXT_LOWER: {},
};
