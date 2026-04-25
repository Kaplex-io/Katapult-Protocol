// Public stub. Scene pools not included in public demo.
// See docs/art-engine.md for architecture details.
function notIncluded(key) {
  throw new Error(`[katapult-public] Scene pool '${key}' not included in public demo. See docs/art-engine.md`);
}
module.exports = new Proxy({
  SCENE_POOLS: {},
  WELCOME_SCENES: {},
}, { get: (target, key) => (key in target ? target[key] : (() => notIncluded(String(key)))) });
