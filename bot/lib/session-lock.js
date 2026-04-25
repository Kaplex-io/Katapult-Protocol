// bot/lib/session-lock.js
// Shared session timeout + concurrent admin lock system
// Used by gate wizard, buybot threshold, buybot upload, artevent

const SESSION_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes

// Per-group command locks: key = `${groupId}:${command}` → { adminId, startedAt }
const groupLocks = new Map();

// Per-user DM sessions with expiry: key = userId → { ...data, expiresAt }
// (Each module manages its own session map, this provides helpers)

/**
 * Try to acquire a per-group lock for a command.
 * Returns { ok: true } or { ok: false, adminId, message }
 */
function acquireLock(groupId, command, adminId) {
  const key = `${groupId}:${command}`;
  const existing = groupLocks.get(key);

  if (existing) {
    // Check if expired
    if (Date.now() - existing.startedAt > SESSION_TIMEOUT_MS) {
      groupLocks.delete(key);
    } else if (existing.adminId !== adminId) {
      return {
        ok: false,
        adminId: existing.adminId,
        message: '⚠️ Setup already in progress by another admin. Try again later.',
      };
    }
    // Same admin re-entering — allow (refreshes lock)
  }

  groupLocks.set(key, { adminId, startedAt: Date.now() });
  return { ok: true };
}

/**
 * Release a per-group lock
 */
function releaseLock(groupId, command) {
  groupLocks.delete(`${groupId}:${command}`);
}

/**
 * Add expiry to a session entry. Returns the session data with expiresAt.
 */
function withExpiry(sessionData) {
  return { ...sessionData, expiresAt: Date.now() + SESSION_TIMEOUT_MS };
}

/**
 * Check if a session has expired
 */
function isExpired(session) {
  return session?.expiresAt && Date.now() > session.expiresAt;
}

// Cleanup expired locks every 10 minutes
setInterval(() => {
  const now = Date.now();
  for (const [key, lock] of groupLocks.entries()) {
    if (now - lock.startedAt > SESSION_TIMEOUT_MS) groupLocks.delete(key);
  }
}, 10 * 60 * 1000);

module.exports = { acquireLock, releaseLock, withExpiry, isExpired, SESSION_TIMEOUT_MS };
