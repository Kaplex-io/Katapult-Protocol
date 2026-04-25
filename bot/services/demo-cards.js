// bot/services/demo-cards.js
// Demo card generation API — 3 routes for n8n to generate sample cards
// Uses existing pipelines: Gemini art gen → canvas composite

const { generateBackground, buildVariation, STYLE_ANCHOR, VARIATION_FRAMING, buildNegativeRules } = require('./batch-generator');
const { renderBuyCard } = require('./buy-card');
const { compositeVoteCard } = require('../services/art-engine');
const { SCENE_POOLS } = require('../config/scenes');
const { assemblePrompt: assembleBuybotPrompt } = require('../config/buybot-scenes/buybot-scene-library');
const { assemblePrompt: assembleDbPrompt } = require('../lib/art-engine/prompt-assembler');
const { scanTokenLogo } = require('../lib/dna-scan');
const { loggedGeminiCall, GeminiCapExceededError } = require('../lib/gemini-logger');
const sharp = require('sharp');
const { createCanvas, loadImage, registerFont } = require('canvas');
const path = require('path');
const fs = require('fs');

// Register fonts (same as buy-card)
try {
  const fontsDir = path.join(__dirname, '..', '..', 'fonts');
  registerFont(path.join(fontsDir, 'DejaVuSans.ttf'), { family: 'DejaVu Sans' });
  registerFont(path.join(fontsDir, 'DejaVuSans-Bold.ttf'), { family: 'DejaVu Sans', weight: 'bold' });
} catch (e) { console.warn('[DEMO] font registration:', e.message); }

const FONT = 'DejaVu Sans';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = 'gemini-3.1-flash-image-preview';

// ════════════════════════════════════════════
// HELPERS
// ════════════════════════════════════════════

function rand(min, max) { return Math.floor(Math.random() * (max - min + 1)) + min; }
function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

function randomWallet() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz123456789';
  let w = '';
  for (let i = 0; i < 44; i++) w += chars[Math.floor(Math.random() * chars.length)];
  return w.slice(0, 4) + '...' + w.slice(-4);
}

async function toPng(buf) {
  try { return await sharp(buf).png().toBuffer(); } catch { return buf; }
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

// ════════════════════════════════════════════
// DNA SCAN (from base64 instead of URL)
// ════════════════════════════════════════════

async function scanLogoBase64(logoBase64, ticker) {
  if (!logoBase64) return { mode: 'logo', description: null };
  // Try Anthropic DNA scan if available
  if (process.env.ANTHROPIC_API_KEY && process.env.ANTHROPIC_API_ENABLED === 'true') {
    try {
      // Create a data URI and use scanTokenLogo indirectly
      // Actually, scanTokenLogo takes a URL — we need to go direct
      const Anthropic = require('@anthropic-ai/sdk');
      const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

      const result = await anthropic.messages.create({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 500,
        messages: [{
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: logoBase64.startsWith('/9j/') ? 'image/jpeg' : logoBase64.startsWith('R0lGOD') ? 'image/gif' : logoBase64.startsWith('UklGR') ? 'image/webp' : 'image/png', data: logoBase64 } },
            { type: 'text', text: `Analyzing a crypto token logo for $${ticker}. Return ONLY JSON: {"mascot_type": "character"|"animal"|"object"|"abstract"|"text_only", "description": "one sentence describing the mascot/logo for an AI image generator"}` },
          ],
        }],
      });

      const text = result.content[0].text.replace(/```json|```/g, '').trim();
      const parsed = JSON.parse(text);
      const heroTypes = ['character', 'animal'];
      return {
        mode: heroTypes.includes(parsed.mascot_type) ? 'mascot' : 'logo',
        description: parsed.description,
      };
    } catch (e) {
      console.error('[DEMO] DNA scan failed:', e.message);
    }
  }
  return { mode: 'logo', description: null };
}

// ════════════════════════════════════════════
// GEMINI ART GENERATION (shared)
// ════════════════════════════════════════════

// Retry classifier. Only transient server-side errors are worth retrying —
// 400s / 403s / 413s / safety blocks are caller error and will fail identically
// on a second attempt, burning billable calls.
function isRetryable(err) {
  if (err?.status === 503 || err?.status === 429) return true;
  const msg = String(err?.message || '');
  if (msg.includes('RESOURCE_EXHAUSTED')) return true;
  if (msg.includes('UNAVAILABLE')) return true;
  if (msg.includes('DEADLINE_EXCEEDED')) return true;
  return false;
}

