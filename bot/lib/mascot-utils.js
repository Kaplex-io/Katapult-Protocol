// bot/lib/mascot-utils.js
// Centralized mascot type detection — single source of truth
// Used by: buybot-art.js, video-engine-v2.js, batch-generator.js, video-combo-engine.js

const MASCOT_TYPES = ['character', 'animal', 'mascot', 'creature'];

/**
 * Returns true if the token has a character/animal/mascot logo (renders as hero).
 * Returns false if it's a text/abstract/geometric logo (gets archetype instead).
 */
function isMascotType(type) {
  return MASCOT_TYPES.includes((type || '').toLowerCase());
}

module.exports = { isMascotType, MASCOT_TYPES };
