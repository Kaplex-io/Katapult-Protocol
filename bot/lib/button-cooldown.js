// bot/lib/button-cooldown.js
// Global per-user, per-action cooldown for inline button callbacks.
//
// Prevents users from spam-tapping the same kind of button to trigger
// duplicate Gemini calls, duplicate votes, duplicate SOL charges, etc.
//
// The dedup at index.js line 1007 already rejects the EXACT SAME
// callback query ID twice; this module sits above that and throttles
// how fast a user can trigger the same ACTION CLASS across different
// buttons (e.g. two different regen buttons 500ms apart).

const COOLDOWN_MS = {
  default:  2000,   // 2s — catch-all for cheap actions
  regen:    3000,   // 3s — every regen costs Gemini credits
  vote:     5000,   // 5s — prevents vote-spam on the same card
  boost:    10000,  // 10s — SOL payment flow
  animate:  5000,   // 5s — video animate is expensive
  upgrade:  10000,  // 10s — subscription payment
  welcome:  1500,   // 1.5s — welcome pack button flow (fast paced)
};

const cooldowns = new Map(); // key: `${userId}_${action}` -> lastTimestamp

function checkCooldown(userId, action) {
  if (!userId || !action) return { blocked: false };
  const bucket = COOLDOWN_MS[action] || COOLDOWN_MS.default;
  const key = `${userId}_${action}`;
  const now = Date.now();
  const last = cooldowns.get(key);

  if (last) {
    const remaining = bucket - (now - last);
    if (remaining > 0) {
      return {
        blocked: true,
        remainingMs: remaining,
        remainingSec: Math.max(1, Math.ceil(remaining / 1000)),
      };
    }
  }

  cooldowns.set(key, now);
  return { blocked: false };
}

// Map callback_data prefixes to cooldown action buckets.
// Callbacks not listed here fall through and are NOT cooldown-gated
// (navigation, info screens, settings toggles, cancels).
function actionFor(data) {
  if (!data) return null;

  // regen family — art, welcome pack, video still regen
  if (data.startsWith('wp_regen')) return 'regen';
  if (data.startsWith('vid_regen:')) return 'regen';
  if (data.startsWith('vid_quickregen:')) return 'regen';
  if (data.startsWith('artrand_')) return 'regen';

  // vote family — only the actual cast, not the picker
  if (data.startsWith('vote_') && data !== 'vote_pick') return 'vote';

  // boost family — SOL payment flows
  if (data.startsWith('boost_') && data !== 'boost_cancel') return 'boost';
  if (data.startsWith('boost:')) return 'boost';
  if (data.startsWith('boostverify:')) return 'boost';

  // animate family — video generation
  if (data.startsWith('vid_animate:')) return 'animate';
  if (data.startsWith('vid_motion:')) return 'animate';

  // upgrade / premium payment flows
  if (data.startsWith('upgrade:')) return 'upgrade';
  if (data.startsWith('upgradeverify:')) return 'upgrade';
  if (data.startsWith('usersub:')) return 'upgrade';
  if (data.startsWith('usersubverify:')) return 'upgrade';

  // welcome pack flow
  if (data.startsWith('wp_keep') || data.startsWith('wp_skip')) return 'welcome';

  // nft heart — same bucket as vote (5s cooldown)
  if (data.startsWith('nft_heart:')) return 'vote';

  // everything else — no cooldown gate
  return null;
}

// GC stale entries every 5 min so the Map doesn't grow unbounded.
// Anything older than 60s is safe to drop (longest bucket is 10s).
setInterval(() => {
  const now = Date.now();
  for (const [key, t] of cooldowns.entries()) {
    if (now - t > 60_000) cooldowns.delete(key);
  }
}, 5 * 60 * 1000);

module.exports = { checkCooldown, actionFor, COOLDOWN_MS };
