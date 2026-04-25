// Public stub. Production raid art prompt assembler is not included in this
// demo repo. See docs/raid-engine.md for architecture details.
function notIncluded(method) {
  throw new Error(`[katapult-public] Raid assembler method '${method}' not included in public demo. See docs/raid-engine.md`);
}
module.exports = {
  assembleRaidPrompt: () => notIncluded('assembleRaidPrompt'),
  assemble: () => notIncluded('assemble'),
};
