// bot/commands/buybot-upload.js
// /buybot upload — Admin uploads an image directly to the buy card art pool
// Usage: Reply to an image with /buybot upload [tier]
// Or send /buybot upload [tier] and then send the image

const { TIERS, getPoolCounts } = require('./buybot-art');

// Track pending uploads (waiting for image after command)
// Key: `${chatId}:${userId}` → { listingId, tier, expiresAt }
const pendingUploads = new Map();

// ================================================================
// /buybot upload [tier] — Entry point
// ================================================================

async function handleBuybotUpload(bot, msg, supabase, args) {
  const chatId = msg.chat.id;
  const userId = msg.from.id.toString();

  // Admin check
  const admins = await bot.getChatAdministrators(chatId);
  const isAdmin = admins.some((a) => a.user.id.toString() === userId);
  if (!isAdmin) {
    return bot.sendMessage(chatId, '⛔ Only admins can upload buy card art.');
  }

  // Get listing
  const { data: listing } = await supabase
    .from('token_listings')
    .select('id, token_ticker')
    .eq('group_chat_id', chatId.toString())
    .in('status', ['active', 'low_score'])
    .single();

  if (!listing) {
    return bot.sendMessage(chatId, '❌ No token listed for this group. Run /submit first.');
  }

  // Parse tier from args
  let tier = null;
  if (args && args[0]) {
    const parsed = parseInt(args[0]);
    if (parsed >= 1 && parsed <= 4) tier = parsed;
  }

  // Check if replying to a photo
  const replyMsg = msg.reply_to_message;
  if (replyMsg && (replyMsg.photo || replyMsg.document)) {
    if (!tier) {
      return bot.sendMessage(chatId,
        '🎨 Which tier should this art go into?',
        {
          reply_markup: {
            inline_keyboard: [
              [
                { text: '🟢 T1 Buy', callback_data: `upload:${listing.id}:${replyMsg.message_id}:1` },
                { text: '🔵 T2 Notable', callback_data: `upload:${listing.id}:${replyMsg.message_id}:2` },
              ],
              [
                { text: '🟣 T3 Big', callback_data: `upload:${listing.id}:${replyMsg.message_id}:3` },
                { text: '🟠 T4 Whale', callback_data: `upload:${listing.id}:${replyMsg.message_id}:4` },
              ],
            ],
          },
        }
      );
    }

    return processUpload(bot, supabase, chatId, userId, listing.id, replyMsg, tier);
  }

  // No reply — set up pending upload (wait for next image)
  if (!tier) {
    return bot.sendMessage(chatId,
      '🎨 To upload art, either:\n' +
      '• Reply to an image with <code>/buybot upload [1-4]</code>\n' +
      '• Or send <code>/buybot upload [1-4]</code> then send the image',
      { parse_mode: 'HTML' }
    );
  }

  const sessionKey = `${chatId}:${userId}`;
  pendingUploads.set(sessionKey, {
    listingId: listing.id,
    tier,
    expiresAt: Date.now() + 2 * 60 * 1000,
  });

  const tierInfo = TIERS[tier];
  await bot.sendMessage(chatId,
    `${tierInfo.emoji} Ready to upload for T${tier} ${tierInfo.label}.\nSend the image now (within 2 minutes).`
  );
}

// ================================================================
// Check incoming photos for pending uploads
// ================================================================

async function handlePendingUpload(bot, msg, supabase) {
  const chatId = msg.chat.id;
  const userId = msg.from.id.toString();
  const sessionKey = `${chatId}:${userId}`;

  const pending = pendingUploads.get(sessionKey);
  if (!pending) return false;

  if (Date.now() > pending.expiresAt) {
    pendingUploads.delete(sessionKey);
    return false;
  }

  if (!msg.photo && !msg.document) return false;

  pendingUploads.delete(sessionKey);
  await processUpload(bot, supabase, chatId, userId, pending.listingId, msg, pending.tier);
  return true;
}

