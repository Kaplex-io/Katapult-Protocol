// bot/commands/logo.js
// Token logo management — view, upload, remove
//
// /logo TICKER — show current logo status
// /logo TICKER upload — upload a new logo (send image next)
// /logo TICKER remove — clear cached logo

const { validateImage, sanitizeImage } = require('../lib/image-validate');
const { supabase } = require('../lib/supabase');
const { getListingByTicker } = require('../services/listings');
const { cacheTokenLogo } = require('../services/art-engine');
const sharp = require('sharp');

const ADMIN_IDS = [parseInt(process.env.OWNER_USER_ID || '0', 10), parseInt(process.env.ADMIN_CHAT_ID || '0', 10)].filter(Boolean);
const MIN_LOGO_SIZE = 200;

// Track pending logo uploads: userId → { listingId, ticker }
const pendingUploads = new Map();

// ============================================
// /logo TICKER [upload|remove]
// ============================================

async function handleLogo(bot, msg, args) {
  if (!args || args.length === 0) {
    return bot.sendMessage(msg.chat.id,
      '🖼️ *Logo Manager*\n\n' +
      'Usage:\n' +
      '`/logo TICKER` — view current logo\n' +
      '`/logo TICKER upload` — upload a new logo\n' +
      '`/logo TICKER remove` — remove cached logo\n\n' +
      '_Better logos = better art. Square PNG, min 200x200._',
      { parse_mode: 'Markdown' }
    );
  }

  const ticker = args[0].toUpperCase();
  const action = args[1]?.toLowerCase() || 'view';

  const listing = await getListingByTicker(ticker);
  if (!listing) {
    return bot.sendMessage(msg.chat.id, `⚠️ No listing found for $${ticker}`);
  }

  // Permission check: owner or admin
  const isOwner = listing.telegram_user_id === msg.from.id;
  const isAdmin = ADMIN_IDS.includes(msg.from.id);
  if (!isOwner && !isAdmin) {
    return bot.sendMessage(msg.chat.id, '⚠️ Only the token owner or admin can manage the logo.');
  }

  switch (action) {
    case 'view':
      return handleLogoView(bot, msg, listing);
    case 'upload':
      return handleLogoUploadPrompt(bot, msg, listing);
    case 'remove':
      return handleLogoRemove(bot, msg, listing);
    case 'mascot':
      return setLogoType(bot, msg, listing, 'mascot');
    case 'abstract':
      return setLogoType(bot, msg, listing, 'abstract');
    case 'type':
      // /logo TICKER type mascot|abstract
      const typeArg = args[2]?.toLowerCase();
      if (typeArg === 'mascot' || typeArg === 'abstract') {
        return setLogoType(bot, msg, listing, typeArg);
      }
      return bot.sendMessage(msg.chat.id, '⚠️ Usage: `/logo TICKER mascot` or `/logo TICKER abstract`', { parse_mode: 'Markdown' });
    default:
      return bot.sendMessage(msg.chat.id, '⚠️ Unknown action. Use: `/logo TICKER`, `/logo TICKER upload`, or `/logo TICKER remove`', { parse_mode: 'Markdown' });
  }
}

// ============================================
// VIEW — show current logo
// ============================================

async function handleLogoView(bot, msg, listing) {
  const hasLogo = !!listing.logo_cached_base64;
  const hasUrl = !!listing.logo_url;

  if (hasLogo) {
    try {
      const buffer = Buffer.from(listing.logo_cached_base64, 'base64');
      const metadata = await sharp(buffer).metadata();

      await bot.sendPhoto(msg.chat.id, buffer, {
        caption: `🖼️ *$${listing.token_ticker} Logo*\n\n` +
          `Size: ${metadata.width}x${metadata.height}\n` +
          `Source: ${hasUrl ? 'DexScreener' : 'Manual upload'}\n\n` +
          `_Update with_ \`/logo ${listing.token_ticker} upload\`\n` +
          `_Remove with_ \`/logo ${listing.token_ticker} remove\``,
        parse_mode: 'Markdown',
      });
    } catch (e) {
      await bot.sendMessage(msg.chat.id,
        `🖼️ $${listing.token_ticker} has a cached logo but it failed to load.\n\n` +
        `Try \`/logo ${listing.token_ticker} upload\` to replace it.`,
        { parse_mode: 'Markdown' }
      );
    }
  } else {
    await bot.sendMessage(msg.chat.id,
      `🖼️ *$${listing.token_ticker} — No Logo*\n\n` +
      `No logo cached. Art will use generic backgrounds.\n\n` +
      `Upload one: \`/logo ${listing.token_ticker} upload\`\n` +
      `_Square PNG or JPG, minimum 200x200px._`,
      { parse_mode: 'Markdown' }
    );
  }
}

// ============================================
// UPLOAD — prompt for image
// ============================================

async function handleLogoUploadPrompt(bot, msg, listing) {
  pendingUploads.set(msg.from.id, {
    listingId: listing.id,
    ticker: listing.token_ticker,
    startedAt: Date.now(),
  });

  await bot.sendMessage(msg.chat.id,
    `🖼️ *Upload Logo for $${listing.token_ticker}*\n\n` +
    'Send a square image now (PNG or JPG, min 200x200).\n\n' +
    '_This will replace the current logo for all future art._\n' +
    '_Type "cancel" to abort._',
    { parse_mode: 'Markdown' }
  );
}

