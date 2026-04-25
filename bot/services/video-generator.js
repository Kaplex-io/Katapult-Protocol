/**
 * video-generator.js
 * xAI Grok Imagine Video Generation Service
 * 
 * Handles the full lifecycle:
 *   1. Submit image-to-video generation request to xAI API
 *   2. Poll for completion (async, with timeout)
 *   3. Download the MP4 buffer
 *   4. Store video reference in Supabase
 * 
 * SETUP:
 *   - Requires XAI_API_KEY env var (get from console.x.ai)
 *   - Add to Railway env vars for the Katapult bot service
 * 
 * COST:
 *   - $0.05/second of video at 720p
 *   - 5s clip = $0.25, 8s clip = $0.40
 *   - Gated to premium buybot communities + top tiers only
 * 
 * API DOCS: https://docs.x.ai/developers/model-capabilities/video/generation
 */

const { supabase } = require('../lib/supabase');
const { safeFetch } = require('../lib/safeFetch');
const { scrub } = require('../lib/scrub');

// ─── Config ────────────────────────────────────────────────────────────────────

const XAI_API_BASE = 'https://api.x.ai/v1';
const XAI_MODEL = 'grok-imagine-video';

const VIDEO_CONFIG = {
  defaultDuration: 6,       // seconds — sweet spot for Telegram
  maxDuration: 10,          // seconds — max for image-to-video
  resolution: '720p',       // 720p or 480p
  aspectRatio: '1:1',       // square for Telegram cards (matches buy card format)
  pollIntervalMs: 5000,     // check every 5 seconds
  pollTimeoutMs: 8 * 60 * 1000,  // 8 minute max wait (xAI image-to-video can be slow under load)
  cooldownMs: 5 * 60 * 1000,     // 5 min cooldown per group
};

// ─── Core API Functions ────────────────────────────────────────────────────────

/**
 * Submit an image-to-video generation request to xAI
 * 
 * @param {Object} options
 * @param {string} options.imageUrl - Public URL of the source image (first frame)
 * @param {string} options.imageBase64 - OR base64-encoded image (data URI format)
 * @param {string} options.prompt - Animation/direction prompt from video-director.js
 * @param {number} [options.duration=6] - Video length in seconds (1-10 for image-to-video)
 * @param {string} [options.aspectRatio='1:1'] - Aspect ratio
 * @param {string} [options.resolution='720p'] - Resolution
 * @returns {Promise<{requestId: string}>}
 */
async function submitVideoGeneration({ imageUrl, imageBase64, prompt, duration, aspectRatio, resolution }) {
  const apiKey = process.env.XAI_API_KEY;
  if (!apiKey) {
    throw new Error('XAI_API_KEY not set — get one from console.x.ai');
  }

  // Build the image field — supports URL or base64 data URI
  let imageField;
  if (imageUrl) {
    imageField = { url: imageUrl };
  } else if (imageBase64) {
    // If raw base64, wrap in data URI format
    const dataUri = imageBase64.startsWith('data:')
      ? imageBase64
      : `data:image/png;base64,${imageBase64}`;
    imageField = { url: dataUri };
  } else {
    throw new Error('Either imageUrl or imageBase64 is required');
  }

  const body = {
    model: XAI_MODEL,
    prompt: prompt,
    image: imageField,
    duration: duration || VIDEO_CONFIG.defaultDuration,
    aspect_ratio: aspectRatio || VIDEO_CONFIG.aspectRatio,
    resolution: resolution || VIDEO_CONFIG.resolution,
  };

  console.log(`[VIDEO-GEN] Submitting to xAI — duration: ${body.duration}s, resolution: ${body.resolution}`);

  const response = await safeFetch(`${XAI_API_BASE}/videos/generations`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  }, 60000);

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`xAI video submit failed (${response.status}): ${scrub(errText).substring(0, 500)}`);
  }

  const data = await response.json();
  console.log(`[VIDEO-GEN] Request submitted — request_id: ${data.request_id}`);
  return { requestId: data.request_id };
}

/**
 * Poll xAI for video generation status
 * 
 * @param {string} requestId - The request_id from submitVideoGeneration
 * @returns {Promise<{status: string, videoUrl?: string, duration?: number}>}
 */
async function pollVideoStatus(requestId) {
  const apiKey = process.env.XAI_API_KEY;

  const response = await safeFetch(`${XAI_API_BASE}/videos/${requestId}`, {
    headers: {
      'Authorization': `Bearer ${apiKey}`,
    },
  }, 60000);

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`xAI video poll failed (${response.status}): ${scrub(errText).substring(0, 500)}`);
  }

  const data = await response.json();

  if (data.status === 'done') {
    return {
      status: 'done',
      videoUrl: data.video.url,
      duration: data.video.duration,
      moderationPassed: data.video.respect_moderation,
    };
  }

  return { status: data.status }; // 'pending', 'expired', or 'failed'
}

