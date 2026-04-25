// Ephemeral in-memory state for the demo bot.
// Sessions die on restart by design — users just /demo again.

const sessions = new Map();
const rateBuckets = new Map();

const RATE_LIMIT_PER_HOUR = 5;
const RATE_WINDOW_MS = 60 * 60 * 1000;
const SESSION_IDLE_MS = 30 * 60 * 1000;

function sessionKey(chatId, userId) {
  return `${chatId}:${userId}`;
}

function getSession(chatId, userId) {
  return sessions.get(sessionKey(chatId, userId)) || null;
}

function setSession(chatId, userId, patch) {
  const key = sessionKey(chatId, userId);
  const existing = sessions.get(key) || {};
  const next = { ...existing, ...patch, updatedAt: Date.now() };
  sessions.set(key, next);
  return next;
}

function clearSession(chatId, userId) {
  sessions.delete(sessionKey(chatId, userId));
}

function checkRate(userId) {
  const now = Date.now();
  const bucket = (rateBuckets.get(userId) || []).filter(ts => now - ts < RATE_WINDOW_MS);
  if (bucket.length >= RATE_LIMIT_PER_HOUR) {
    const oldest = bucket[0];
    const resetMs = RATE_WINDOW_MS - (now - oldest);
    return { allowed: false, resetMs, used: bucket.length };
  }
  return { allowed: true, used: bucket.length, remaining: RATE_LIMIT_PER_HOUR - bucket.length };
}

function recordUse(userId) {
  const now = Date.now();
  const bucket = (rateBuckets.get(userId) || []).filter(ts => now - ts < RATE_WINDOW_MS);
  bucket.push(now);
  rateBuckets.set(userId, bucket);
}

setInterval(() => {
  const now = Date.now();
  for (const [key, sess] of sessions.entries()) {
    if (now - (sess.updatedAt || 0) > SESSION_IDLE_MS) sessions.delete(key);
  }
  for (const [userId, bucket] of rateBuckets.entries()) {
    const fresh = bucket.filter(ts => now - ts < RATE_WINDOW_MS);
    if (fresh.length === 0) rateBuckets.delete(userId);
    else rateBuckets.set(userId, fresh);
  }
}, 5 * 60 * 1000).unref();

module.exports = {
  getSession,
  setSession,
  clearSession,
  checkRate,
  recordUse,
  RATE_LIMIT_PER_HOUR,
};
