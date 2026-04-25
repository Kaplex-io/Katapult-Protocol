// bot/lib/gemini-logger.js
// Gemini cost fence helper — loggedGeminiCall() + cap enforcement.
//
// Contract: called ONCE PER GEMINI HTTP ATTEMPT (not once per logical call).
// Callers with retry loops invoke the helper inside each iteration so that
// retry_count is accurate per row. Each row = one billable attempt.
//
// Cap enforcement is pre-call: if today's spend on this call_site or across
// all call_sites (global) is already above the cap, throw GeminiCapExceededError
// before invoking Gemini. Callers catch the error and respond gracefully.
//
// Kill switch: GEMINI_COST_LOGGING_ENABLED=false makes this module a
// passthrough (no logging, no cap check). Intended for emergency rollback
// without a redeploy.

const crypto = require('crypto');
const { supabase } = require('./supabase');

const LOGGING_ENABLED = (process.env.GEMINI_COST_LOGGING_ENABLED ?? 'true') !== 'false';
const GLOBAL_DAILY_CAP_USD = parseFloat(process.env.GEMINI_GLOBAL_DAILY_CAP_USD || '25.00');

// Per-model cost estimates. Tune as Gemini pricing changes. The point of
// logging is relative attribution (which call_site burns most), not exact
// dollar amounts — Google Cloud billing is the source of truth.
const COST_ESTIMATES_USD = {
  'gemini-3.1-flash-image-preview': 0.10,
  'imagen-3-generate-002':          0.04,
  'gemini-2.0-flash':               0.001,
  'gemini-2.5-flash':               0.001,
};
const DEFAULT_COST_USD = 0.10;

const REQUIRED_META = ['call_site', 'caller_id', 'caller_type', 'model', 'prompt'];

class GeminiCapExceededError extends Error {
  constructor(capType, callSite, currentSpendUsd, capUsd) {
    super(`Gemini ${capType} cap hit for ${callSite}: $${currentSpendUsd.toFixed(4)} / $${capUsd.toFixed(2)}`);
    this.name = 'GeminiCapExceededError';
    this.capType = capType;            // 'daily' | 'hourly' | 'global_daily'
    this.callSite = callSite;
    this.currentSpendUsd = currentSpendUsd;
    this.capUsd = capUsd;
  }
}

function hashPrompt(prompt) {
  return crypto.createHash('sha256').update(String(prompt)).digest('hex');
}

function estimateCost(model) {
  return COST_ESTIMATES_USD[model] ?? DEFAULT_COST_USD;
}

// --- Small TTL cache for cap lookups -------------------------------------
// Caps don't change every request; cache for 30s to keep the cap check
// under 50ms. Spend totals are NOT cached — they move with every write.
const _capCache = new Map();      // call_site -> { cap, ts }
const CAP_CACHE_MS = 30_000;

async function getPipelineCap(callSite) {
  const cached = _capCache.get(callSite);
  if (cached && Date.now() - cached.ts < CAP_CACHE_MS) return cached.cap;

  const { data, error } = await supabase
    .from('gemini_pipeline_caps')
    .select('daily_cap_usd, hourly_cap_usd, enabled')
    .eq('call_site', callSite)
    .maybeSingle();

  if (error) {
    // Fail-open on cap table lookup errors — we'd rather let a request through
    // than 500 the user because of a Supabase blip. The global cap still runs.
    console.warn(`[GEMINI-LOGGER] cap lookup failed for ${callSite}: ${error.message}`);
    return null;
  }
  _capCache.set(callSite, { cap: data, ts: Date.now() });
  return data;
}

async function getTodaySpend(callSite) {
  // UTC day boundary matches gemini_spend_daily view.
  const { data, error } = await supabase
    .from('gemini_call_log')
    .select('estimated_cost_usd')
    .eq('call_site', callSite)
    .gte('created_at', new Date(new Date().setUTCHours(0, 0, 0, 0)).toISOString());
  if (error) {
    console.warn(`[GEMINI-LOGGER] today spend lookup failed for ${callSite}: ${error.message}`);
    return 0;
  }
  return (data || []).reduce((sum, r) => sum + Number(r.estimated_cost_usd || 0), 0);
}

async function getHourSpend(callSite) {
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const { data, error } = await supabase
    .from('gemini_call_log')
    .select('estimated_cost_usd')
    .eq('call_site', callSite)
    .gte('created_at', hourAgo);
  if (error) return 0;
  return (data || []).reduce((sum, r) => sum + Number(r.estimated_cost_usd || 0), 0);
}

async function getGlobalTodaySpend() {
  const { data, error } = await supabase
    .from('gemini_call_log')
    .select('estimated_cost_usd')
    .gte('created_at', new Date(new Date().setUTCHours(0, 0, 0, 0)).toISOString());
  if (error) return 0;
  return (data || []).reduce((sum, r) => sum + Number(r.estimated_cost_usd || 0), 0);
}