/**
 * Generate a video and wait for completion (full lifecycle)
 * 
 * @param {Object} options - Same as submitVideoGeneration
 * @returns {Promise<{videoUrl: string, duration: number, buffer: Buffer}>}
 */
async function generateVideo(options) {
  const { requestId } = await submitVideoGeneration(options);

  const startTime = Date.now();
  const timeout = VIDEO_CONFIG.pollTimeoutMs;
  const interval = VIDEO_CONFIG.pollIntervalMs;

  console.log(`[VIDEO-GEN] Polling for completion (timeout: ${timeout / 1000}s)...`);

  while (Date.now() - startTime < timeout) {
    await sleep(interval);

    const result = await pollVideoStatus(requestId);

    if (result.status === 'done') {
      console.log(`[VIDEO-GEN] ✅ Video ready — ${result.duration}s, moderation: ${result.moderationPassed}`);

      if (!result.moderationPassed) {
        throw new Error('Video was filtered by xAI content moderation');
      }

      // Download the MP4 — URLs are temporary so grab it now
      const buffer = await downloadVideo(result.videoUrl);
      console.log(`[VIDEO-GEN] Downloaded MP4 — ${(buffer.length / 1024 / 1024).toFixed(2)}MB`);

      return {
        videoUrl: result.videoUrl,
        duration: result.duration,
        buffer,
      };
    }

    if (result.status === 'expired') {
      throw new Error('xAI video request expired');
    }

    if (result.status === 'failed') {
      throw new Error('xAI video generation failed');
    }

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(0);
    console.log(`[VIDEO-GEN] Still processing... (${elapsed}s elapsed)`);
  }

  throw new Error(`Video generation timed out after ${timeout / 1000}s`);
}

/**
 * Download video MP4 from temporary xAI URL
 * 
 * @param {string} url - Temporary video URL from xAI
 * @returns {Promise<Buffer>}
 */
