// bot/services/raid-card-compositor.js
// Raid card HUD compositor — overlays tactical HUD elements onto AI art.
// Same pattern as compositeCard() in art-engine.js but for raid cards.

const { createCanvas, loadImage } = require('canvas');
const { drawKatapultWatermark } = require('./watermark-logo');

const W = 1080;
const H = 1080;
const FONT = 'DejaVu Sans';

const TIER_COLORS = {
  1: { color: '#6b7280', label: 'ASSEMBLING' },
  2: { color: '#3b82f6', label: 'CHARGING' },
  3: { color: '#f59e0b', label: 'RALLYING' },
  4: { color: '#dc2626', label: 'FULL FORCE' },
  5: { color: '#eab308', label: 'LEGENDARY' },
};

/**
 * Composite a raid card HUD overlay onto AI art.
 *
 * @param {Buffer} artBuffer - Raw AI art image buffer
 * @param {Object} state
 * @param {string} state.ticker - Token ticker (e.g. 'PIPPIN')
 * @param {number} state.tier - Current tier (1-5)
 * @param {string} state.tierLabel - Tier label (e.g. 'RALLYING')
 * @returns {Promise<Buffer>} Composited PNG buffer
 */
async function compositeRaidCard(artBuffer, state) {
  const t0 = Date.now();
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  const tier = state.tier || 1;
  const tierInfo = TIER_COLORS[tier] || TIER_COLORS[1];
  const ticker = state.ticker || '';
  const tierLabel = state.tierLabel || tierInfo.label;

  // ── 1. AI ART — full bleed, crop-to-fill ─────────────────────────────────
  try {
    const artImg = await loadImage(artBuffer);
    const srcW = artImg.width;
    const srcH = artImg.height;
    const srcAspect = srcW / srcH;
    const dstAspect = W / H; // 1:1
    let sx, sy, sw, sh;
    if (srcAspect > dstAspect) {
      sh = srcH;
      sw = srcH * dstAspect;
      sx = (srcW - sw) / 2;
      sy = 0;
    } else {
      sw = srcW;
      sh = srcW / dstAspect;
      sx = 0;
      sy = (srcH - sh) / 2;
    }
    ctx.drawImage(artImg, sx, sy, sw, sh, 0, 0, W, H);
  } catch (e) {
    console.error('[RAID-COMP] Art render failed:', e.message);
    // Dark fallback
    const grad = ctx.createLinearGradient(0, 0, W, H);
    grad.addColorStop(0, '#0a0a1a');
    grad.addColorStop(1, '#1a0a2a');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);
  }

  // ── 2. TOP GRADIENT OVERLAY (120px) ───────────────────────────────────────
  const topGrad = ctx.createLinearGradient(0, 0, 0, 120);
  topGrad.addColorStop(0, 'rgba(0,0,0,0.9)');
  topGrad.addColorStop(0.25, 'rgba(0,0,0,0.8)');
  topGrad.addColorStop(0.55, 'rgba(0,0,0,0.5)');
  topGrad.addColorStop(0.80, 'rgba(0,0,0,0.2)');
  topGrad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = topGrad;
  ctx.fillRect(0, 0, W, 120);

  // ── 3. "RAID INCOMING" header text ────────────────────────────────────────
  const headerText = 'RAID INCOMING';
  ctx.font = `bold 38px "${FONT}"`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  const headerY = 42;
  const headerMetrics = ctx.measureText(headerText);
  const headerW = headerMetrics.width;
  const boltGap = 20;
  const boltSize = 38;

  // Draw lightning bolt paths flanking the text
  const boltLeftX = (W / 2) - (headerW / 2) - boltGap - boltSize;
  const boltRightX = (W / 2) + (headerW / 2) + boltGap;

  ctx.fillStyle = '#ef4444';
  drawLightningBolt(ctx, boltLeftX, headerY - boltSize / 2, boltSize);
  drawLightningBolt(ctx, boltRightX, headerY - boltSize / 2, boltSize);

  // Header text with shadow
  drawTextWithShadow(ctx, headerText, W / 2, headerY, '#ef4444', 4);

  // ── 4. RED ACCENT LINE (thin, fading at edges) ───────────────────────────
  const lineY = 75;
  const lineGrad = ctx.createLinearGradient(0, 0, W, 0);
  lineGrad.addColorStop(0, 'rgba(239,68,68,0)');
  lineGrad.addColorStop(0.2, 'rgba(239,68,68,0.8)');
  lineGrad.addColorStop(0.8, 'rgba(239,68,68,0.8)');
  lineGrad.addColorStop(1, 'rgba(239,68,68,0)');
  ctx.fillStyle = lineGrad;
  ctx.fillRect(0, lineY, W, 3);

  // ── 5. $TICKER (left-aligned) ─────────────────────────────────────────────
  if (ticker) {
    const tickerText = `$${ticker}`;
    ctx.font = `bold 52px "${FONT}"`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    drawTextWithShadow(ctx, tickerText, 50, 120, '#10b981', 4);
  }

  // ── 6. TIER CHIP (right-aligned, no background) ──────────────────────────
  ctx.textAlign = 'right';
  ctx.textBaseline = 'alphabetic';

  // Tier label (e.g. "RALLYING")
  ctx.font = `22px "${FONT}"`;
  const labelX = W - 50;
  drawTextWithShadow(ctx, tierLabel, labelX, 122, 'rgba(255,255,255,0.75)', 3);

  // Measure label to position divider and tier number
  const labelMetrics = ctx.measureText(tierLabel);
  const dividerX = labelX - labelMetrics.width - 12;

  // Vertical divider
  ctx.fillStyle = 'rgba(255,255,255,0.3)';
  ctx.fillRect(dividerX, 102, 1, 24);

  // Tier number (e.g. "T3")
  const tierText = `T${tier}`;
  ctx.font = `bold 26px "${FONT}"`;
  drawTextWithShadow(ctx, tierText, dividerX - 12, 122, tierInfo.color, 3);

  // ── 7. KATAPULT WATERMARK ─────────────────────────────────────────────────
  await drawKatapultWatermark(ctx, { x: W - 220, y: H - 220, size: 210, opacity: 0.9 });

  // ── DONE ──────────────────────────────────────────────────────────────────
  const buf = canvas.toBuffer('image/png');
  const ms = Date.now() - t0;
  console.log(`[RAID-COMP] Composited: ticker=$${ticker} tier=T${tier} tierLabel=${tierLabel} artSize=${artBuffer.length} compositeMs=${ms}`);

  return buf;
}

