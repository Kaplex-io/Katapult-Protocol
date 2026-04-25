// bot/services/buy-card.js
// Buy Card V4 — Premium crypto trading card
// 530×530 square, full-bleed art + compact dark HUD
// canvas + sharp

const sharp = require('sharp');
const { createCanvas, loadImage, registerFont } = require('canvas');
const { supabase } = require('../lib/supabase');
const { safeFetch } = require('../lib/safeFetch');
const path = require('path');
const fs = require('fs');

// Register bundled fonts
try {
  const fontsDir = path.join(__dirname, '..', '..', 'fonts');
  registerFont(path.join(fontsDir, 'DejaVuSans.ttf'), { family: 'DejaVu Sans' });
  registerFont(path.join(fontsDir, 'DejaVuSans-Bold.ttf'), { family: 'DejaVu Sans', weight: 'bold' });
} catch (e) {
  console.warn('[BUY-CARD] Font registration failed:', e.message);
}

// Load Katapult K logo once at startup
let katapultLogoBuffer = null;
try {
  const logoPath = path.join(__dirname, '..', '..', 'assets', 'katapult-logo-transparent.png');
  if (fs.existsSync(logoPath)) {
    katapultLogoBuffer = fs.readFileSync(logoPath);
    console.log('[BUY-CARD] Katapult logo loaded');
  }
} catch (e) {
  console.warn('[BUY-CARD] Katapult logo load failed:', e.message);
}

const W = 530;
const H = 530;
const FONT = 'DejaVu Sans';
const PAD = 20; // standard horizontal padding

const TIER_COLORS = {
  1: { color: '#00ff88', label: 'BUY' },
  2: { color: '#00bbff', label: 'NOTABLE BUY' },
  3: { color: '#aa66ff', label: 'BIG BUY' },
  4: { color: '#ff8800', label: 'WHALE ALERT' },
};

// ============================================
// ART FETCHING — fallback chain
// ============================================

async function getArtForListing(listingId, tier) {
  // 1. buy_card_pool — listing-specific
  if (listingId) {
    try {
      const { data: poolItems } = await supabase
        .from('buy_card_pool')
        .select('id, image_base64, storage_url, tier, created_by_user_id, used_count')
        .filter('listing_id', 'eq', listingId)
        .filter('active', 'eq', true)
        .or(`tier.eq.${tier},tier.is.null`)
        .order('used_count', { ascending: true })
        .limit(5);

      const art = await pickPoolArt(poolItems);
      if (art) return art;
    } catch (e) { console.warn('[BUY-CARD] listing pool fetch:', e.message); }

    // 1b. No art at this tier — try any tier for this listing (e.g. T2 falls back to T1 art)
    try {
      const { data: anyTierItems } = await supabase
        .from('buy_card_pool')
        .select('id, image_base64, storage_url, tier, created_by_user_id, used_count')
        .filter('listing_id', 'eq', listingId)
        .filter('active', 'eq', true)
        .order('used_count', { ascending: true })
        .limit(5);

      const anyArt = await pickPoolArt(anyTierItems);
      if (anyArt) {
        console.log(`[BUY-CARD] No art at tier ${tier}, using listing art from another tier`);
        return anyArt;
      }
    } catch (e) { console.warn('[BUY-CARD] listing any-tier fetch:', e.message); }
  }

  // 2. buy_card_pool — global defaults (listing_id IS NULL)
  try {
    const { data: globalItems, error: globalErr } = await supabase
      .from('buy_card_pool')
      .select('id, image_base64, storage_url, tier, created_by_user_id, used_count')
      .filter('listing_id', 'is', null)
      .filter('active', 'eq', true)
      .or(`tier.eq.${tier},tier.is.null`)
      .order('used_count', { ascending: true })
      .limit(5);

    if (globalErr) console.error('[BUY-CARD] Global pool query error:', globalErr.message);
    console.log(`[BUY-CARD] Global pool: ${globalItems?.length || 0} results for tier ${tier}`);

    const art = await pickPoolArt(globalItems);
    if (art) return art;
  } catch (e) {
    console.error('[BUY-CARD] Global pool error:', e.message);
  }

  // 3. art_backgrounds
  try {
    const { data: bgs } = await supabase
      .from('art_backgrounds')
      .select('id, image_base64, used_count')
      .not('image_base64', 'is', null)
      .order('used_count', { ascending: true })
      .limit(10);

    if (bgs && bgs.length > 0) {
      const pick = bgs[Math.floor(Math.random() * bgs.length)];
      try { await supabase.from('art_backgrounds').update({ used_count: (pick.used_count || 0) + 1 }).eq('id', pick.id); } catch (e) { console.warn('[BUY-CARD] bg used_count update:', e.message); }
      return { buffer: Buffer.from(pick.image_base64, 'base64'), artCredit: null };
    }
  } catch (e) { console.warn('[BUY-CARD] background pool fetch:', e.message); }

  return null;
}