async function enforceCaps(callSite, projectedCallCostUsd) {
  const cap = await getPipelineCap(callSite);

  if (cap && cap.enabled !== false) {
    const todaySpend = await getTodaySpend(callSite);
    if (cap.daily_cap_usd != null && todaySpend + projectedCallCostUsd > Number(cap.daily_cap_usd)) {
      throw new GeminiCapExceededError('daily', callSite, todaySpend, Number(cap.daily_cap_usd));
    }
    if (cap.hourly_cap_usd != null) {
      const hourSpend = await getHourSpend(callSite);
      if (hourSpend + projectedCallCostUsd > Number(cap.hourly_cap_usd)) {
        throw new GeminiCapExceededError('hourly', callSite, hourSpend, Number(cap.hourly_cap_usd));
      }
    }
  }

  // Global cap runs even if the per-pipeline row is missing — belt-and-braces.
  const globalSpend = await getGlobalTodaySpend();
  if (globalSpend + projectedCallCostUsd > GLOBAL_DAILY_CAP_USD) {
    throw new GeminiCapExceededError('global_daily', callSite, globalSpend, GLOBAL_DAILY_CAP_USD);
  }
}

async function writeLog(row) {
  const { error } = await supabase.from('gemini_call_log').insert(row);
  if (error) {
    // Don't block the caller on logging failure — the Gemini call already
    // happened (or was rejected). Log to stderr so the miss is visible.
    console.error(`[GEMINI-LOGGER] log insert failed: ${error.message}`, row);
  }
}

/**
 * Wrap one Gemini HTTP attempt with logging + cap enforcement.
 *
 * @param {Object} meta
 *   Required: call_site, caller_id, caller_type, model, prompt
 *   Optional: endpoint, params, retry_count (default 0), request_id
 * @param {() => Promise<any>} geminiCallFn - The actual Gemini invocation (SDK or fetch).
 * @param {Object} [options]
 * @param {number} [options.estimated_cost_usd] - Override per-call cost (defaults to per-model estimate).
 * @param {number} [options.billing_units=1]
 * @param {boolean} [options.skip_cap_check=false] - Admin/priority paths may bypass caps.
 * @returns {Promise<any>} - Whatever geminiCallFn returns.
 * @throws {GeminiCapExceededError} - If a cap would be exceeded by this call.
 */
async function loggedGeminiCall(meta, geminiCallFn, options = {}) {
  // Kill switch — full passthrough, no logging, no cap check.
  if (!LOGGING_ENABLED) return geminiCallFn();

  for (const k of REQUIRED_META) {
    if (meta?.[k] == null) throw new Error(`loggedGeminiCall: missing required meta.${k}`);
  }

  const estimatedCostUsd = options.estimated_cost_usd ?? estimateCost(meta.model);
  const billingUnits = options.billing_units ?? 1;
  const retryCount = meta.retry_count ?? 0;
  const requestId = meta.request_id || crypto.randomUUID();
  const promptHash = hashPrompt(meta.prompt);

  if (!options.skip_cap_check) {
    // Throws GeminiCapExceededError — caller catches and responds gracefully.
    await enforceCaps(meta.call_site, estimatedCostUsd);
  }

  const baseRow = {
    call_site: meta.call_site,
    endpoint: meta.endpoint ?? null,
    caller_id: meta.caller_id,
    caller_type: meta.caller_type,
    model: meta.model,
    prompt_hash: promptHash,
    request_params: meta.params ?? null,
    retry_count: retryCount,
    billing_units: billingUnits,
    cached_hit: false,
    request_id: requestId,
  };

  const start = Date.now();
  try {
    const result = await geminiCallFn();
    await writeLog({
      ...baseRow,
      success: true,
      error_code: null,
      duration_ms: Date.now() - start,
      estimated_cost_usd: estimatedCostUsd,
    });
    return result;
  } catch (err) {
    // Partial billing: failed calls are often still billable (safety blocks,
    // some 5xx). Charge half the estimate; tune after 48h of real data.
    const errorCode =
      err?.status?.toString() ||
      err?.code ||
      err?.name ||
      (typeof err?.message === 'string' ? err.message.slice(0, 100) : 'unknown');
    await writeLog({
      ...baseRow,
      success: false,
      error_code: errorCode,
      duration_ms: Date.now() - start,
      estimated_cost_usd: estimatedCostUsd / 2,
    });
    throw err;
  }
}

/**
 * Helper for callers: hash an x-demo-key header (or any raw API key) into a
 * stable caller_id suitable for the caller_id column. Returns first 16 hex
 * chars of sha256 — collision-resistant enough for attribution, not
 * cryptographically reversible.
 */
function hashCallerKey(key) {
  if (!key) return 'anonymous';
  return crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 16);
}

module.exports = {
  loggedGeminiCall,
  GeminiCapExceededError,
  hashCallerKey,
  // exported for tests / future callers that want their own cost estimate
  estimateCost,
};
