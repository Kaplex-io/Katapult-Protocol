// bot/services/watermark-logo.js
// Shared Katapult logo watermark for Canvas2D compositors.
// Used by art-engine.js (buybot cards, vote cards) and raid-card-compositor.js.

const { loadImage } = require('canvas');
const path = require('path');
const fs = require('fs');

const FONT = 'DejaVu Sans';

// Load logo once at module init
let logoBuffer = null;
try {
  const logoPath = path.join(__dirname, '..', '..', 'assets', 'katapult-logo-transparent.png');
  if (fs.existsSync(logoPath)) {
    logoBuffer = fs.readFileSync(logoPath);
    console.log('[WATERMARK] Katapult logo loaded');
  } else {
    console.warn('[WATERMARK] Logo not found at', logoPath);
  }
} catch (e) {
  console.warn('[WATERMARK] Logo load failed:', e.message);
}

/**
 * Draw the Katapult logo watermark on a Canvas2D context.
 * No-op if the logo asset is missing.
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {Object} options
 * @param {number} options.x - Top-left X position
 * @param {number} options.y - Top-left Y position
 * @param {number} options.size - Width and height (square)
 * @param {number} options.opacity - Global alpha (0-1)
 */
async function drawKatapultWatermark(ctx, { x, y, size, opacity }) {
  if (!logoBuffer) return;

  try {
    const logo = await loadImage(logoBuffer);
    ctx.save();
    ctx.globalAlpha = opacity;
    ctx.drawImage(logo, x, y, size, size);
    ctx.restore();
    ctx.globalAlpha = 1;
  } catch (e) {
    // Fallback: draw "K" in a rounded rect
    ctx.fillStyle = 'rgba(0,212,255,0.12)';
    ctx.beginPath();
    roundRect(ctx, x, y, size, size, 10);
    ctx.fill();
    ctx.fillStyle = 'rgba(0,212,255,0.8)';
    ctx.font = `bold ${Math.round(size * 0.45)}px "${FONT}"`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('K', x + size / 2, y + size / 2);
  }
}

function roundRect(ctx, x, y, w, h, radius) {
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.arcTo(x + w, y, x + w, y + radius, radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.arcTo(x + w, y + h, x + w - radius, y + h, radius);
  ctx.lineTo(x + radius, y + h);
  ctx.arcTo(x, y + h, x, y + h - radius, radius);
  ctx.lineTo(x, y + radius);
  ctx.arcTo(x, y, x + radius, y, radius);
  ctx.closePath();
}

module.exports = { drawKatapultWatermark, logoBuffer };