async function pickPoolArt(items) {
  if (!items || items.length === 0) return null;
  // Round-robin: pick least-used item (items already sorted by used_count ascending)
  const pick = items[0];

  // Increment used_count (fire-and-forget, must not throw)
  try { await supabase.from('buy_card_pool').update({ used_count: (pick.used_count || 0) + 1 }).eq('id', pick.id); } catch (e) { console.warn('[BUY-CARD] pool used_count update:', e.message); }

  let buf = null;
  if (pick.image_base64) {
    let raw = pick.image_base64;
    const commaIdx = raw.indexOf(',');
    if (commaIdx !== -1 && commaIdx < 100) raw = raw.slice(commaIdx + 1);
    raw = raw.replace(/\s/g, '');
    buf = Buffer.from(raw, 'base64');
    console.log(`[BUY-CARD] Pool art: id=${pick.id.slice(0, 8)}, b64len=${pick.image_base64.length}, bufLen=${buf.length}`);
  } else if (pick.storage_url) {
    try {
      const res = await safeFetch(pick.storage_url);
      if (res.ok) buf = Buffer.from(await res.arrayBuffer());
    } catch (e) {
      console.error(`[BUY-CARD] Pool art URL fetch failed: ${e.message}`);
    }
  }
  if (!buf || buf.length < 100) {
    console.error(`[BUY-CARD] Pool art buffer invalid: len=${buf?.length || 0}`);
    return null;
  }
  return { buffer: buf, artCredit: pick.created_by_user_id || null };
}

// Fetch token logo as a buffer (returns null if unavailable)
async function getTokenLogo(listingId) {
  if (!listingId) return null;
  try {
    const { data } = await supabase
      .from('token_listings')
      .select('logo_cached_base64, logo_url')
      .eq('id', listingId)
      .single();
    if (data?.logo_cached_base64) return Buffer.from(data.logo_cached_base64, 'base64');
    if (data?.logo_url) {
      const res = await safeFetch(data.logo_url);
      if (res.ok) return Buffer.from(await res.arrayBuffer());
    }
  } catch (e) { console.warn('[BUY-CARD] logo fetch fallback:', e.message); }
  return null;
}

// ============================================
// HELPERS
// ============================================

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

// Convert any image buffer to PNG via sharp (normalizes JPEG, WebP, etc.)
async function toPng(buf) {
  try {
    return await sharp(buf).png().toBuffer();
  } catch (e) {
    console.error('[BUY-CARD] sharp→PNG failed:', e.message);
    return buf; // return original, let loadImage try
  }
}

// ============================================
// MAIN RENDERER
// ============================================

