// bot/services/video-overlay.js
// Renders buy card HUD as transparent PNG overlay and composites onto video via ffmpeg.
// HUD rendered at 720x720 to match Grok video output (1:1 720p).

const { createCanvas, loadImage, registerFont } = require('canvas');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const sharp = require('sharp');

const FONT = 'DejaVu Sans';
const VW = 720; // Video width (Grok 720p 1:1)
const VH = 720;
const S = VW / 530; // Scale factor from 530 buy-card coords to 720

// Katapult logo cache
let _kLogoBuffer = null;
function getKatapultLogo() {
  if (_kLogoBuffer) return _kLogoBuffer;
  try {
    const p = path.join(__dirname, '..', '..', 'assets', 'katapult-logo.png');
    if (fs.existsSync(p)) { _kLogoBuffer = fs.readFileSync(p); return _kLogoBuffer; }
  } catch (e) { console.warn('[VIDEO-OVERLAY] logo load failed:', e.message); }
  return null;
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

async function toPng(buf) {
  try { return await sharp(buf).png().toBuffer(); } catch { return buf; }
}

const TIER_COLORS = {
  1: { color: '#00ff88', label: 'BUY' },
  2: { color: '#00bbff', label: 'NOTABLE BUY' },
  3: { color: '#aa66ff', label: 'BIG BUY' },
  4: { color: '#ff8800', label: 'WHALE ALERT' },
};

/**
 * Render buy card HUD as transparent PNG at 720x720.
 * No background — just the overlay elements.
 *
 * @param {Object} opts
 * @param {string} opts.ticker
 * @param {number} opts.solAmount
 * @param {number} opts.usdAmount
 * @param {string} opts.buyerWallet
 * @param {number} opts.tier - 1-4
 * @param {Buffer|null} opts.logoBuffer - Token logo for badge
 * @param {string|null} opts.velocityLabel
 * @param {number|null} opts.holderCount
 * @returns {Promise<Buffer>} - PNG buffer with transparency
 */
async function renderBuyCardOverlay(opts) {
  const { ticker, solAmount, usdAmount, buyerWallet, tier, logoBuffer, velocityLabel, holderCount } = opts;
  const tierInfo = TIER_COLORS[tier] || TIER_COLORS[1];
  const tierColor = tierInfo.color;
  const tierLabel = tierInfo.label;
  const PAD = Math.round(20 * S);

  const canvas = createCanvas(VW, VH);
  const ctx = canvas.getContext('2d');
  // Transparent background — don't fill anything

  // ── TIER BORDER ──
  ctx.strokeStyle = tierColor + '55';
  ctx.lineWidth = Math.round(3 * S);
  roundRect(ctx, Math.round(1.5 * S), Math.round(1.5 * S), VW - Math.round(3 * S), VH - Math.round(3 * S), Math.round(6 * S));
  ctx.stroke();

  // Top accent line
  const accentGrad = ctx.createLinearGradient(0, 0, VW, 0);
  accentGrad.addColorStop(0, 'rgba(0,0,0,0)');
  accentGrad.addColorStop(0.5, tierColor);
  accentGrad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = accentGrad;
  ctx.fillRect(Math.round(3 * S), Math.round(3 * S), VW - Math.round(6 * S), Math.round(2 * S));

  // ── TOP-LEFT BADGE: Logo + $TICKER ──
  const badgeY = Math.round(12 * S);
  const circD = Math.round(44 * S);
  const circR = circD / 2;
  const circX = PAD + Math.round(4 * S) + circR;
  const circY = badgeY + circR + Math.round(3 * S);

  ctx.font = `bold ${Math.round(14 * S)}px "${FONT}"`;
  const tickerStr = `$${ticker}`;
  const tickerW = ctx.measureText(tickerStr).width;
  const badgeW = Math.round(8 * S) + circD + Math.round(6 * S) + tickerW + Math.round(12 * S);
  const badgeH = circD + Math.round(6 * S);

  ctx.fillStyle = 'rgba(0,0,0,0.75)';
  roundRect(ctx, PAD, badgeY, badgeW, badgeH, badgeH / 2);
  ctx.fill();

  // Token logo in circle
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
    } catch (e) { console.warn('[VIDEO-OVERLAY] token logo render failed:', e.message); }
  }

  // Circle border
  ctx.strokeStyle = 'rgba(255,255,255,0.2)';
  ctx.lineWidth = Math.round(1.5 * S);
  ctx.beginPath();
  ctx.arc(circX, circY, circR, 0, Math.PI * 2);
  ctx.stroke();

  // Ticker text
  ctx.fillStyle = '#ffffff';
  ctx.font = `bold ${Math.round(14 * S)}px "${FONT}"`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(tickerStr, PAD + Math.round(8 * S) + circD + Math.round(6 * S), circY);

  // ── TOP-RIGHT: K logo + tier label ──
  const kBadgeSize = Math.round(44 * S);
  const kBadgeX = VW - PAD - kBadgeSize;
  const kBadgeY = badgeY;

  ctx.fillStyle = 'rgba(0,0,0,0.6)';
  ctx.beginPath();
  ctx.arc(kBadgeX + kBadgeSize / 2, kBadgeY + kBadgeSize / 2, kBadgeSize / 2, 0, Math.PI * 2);
  ctx.fill();

  const kLogo = getKatapultLogo();
  if (kLogo) {
    try {
      const kLogoPng = await toPng(kLogo);
      const kLogoImg = await loadImage(kLogoPng);
      ctx.save();
      ctx.beginPath();
      ctx.arc(kBadgeX + kBadgeSize / 2, kBadgeY + kBadgeSize / 2, kBadgeSize / 2 - 2, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(kLogoImg, kBadgeX + 2, kBadgeY + 2, kBadgeSize - 4, kBadgeSize - 4);
      ctx.restore();
    } catch (e) { console.warn('[VIDEO-OVERLAY] katapult badge render failed:', e.message); }
  }

  ctx.strokeStyle = 'rgba(255,255,255,0.15)';
  ctx.lineWidth = Math.round(1.5 * S);
  ctx.beginPath();
  ctx.arc(kBadgeX + kBadgeSize / 2, kBadgeY + kBadgeSize / 2, kBadgeSize / 2, 0, Math.PI * 2);
  ctx.stroke();

  // Tier label badge
  ctx.font = `bold ${Math.round(11 * S)}px "${FONT}"`;
  const tierLblW = ctx.measureText(tierLabel).width + Math.round(20 * S);
  const tierLblH = Math.round(22 * S);
  const tierLblX = VW - PAD - tierLblW;
  const tierLblY = kBadgeY + kBadgeSize + Math.round(6 * S);

  ctx.fillStyle = 'rgba(0,0,0,0.75)';
  roundRect(ctx, tierLblX, tierLblY, tierLblW, tierLblH, Math.round(5 * S));
  ctx.fill();
  ctx.strokeStyle = tierColor + '44';
  ctx.lineWidth = 1;
  roundRect(ctx, tierLblX, tierLblY, tierLblW, tierLblH, Math.round(5 * S));
  ctx.stroke();
  ctx.fillStyle = tierColor;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(tierLabel, tierLblX + tierLblW / 2, tierLblY + tierLblH / 2);

  // ── VELOCITY BANNER — top center, prominent ──
  if (velocityLabel) {
    const velText = velocityLabel.replace(/[\u{1F000}-\u{1FFFF}]|[\u{2600}-\u{27BF}]|[\u{FE00}-\u{FEFF}]/gu, '').trim();
    ctx.font = `bold ${Math.round(18 * S)}px "${FONT}"`;
    const velW = ctx.measureText(velText).width + Math.round(40 * S);
    const velH = Math.round(36 * S);
    const velX = (VW - velW) / 2;
    const velY = Math.round(8 * S);

    // Outer glow
    ctx.fillStyle = tierColor + '30';
    roundRect(ctx, velX - 3, velY - 3, velW + 6, velH + 6, velH / 2 + 3);
    ctx.fill();
    // Dark pill
    ctx.fillStyle = 'rgba(0,0,0,0.85)';
    roundRect(ctx, velX, velY, velW, velH, velH / 2);
    ctx.fill();
    // Border
    ctx.strokeStyle = tierColor + 'aa';
    ctx.lineWidth = Math.round(2 * S);
    roundRect(ctx, velX, velY, velW, velH, velH / 2);
    ctx.stroke();
    // Text
    ctx.fillStyle = tierColor;
    ctx.font = `bold ${Math.round(18 * S)}px "${FONT}"`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(velText, velX + velW / 2, velY + velH / 2);
  }

  // ── BOTTOM HUD ──
  const solStr = typeof solAmount === 'number' ? solAmount.toFixed(4) : String(solAmount || '?');
  const solNum = parseFloat(solStr) || 0;
  const solFontSize = Math.round(38 * S);

  const line4Y = VH - Math.round(14 * S);
  const barY = line4Y - Math.round(14 * S) - Math.round(4 * S);
  const line2Y = barY - Math.round(16 * S);
  const line1BaseY = line2Y - Math.round(14 * S);

  // HUD gradient
  const gradTop = line1BaseY - solFontSize - Math.round(40 * S);
  const hudGrad = ctx.createLinearGradient(0, gradTop, 0, VH);
  hudGrad.addColorStop(0, 'rgba(6,8,16,0)');
  hudGrad.addColorStop(0.3, 'rgba(6,8,16,0.88)');
  hudGrad.addColorStop(1, 'rgba(6,8,16,0.97)');
  ctx.fillStyle = hudGrad;
  ctx.fillRect(0, gradTop, VW, VH - gradTop);

  // Footer
  const kLogoSize = Math.round(16 * S);
  let kLogoRendered = false;
  if (kLogo) {
    try {
      const kLogoPng = await toPng(kLogo);
      const kLogoImg = await loadImage(kLogoPng);
      ctx.save();
      ctx.globalAlpha = 0.7;
      ctx.drawImage(kLogoImg, PAD, line4Y - kLogoSize / 2, kLogoSize, kLogoSize);
      ctx.restore();
      kLogoRendered = true;
    } catch (e) { console.warn('[VIDEO-OVERLAY] footer logo render failed:', e.message); }
  }
  const fTextLeft = kLogoRendered ? PAD + kLogoSize + Math.round(4 * S) : PAD;
  ctx.fillStyle = 'rgba(255,255,255,0.15)';
  ctx.font = `${Math.round(9 * S)}px "${FONT}"`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText('Katapult Protocol', fTextLeft, line4Y);
  ctx.textAlign = 'right';
  ctx.fillText('@KatapultLaunchBot', VW - PAD, line4Y);

  // Pressure bar
  const barH = Math.round(4 * S);
  const barW = VW - PAD * 2;
  ctx.fillStyle = 'rgba(255,255,255,0.08)';
  roundRect(ctx, PAD, barY, barW, barH, Math.round(2 * S));
  ctx.fill();
  const fillPct = Math.max(0.2, Math.min(solNum / 100, 1));
  const fillW = fillPct * barW;
  const barGrad = ctx.createLinearGradient(PAD, 0, PAD + barW, 0);
  barGrad.addColorStop(0, tierColor);
  barGrad.addColorStop(1, tierColor + '66');
  ctx.fillStyle = barGrad;
  roundRect(ctx, PAD, barY, fillW, barH, Math.round(2 * S));
  ctx.fill();

  // Wallet + holders
  ctx.font = `${Math.round(12 * S)}px "${FONT}"`;
  ctx.textBaseline = 'middle';
  if (buyerWallet) {
    ctx.fillStyle = 'rgba(255,255,255,0.4)';
    ctx.textAlign = 'left';
    ctx.fillText(buyerWallet, PAD, line2Y);
  }
  if (holderCount) {
    ctx.fillStyle = 'rgba(255,255,255,0.4)';
    ctx.textAlign = 'right';
    ctx.fillText(`${Number(holderCount).toLocaleString()} holders`, VW - PAD, line2Y);
  }

  // SOL amount + USD
  ctx.fillStyle = tierColor;
  ctx.font = `bold ${solFontSize}px "${FONT}"`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(solStr, PAD, line1BaseY);

  const solTxtW = ctx.measureText(solStr).width;
  ctx.fillStyle = 'rgba(255,255,255,0.5)';
  ctx.font = `${Math.round(16 * S)}px "${FONT}"`;
  ctx.textBaseline = 'alphabetic';
  ctx.fillText('SOL', PAD + solTxtW + Math.round(6 * S), line1BaseY);

  if (usdAmount) {
    const usdDisp = typeof usdAmount === 'number' ? `$${usdAmount.toFixed(2)}` : `${usdAmount}`;
    ctx.fillStyle = tierColor + '99';
    ctx.font = `bold ${Math.round(22 * S)}px "${FONT}"`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(usdDisp, VW - PAD, line1BaseY);
  }

  return canvas.toBuffer('image/png');
}