// Catch malformed inputs before they reach Gemini. An empty/truncated/invalid
// base64 still gets billed 3x if the retry loop tries it — prod evidence on
// 2026-04-23 showed $0.15 wasted on one request with a 0-char logo.
function validateInputImage(logoBase64) {
  if (!logoBase64 || typeof logoBase64 !== 'string') {
    throw new Error('EMPTY_IMAGE: logo_base64 is missing or not a string');
  }
  const trimmed = logoBase64.trim();
  if (trimmed.length < 100) {
    throw new Error(`EMPTY_IMAGE: logo_base64 too short (${trimmed.length} chars, min 100)`);
  }
  const stripped = trimmed.replace(/^data:image\/\w+;base64,/, '');
  if (!/^[A-Za-z0-9+/]+=*$/.test(stripped)) {
    throw new Error('EMPTY_IMAGE: logo_base64 is not valid base64');
  }
  return stripped;
}

async function generateGeminiArt(prompt, logoBase64, { fallbackBase64 = null, maxRetries = 1, meta = null } = {}) {
  if (!GEMINI_API_KEY) throw new Error('GEMINI_API_KEY not set');

  // Fail fast BEFORE any Gemini call if the input logo is empty or malformed.
  try {
    logoBase64 = validateInputImage(logoBase64);
  } catch (err) {
    console.error('[DEMO] Input validation failed, not calling Gemini:', err.message);
    throw err;
  }

  const GEMINI_TIMEOUT = parseInt(process.env.GEMINI_TIMEOUT_MS || '45000');
  const logoMime = logoBase64.startsWith('/9j/') ? 'image/jpeg'
    : logoBase64.startsWith('R0lGOD') ? 'image/gif'
    : logoBase64.startsWith('UklGR') ? 'image/webp'
    : 'image/png';

  // Single Gemini HTTP attempt. Wrapped per-attempt by loggedGeminiCall when
  // meta is passed so retry_count rows are accurate. Throws on any failure
  // (fetch error / non-2xx / no image) so the outer loop can decide whether
  // to retry. GeminiCapExceededError propagates out without retry.
  async function attemptOnce(finalPrompt) {
    const parts = [
      { inlineData: { mimeType: logoMime, data: logoBase64 } },
      { text: finalPrompt },
    ];

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GEMINI_TIMEOUT);
    try {
      let response;
      try {
        response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({
              contents: [{ parts }],
              generationConfig: { responseModalities: ['IMAGE'] },
              safetySettings: [
                { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_ONLY_HIGH' },
                { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' },
                { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_ONLY_HIGH' },
                { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_ONLY_HIGH' },
              ],
            }),
          }
        );
      } catch (fetchErr) {
        if (fetchErr.name === 'AbortError') {
          throw new Error(`Gemini generation timed out after ${GEMINI_TIMEOUT}ms`);
        }
        throw fetchErr;
      }

      if (!response.ok) {
        const errText = await response.text();
        const e = new Error(`Gemini API error ${response.status}: ${errText}`);
        e.status = response.status;
        throw e;
      }

      const json = await response.json();
      const imagePart = (json.candidates?.[0]?.content?.parts || []).find(p => p.inlineData?.mimeType?.startsWith('image/'));
      if (!imagePart) {
        // 200 OK without an image = safety block or content-policy violation.
        // Retrying with the same prompt burns another billable attempt that
        // almost always gets blocked again — fail fast instead.
        const blockReason = json.candidates?.[0]?.finishReason || 'unknown';
        const safetyRatings = JSON.stringify(json.candidates?.[0]?.safetyRatings || []);
        const textParts = (json.candidates?.[0]?.content?.parts || []).filter(p => p.text).map(p => p.text).join(' ');
        const promptFeedback = JSON.stringify(json.promptFeedback || {});
        console.error(`[DEMO] SAFETY_BLOCK: finishReason=${blockReason} safetyRatings=${safetyRatings} promptFeedback=${promptFeedback} textResponse=${textParts.substring(0, 300)}`);
        throw new Error(`SAFETY_BLOCK: Gemini returned no image content (finishReason=${blockReason})`);
      }

      return imagePart.inlineData.data; // base64 string
    } finally {
      clearTimeout(timer);
    }
  }

  let lastError = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const data = meta
        ? await loggedGeminiCall(
            {
              ...meta,
              model: GEMINI_MODEL,
              prompt,
              retry_count: attempt,
            },
            () => attemptOnce(prompt),
          )
        : await attemptOnce(prompt);

      if (attempt > 0) console.log(`[DEMO] Gemini art succeeded on retry ${attempt}`);
      return data;
    } catch (err) {
      // Cap-exceeded: propagate immediately, caller returns 503.
      if (err instanceof GeminiCapExceededError) throw err;
      console.error(`[DEMO] Gemini attempt ${attempt + 1}/${maxRetries + 1} failed: ${err.message}`);
      // Non-retryable errors (400s, 403s, safety blocks, empty-image guard)
      // fail identically on the next attempt — throwing here saves billable calls.
      if (!isRetryable(err)) throw err;
      lastError = err;
    }
  }

  // All retries exhausted — fall back to logo if available
  if (fallbackBase64) {
    console.warn(`[DEMO] All ${maxRetries + 1} Gemini attempts failed, falling back to token logo as art. Last error: ${lastError?.message}`);
    return fallbackBase64;
  }

  throw lastError || new Error('Gemini art generation failed after all retries');
}