async function renderBuyCard({ ticker, solAmount, usdAmount, buyerWallet, tier, alertTier, listingId, velocityLabel, holderCount }) {
  // Use alertTier for ALL visual styling — this is the user's actual tier (1 or 2)
  // effectiveTier (tier param) is only for prompt intensity, not display
  const displayTier = alertTier || tier;
  const tierInfo = TIER_COLORS[displayTier] || TIER_COLORS[1];
  const tierColor = tierInfo.color;
  const tierLabel = tierInfo.label;

  // Pool lookup also uses alertTier
  const poolTier = displayTier;

  // Fetch art + logo in parallel
  const [artResult, logoRaw] = await Promise.all([
    getArtForListing(listingId, poolTier).catch((e) => { console.error('[BUY-CARD] art fetch:', e.message); return null; }),
    getTokenLogo(listingId).catch(() => null),
  ]);

  console.log(`[BUY-CARD] artResult: bufLen=${artResult?.buffer?.length || 0}, logo: ${logoRaw ? logoRaw.length + 'b' : 'none'}`);

  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  // ═══════════════════════════════════════════
  // 1. BACKGROUND — art or logo fallback
  // ═══════════════════════════════════════════
  ctx.fillStyle = '#080c18';
  ctx.fillRect(0, 0, W, H);

  let artRendered = false;

  if (artResult?.buffer) {
    try {
      const artPng = await toPng(artResult.buffer);
      const artImg = await loadImage(artPng);
      console.log(`[BUY-CARD] Art loaded: ${artImg.width}x${artImg.height}`);

      // Full-bleed crop-to-fill
      const srcW = artImg.width, srcH = artImg.height;
      const srcAspect = srcW / srcH, dstAspect = W / H;
      let sx, sy, sw, sh;
      if (srcAspect > dstAspect) { sh = srcH; sw = srcH * dstAspect; sx = (srcW - sw) / 2; sy = 0; }
      else { sw = srcW; sh = srcW / dstAspect; sx = 0; sy = (srcH - sh) / 2; }
      ctx.drawImage(artImg, sx, sy, sw, sh, 0, 0, W, H);
      artRendered = true;
    } catch (e) {
      console.error(`[BUY-CARD] loadImage failed: ${e.message}`);
    }
  }

  // No art — render token logo large and centered on gradient
  if (!artRendered && logoRaw) {
    try {
      const logoPng = await toPng(logoRaw);
      const logoImg = await loadImage(logoPng);
      const grad = ctx.createLinearGradient(0, 0, 0, H);
      grad.addColorStop(0, '#0c1020');
      grad.addColorStop(0.6, '#0a0e1c');
      grad.addColorStop(1, '#060810');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, W, H);

      const logoSize = Math.round(W * 0.55);
      const logoX = (W - logoSize) / 2;
      const logoY = Math.round(H * 0.12);
      ctx.save();
      ctx.globalAlpha = 0.5;
      ctx.drawImage(logoImg, logoX, logoY, logoSize, logoSize);
      ctx.restore();
    } catch (e) {
      console.error('[BUY-CARD] Logo fallback failed:', e.message);
    }
  } else if (!artRendered) {
    // No art, no logo — dark gradient
    const grad = ctx.createLinearGradient(0, 0, 0, H);
    grad.addColorStop(0, '#0c1020');
    grad.addColorStop(1, '#060810');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);
  }

  // ═══════════════════════════════════════════
  // 2. TIER-COLORED BORDER (3px inset glow)
  // ═══════════════════════════════════════════
  ctx.strokeStyle = tierColor + '55';
  ctx.lineWidth = 3;
  roundRect(ctx, 1.5, 1.5, W - 3, H - 3, 6);
  ctx.stroke();

  // Top accent line (inside border)
  const accentGrad = ctx.createLinearGradient(0, 0, W, 0);
  accentGrad.addColorStop(0, 'rgba(0,0,0,0)');
  accentGrad.addColorStop(0.5, tierColor);
  accentGrad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = accentGrad;
  ctx.fillRect(3, 3, W - 6, 2);

  // ═══════════════════════════════════════════
  // 3. TOP-LEFT BADGE: Logo circle + $TICKER
  // ═══════════════════════════════════════════
  const badgeY = 12;
  const circD = 44;
  const circR = circD / 2;
  const circX = PAD + 4 + circR;
  const circY = badgeY + circR + 3;

  ctx.font = `bold 14px "${FONT}"`;
  const tickerStr = `$${ticker}`;
  const tickerW = ctx.measureText(tickerStr).width;
  const badgeW = 8 + circD + 6 + tickerW + 12;
  const badgeH = circD + 6;

  ctx.fillStyle = 'rgba(0,0,0,0.75)';
  roundRect(ctx, PAD, badgeY, badgeW, badgeH, badgeH / 2);
  ctx.fill();

  // Token logo in circle
  let logoDrawn = false;
  if (logoRaw) {
    try {
      const logoPng = await toPng(logoRaw);
      const logoImg = await loadImage(logoPng);
      ctx.save();
      ctx.beginPath();
      ctx.arc(circX, circY, circR - 1, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(logoImg, circX - circR + 1, circY - circR + 1, circD - 2, circD - 2);
      ctx.restore();
      logoDrawn = true;
    } catch (e) { console.warn('[BUY-CARD] logo render, letter fallback:', e.message); }
  }
  if (!logoDrawn) {
    ctx.fillStyle = tierColor + '33';
    ctx.beginPath();
    ctx.arc(circX, circY, circR, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = tierColor;
    ctx.font = `bold 14px "${FONT}"`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText((ticker[0] || '?').toUpperCase(), circX, circY);
  }

  // Circle border
  ctx.strokeStyle = 'rgba(255,255,255,0.2)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(circX, circY, circR, 0, Math.PI * 2);
  ctx.stroke();

  // Ticker text
  ctx.fillStyle = '#ffffff';
  ctx.font = `bold 14px "${FONT}"`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(tickerStr, PAD + 8 + circD + 6, circY);

  // ═══════════════════════════════════════════
  // 4. TOP-RIGHT: K logo + tier label
  // ═══════════════════════════════════════════
  const kBadgeSize = 44;
  const kBadgeX = W - PAD - kBadgeSize;
  const kBadgeY = badgeY;

  // K logo circle background
  ctx.fillStyle = 'rgba(0,0,0,0.6)';
  ctx.beginPath();
  ctx.arc(kBadgeX + kBadgeSize / 2, kBadgeY + kBadgeSize / 2, kBadgeSize / 2, 0, Math.PI * 2);
  ctx.fill();

  if (katapultLogoBuffer) {
    try {
      const kLogoPng = await toPng(katapultLogoBuffer);
      const kLogoImg = await loadImage(kLogoPng);
      ctx.save();
      ctx.beginPath();
      ctx.arc(kBadgeX + kBadgeSize / 2, kBadgeY + kBadgeSize / 2, kBadgeSize / 2 - 2, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(kLogoImg, kBadgeX + 2, kBadgeY + 2, kBadgeSize - 4, kBadgeSize - 4);
      ctx.restore();
    } catch (e) {
      // Fallback: "K" letter
      ctx.fillStyle = 'rgba(255,255,255,0.5)';
      ctx.font = `bold 22px "${FONT}"`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('K', kBadgeX + kBadgeSize / 2, kBadgeY + kBadgeSize / 2);
    }
  }

  ctx.strokeStyle = 'rgba(255,255,255,0.15)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(kBadgeX + kBadgeSize / 2, kBadgeY + kBadgeSize / 2, kBadgeSize / 2, 0, Math.PI * 2);
  ctx.stroke();

  // Tier label badge below K logo
  ctx.font = `bold 11px "${FONT}"`;
  const tierLblW = ctx.measureText(tierLabel).width + 20;
  const tierLblH = 22;
  const tierLblX = W - PAD - tierLblW;
  const tierLblY = kBadgeY + kBadgeSize + 6;

  ctx.fillStyle = 'rgba(0,0,0,0.75)';
  roundRect(ctx, tierLblX, tierLblY, tierLblW, tierLblH, 5);
  ctx.fill();
  ctx.strokeStyle = tierColor + '44';
  ctx.lineWidth = 1;
  roundRect(ctx, tierLblX, tierLblY, tierLblW, tierLblH, 5);
  ctx.stroke();
  ctx.fillStyle = tierColor;
  ctx.font = `bold 11px "${FONT}"`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(tierLabel, tierLblX + tierLblW / 2, tierLblY + tierLblH / 2);

  // ═══════════════════════════════════════════
  // 5. VELOCITY BANNER — top center, prominent
  // ═══════════════════════════════════════════
  if (velocityLabel) {
    const velText = velocityLabel.replace(/[\u{1F000}-\u{1FFFF}]|[\u{2600}-\u{27BF}]|[\u{FE00}-\u{FEFF}]/gu, '').trim();
    ctx.font = `bold 18px "${FONT}"`;
    const velW = ctx.measureText(velText).width + 40;
    const velH = 36;
    const velX = (W - velW) / 2;
    const velY = 8;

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
    ctx.lineWidth = 2;
    roundRect(ctx, velX, velY, velW, velH, velH / 2);
    ctx.stroke();
    // Text
    ctx.fillStyle = tierColor;
    ctx.font = `bold 18px "${FONT}"`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(velText, velX + velW / 2, velY + velH / 2);
  }

  // ═══════════════════════════════════════════
  // 6. BOTTOM HUD — exact layout spec, bottom-anchored
  // ═══════════════════════════════════════════
  const solStr = typeof solAmount === 'number' ? solAmount.toFixed(4) : String(solAmount || '?');
  const solNum = parseFloat(solStr) || 0;
  const solFontSize = 38;

  // Calculate all Y positions bottom-up (spacious)
  const line4Y = H - 14;                           // Footer
  const barY = line4Y - 14 - 4;                    // Pressure bar (14px gap, 4px tall)
  const line2Y = barY - 16;                        // Wallet + holders (16px gap above bar)
  const line1BaseY = line2Y - 14;                  // SOL+USD baseline (14px gap)

  // Gradient sized to cover HUD area + bleed above
  const gradTop = line1BaseY - solFontSize - 40;   // start gradient well above SOL text
  const hudGrad = ctx.createLinearGradient(0, gradTop, 0, H);
  hudGrad.addColorStop(0, 'rgba(6,8,16,0)');
  hudGrad.addColorStop(0.3, 'rgba(6,8,16,0.88)');
  hudGrad.addColorStop(1, 'rgba(6,8,16,0.97)');
  ctx.fillStyle = hudGrad;
  ctx.fillRect(0, gradTop, W, H - gradTop);

  // ── Line 5: Footer ──
  const kLogoSize = 16;
  let kLogoRendered = false;
  if (katapultLogoBuffer) {
    try {
      const kLogoPng = await toPng(katapultLogoBuffer);
      const kLogoImg = await loadImage(kLogoPng);
      ctx.save();
      ctx.globalAlpha = 0.7;
      ctx.drawImage(kLogoImg, PAD, line4Y - kLogoSize / 2, kLogoSize, kLogoSize);
      ctx.restore();
      kLogoRendered = true;
    } catch (e) {
      console.error('[BUY-CARD] K logo render failed:', e.message);
    }
  }
  const fTextLeft = kLogoRendered ? PAD + kLogoSize + 4 : PAD;
  ctx.fillStyle = 'rgba(255,255,255,0.15)';
  ctx.font = `9px "${FONT}"`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText('Katapult Protocol', fTextLeft, line4Y);
  ctx.textAlign = 'right';
  ctx.fillText('@KatapultLaunchBot', W - PAD, line4Y);

  // ── Line 4: Pressure bar ──
  const barH = 4;
  const barW = W - PAD * 2;
  ctx.fillStyle = 'rgba(255,255,255,0.08)';
  roundRect(ctx, PAD, barY, barW, barH, 2);
  ctx.fill();

  const fillPct = Math.max(0.2, Math.min(solNum / 100, 1));
  const fillW = fillPct * barW;
  const barGrad = ctx.createLinearGradient(PAD, 0, PAD + barW, 0);
  barGrad.addColorStop(0, tierColor);
  barGrad.addColorStop(1, tierColor + '66');
  ctx.fillStyle = barGrad;
  roundRect(ctx, PAD, barY, fillW, barH, 2);
  ctx.fill();

  // ── Line 2: wallet (left) + holders (right) ──
  ctx.font = `12px "${FONT}"`;
  ctx.textBaseline = 'middle';
  if (buyerWallet) {
    ctx.fillStyle = 'rgba(255,255,255,0.4)';
    ctx.textAlign = 'left';
    ctx.fillText(buyerWallet, PAD, line2Y);
  }
  if (holderCount) {
    ctx.fillStyle = 'rgba(255,255,255,0.4)';
    ctx.textAlign = 'right';
    ctx.fillText(`${Number(holderCount).toLocaleString()} holders`, W - PAD, line2Y);
  }

  // ── Line 1: SOL amount (left) + USD (right) ──
  ctx.fillStyle = tierColor;
  ctx.font = `bold ${solFontSize}px "${FONT}"`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(solStr, PAD, line1BaseY);

  const solTxtW = ctx.measureText(solStr).width;
  ctx.fillStyle = 'rgba(255,255,255,0.5)';
  ctx.font = `16px "${FONT}"`;
  ctx.textBaseline = 'alphabetic';
  ctx.fillText('SOL', PAD + solTxtW + 6, line1BaseY);

  if (usdAmount) {
    const usdDisp = typeof usdAmount === 'number'
      ? `$${usdAmount.toFixed(2)}`
      : `${usdAmount}`;
    ctx.fillStyle = tierColor + '99';
    ctx.font = `bold 22px "${FONT}"`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(usdDisp, W - PAD, line1BaseY);
  }

  return { image: canvas.toBuffer('image/png'), artCredit: artResult?.artCredit || null };
}

// ============================================
// PREVIEW CARD — for wizard (takes art base64 directly)
// ============================================

async function renderPreviewCard({ artBase64, ticker, tier, listingId, thresholds }) {
  const tierInfo = TIER_COLORS[tier] || TIER_COLORS[1];
  const tierColor = tierInfo.color;
  const tierLabel = tierInfo.label;

  const logoRaw = listingId ? await getTokenLogo(listingId).catch(() => null) : null;

  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  // Background
  ctx.fillStyle = '#080c18';
  ctx.fillRect(0, 0, W, H);

  // Art from provided base64
  if (artBase64) {
    try {
      const artBuf = Buffer.from(artBase64, 'base64');
      const artPng = await toPng(artBuf);
      const artImg = await loadImage(artPng);
      const srcW = artImg.width, srcH = artImg.height;
      const srcAspect = srcW / srcH, dstAspect = W / H;
      let sx, sy, sw, sh;
      if (srcAspect > dstAspect) { sh = srcH; sw = srcH * dstAspect; sx = (srcW - sw) / 2; sy = 0; }
      else { sw = srcW; sh = srcW / dstAspect; sx = 0; sy = (srcH - sh) / 2; }
      ctx.drawImage(artImg, sx, sy, sw, sh, 0, 0, W, H);
    } catch (e) {
      console.error('[PREVIEW] Art render failed:', e.message);
    }
  }

  // Tier border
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

  // Top-left badge: logo + ticker
  const badgeY = 12;
  const circD = 44;
  const circR = circD / 2;
  const circX = PAD + 4 + circR;
  const circY = badgeY + circR + 3;

  ctx.font = `bold 14px "${FONT}"`;
  const tickerStr = `$${ticker}`;
  const tickerW = ctx.measureText(tickerStr).width;
  const badgeW = 8 + circD + 6 + tickerW + 12;
  const badgeH = circD + 6;

  ctx.fillStyle = 'rgba(0,0,0,0.75)';
  roundRect(ctx, PAD, badgeY, badgeW, badgeH, badgeH / 2);
  ctx.fill();

  let logoDrawn = false;
  if (logoRaw) {
    try {
      const logoPng = await toPng(logoRaw);
      const logoImg = await loadImage(logoPng);
      ctx.save();
      ctx.beginPath();
      ctx.arc(circX, circY, circR - 1, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(logoImg, circX - circR + 1, circY - circR + 1, circD - 2, circD - 2);
      ctx.restore();
      logoDrawn = true;
    } catch (e) { console.warn('[BUY-CARD] preview logo render, letter fallback:', e.message); }
  }
  if (!logoDrawn) {
    ctx.fillStyle = tierColor + '33';
    ctx.beginPath();
    ctx.arc(circX, circY, circR, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = tierColor;
    ctx.font = `bold 14px "${FONT}"`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText((ticker[0] || '?').toUpperCase(), circX, circY);
  }

  ctx.strokeStyle = 'rgba(255,255,255,0.2)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(circX, circY, circR, 0, Math.PI * 2);
  ctx.stroke();

  ctx.fillStyle = '#ffffff';
  ctx.font = `bold 14px "${FONT}"`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(tickerStr, PAD + 8 + circD + 6, circY);

  // Top-right: K logo + tier label
  const kBadgeSize = 44;
  const kBadgeX = W - PAD - kBadgeSize;
  const kBadgeY = badgeY;

  ctx.fillStyle = 'rgba(0,0,0,0.6)';
  ctx.beginPath();
  ctx.arc(kBadgeX + kBadgeSize / 2, kBadgeY + kBadgeSize / 2, kBadgeSize / 2, 0, Math.PI * 2);
  ctx.fill();

  if (katapultLogoBuffer) {
    try {
      const kLogoPng = await toPng(katapultLogoBuffer);
      const kLogoImg = await loadImage(kLogoPng);
      ctx.save();
      ctx.beginPath();
      ctx.arc(kBadgeX + kBadgeSize / 2, kBadgeY + kBadgeSize / 2, kBadgeSize / 2 - 2, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(kLogoImg, kBadgeX + 2, kBadgeY + 2, kBadgeSize - 4, kBadgeSize - 4);
      ctx.restore();
    } catch (e) {
      ctx.fillStyle = 'rgba(255,255,255,0.5)';
      ctx.font = `bold 22px "${FONT}"`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('K', kBadgeX + kBadgeSize / 2, kBadgeY + kBadgeSize / 2);
    }
  }

  ctx.strokeStyle = 'rgba(255,255,255,0.15)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(kBadgeX + kBadgeSize / 2, kBadgeY + kBadgeSize / 2, kBadgeSize / 2, 0, Math.PI * 2);
  ctx.stroke();

  // Tier label badge
  ctx.font = `bold 11px "${FONT}"`;
  const tierLblW = ctx.measureText(tierLabel).width + 20;
  const tierLblH = 22;
  const tierLblX = W - PAD - tierLblW;
  const tierLblY = kBadgeY + kBadgeSize + 6;

  ctx.fillStyle = 'rgba(0,0,0,0.75)';
  roundRect(ctx, tierLblX, tierLblY, tierLblW, tierLblH, 5);
  ctx.fill();
  ctx.strokeStyle = tierColor + '44';
  ctx.lineWidth = 1;
  roundRect(ctx, tierLblX, tierLblY, tierLblW, tierLblH, 5);
  ctx.stroke();
  ctx.fillStyle = tierColor;
  ctx.font = `bold 11px "${FONT}"`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(tierLabel, tierLblX + tierLblW / 2, tierLblY + tierLblH / 2);

  // Bottom HUD — sample data
  // Random realistic amount between this tier's threshold and the next
  const defaultThresholds = [5, 100, 1000, 5000, 50000];
  const tierMin = thresholds
    ? [thresholds.min_alert_usd, thresholds.tier2_threshold, thresholds.tier3_threshold, thresholds.tier4_threshold][tier - 1]
    : defaultThresholds[tier - 1];
  const tierMax = thresholds
    ? [thresholds.tier2_threshold, thresholds.tier3_threshold, thresholds.tier4_threshold, thresholds.tier4_threshold * 5][tier - 1]
    : defaultThresholds[tier];
  const sampleUsd = Math.round(tierMin + Math.random() * (tierMax - tierMin) * 0.8);
  const sampleSol = +(sampleUsd / 150).toFixed(4); // rough SOL estimate
  const solStr = sampleSol.toFixed(4);

  const line4Y = H - 14;
  const barY = line4Y - 14 - 4;
  const line2Y = barY - 16;
  const line1BaseY = line2Y - 14;
  const solFontSize = 38;
  const gradTop = line1BaseY - solFontSize - 40;

  const hudGrad = ctx.createLinearGradient(0, gradTop, 0, H);
  hudGrad.addColorStop(0, 'rgba(6,8,16,0)');
  hudGrad.addColorStop(0.3, 'rgba(6,8,16,0.88)');
  hudGrad.addColorStop(1, 'rgba(6,8,16,0.97)');
  ctx.fillStyle = hudGrad;
  ctx.fillRect(0, gradTop, W, H - gradTop);

  // Footer
  const kLogoSize = 16;
  let kLogoRendered = false;
  if (katapultLogoBuffer) {
    try {
      const kLogoPng = await toPng(katapultLogoBuffer);
      const kLogoImg = await loadImage(kLogoPng);
      ctx.save();
      ctx.globalAlpha = 0.7;
      ctx.drawImage(kLogoImg, PAD, line4Y - kLogoSize / 2, kLogoSize, kLogoSize);
      ctx.restore();
      kLogoRendered = true;
    } catch (e) { console.warn('[BUY-CARD] preview K logo render:', e.message); }
  }
  const fTextLeft = kLogoRendered ? PAD + kLogoSize + 4 : PAD;
  ctx.fillStyle = 'rgba(255,255,255,0.15)';
  ctx.font = `9px "${FONT}"`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText('Katapult Protocol', fTextLeft, line4Y);
  ctx.textAlign = 'right';
  ctx.fillText('@KatapultLaunchBot', W - PAD, line4Y);

  // Pressure bar
  const barH = 4;
  const barW = W - PAD * 2;
  ctx.fillStyle = 'rgba(255,255,255,0.08)';
  roundRect(ctx, PAD, barY, barW, barH, 2);
  ctx.fill();
  const fillPct = Math.max(0.2, Math.min(sampleSol / 100, 1));
  ctx.fillStyle = tierColor;
  roundRect(ctx, PAD, barY, fillPct * barW, barH, 2);
  ctx.fill();

  // Wallet + holders
  ctx.font = `12px "${FONT}"`;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = 'rgba(255,255,255,0.4)';
  ctx.textAlign = 'left';
  ctx.fillText('Ab3k...7xWq', PAD, line2Y);
  ctx.textAlign = 'right';
  ctx.fillText('PREVIEW', W - PAD, line2Y);

  // SOL + USD
  ctx.fillStyle = tierColor;
  ctx.font = `bold ${solFontSize}px "${FONT}"`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(solStr, PAD, line1BaseY);
  const solTxtW = ctx.measureText(solStr).width;
  ctx.fillStyle = 'rgba(255,255,255,0.5)';
  ctx.font = `16px "${FONT}"`;
  ctx.fillText('SOL', PAD + solTxtW + 6, line1BaseY);
  ctx.fillStyle = tierColor + '99';
  ctx.font = `bold 22px "${FONT}"`;
  ctx.textAlign = 'right';
  ctx.fillText(`$${sampleUsd.toLocaleString()}`, W - PAD, line1BaseY);

  return { image: canvas.toBuffer('image/png') };
}

module.exports = { renderBuyCard, renderPreviewCard, getArtForListing };