/**
 * Composite a RAID COMPLETE closing card — gold theme.
 * Same layout as the raid card but with gold accents and "RAID COMPLETE" header.
 *
 * @param {Buffer} artBuffer - Raw AI art image buffer
 * @param {Object} state
 * @param {string} state.ticker
 * @param {number} state.tier - Peak tier reached
 * @param {string} state.tierLabel
 * @returns {Promise<Buffer>}
 */
async function compositeClosingCard(artBuffer, state) {
  const t0 = Date.now();
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  const tier = state.tier || 1;
  const tierInfo = TIER_COLORS[tier] || TIER_COLORS[1];
  const ticker = state.ticker || '';
  const tierLabel = state.tierLabel || tierInfo.label;

  const GOLD = '#eab308';

  // ── 1. AI ART — full bleed ────────────────────────────────────────────────
  try {
    const artImg = await loadImage(artBuffer);
    const srcW = artImg.width;
    const srcH = artImg.height;
    const srcAspect = srcW / srcH;
    const dstAspect = W / H;
    let sx, sy, sw, sh;
    if (srcAspect > dstAspect) {
      sh = srcH; sw = srcH * dstAspect; sx = (srcW - sw) / 2; sy = 0;
    } else {
      sw = srcW; sh = srcW / dstAspect; sx = 0; sy = (srcH - sh) / 2;
    }
    ctx.drawImage(artImg, sx, sy, sw, sh, 0, 0, W, H);
  } catch (e) {
    const grad = ctx.createLinearGradient(0, 0, W, H);
    grad.addColorStop(0, '#1a0a00');
    grad.addColorStop(1, '#0a1a00');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);
  }

  // ── 2. TOP GRADIENT — gold tinted ─────────────────────────────────────────
  const topGrad = ctx.createLinearGradient(0, 0, 0, 120);
  topGrad.addColorStop(0, 'rgba(0,0,0,0.9)');
  topGrad.addColorStop(0.25, 'rgba(0,0,0,0.8)');
  topGrad.addColorStop(0.55, 'rgba(0,0,0,0.5)');
  topGrad.addColorStop(0.80, 'rgba(0,0,0,0.2)');
  topGrad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = topGrad;
  ctx.fillRect(0, 0, W, 120);

  // ── 3. "RAID COMPLETE" header — gold ──────────────────────────────────────
  const headerText = 'RAID COMPLETE';
  ctx.font = `bold 38px "${FONT}"`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  const headerY = 42;
  const headerMetrics = ctx.measureText(headerText);
  const headerW = headerMetrics.width;
  const boltGap = 20;
  const boltSize = 38;

  // Trophy/star icons flanking
  ctx.fillStyle = GOLD;
  drawTrophy(ctx, (W / 2) - (headerW / 2) - boltGap - boltSize, headerY - boltSize / 2, boltSize);
  drawTrophy(ctx, (W / 2) + (headerW / 2) + boltGap, headerY - boltSize / 2, boltSize);

  drawTextWithShadow(ctx, headerText, W / 2, headerY, GOLD, 4);

  // ── 4. GOLD ACCENT LINE ──────────────────────────────────────────────────
  const lineY = 75;
  const lineGrad = ctx.createLinearGradient(0, 0, W, 0);
  lineGrad.addColorStop(0, 'rgba(234,179,8,0)');
  lineGrad.addColorStop(0.2, 'rgba(234,179,8,0.8)');
  lineGrad.addColorStop(0.8, 'rgba(234,179,8,0.8)');
  lineGrad.addColorStop(1, 'rgba(234,179,8,0)');
  ctx.fillStyle = lineGrad;
  ctx.fillRect(0, lineY, W, 3);

  // ── 5. $TICKER ────────────────────────────────────────────────────────────
  if (ticker) {
    ctx.font = `bold 52px "${FONT}"`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    drawTextWithShadow(ctx, `$${ticker}`, 50, 120, '#10b981', 4);
  }

  // ── 6. PEAK TIER chip ─────────────────────────────────────────────────────
  ctx.textAlign = 'right';
  ctx.textBaseline = 'alphabetic';

  ctx.font = `22px "${FONT}"`;
  const labelX = W - 50;
  drawTextWithShadow(ctx, `PEAK: ${tierLabel}`, labelX, 122, 'rgba(255,255,255,0.75)', 3);

  const labelMetrics = ctx.measureText(`PEAK: ${tierLabel}`);
  const dividerX = labelX - labelMetrics.width - 12;

  ctx.fillStyle = 'rgba(255,255,255,0.3)';
  ctx.fillRect(dividerX, 102, 1, 24);

  ctx.font = `bold 26px "${FONT}"`;
  drawTextWithShadow(ctx, `T${tier}`, dividerX - 12, 122, GOLD, 3);

  // ── 7. WATERMARK ──────────────────────────────────────────────────────────
  await drawKatapultWatermark(ctx, { x: W - 220, y: H - 220, size: 210, opacity: 0.9 });

  const buf = canvas.toBuffer('image/png');
  const ms = Date.now() - t0;
  console.log(`[RAID-COMP] Closing card: ticker=$${ticker} peakTier=T${tier} compositeMs=${ms}`);

  return buf;
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function drawTextWithShadow(ctx, text, x, y, fillColor, blur) {
  ctx.save();
  ctx.fillStyle = 'rgba(0,0,0,0.9)';
  ctx.filter = `blur(${blur}px)`;
  ctx.fillText(text, x, y + 3);
  ctx.restore();
  ctx.fillStyle = fillColor;
  ctx.filter = 'none';
  ctx.fillText(text, x, y);
}

function drawLightningBolt(ctx, x, y, size) {
  const scale = size / 24;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);
  ctx.beginPath();
  ctx.moveTo(13, 2);
  ctx.lineTo(4, 14);
  ctx.lineTo(11, 14);
  ctx.lineTo(9, 22);
  ctx.lineTo(18, 10);
  ctx.lineTo(11, 10);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawTrophy(ctx, x, y, size) {
  const scale = size / 24;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);
  ctx.beginPath();
  // Simple trophy/star shape
  ctx.moveTo(12, 2);
  ctx.lineTo(15, 9);
  ctx.lineTo(22, 9);
  ctx.lineTo(16, 14);
  ctx.lineTo(18, 22);
  ctx.lineTo(12, 17);
  ctx.lineTo(6, 22);
  ctx.lineTo(8, 14);
  ctx.lineTo(2, 9);
  ctx.lineTo(9, 9);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

module.exports = { compositeRaidCard, compositeClosingCard, TIER_COLORS };
