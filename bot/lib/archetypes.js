// Public stub. Production archetype catalog (character descriptions used in
// AI prompt assembly) is not included in this demo repo.
// See docs/art-engine.md for architecture details.
function notIncluded(method) {
  throw new Error(`[katapult-public] Archetype method '${method}' not included in public demo. See docs/art-engine.md`);
}
const ARCHETYPES = [];
module.exports = {
  ARCHETYPES,
  getArchetypeByIndices: () => notIncluded('getArchetypeByIndices'),
  getRandomArchetype: () => notIncluded('getRandomArchetype'),
};