/**
 * Composite a transparent PNG overlay onto a video using ffmpeg.
 *
 * @param {Buffer} videoBuffer - MP4 video buffer
 * @param {Buffer} overlayPng - Transparent PNG overlay
 * @returns {Promise<Buffer>} - Composited MP4 buffer
 */
async function compositeVideoOverlay(videoBuffer, overlayPng) {
  const tmpDir = os.tmpdir();
  const ts = Date.now();
  const videoPath = path.join(tmpDir, `katapult_vid_${ts}.mp4`);
  const overlayPath = path.join(tmpDir, `katapult_ovl_${ts}.png`);
  const outputPath = path.join(tmpDir, `katapult_out_${ts}.mp4`);

  // Write temp files
  fs.writeFileSync(videoPath, videoBuffer);
  fs.writeFileSync(overlayPath, overlayPng);

  return new Promise((resolve, reject) => {
    const ffmpeg = spawn('ffmpeg', [
      '-y',
      '-i', videoPath,
      '-i', overlayPath,
      '-filter_complex', '[0:v][1:v]overlay=0:0:format=auto',
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', '23',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      '-an', // no audio
      outputPath,
    ]);

    let stderr = '';
    ffmpeg.stderr.on('data', (d) => { stderr += d.toString(); });

    ffmpeg.on('close', (code) => {
      // Clean up input temp files
      try { fs.unlinkSync(videoPath); } catch (e) { console.warn('[VIDEO-OVERLAY] cleanup videoPath failed:', e.message); }
      try { fs.unlinkSync(overlayPath); } catch (e) { console.warn('[VIDEO-OVERLAY] cleanup overlayPath failed:', e.message); }

      if (code !== 0) {
        try { fs.unlinkSync(outputPath); } catch (e) { console.warn('[VIDEO-OVERLAY] cleanup outputPath failed:', e.message); }
        console.error('[VIDEO-OVERLAY] ffmpeg failed:', stderr.slice(-500));
        return reject(new Error(`ffmpeg exited with code ${code}`));
      }

      try {
        const result = fs.readFileSync(outputPath);
        fs.unlinkSync(outputPath);
        console.log(`[VIDEO-OVERLAY] Composited: ${Math.round(result.length / 1024)}KB`);
        resolve(result);
      } catch (e) {
        reject(new Error('Failed to read ffmpeg output: ' + e.message));
      }
    });

    ffmpeg.on('error', (err) => {
      try { fs.unlinkSync(videoPath); } catch (e) { console.warn('[VIDEO-OVERLAY] error cleanup videoPath failed:', e.message); }
      try { fs.unlinkSync(overlayPath); } catch (e) { console.warn('[VIDEO-OVERLAY] error cleanup overlayPath failed:', e.message); }
      try { fs.unlinkSync(outputPath); } catch (e) { console.warn('[VIDEO-OVERLAY] error cleanup outputPath failed:', e.message); }
      reject(new Error('ffmpeg not found or failed to start: ' + err.message));
    });
  });
}

module.exports = { renderBuyCardOverlay, compositeVideoOverlay };
