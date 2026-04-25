// Public stub. The production scene library is not included in this demo repo.
// See docs/buybot-engine.md for architecture details.
const SCENE_NAMES = ['button_slam', 'power_up', 'meteor_strike', 'gold_rush', 'rally_cry', 'titan_rise', 'money_reign', 'rocket_launch', 'supercar'];
function notIncluded(method) {
  throw new Error(`[katapult-public] Scene library method '${method}' not included in public demo. See docs/buybot-engine.md`);
}
module.exports = {
  getScene: (id) => notIncluded(`getScene(${id})`),
  listScenes: () => SCENE_NAMES.slice(),
  getRandomScene: () => notIncluded('getRandomScene'),
  assemblePrompt: () => notIncluded('assemblePrompt'),
};
