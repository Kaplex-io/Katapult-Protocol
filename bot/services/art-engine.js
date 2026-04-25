// Public stub. Production art engine (compositing, watermarking, ad logic)
// is not included in this demo repo. See docs/art-engine.md for architecture.
//
// Boot-time / health-check methods are safe no-ops so the bot can start.
// Real generation methods throw a clear "not included" error when invoked.
function notIncluded(method) {
  throw new Error(`[katapult-public] Art-engine service method '${method}' not included in public demo. See docs/art-engine.md`);
}
module.exports = {
  // --- Compositing / generation (throw — proprietary) ---
  compositeCard: () => notIncluded('compositeCard'),
  compositeVoteCard: () => notIncluded('compositeVoteCard'),
  watermarkRawArt: () => notIncluded('watermarkRawArt'),
  composite: () => notIncluded('composite'),
  watermark: () => notIncluded('watermark'),
  generateArt: () => notIncluded('generateArt'),

  // --- Boot-safe / hot-path no-ops ---
  // Called by buy-card / health checks — must not throw at boot.
  getActiveAd: () => null,
  checkDailyCap: async () => ({ ok: true, remaining: 999 }),
  logGeneration: async () => {},
  cacheTokenLogo: async () => null,
  getVoteCardBackground: () => null,
};