// ============================================
// PROCESS UPLOADED PHOTO
// ============================================

async function handleLogoPhoto(bot, msg) {
  const pending = pendingUploads.get(msg.from.id);
  if (!pending) return false;

  // Timeout after 5 minutes
  if (Date.now() - pending.startedAt > 5 * 60 * 1000) {
    pendingUploads.delete(msg.from.id);
    await bot.sendMessage(msg.chat.id, '⏰ Logo upload timed out. Run `/logo ' + pending.ticker + ' upload` again.', { parse_mode: 'Markdown' });
    return true;
  }

  try {
    const photo = msg.photo[msg.photo.length - 1]; // highest res
    const file = await bot.getFile(photo.file_id);
    const fileUrl = `https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`;

    const response = await fetch(fileUrl);
    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    const validation = await validateImage(buffer);
    if (!validation.valid) {
      return bot.sendMessage(msg.chat.id, `⚠️ ${validation.reason}`);
    }

    // Quality check
    const metadata = await sharp(buffer).metadata();
    if (metadata.width < MIN_LOGO_SIZE || metadata.height < MIN_LOGO_SIZE) {
      await bot.sendMessage(msg.chat.id,
        `⚠️ Image is ${metadata.width}x${metadata.height} — minimum ${MIN_LOGO_SIZE}x${MIN_LOGO_SIZE} required.\n\nSend a larger image or type "cancel".`
      );
      return true;
    }

    // Resize to 200x200 square
    const resized = await sharp(buffer)
      .resize(200, 200, { fit: 'cover' })
      .png()
      .toBuffer();

    const base64 = resized.toString('base64');

    // Save to DB
    const { error } = await supabase
      .from('token_listings')
      .update({
        logo_cached_base64: base64,
        logo_url: null, // clear URL since this is a manual upload
      })
      .eq('id', pending.listingId);

    pendingUploads.delete(msg.from.id);

    if (error) {
      console.error('[LOGO] Save failed:', error.message);
      await bot.sendMessage(msg.chat.id, '⚠️ Failed to save logo. Try again.');
      return true;
    }

    await bot.sendMessage(msg.chat.id,
      `✅ *Logo updated for $${pending.ticker}!*\n\n` +
      `${metadata.width}x${metadata.height} → 200x200 (resized)\n` +
      'All future art will use this logo.',
      { parse_mode: 'Markdown' }
    );
    return true;

  } catch (e) {
    console.error('[LOGO] Upload failed:', e.message);
    pendingUploads.delete(msg.from.id);
    await bot.sendMessage(msg.chat.id, '⚠️ Failed to process image. Try again.');
    return true;
  }
}

// ============================================
// HANDLE CANCEL TEXT
// ============================================

async function handleLogoCancel(bot, msg) {
  const pending = pendingUploads.get(msg.from.id);
  if (!pending) return false;

  if (msg.text?.toLowerCase() === 'cancel') {
    pendingUploads.delete(msg.from.id);
    await bot.sendMessage(msg.chat.id, '❌ Logo upload cancelled.');
    return true;
  }
  return false;
}

// ============================================
// REMOVE — clear cached logo
// ============================================

async function handleLogoRemove(bot, msg, listing) {
  const { error } = await supabase
    .from('token_listings')
    .update({
      logo_cached_base64: null,
      logo_url: null,
    })
    .eq('id', listing.id);

  if (error) {
    return bot.sendMessage(msg.chat.id, '⚠️ Failed to remove logo.');
  }

  await bot.sendMessage(msg.chat.id,
    `✅ Logo removed for $${listing.token_ticker}.\n\n` +
    'Art will use generic backgrounds until a new logo is uploaded.\n' +
    `Upload a new one: \`/logo ${listing.token_ticker} upload\``,
    { parse_mode: 'Markdown' }
  );
}

// ============================================
// CHECK IF USER HAS PENDING UPLOAD
// ============================================

function hasPendingUpload(userId) {
  const pending = pendingUploads.get(userId);
  if (!pending) return false;
  // Auto-expire after 5 minutes
  if (Date.now() - pending.startedAt > 5 * 60 * 1000) {
    pendingUploads.delete(userId);
    return false;
  }
  return true;
}

async function setLogoType(bot, msg, listing, type) {
  const { error } = await supabase
    .from('token_listings')
    .update({ logo_type: type })
    .eq('id', listing.id);

  if (error) {
    return bot.sendMessage(msg.chat.id, '⚠️ Failed to update logo type.');
  }

  const desc = type === 'mascot'
    ? '🎭 AI will bring your logo character to life in every scene!'
    : '🔷 AI will use abstract/robotic elements — your logo stays as a focal point.';

  await bot.sendMessage(msg.chat.id,
    `✅ Logo type for $${listing.token_ticker} set to *${type}*\n\n${desc}`,
    { parse_mode: 'Markdown' }
  );
}

module.exports = {
  handleLogo,
  handleLogoPhoto,
  handleLogoCancel,
  hasPendingUpload,
};