async function downloadVideo(url) {
  const response = await safeFetch(url, {}, 60000);
  if (!response.ok) {
    throw new Error(`Failed to download video: ${response.status}`);
  }
  const arrayBuffer = await response.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

// ─── Cooldown Management ────────────────────────────────────────────────────────

// In-memory cooldown tracker (per group)
const cooldowns = new Map();

/**
 * Check if a group is on video cooldown
 * 
 * @param {string} groupId
 * @returns {boolean}
 */
function isOnCooldown(groupId) {
  const lastGen = cooldowns.get(groupId);
  if (!lastGen) return false;
  return (Date.now() - lastGen) < VIDEO_CONFIG.cooldownMs;
}

/**
 * Get remaining cooldown time in seconds
 * 
 * @param {string} groupId
 * @returns {number} seconds remaining, 0 if not on cooldown
 */
function getCooldownRemaining(groupId) {
  const lastGen = cooldowns.get(groupId);
  if (!lastGen) return 0;
  const remaining = VIDEO_CONFIG.cooldownMs - (Date.now() - lastGen);
  return remaining > 0 ? Math.ceil(remaining / 1000) : 0;
}

/**
 * Set cooldown for a group after video generation
 * 
 * @param {string} groupId
 */
function setCooldown(groupId) {
  cooldowns.set(groupId, Date.now());
}

// ─── Tier Eligibility ──────────────────────────────────────────────────────────

/**
 * Determine if a buy event qualifies for video generation
 * 
 * Video is gated by:
 *   1. Community must have premium buybot subscription
 *   2. Tier must be in the community's video-enabled tiers (configured in wizard)
 *   3. Group must not be on cooldown
 * 
 * @param {Object} options
 * @param {string} options.groupId
 * @param {string} options.tokenAddress
 * @param {number} options.tier - 1-4 (the tier this buy landed in)
 * @returns {Promise<{eligible: boolean, reason?: string}>}
 */
async function checkVideoEligibility({ groupId, tokenAddress, tier }) {
  // No cooldown — video plays every time the tier is hit
  // Spam prevention is handled by the art card cooldown/ticker system in buy-alerts

  // Check buybot_config for video settings
  // supabase imported at top
  // Try with token_address first, fall back to group_id only (wizard saves without token_address filter)
  let config = null;
  let error = null;
  const { data: d1, error: e1 } = await supabase
    .from('buybot_config')
    .select('video_enabled, video_tiers, subscription_tier')
    .eq('group_id', groupId)
    .eq('token_address', tokenAddress)
    .limit(1)
    .single();
  if (d1) { config = d1; error = e1; }
  else {
    const { data: d2, error: e2 } = await supabase
      .from('buybot_config')
      .select('video_enabled, video_tiers, subscription_tier')
      .eq('group_id', groupId)
      .limit(1)
      .single();
    config = d2; error = e2;
  }

  if (error || !config) {
    return { eligible: false, reason: 'No buybot config found' };
  }

  if (!config.video_enabled) {
    return { eligible: false, reason: 'Video not enabled for this buybot' };
  }

  // video_tiers is an array like [3, 4] indicating which tiers get video
  const videoTiers = config.video_tiers || [];
  if (!videoTiers.includes(tier)) {
    return { eligible: false, reason: `Tier ${tier} not in video tiers: [${videoTiers.join(',')}]` };
  }

  return { eligible: true };
}

// ─── Storage ────────────────────────────────────────────────────────────────────

/**
 * Store a generated video reference in Supabase
 * Used for caching/reuse — if the same art + direction combo exists, skip regen
 * 
 * @param {Object} options
 * @param {string} options.groupId
 * @param {string} options.tokenAddress
 * @param {number} options.tier
 * @param {string} options.directionPreset - e.g. 'explosion', 'epic_zoom_out'
 * @param {Buffer} options.videoBuffer - The MP4 buffer
 * @param {number} options.duration
 * @returns {Promise<string>} - The storage key/ID
 */
async function storeVideo({ groupId, tokenAddress, tier, directionPreset, videoBuffer, duration }) {
  console.log('[VIDEO-SAVE] Attempting save:', { groupId, tokenAddress: tokenAddress?.slice(0, 12), tier, duration, bufferSize: videoBuffer?.length });

  try {
    // supabase imported at top
    const videoBase64 = videoBuffer.toString('base64');

    const { data, error } = await supabase
      .from('buybot_videos')
      .upsert({
        group_id: groupId,
        token_address: tokenAddress,
        tier: tier,
        direction_preset: directionPreset,
        video_base64: videoBase64,
        duration: duration,
        file_size_bytes: videoBuffer.length,
        updated_at: new Date().toISOString(),
      }, {
        onConflict: 'group_id,token_address,tier',
      })
      .select('id')
      .single();

    if (error) {
      console.error('[VIDEO-SAVE] Supabase error:', JSON.stringify(error));
      throw error;
    }

    console.log(`[VIDEO-SAVE] Success — id: ${data.id}, size: ${(videoBuffer.length / 1024 / 1024).toFixed(2)}MB`);
    return data.id;
  } catch (err) {
    console.error('[VIDEO-SAVE] CRASHED:', err.message, err.stack);
    throw err;
  }
}

/**
 * Retrieve a cached video for a buy alert
 * 
 * @param {string} groupId
 * @param {string} tokenAddress
 * @param {number} tier
 * @returns {Promise<Buffer|null>} - MP4 buffer or null if not found
 */
// In-memory video cache — avoids re-fetching 4-5MB blobs from DB on every buy
// Supports multiple videos per tier with round-robin rotation
const _videoCache = new Map(); // key: groupId_tokenAddress_tier → { buffers: Buffer[], index, fetchedAt }
const VIDEO_CACHE_TTL = 30 * 60 * 1000; // 30 min TTL

async function getCachedVideo(groupId, tokenAddress, tier) {
  const cacheKey = `${groupId}_${tokenAddress}_${tier}`;
  const cached = _videoCache.get(cacheKey);
  if (cached && (Date.now() - cached.fetchedAt) < VIDEO_CACHE_TTL) {
    // Round-robin through cached buffers
    const buffer = cached.buffers[cached.index % cached.buffers.length];
    cached.index++;
    return buffer;
  }

  try {
    const { data } = await supabase
      .from('buybot_videos')
      .select('video_base64')
      .eq('group_id', groupId)
      .eq('token_address', tokenAddress)
      .eq('tier', tier);

    if (!data || data.length === 0) return null;

    const buffers = data.map(row => Buffer.from(row.video_base64, 'base64'));
    _videoCache.set(cacheKey, { buffers, index: 1, fetchedAt: Date.now() });
    console.log(`[VIDEO-CACHE] Cached ${buffers.length} video(s) for ${cacheKey} (${(buffers.reduce((s, b) => s + b.length, 0) / 1024 / 1024).toFixed(1)}MB total)`);
    return buffers[0];
  } catch (e) {
    console.warn('[VIDEO-CACHE] Fetch failed:', e.message);
    return null;
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ─── Exports ────────────────────────────────────────────────────────────────────

module.exports = {
  // Core
  submitVideoGeneration,
  pollVideoStatus,
  generateVideo,
  downloadVideo,

  // Eligibility & cooldown
  checkVideoEligibility,
  isOnCooldown,
  getCooldownRemaining,
  setCooldown,

  // Storage
  storeVideo,
  getCachedVideo,

  // Config (for external access)
  VIDEO_CONFIG,
};