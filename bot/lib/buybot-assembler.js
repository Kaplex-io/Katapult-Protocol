// Public stub. Production Core 2 buybot prompt assembler (Gemini prompt
// composition for buy alerts) is not included in this demo repo.
// See docs/buybot-engine.md for architecture details.
function notIncluded(method) {
  throw new Error(`[katapult-public] Buybot assembler method '${method}' not included in public demo. See docs/buybot-engine.md`);
}
module.exports = {
  CAMERAS: [],
  LIGHTING: [],
  ATMOSPHERES: [],
  EFFECTS: [],
  TIMES: [],
  pickFromTags: () => notIncluded('pickFromTags'),
  pickMultipleFromTags: () => notIncluded('pickMultipleFromTags'),
  assemble: () => notIncluded('assemble'),
};
