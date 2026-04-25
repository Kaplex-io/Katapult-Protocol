// Public stub. Video combo engine logic not included in this demo repo.
// See docs/architecture.md for an overview.
function notIncluded(method) {
  throw new Error(`[katapult-public] Video combo engine method '${method}' not included in public demo. See docs/architecture.md`);
}
module.exports = {
  pickComboForVariant: () => notIncluded('pickComboForVariant'),
};
