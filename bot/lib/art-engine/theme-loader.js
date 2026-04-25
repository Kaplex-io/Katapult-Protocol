// Public stub. Theme loader not included in this demo repo.
// See docs/art-engine.md for architecture details.
function notIncluded(method) {
  throw new Error(`[katapult-public] Art-engine method '${method}' not included in public demo. See docs/art-engine.md`);
}
module.exports = {
  CATEGORY_INFO: {},
  getCategories: () => [],
  getThemesForCategory: () => [],
  getDisplayName: (slug) => slug,
  getThemeInfo: () => notIncluded('getThemeInfo'),
  getRandomText: () => notIncluded('getRandomText'),
};
