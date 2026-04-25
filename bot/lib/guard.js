// bot/lib/guard.js
// Protection layer: rate limiting, art queue, vote cache, callback dedup, DB health gate
// All in-memory — zero DB calls for rejection

const { isHealthy } = require('./supabase');

// ============================================
// 1. RATE LIMITER — per user per command
// ============================================

const rateLimits = new Map(); // key: `${userId}_${command}` → { count, windowStart }

const RATE_CONFIGS = {
  art:         { max: 5,  windowMs: 60_000 },   // 5 per minute
  video:       { max: 3,  windowMs: 60_000 },   // 3 per minute — video burns more credits than art
  vote:        { max: 10, windowMs: 60_000 },   // 10 per minute
  leaderboard: { max: 5,  windowMs: 30_000 },   // 5 per 30s
  submit:      { max: 3,  windowMs: 60_000 },   // 3 per minute
  score:       { max: 5,  windowMs: 30_000 },   // 5 per 30s
  default:     { max: 10, windowMs: 60_000 },   // fallback
};

function checkRateLimit(userId, command) {
  const config = RATE_CONFIGS[command] || RATE_CONFIGS.default;
  const key = `${userId}_${command}`;
  const now = Date.now();
  const entry = rateLimits.get(key);

  if (!entry || now - entry.windowStart > config.windowMs) {
    rateLimits.set(key, { count: 1, windowStart: now });
    return { allowed: true };
  }

  if (entry.count >= config.max) {
    const retryIn = Math.ceil((config.windowMs - (now - entry.windowStart)) / 1000);
    return { allowed: false, retryIn };
  }

  entry.count++;
  return { allowed: true };
}

// Cleanup stale entries every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateLimits) {
    if (now - entry.windowStart > 120_000) rateLimits.delete(key);
  }
}, 300_000);

// ============================================
// 2. ART GENERATION QUEUE — one at a time
// ============================================

const artQueue = [];
let artProcessing = false;
const MAX_QUEUE_SIZE = 15;

function enqueueArt(job) {
  return new Promise((resolve, reject) => {
    if (artQueue.length >= MAX_QUEUE_SIZE) {
      return reject(new Error('QUEUE_FULL'));
    }

    const position = artQueue.length + (artProcessing ? 1 : 0);
    artQueue.push({ job, resolve, reject });

    if (!artProcessing) {
      processArtQueue();
    }

    // Return queue position for status message
    resolve.__queuePosition = position;
  });
}

async function processArtQueue() {
  if (artProcessing || artQueue.length === 0) return;
  artProcessing = true;

  try {
    while (artQueue.length > 0) {
      const { job, resolve, reject } = artQueue.shift();
      try {
        const result = await job();
        resolve(result);
      } catch (e) {
        try { reject(e); } catch (e2) { console.warn('[GUARD] art queue reject:', e2.message); }
      }
      // Small delay between jobs to avoid rate limits
      if (artQueue.length > 0) await new Promise(r => setTimeout(r, 1000));
    }
  } finally {
    artProcessing = false;
    // If items were added while processing, restart
    if (artQueue.length > 0) processArtQueue();
  }
}

function getArtQueueStatus() {
  return {
    processing: artProcessing,
    queued: artQueue.length,
    position: artQueue.length + (artProcessing ? 1 : 0),
  };
}

// ============================================
// 3. VOTE COOLDOWN CACHE — skip DB for repeat votes
// ============================================

const voteCache = new Map(); // key: `${userId}_${listingId}` → timestamp
let voteCacheDate = new Date().toISOString().split('T')[0]; // tracks current day

function checkVoteCache(userId, listingId) {
  const key = `${userId}_${listingId}`;
  const cachedAt = voteCache.get(key);
  if (!cachedAt) return false;
  // Expire after 1 hour (matches hourly voting cooldown)
  if (Date.now() - cachedAt > 60 * 60 * 1000) {
    voteCache.delete(key);
    return false;
  }
  return true;
}

function setVoteCache(userId, listingId) {
  const key = `${userId}_${listingId}`;
  voteCache.set(key, Date.now());
}

// ============================================
// 4. CALLBACK DEDUP — prevent double-tap
// ============================================

const recentCallbacks = new Map(); // callbackId → timestamp
const CALLBACK_DEDUP_MS = 2000; // 2 second window

function isDuplicateCallback(callbackId) {
  const now = Date.now();
  if (recentCallbacks.has(callbackId)) {
    return true;
  }
  recentCallbacks.set(callbackId, now);
  return false;
}

// Cleanup old callback entries every 30 seconds
setInterval(() => {
  const now = Date.now();
  for (const [id, ts] of recentCallbacks) {
    if (now - ts > CALLBACK_DEDUP_MS * 2) recentCallbacks.delete(id);
  }
}, 30_000);

// ============================================
// 5. MIDDLEWARE WRAPPER
// ============================================

// ============================================
// 5. SUPABASE HEALTH GATE
// ============================================

const DB_DOWN_MSG = '⚠️ Database is temporarily unavailable. Your action has been noted — please try again in a minute.';

/**
 * Check if Supabase is healthy. Returns true if the command should proceed.
 * Sends a user-friendly message if down.
 */
async function dbHealthGate(bot, chatId) {
  if (isHealthy()) return true;
  await bot.sendMessage(chatId, DB_DOWN_MSG).catch(e => console.warn('[GUARD] DB down message failed:', e.message));
  return false;
}

// ============================================
// 6. MIDDLEWARE WRAPPERS
// ============================================

/**
 * Wrap a command handler with rate limiting + DB health gate.
 * Returns a function that checks rate limit before calling the handler.
 * If rate limited, sends a brief message and returns.
 */
function rateLimited(command, handler) {
  return async (bot, msg, ...args) => {
    const chatId = msg.chat?.id || msg.message?.chat?.id;

    // DB health gate — block commands that need supabase
    if (chatId && !await dbHealthGate(bot, chatId)) return;

    const userId = msg.from?.id || msg.message?.from?.id;
    if (!userId) return handler(bot, msg, ...args);

    const check = checkRateLimit(userId, command);
    if (!check.allowed) {
      if (chatId) {
        await bot.sendMessage(chatId, `⏳ Slow down! Try again in ${check.retryIn}s.`).catch(e => console.warn('[GUARD] rate limit message failed:', e.message));
      }
      return;
    }

    return handler(bot, msg, ...args);
  };
}

/**
 * Wrap a callback handler with rate limiting + dedup + DB health gate.
 */
function guardedCallback(command, handler) {
  return async (bot, query, ...args) => {
    // DB health gate
    if (!isHealthy()) {
      return bot.answerCallbackQuery(query.id, {
        text: '⚠️ Database temporarily unavailable — try again in a minute.',
        show_alert: true,
      }).catch(e => console.warn('[GUARD] DB-down callback answer failed:', e.message));
    }

    // Rate limit check (dedup already handled in main callback handler)
    const userId = query.from?.id;
    if (userId) {
      const check = checkRateLimit(userId, command);
      if (!check.allowed) {
        return bot.answerCallbackQuery(query.id, {
          text: `⏳ Slow down! Try again in ${check.retryIn}s.`,
          show_alert: false,
        }).catch(e => console.warn('[GUARD] rate limit callback answer failed:', e.message));
      }
    }

    return handler(bot, query, ...args);
  };
}

module.exports = {
  checkRateLimit,
  rateLimited,
  guardedCallback,
  dbHealthGate,
  enqueueArt,
  getArtQueueStatus,
  checkVoteCache,
  setVoteCache,
  isDuplicateCallback,
};