// ════════════════════════════════════════════
// ROUTE 1: VOTE CARD
// ════════════════════════════════════════════

async function generateDemoVoteCard({ logo_base64, art_logo_base64, ticker, token_name, engine = 'legacy', meta = null }) {
  // art_logo_base64 = custom logo for Gemini AI art (mascot). Falls back to logo_base64.
  // logo_base64 = DexScreener logo for HUD badge overlay.
  const geminiLogo = art_logo_base64 || logo_base64;
  console.log(`[DEMO] votecard geminiLogo source: ${art_logo_base64 ? 'art_logo_base64' : 'logo_base64'} (${geminiLogo?.length || 0} chars)`);

  // 1. DNA scan (scan the art logo, not the badge logo)
  const dna = await scanLogoBase64(geminiLogo, ticker);
  console.log(`[DEMO] votecard DNA: mode=${dna.mode}, desc=${dna.description?.substring(0, 60) || 'null'}`);

  let prompt, artLogoBase64 = geminiLogo;

  if (engine === 'db') {
    // ── DB engine: pull prompt from art_templates ──
    const CAT1_THEMES = [
      'diamond_hands', 'to_the_moon', 'lfg', 'whale_alert', 'hodl', 'bull_run',
      'bear_trap', 'buy_the_dip', 'ath', 'gigachad', 'ape_in', 'dev_based',
      'community_strong', 'when_lambo',
    ];
    const CAT2_THEMES = ['smash_the_raid', 'gm', 'gn', 'welcome_telegram', 'lets_get_active'];
    const useCat2 = Math.random() < 0.3;
    const slug = useCat2 ? pick(CAT2_THEMES) : pick(CAT1_THEMES);
    const category = useCat2 ? 2 : 1;

    const result = await assembleDbPrompt({
      category,
      theme: slug,
      textEnabled: false,
      mascotImage: geminiLogo ? Buffer.from(geminiLogo, 'base64') : Buffer.alloc(1),
    });

    // Convert images to base64 for Gemini — assemblePrompt returns { buffer, mimeType }
    if (result.images?.[0]?.buffer) {
      artLogoBase64 = result.images[0].buffer.toString('base64');
    }

    // Replace {mascot} in prompt based on DNA mode
    let dbPrompt = result.promptText;
    let logoInstruction = '';
    if (dna.mode === 'mascot' && dna.description) {
      dbPrompt = dbPrompt.replace(/\{mascot\}/g, `${dna.description} (the hero character, detailed and prominent)`);
      logoInstruction = `LOGO REFERENCE: ${dna.description}. Integrate the mascot as the hero character.`;
    } else {
      // Non-mascot: use archetype from prompt's arch_indices
      const { getArchetypeByIndices } = require('../lib/archetypes');
      const archDesc = getArchetypeByIndices(result.arch_indices, result.clothing);
      dbPrompt = dbPrompt.replace(/\{mascot\}/g, archDesc);
      logoInstruction = geminiLogo
        ? `LOGO REFERENCE: The attached image is this token's logo — display it as a visible emblem, flag, or badge in the scene. Do NOT animate the logo as a character.`
        : '';
    }

    prompt = [
      dbPrompt,
      logoInstruction,
      buildNegativeRules(),
      'Output: 1200x630 banner format, high quality, vibrant colors.',
    ].filter(Boolean).join('\n\n');

    console.log(`[DEMO] votecard | engine: db | theme: ${slug} | cat: ${category}`);
  } else {
    // ── Legacy engine: existing scene pool path ──
    const sceneKeys = Object.keys(SCENE_POOLS);
    const pool = SCENE_POOLS[pick(sceneKeys)];
    const scene = pick(pool);

    const logoInstruction = !geminiLogo
      ? ''
      : dna.mode === 'mascot' && dna.description
        ? `LOGO REFERENCE: The attached image is this token's logo. ${dna.description}. Integrate the mascot into the scene as the hero character. If the attached logo contains multiple characters or mascots, include ALL of them in the scene acting together. Do not focus on only one — every character in the logo should be present and prominent.`
        : `LOGO REFERENCE: The attached image is this token's logo. Integrate it creatively into the scene — as a badge, emblem, shield, or holographic projection.`;

    const variation = buildVariation();
    prompt = [
      scene,
      logoInstruction,
      STYLE_ANCHOR,
      VARIATION_FRAMING,
      `Shot composition: ${variation.camera}. Lighting: ${variation.lighting}. Atmospheric effects: ${variation.particles}.`,
      'CRITICAL: Do NOT render ANY visible text, letters, numbers, words, or typography anywhere in the generated image. Zero text in the image.',
      buildNegativeRules(),
      'Output: 1200x630 banner format, high quality, vibrant colors.',
    ].filter(Boolean).join('\n\n');

    console.log('[DEMO] votecard | engine: legacy');
  }

  // 4. Generate art (with logo fallback so the pipeline never 500s)
  const artBase64 = await generateGeminiArt(prompt, artLogoBase64, { fallbackBase64: geminiLogo, meta });
  const artBuffer = Buffer.from(artBase64, 'base64');

  // 5. Composite vote card overlay
  const fakeData = {
    ticker: ticker.toUpperCase(),
    tokenName: token_name,
    votes: rand(15, 80),
    rank: rand(1, 3),
    score: rand(65, 88),
    badge: 'verified',
    logoBase64: logo_base64,
  };

  const imageBuffer = await compositeVoteCard(fakeData, artBuffer);
  return imageBuffer.toString('base64');
}

