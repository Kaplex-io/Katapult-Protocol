// Public stub. Inline message templates not included in public demo.
function notIncluded(key) {
  throw new Error(`[katapult-public] Template '${key}' not included in public demo.`);
}
module.exports = new Proxy({
  getTemplate: () => notIncluded('getTemplate'),
  getTemplatesByCategory: () => notIncluded('getTemplatesByCategory'),
  getRandomTemplate: () => notIncluded('getRandomTemplate'),
  getTextFromPool: () => notIncluded('getTextFromPool'),
  getCoreTemplates: () => notIncluded('getCoreTemplates'),
}, { get: (target, key) => target[key] || (() => notIncluded(String(key))) });
