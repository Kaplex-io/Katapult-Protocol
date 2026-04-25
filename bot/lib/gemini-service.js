// bot/lib/gemini-service.js
// Unified Gemini image generation — single source of truth
// Used by: buybot-art.js, batch-generator.js, demo-cards.js
//
// Cost fence: when callers pass `meta` (call_site, caller_id, caller_type),
// each HTTP attempt is wrapped with loggedGeminiCall — one row per attempt,
// cap enforced pre-call. Callers without meta behave exactly as before.

const { GoogleGenerativeAI } = require('@google/generative-ai');
const { loggedGeminiCall, GeminiCapExceededError } = require('./gemini-logger');

const MODEL = 'gemini-3.1-flash-image-preview';
const DEFAULT_TIMEOUT = parseInt(process.env.GEMINI_TIMEOUT_MS || '45000');

let genAI = null;

function getGenAI() {
  if (!genAI) {
    genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
  }
  return genAI;
}

/**
 * Generate an image using Gemini.
 *
 * @param {string} prompt - The text prompt
 * @param {Object} options
 * @param {Array<{base64: string, mimeType?: string}>} options.referenceImages - Images to include (e.g. token logo)
 * @param {number} options.timeout - Timeout in ms (default 45000)
 * @param {number} options.retries - Number of retries on 503/429 (default 1)
 * @param {Object} [options.meta] - Cost-fence meta. When present, each HTTP
 *   attempt is logged to gemini_call_log and cap-checked. Shape:
 *     { call_site, caller_id, caller_type, endpoint?, request_id?, params? }
 *   (model + prompt + retry_count are filled in by this function.)
 * @returns {Promise<string>} - Base64-encoded image
 * @throws {GeminiCapExceededError} - Propagates out without retry so the
 *   caller can 503 the user instead of burning latency against a dead cap.
 */
async function generateImage(prompt, { referenceImages = [], timeout = DEFAULT_TIMEOUT, retries = 1, meta = null } = {}) {
  const model = getGenAI().getGenerativeModel({ model: MODEL });

  // Build multimodal parts — reference images first, then text prompt
  const parts = [];
  for (const img of referenceImages) {
    parts.push({ inlineData: { mimeType: img.mimeType || 'image/png', data: img.base64 } });
  }
  parts.push({ text: prompt });

  const attempt = async () => {
    const genPromise = model.generateContent({
      contents: [{ role: 'user', parts }],
      generationConfig: { responseModalities: ['image'] },
    });
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`Gemini timed out after ${timeout}ms`)), timeout)
    );

    const result = await Promise.race([genPromise, timeoutPromise]);
    const response = result.response;
    if (!response?.candidates?.[0]?.content?.parts) {
      const reason = response?.candidates?.[0]?.finishReason || 'unknown';
      throw new Error(`Gemini blocked or returned empty (reason: ${reason}). Try a different scene or regen.`);
    }
    for (const part of response.candidates[0].content.parts) {
      if (part.inlineData) return part.inlineData.data;
    }
    throw new Error('No image in Gemini response');
  };

  // Try with retry on transient errors. Cost fence wraps each attempt so
  // retry_count is accurate per row; GeminiCapExceededError propagates
  // without retry.
  for (let i = 0; i <= retries; i++) {
    try {
      if (meta) {
        return await loggedGeminiCall(
          { ...meta, model: MODEL, prompt, retry_count: i },
          attempt,
        );
      }
      return await attempt();
    } catch (err) {
      if (err instanceof GeminiCapExceededError) throw err;
      const isRetryable = err.message?.includes('503') || err.message?.includes('429') || err.message?.includes('RESOURCE_EXHAUSTED');
      if (i < retries && isRetryable) {
        console.warn(`[GEMINI] Retrying after ${err.message} (attempt ${i + 1}/${retries + 1})`);
        await new Promise(r => setTimeout(r, 2000));
        continue;
      }
      throw err;
    }
  }
}

module.exports = { getGenAI, generateImage, GeminiCapExceededError };