// ════════════════════════════════════════════
// ROUTE 2: BUY ALERT CARD
// ════════════════════════════════════════════

async function generateDemoBuyAlert({ logo_base64, art_logo_base64, ticker, token_name, engine = 'legacy', meta = null }) {
  const geminiLogo = art_logo_base64 || logo_base64;
  console.log(`[DEMO] buyalert geminiLogo source: ${art_logo_base64 ? 'art_logo_base64' : 'logo_base64'} (${geminiLogo?.length || 0} chars)`);

  // 1. DNA scan (scan the art logo)
  const dna = await scanLogoBase64(geminiLogo, ticker);
  console.log(`[DEMO] buyalert DNA: mode=${dna.mode}, desc=${dna.description?.substring(0, 60) || 'null'}`);

  // 2. Pick random tier (2, 3, or 4 — skip tier 1 which is text-only)
  const tier = pick([2, 3, 4]);
  const solAmount = tier === 4 ? rand(20, 50) : tier === 3 ? rand(5, 20) : rand(2, 10);
  const usdAmount = Math.round(solAmount * 150);

  // 3. Generate art using buybot scene library
  const assembled = assembleBuybotPrompt({
    tier,
    dna: dna.description ? dna : null,
    ticker: ticker.toUpperCase(),
    amount: solAmount,
    buybotOnly: true,
  });

  const finalPrompt = assembled.prompt;
  console.log(`[DEMO] buyalert | engine: ${engine} | tier: ${tier}`);

  const artBase64 = await generateGeminiArt(finalPrompt, geminiLogo, { fallbackBase64: geminiLogo, meta });

  // 4. Render buy card directly (bypasses DB art fetch)
  const artBuffer = Buffer.from(artBase64, 'base64');

  const imageBuffer = await renderBuyCardDirect({
    ticker: ticker.toUpperCase(),
    solAmount,
    usdAmount,
    buyerWallet: randomWallet(),
    tier,
    artBuffer,
    logoBuffer: logo_base64 ? Buffer.from(logo_base64, 'base64') : null, // HUD badge uses DexScreener logo
    velocityLabel: tier >= 3 ? pick(['BUYING SPREE', 'FOMO ALERT', 'PUMPING']) : null,
    holderCount: rand(50, 500),
  });

  return imageBuffer.toString('base64');
}

