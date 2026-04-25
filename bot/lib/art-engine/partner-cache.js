// Public stub. Partner logo cache not included in this demo repo.
// See docs/art-engine.md for architecture details.
function notIncluded(method) {
  throw new Error(`[katapult-public] Art-engine method '${method}' not included in public demo. See docs/art-engine.md`);
}
module.exports = {
  getPartnerLogo: () => notIncluded('getPartnerLogo'),
  cachePartnerLogo: () => notIncluded('cachePartnerLogo'),
  // Boot-safe no-op so bot/index.js can call this on startup without crashing.
  // Real implementation purges expired logos from the partner-logo storage bucket.
  purgeExpiredPartnerLogos: async () => 0,
};
