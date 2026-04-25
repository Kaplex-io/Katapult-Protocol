// bot/lib/operation-limits.js — Rate limiting for expensive API operations

const { isWhitelisted } = require('./whitelist');
const operationCounts = new Map();

const OPERATION_LIMITS = {
  art_generate:    { max: 20,  windowMs: 24 * 60 * 60 * 1000 },
  video_generate:  { max: 5,   windowMs: 24 * 60 * 60 * 1000 },
  dna_scan:        { max: 10,  windowMs: 24 * 60 * 60 * 1000 },
  webhook_create:  { max: 3,   windowMs: 60 * 60 * 1000 },
  submit_token:    { max: 5,   windowMs: 24 * 60 * 60 * 1000 },
  boost_purchase:  { max: 10,  windowMs: 60 * 60 * 1000 },
  upload_image:    { max: 20,  windowMs: 24 * 60 * 60 * 1000 },
};

function checkOperationLimit(userId, operation) {
  if (isWhitelisted(userId)) return { allowed: true, remaining: 999 };
  const limit = OPERATION_LIMITS[operation];
  if (!limit) return { allowed: true };
  const key = `${userId}:${operation}`;
  const now = Date.now();
  const entry = operationCounts.get(key);
  if (!entry || now >= entry.resetAt) {
    operationCounts.set(key, { count: 1, resetAt: now + limit.windowMs });
    return { allowed: true, remaining: limit.max - 1 };
  }
  if (entry.count >= limit.max) {
    const retryAfter = Math.ceil((entry.resetAt - now) / 60000);
    return { allowed: false, retryAfterMinutes: retryAfter };
  }
  entry.count++;
  return { allowed: true, remaining: limit.max - entry.count };
}

setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of operationCounts) {
    if (now >= entry.resetAt) operationCounts.delete(key);
  }
}, 60 * 60 * 1000);

module.exports = { checkOperationLimit, OPERATION_LIMITS };