// ================================================================
// Process the actual upload
// ================================================================

async function processUpload(bot, supabase, chatId, userId, listingId, photoMsg, tier) {
  const tierInfo = TIERS[tier];

  // Get subscription tier for pool limit
  const { getGroupTier, getPoolLimit } = require('../lib/subscription');
  const groupTier = await getGroupTier(chatId);
  const poolLimit = getPoolLimit(groupTier, 'image');

  // Check pool capacity
  const poolCounts = await getPoolCounts(supabase, listingId);
  const currentCount = poolCounts[tier] || 0;

  if (currentCount >= poolLimit) {
    return bot.sendMessage(chatId,
      `⚠️ T${tier} pool is full (${currentCount}/${poolLimit}).\n` +
      `Free up space with /buybot pool, then try again.`
    );
  }

  // Get file ID
  let fileId;
  if (photoMsg.photo) {
    fileId = photoMsg.photo[photoMsg.photo.length - 1].file_id;
  } else if (photoMsg.document && photoMsg.document.mime_type?.startsWith('image/')) {
    fileId = photoMsg.document.file_id;
  } else {
    return bot.sendMessage(chatId, '❌ That doesn\'t look like an image. Send a photo or image file.');
  }

  const statusMsg = await bot.sendMessage(chatId, '📤 Uploading...');

  try {
    const fileLink = await bot.getFileLink(fileId);
    const response = await fetch(fileLink);
    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const base64 = buffer.toString('base64');

    await supabase.from('buy_card_pool').insert({
      listing_id: listingId,
      tier,
      media_type: 'image',
      image_base64: base64,
      source: 'upload',
      active: true,
      admin_approved: true,
      created_by_user_id: userId,
    });

    try { await bot.deleteMessage(chatId, statusMsg.message_id); } catch (e) { console.warn('[UPLOAD] delete status msg failed:', e.message); }

    await bot.sendMessage(chatId,
      `✅ Art uploaded to ${tierInfo.emoji} T${tier} ${tierInfo.label} pool!\n` +
      `Pool: ${currentCount + 1}/${poolLimit}`
    );
  } catch (err) {
    console.error('[UPLOAD] Failed:', err.message);
    try { await bot.deleteMessage(chatId, statusMsg.message_id); } catch (e) { console.warn('[UPLOAD] delete status msg after error failed:', e.message); }
    await bot.sendMessage(chatId, '❌ Upload failed. Try again.');
  }
}

// ================================================================
// Upload tier pick callback
// callback_data: upload:{listingId}:{messageId}:{tier}
// ================================================================

async function handleUploadCallback(bot, callbackQuery, supabase) {
  const parts = callbackQuery.data.split(':');
  const tier = parseInt(parts[3]);
  const chatId = callbackQuery.message.chat.id;
  const userId = callbackQuery.from.id.toString();

  const admins = await bot.getChatAdministrators(chatId);
  const isAdmin = admins.some((a) => a.user.id.toString() === userId);
  if (!isAdmin) {
    return bot.answerCallbackQuery(callbackQuery.id, { text: 'Only admins can upload.' });
  }

  await bot.answerCallbackQuery(callbackQuery.id, { text: `Uploading to T${tier}...` });

  // Can't fetch old messages by ID via Bot API — instruct admin to reply again
  await bot.sendMessage(chatId,
    `${TIERS[tier].emoji} Got it — T${tier}. Now reply to that image with <code>/buybot upload ${tier}</code>`,
    { parse_mode: 'HTML' }
  );
}

// Cleanup expired pending uploads
function cleanupPendingUploads() {
  const now = Date.now();
  for (const [key, pending] of pendingUploads.entries()) {
    if (now > pending.expiresAt) pendingUploads.delete(key);
  }
}

setInterval(cleanupPendingUploads, 5 * 60 * 1000);

module.exports = {
  handleBuybotUpload,
  handlePendingUpload,
  handleUploadCallback,
};