// Direct buy card renderer (bypasses DB art fetch)
async function renderBuyCardDirect({ ticker, solAmount, usdAmount, buyerWallet, tier, artBuffer, logoBuffer, velocityLabel, holderCount }) {
  const W = 530, H = 530;
  const PAD = 20;
  const TIER_COLORS = {
    1: { color: '#00ff88', label: 'BUY' },
    2: { color: '#00bbff', label: 'NOTABLE BUY' },
    3: { color: '#aa66ff', label: 'BIG BUY' },
    4: { color: '#ff8800', label: 'WHALE ALERT' },
  };
  const tierInfo = TIER_COLORS[tier] || TIER_COLORS[1];
  const tierColor = tierInfo.color;
  const tierLabel = tierInfo.label;

  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  // Background
  ctx.fillStyle = '#080c18';
  ctx.fillRect(0, 0, W, H);

  if (artBuffer) {
    try {
      const artPng = await toPng(artBuffer);
      const artImg = await loadImage(artPng);
      const srcW = artImg.width, srcH = artImg.height;
      const srcAspect = srcW / srcH, dstAspect = W / H;
      let sx, sy, sw, sh;
      if (srcAspect > dstAspect) { sh = srcH; sw = srcH * dstAspect; sx = (srcW - sw) / 2; sy = 0; }
      else { sw = srcW; sh = srcW / dstAspect; sx = 0; sy = (srcH - sh) / 2; }
      ctx.drawImage(artImg, sx, sy, sw, sh, 0, 0, W, H);
    } catch (e) {
      console.error('[DEMO] Art render failed:', e.message);
    }
  }

  // Border
  ctx.strokeStyle = tierColor + '55';
  ctx.lineWidth = 3;
  roundRect(ctx, 1.5, 1.5, W - 3, H - 3, 6);
  ctx.stroke();

  // Top accent
  const accentGrad = ctx.createLinearGradient(0, 0, W, 0);
  accentGrad.addColorStop(0, 'rgba(0,0,0,0)');
  accentGrad.addColorStop(0.5, tierColor);
  accentGrad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = accentGrad;
  ctx.fillRect(3, 3, W - 6, 2);

  // Logo badge top-left
  const badgeY = 12, circD = 44, circR = circD / 2;
  const circX = PAD + 4 + circR, circY = badgeY + circR + 3;

  ctx.font = `bold 14px "${FONT}"`;
  const tickerStr = `$${ticker}`;
  const tickerW = ctx.measureText(tickerStr).width;
  const badgeW = 8 + circD + 6 + tickerW + 12;
  const badgeH = circD + 6;

  ctx.fillStyle = 'rgba(0,0,0,0.75)';
  roundRect(ctx, PAD, badgeY, badgeW, badgeH, badgeH / 2);
  ctx.fill();

  if (logoBuffer) {
    try {
      const logoPng = await toPng(logoBuffer);
      const logoImg = await loadImage(logoPng);
      ctx.save();
      ctx.beginPath();
      ctx.arc(circX, circY, circR - 1, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(logoImg, circX - circR + 1, circY - circR + 1, circD - 2, circD - 2);
      ctx.restore();
    } catch (e) { console.warn('[DEMO] logo render, letter fallback:', e.message); }
  }

  ctx.fillStyle = '#ffffff';
  ctx.font = `bold 14px "${FONT}"`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(tickerStr, PAD + 8 + circD + 6, circY);

  // Tier label top-right
  ctx.font = `bold 11px "${FONT}"`;
  const tierLblW = ctx.measureText(tierLabel).width + 20;
  const tierLblH = 22;
  const tierLblX = W - PAD - tierLblW;
  const tierLblY = badgeY + 12;

  ctx.fillStyle = 'rgba(0,0,0,0.75)';
  roundRect(ctx, tierLblX, tierLblY, tierLblW, tierLblH, 5);
  ctx.fill();
  ctx.strokeStyle = tierColor + '44';
  ctx.lineWidth = 1;
  roundRect(ctx, tierLblX, tierLblY, tierLblW, tierLblH, 5);
  ctx.stroke();
  ctx.fillStyle = tierColor;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(tierLabel, tierLblX + tierLblW / 2, tierLblY + tierLblH / 2);

  // Bottom HUD gradient
  const solStr = solAmount.toFixed(3);
  const hudGradTop = H - 180;
  const hudGrad = ctx.createLinearGradient(0, hudGradTop, 0, H);
  hudGrad.addColorStop(0, 'rgba(6,8,16,0)');
  hudGrad.addColorStop(0.3, 'rgba(6,8,16,0.88)');
  hudGrad.addColorStop(1, 'rgba(6,8,16,0.97)');
  ctx.fillStyle = hudGrad;
  ctx.fillRect(0, hudGradTop, W, H - hudGradTop);

  // SOL amount
  ctx.fillStyle = '#ffffff';
  ctx.font = `bold 38px "${FONT}"`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(`${solStr} SOL`, PAD, H - 80);

  // USD
  ctx.fillStyle = tierColor;
  ctx.font = `bold 16px "${FONT}"`;
  ctx.fillText(`$${usdAmount.toLocaleString()}`, PAD, H - 58);

  // Wallet + holders
  ctx.fillStyle = 'rgba(255,255,255,0.4)';
  ctx.font = `11px "${FONT}"`;
  ctx.fillText(buyerWallet, PAD, H - 38);
  if (holderCount) {
    ctx.textAlign = 'right';
    ctx.fillText(`${holderCount} holders`, W - PAD, H - 38);
  }

  // Footer
  ctx.fillStyle = 'rgba(255,255,255,0.15)';
  ctx.font = `9px "${FONT}"`;
  ctx.textAlign = 'left';
  ctx.fillText('Katapult Protocol', PAD, H - 14);
  ctx.textAlign = 'right';
  ctx.fillText('@KatapultLaunchBot', W - PAD, H - 14);

  return canvas.toBuffer('image/png');
}

// ════════════════════════════════════════════
// ROUTE 3: HEALTH SCORE CARD
// ════════════════════════════════════════════

async function generateDemoHealthScore({ logo_base64, art_logo_base64, ticker, token_name, engine = 'legacy', meta = null }) {
  const geminiLogo = art_logo_base64 || logo_base64;
  console.log(`[DEMO] healthscore geminiLogo source: ${art_logo_base64 ? 'art_logo_base64' : 'logo_base64'} (${geminiLogo?.length || 0} chars)`);

  // 1. DNA scan (scan the art logo)
  const dna = await scanLogoBase64(geminiLogo, ticker);
  console.log(`[DEMO] healthscore DNA: mode=${dna.mode}, desc=${dna.description?.substring(0, 60) || 'null'}`);

  let prompt, artLogoBase64 = geminiLogo;

  if (engine === 'db') {
    // ── DB engine: use community_strong or dev_based from art_templates ──
    const slug = pick(['community_strong', 'dev_based']);

    const result = await assembleDbPrompt({
      category: 1,
      theme: slug,
      textEnabled: false,
      mascotImage: geminiLogo ? Buffer.from(geminiLogo, 'base64') : Buffer.alloc(1),
    });

    if (result.images?.[0]?.buffer) {
      artLogoBase64 = result.images[0].buffer.toString('base64');
    }

    // Replace {mascot} based on DNA mode
    let dbPromptHS = result.promptText;
    let logoInstructionHS = '';
    if (dna.mode === 'mascot' && dna.description) {
      dbPromptHS = dbPromptHS.replace(/\{mascot\}/g, `${dna.description} (the hero character, detailed and prominent)`);
      logoInstructionHS = `LOGO REFERENCE: ${dna.description}. Integrate the mascot prominently.`;
    } else {
      const { getArchetypeByIndices } = require('../lib/archetypes');
      const archDesc = getArchetypeByIndices(result.arch_indices, result.clothing);
      dbPromptHS = dbPromptHS.replace(/\{mascot\}/g, archDesc);
      logoInstructionHS = geminiLogo
        ? `LOGO REFERENCE: The attached image is this token's logo — display as a glowing emblem or holographic badge. Do NOT animate it as a character.`
        : '';
    }

    prompt = [
      dbPromptHS,
      logoInstructionHS,
      buildNegativeRules(),
      'Output: 1200x630 banner format, high quality, vibrant colors.',
    ].filter(Boolean).join('\n\n');

    console.log(`[DEMO] healthscore | engine: db | theme: ${slug}`);
  } else {
    // ── Legacy engine ──
    const trustScenes = SCENE_POOLS['shield_wall'] || SCENE_POOLS['rug_proof'] || Object.values(SCENE_POOLS)[0];
    const scene = pick(trustScenes);

    const logoInstruction = !geminiLogo
      ? ''
      : dna.mode === 'mascot' && dna.description
        ? `LOGO REFERENCE: The attached image is this token's logo. ${dna.description}. Integrate the mascot prominently.`
        : `LOGO REFERENCE: The attached image is this token's logo. Integrate it as a glowing emblem or holographic badge in the scene.`;

    const variation = buildVariation();
    prompt = [
      scene,
      logoInstruction,
      STYLE_ANCHOR,
      VARIATION_FRAMING,
      `Shot composition: ${variation.camera}. Lighting: ${variation.lighting}. Atmospheric effects: ${variation.particles}.`,
      'CRITICAL: Do NOT render ANY visible text, letters, numbers, words, or typography anywhere. Zero text.',
      buildNegativeRules(),
      'Output: 1200x630 banner format, high quality, vibrant colors.',
    ].filter(Boolean).join('\n\n');

    console.log('[DEMO] healthscore | engine: legacy');
  }

  const artBase64 = await generateGeminiArt(prompt, artLogoBase64, { fallbackBase64: geminiLogo, meta });
  const artBuffer = Buffer.from(artBase64, 'base64');

  // 3. Composite health score card
  const fakeScore = rand(65, 92);
  const fakeMetrics = [
    { label: 'Liquidity', value: rand(70, 98), color: '#00ff88' },
    { label: 'Mint Authority', value: rand(85, 100), color: '#00ff88' },
    { label: 'Freeze Auth', value: rand(85, 100), color: '#00ff88' },
    { label: 'Holders', value: rand(55, 90), color: rand(55, 90) > 70 ? '#00ff88' : '#ffaa00' },
    { label: 'Token Age', value: rand(40, 85), color: rand(40, 85) > 60 ? '#00ff88' : '#ffaa00' },
    { label: '24h Volume', value: rand(50, 95), color: rand(50, 95) > 60 ? '#00ff88' : '#ffaa00' },
  ];

  const imageBuffer = await renderHealthScoreCard({
    ticker: ticker.toUpperCase(),
    tokenName: token_name,
    score: fakeScore,
    metrics: fakeMetrics,
    artBuffer,
    logoBuffer: logo_base64 ? Buffer.from(logo_base64, 'base64') : null,
    holderCount: rand(50, 500),
    liquidity: rand(5000, 50000),
  });

  return imageBuffer.toString('base64');
}

async function renderHealthScoreCard({ ticker, tokenName, score, metrics, artBuffer, logoBuffer, holderCount, liquidity }) {
  const W = 1200, H = 630;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  // Dark base
  ctx.fillStyle = '#060810';
  ctx.fillRect(0, 0, W, H);

  // Right half: art background
  if (artBuffer) {
    try {
      const artPng = await toPng(artBuffer);
      const artImg = await loadImage(artPng);
      const halfW = W / 2;
      const srcW = artImg.width, srcH = artImg.height;
      const srcAspect = srcW / srcH, dstAspect = halfW / H;
      let sx, sy, sw, sh;
      if (srcAspect > dstAspect) { sh = srcH; sw = srcH * dstAspect; sx = (srcW - sw) / 2; sy = 0; }
      else { sw = srcW; sh = srcW / dstAspect; sx = 0; sy = (srcH - sh) / 2; }
      ctx.drawImage(artImg, sx, sy, sw, sh, halfW, 0, halfW, H);

      // Fade left edge
      const fadeGrad = ctx.createLinearGradient(halfW, 0, halfW + 120, 0);
      fadeGrad.addColorStop(0, '#060810');
      fadeGrad.addColorStop(1, 'rgba(6,8,16,0)');
      ctx.fillStyle = fadeGrad;
      ctx.fillRect(halfW, 0, 120, H);
    } catch (e) {
      console.error('[DEMO] Health card art failed:', e.message);
    }
  }

  // Left panel background
  const panelW = 560;
  ctx.fillStyle = 'rgba(6,8,16,0.95)';
  ctx.fillRect(0, 0, panelW, H);

  // Top accent
  const accentGrad = ctx.createLinearGradient(0, 0, panelW * 0.6, 0);
  accentGrad.addColorStop(0, '#00ff88');
  accentGrad.addColorStop(1, 'rgba(0,255,136,0)');
  ctx.fillStyle = accentGrad;
  ctx.fillRect(0, 0, panelW * 0.6, 3);

  // Logo + ticker
  const logoSize = 64;
  const logoX = 36, logoY = 30;

  if (logoBuffer) {
    try {
      const logoPng = await toPng(logoBuffer);
      const logoImg = await loadImage(logoPng);
      ctx.save();
      ctx.beginPath();
      ctx.arc(logoX + logoSize / 2, logoY + logoSize / 2, logoSize / 2, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(logoImg, logoX, logoY, logoSize, logoSize);
      ctx.restore();

      ctx.strokeStyle = 'rgba(255,255,255,0.15)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(logoX + logoSize / 2, logoY + logoSize / 2, logoSize / 2, 0, Math.PI * 2);
      ctx.stroke();
    } catch (e) { console.warn('[DEMO] health card logo render:', e.message); }
  }

  ctx.fillStyle = '#ffffff';
  ctx.font = `bold 28px "${FONT}"`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(`$${ticker}`, logoX + logoSize + 16, logoY + 24);

  ctx.fillStyle = 'rgba(255,255,255,0.4)';
  ctx.font = `16px "${FONT}"`;
  ctx.fillText(tokenName || '', logoX + logoSize + 16, logoY + 52);

  // Score ring
  const ringCX = 160, ringCY = 220, ringR = 80;
  const scoreColor = score >= 70 ? '#00ff88' : score >= 40 ? '#ff8800' : '#ff3344';

  // Ring background
  ctx.strokeStyle = 'rgba(255,255,255,0.06)';
  ctx.lineWidth = 14;
  ctx.beginPath();
  ctx.arc(ringCX, ringCY, ringR, 0, Math.PI * 2);
  ctx.stroke();

  // Score arc
  const startAngle = -Math.PI / 2;
  const endAngle = startAngle + (score / 100) * Math.PI * 2;
  ctx.strokeStyle = scoreColor;
  ctx.lineWidth = 14;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.arc(ringCX, ringCY, ringR, startAngle, endAngle);
  ctx.stroke();
  ctx.lineCap = 'butt';

  // Score number
  ctx.fillStyle = '#ffffff';
  ctx.font = `bold 48px "${FONT}"`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(score), ringCX, ringCY - 6);

  ctx.fillStyle = 'rgba(255,255,255,0.3)';
  ctx.font = `14px "${FONT}"`;
  ctx.fillText('/100', ringCX, ringCY + 26);

  // Label
  ctx.fillStyle = scoreColor;
  ctx.font = `bold 11px "${FONT}"`;
  ctx.fillText('KATAPULT SCORE', ringCX, ringCY + ringR + 20);

  // Quick stats next to ring
  const statX = 290, statStartY = 160;
  const quickStats = [
    { label: 'Holders', value: holderCount.toLocaleString() },
    { label: 'Liquidity', value: `$${liquidity.toLocaleString()}` },
    { label: 'Status', value: score >= 70 ? 'HEALTHY' : 'CAUTION' },
  ];
  quickStats.forEach((s, i) => {
    const y = statStartY + i * 42;
    ctx.fillStyle = 'rgba(255,255,255,0.25)';
    ctx.font = `10px "${FONT}"`;
    ctx.textAlign = 'left';
    ctx.fillText(s.label.toUpperCase(), statX, y);
    ctx.fillStyle = '#ffffff';
    ctx.font = `bold 18px "${FONT}"`;
    ctx.fillText(s.value, statX, y + 20);
  });

  // Metric bars
  const barStartY = 340;
  const barX = 36, barMaxW = panelW - 72;

  metrics.forEach((m, i) => {
    const y = barStartY + i * 40;

    // Label + value
    ctx.fillStyle = 'rgba(255,255,255,0.4)';
    ctx.font = `11px "${FONT}"`;
    ctx.textAlign = 'left';
    ctx.fillText(m.label, barX, y);
    ctx.textAlign = 'right';
    ctx.fillText(`${m.value}%`, barX + barMaxW, y);

    // Bar background
    ctx.fillStyle = 'rgba(255,255,255,0.06)';
    roundRect(ctx, barX, y + 6, barMaxW, 6, 3);
    ctx.fill();

    // Bar fill
    ctx.fillStyle = m.color;
    const fillW = Math.max(4, (m.value / 100) * barMaxW);
    roundRect(ctx, barX, y + 6, fillW, 6, 3);
    ctx.fill();
  });

  // Footer / branding
  ctx.fillStyle = 'rgba(255,255,255,0.1)';
  ctx.font = `10px "${FONT}"`;
  ctx.textAlign = 'left';
  ctx.fillText('Katapult Protocol — @KatapultLaunchBot', 36, H - 20);

  // Katapult Verified badge bottom-right of panel
  ctx.fillStyle = 'rgba(0,255,136,0.08)';
  roundRect(ctx, panelW - 150, H - 38, 130, 24, 6);
  ctx.fill();
  ctx.strokeStyle = 'rgba(0,255,136,0.2)';
  ctx.lineWidth = 1;
  roundRect(ctx, panelW - 150, H - 38, 130, 24, 6);
  ctx.stroke();
  ctx.fillStyle = '#00ff88';
  ctx.font = `bold 9px "${FONT}"`;
  ctx.textAlign = 'center';
  ctx.fillText('KATAPULT VERIFIED', panelW - 85, H - 23);

  return canvas.toBuffer('image/png');
}

// ════════════════════════════════════════════
// EXPORTS
// ════════════════════════════════════════════

module.exports = {
  generateDemoVoteCard,
  generateDemoBuyAlert,
  generateDemoHealthScore,
  scanLogoBase64,
  renderBuyCardDirect,
};
