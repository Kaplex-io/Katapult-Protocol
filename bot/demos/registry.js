// bot/demos/registry.js
// Demo scene registry: name -> dynamically-required entry module.
// Scenes land in Commits 2-4. Unknown/unimplemented names resolve to null
// so the handler can respond without crashing.

const fs = require('fs');
const path = require('path');

const DEMOS = {
  pitch:  { label: 'pitch (2-3 min)',             entry: './scenes/pitch' },
  full:   { label: 'full walkthrough (4-5 min)',  entry: './scenes/full' },
  buybot: { label: 'buybot alerts',               entry: './scenes/buybot' },
  voting: { label: 'voting + leaderboard',        entry: './scenes/voting' },
  raid:   { label: 'raid with stages',            entry: './scenes/raid' },
  art:    { label: 'art engine',                  entry: './scenes/art' },
};

function getScene(name) {
  const info = DEMOS[name];
  if (!info) return null;
  const absPath = path.resolve(__dirname, info.entry + '.js');
  if (!fs.existsSync(absPath)) return null;
  try {
    const mod = require(info.entry);
    return typeof mod.run === 'function' ? mod.run : null;
  } catch (e) {
    console.error('[DEMO] scene load failed:', name, e.message);
    return null;
  }
}

function menuLines() {
  return Object.entries(DEMOS).map(([name, info]) => `/demo ${name} — ${info.label}`);
}

module.exports = { DEMOS, getScene, menuLines };
