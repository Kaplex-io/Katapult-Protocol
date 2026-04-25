// Public stub. Raid theme content is not included in this demo repo.
const THEMES = ['war_room', 'cyber_ops', 'street_takeover', 'the_trenches', 'viking_raid', 'x_hq_takeover'];
const STAGE_LABELS = { early: 'Early', building: 'Building', surging: 'Surging', peak: 'Peak', closing: 'Closing' };
function notIncluded(method) {
  throw new Error(`[katapult-public] Raid themes method '${method}' not included in public demo. See docs/raid-engine.md`);
}
module.exports = {
  STAGE_LABELS,
  listThemes: () => THEMES.slice(),
  getTheme: (id) => notIncluded(`getTheme(${id})`),
  getThemePrompts: () => notIncluded('getThemePrompts'),
  getRaidStage: () => notIncluded('getRaidStage'),
  getCtaCard: () => notIncluded('getCtaCard'),
  getCtaSlots: () => notIncluded('getCtaSlots'),
  getAvailableThemes: () => notIncluded('getAvailableThemes'),
  canUseRaidTheme: () => notIncluded('canUseRaidTheme'),
  loadThemePrompts: () => notIncluded('loadThemePrompts'),
};
