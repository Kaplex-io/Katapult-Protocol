// bot/lib/supabase.js
// Resilient Supabase client with retry, health tracking, and write queue

const { createClient } = require('@supabase/supabase-js');

// --- Config ---
const MAX_RETRIES = 3;
const BASE_DELAY_MS = 800;   // 0.8s, 1.6s, 3.2s backoff
const HEARTBEAT_INTERVAL = 60_000;       // 1 min when healthy
const HEARTBEAT_FAST_INTERVAL = 15_000;  // 15s when unhealthy (detect recovery faster)
const QUEUE_FLUSH_BATCH = 10;

// --- Health state (exported so other modules can check) ---
let healthy = true;
let lastError = null;
let lastOkAt = Date.now();

function isHealthy() { return healthy; }
function getLastError() { return lastError; }

// --- Fetch with retry ---
const _baseFetch = globalThis.fetch || require('node-fetch');

async function fetchWithRetry(url, init) {
  let attempt = 0;
  let last;
  while (attempt < MAX_RETRIES) {
    try {
      const res = await _baseFetch(url, init);
      // Don't retry client errors (4xx) — only server errors (5xx) and network failures
      if (res.status < 500) {
        if (!healthy) {
          healthy = true;
          lastOkAt = Date.now();
          console.log('[SUPABASE] ✅ Connection recovered');
          scheduleQueueFlush();
        }
        healthy = true;
        lastOkAt = Date.now();
        return res;
      }
      last = new Error(`HTTP ${res.status}`);
    } catch (err) {
      last = err;
    }
    attempt++;
    if (attempt < MAX_RETRIES) {
      const delay = BASE_DELAY_MS * Math.pow(2, attempt - 1);
      await new Promise(r => setTimeout(r, delay));
    }
  }
  // All retries exhausted
  healthy = false;
  lastError = last;
  console.error(`[SUPABASE] ❌ Request failed after ${MAX_RETRIES} retries: ${last.message}`);
  throw last;
}

// --- Create client with resilient fetch ---
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY,
  { global: { fetch: fetchWithRetry } }
);

// --- Write queue: stores failed mutations for replay on recovery ---
const writeQueue = [];

/**
 * Queue a write operation for retry when Supabase recovers.
 * @param {string} label - Human-readable label for logging
 * @param {Function} writeFn - Async function that performs the write (receives supabase client)
 */
function queueWrite(label, writeFn) {
  writeQueue.push({ label, writeFn, queuedAt: Date.now() });
  console.log(`[SB-QUEUE] Queued write: ${label} (${writeQueue.length} pending)`);
}

async function flushWriteQueue() {
  if (writeQueue.length === 0) return;
  if (!healthy) return;

  console.log(`[SB-QUEUE] Flushing ${writeQueue.length} queued writes...`);
  let flushed = 0;
  let failed = 0;

  // Process in batches to avoid overwhelming a recovering DB
  const batch = writeQueue.splice(0, QUEUE_FLUSH_BATCH);
  for (const item of batch) {
    try {
      await item.writeFn(supabase);
      flushed++;
    } catch (e) {
      failed++;
      console.error(`[SB-QUEUE] Failed to flush "${item.label}": ${e.message}`);
      // If we're down again, put remaining items back and stop
      if (!healthy) {
        writeQueue.unshift(...batch.slice(batch.indexOf(item)));
        break;
      }
    }
  }

  console.log(`[SB-QUEUE] Flushed ${flushed}, failed ${failed}, remaining ${writeQueue.length}`);

  // If there are more items, schedule another flush
  if (writeQueue.length > 0 && healthy) {
    setTimeout(flushWriteQueue, 2000);
  }
}

function scheduleQueueFlush() {
  if (writeQueue.length > 0) {
    setTimeout(flushWriteQueue, 1000);
  }
}

// --- Background heartbeat: detects recovery faster than waiting for user traffic ---
let _hbTimer = null;
async function heartbeat() {
  try {
    const { error } = await supabase
      .from('token_listings')
      .select('id', { head: true, count: 'exact' });
    if (error) throw error;
    if (!healthy) {
      healthy = true;
      lastOkAt = Date.now();
      console.log('[SUPABASE] ✅ Heartbeat recovered');
      scheduleQueueFlush();
      // Flush stale dex_cache — may contain $0 liquidity from during the outage
      supabase.from('dex_cache').delete().lt('fetched_at', new Date(Date.now() - 10 * 60 * 1000).toISOString())
        .then(() => console.log('[SUPABASE] Purged stale dex_cache entries after recovery'))
        .catch(e => console.warn('[SUPABASE] dex_cache purge failed:', e.message));
    }
    healthy = true;
    lastOkAt = Date.now();
  } catch (e) {
    healthy = false;
    lastError = e;
  }
  // Faster heartbeat when unhealthy to detect recovery sooner
  clearTimeout(_hbTimer);
  _hbTimer = setTimeout(heartbeat, healthy ? HEARTBEAT_INTERVAL : HEARTBEAT_FAST_INTERVAL);
}
// Start heartbeat after a brief delay (let the bot initialize first)
setTimeout(heartbeat, 10_000);

module.exports = {
  supabase,
  isHealthy,
  getLastError,
  queueWrite,
  flushWriteQueue,
};
