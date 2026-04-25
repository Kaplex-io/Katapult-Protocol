// bot/lib/short-token.js
// Ephemeral short-id <-> long-id mapping for callback_data payloads.
//
// Telegram silently truncates callback_data at 64 bytes, which breaks any
// callback that needs to carry a UUID plus other fields (e.g. arttext:
// carries ticker + theme + choice + partnerCacheId, and the UUID alone
// eats 36 of the 64 bytes).
//
// Instead of packing full UUIDs into callbacks, callers mint a short token
// (8 hex chars = 4 bytes of entropy) that resolves back to the full ID via
// an in-memory Map with a 10-minute TTL. Handlers look up the full ID at
// click time and continue with the original flow.

const crypto = require('crypto');

const TTL_MS = 10 * 60 * 1000; // 10 min — plenty for a user to tap a button
const tokens = new Map(); // shortId -> { fullId, expiresAt }

function mintToken(fullId) {
  if (!fullId) return null;
  // Reuse an existing unexpired token if we already have one for this fullId
  for (const [short, v] of tokens.entries()) {
    if (v.fullId === fullId && v.expiresAt > Date.now()) return short;
  }
  const short = crypto.randomBytes(4).toString('hex'); // 8 hex chars
  tokens.set(short, { fullId, expiresAt: Date.now() + TTL_MS });
  return short;
}

function resolveToken(shortId) {
  if (!shortId) return null;
  const entry = tokens.get(shortId);
  if (!entry) return null;
  if (entry.expiresAt < Date.now()) {
    tokens.delete(shortId);
    return null;
  }
  return entry.fullId;
}

// Periodic GC — called from bot startup to clean expired entries
function gcTokens() {
  const now = Date.now();
  for (const [short, v] of tokens.entries()) {
    if (v.expiresAt < now) tokens.delete(short);
  }
}
setInterval(gcTokens, 5 * 60 * 1000);

module.exports = { mintToken, resolveToken };
