/**
 * nft-generator.js
 * Batch NFT collection generation with traits and progress bars.
 * Uses staggered parallel burst pattern from welcome-pack.js.
 */

const { supabase } = require('../lib/supabase');
const { generateImage } = require('../lib/gemini-service');
const { startProgressBar, pickImageStages } = require('../lib/progress-bar');
const {
  getStyleById,
  rollRarity,
  generateTraitSet,
  buildNftPrompt,
  buildMetadata,
  RARITY_EMOJI,
  RARITY_LABEL,
} = require('../lib/nft-traits');

const BATCH_SIZE = 3;       // parallel Gemini calls per batch
const STAGGER_MS = 500;     // ms between parallel kickoffs
const GEMINI_TIMEOUT = 50000; // slightly longer for 1:1 images

// ─── Collection Sessions ────────────────────────────────────────────────────────

const collectionSessions = new Map(); // key: `${groupId}:${userId}`
const SESSION_TTL_MS = 30 * 60 * 1000; // 30 min for large collections

function getSession(groupId, userId) {
  return collectionSessions.get(`${groupId}:${userId}`);
}

function deleteSession(groupId, userId) {
  const key = `${groupId}:${userId}`;
  const session = collectionSessions.get(key);
  if (session?.ttlTimer) clearTimeout(session.ttlTimer);
  collectionSessions.delete(key);
}

function touchSession(session) {
  if (session.ttlTimer) clearTimeout(session.ttlTimer);
  session.ttlTimer = setTimeout(() => {
    collectionSessions.delete(`${session.groupId}:${session.userId}`);
    console.log(`[NFT-GEN] Session expired — user=${session.userId}`);
  }, SESSION_TTL_MS);
}

// ─── Style Preview Generation ───────────────────────────────────────────────────

/**
 * Generate style preview images for admin to pick from.
 * @param {Object} bot
 * @param {number} chatId
 * @param {Object} listing - token_listings row
 * @param {Object[]} styles - array of style objects
 * @returns {Promise<Object[]>} generated previews with base64
 */
async function generateStylePreviews(bot, chatId, listing, styles, meta = null) {
  const mascotDesc = listing.dna_description || listing.mascot_description || listing.token_ticker;
  const logoBase64 = listing.logo_cached_base64;

  const statusMsg = await bot.sendMessage(chatId, '🎨 Generating style previews...');
  const progress = startProgressBar(bot,
    { chatId, messageId: statusMsg.message_id },
    { title: '🎨 Generating style previews', expectedSeconds: 40, stages: pickImageStages() }
  );

  const results = [];
  // Generate in parallel with stagger
  const promises = styles.map((style, i) =>
    new Promise(resolve => setTimeout(resolve, i * STAGGER_MS))
      .then(async () => {
        try {
          const prompt = buildNftPrompt(style, mascotDesc, 'clean solid color background');
          const refImages = logoBase64 ? [{ base64: logoBase64 }] : [];
          const perStyleMeta = meta ? { ...meta, params: { ...(meta.params || {}), style_id: style.id } } : null;
          const imageBase64 = await generateImage(prompt, { referenceImages: refImages, timeout: GEMINI_TIMEOUT, meta: perStyleMeta });
          results.push({ style, imageBase64 });
        } catch (err) {
          console.warn(`[NFT-GEN] Style preview failed: ${style.id} — ${err.message}`);
        }
      })
  );

  await Promise.allSettled(promises);
  await progress.stop(results.length > 0 ? 'success' : 'fail');

  try { await bot.deleteMessage(chatId, statusMsg.message_id); } catch (_) {}

  return results;
}

// ─── Batch Collection Generation ────────────────────────────────────────────────

/**
 * Generate a full NFT collection in the background with progress updates.
 * @param {Object} bot
 * @param {number} chatId
 * @param {Object} opts
 * @param {string} opts.collectionId - DB collection UUID
 * @param {Object} opts.listing - token_listings row
 * @param {Object} opts.style - chosen style object
 * @param {number} opts.totalPieces - how many to generate
 * @param {string} opts.rarityPreset - 'standard'|'steep'|'flat' (premium) or null (standard tier)
 * @param {boolean} opts.fullTraits - true for Premium (all 4 trait categories)
 * @param {string} opts.userId
 * @param {string} opts.groupId
 */
async function generateCollection(bot, chatId, opts) {
  const { collectionId, listing, style, totalPieces, rarityPreset, fullTraits, userId, groupId } = opts;
  const mascotDesc = listing.dna_description || listing.mascot_description || listing.token_ticker;
  const logoBase64 = listing.logo_cached_base64;
  const refImages = logoBase64 ? [{ base64: logoBase64 }] : [];

  const session = {
    groupId,
    userId,
    collectionId,
    generated: 0,
    failed: 0,
    totalPieces,
    pieces: [],
    browseIndex: 0,
    ttlTimer: null,
  };
  collectionSessions.set(`${groupId}:${userId}`, session);
  touchSession(session);

  const statusMsg = await bot.sendMessage(chatId, `🖼 Generating collection... 0/${totalPieces}`);
  const expectedSec = Math.min(180, totalPieces * 8); // ~8s per piece with batching
  const progress = startProgressBar(bot,
    { chatId, messageId: statusMsg.message_id },
    { title: `🖼 Generating NFT collection`, expectedSeconds: expectedSec, stages: [
      { atSec: 10, text: '🎨 Mixing trait combinations...' },
      { atSec: 30, text: '🔧 Assembling the collection...' },
      { atSec: 60, text: '✨ Polishing the pieces...' },
      { atSec: 120, text: '🏁 Final stretch...' },
    ]}
  );

  // Generate in batches
  for (let batchStart = 0; batchStart < totalPieces; batchStart += BATCH_SIZE) {
    const batchEnd = Math.min(batchStart + BATCH_SIZE, totalPieces);
    const batchPromises = [];

    for (let i = batchStart; i < batchEnd; i++) {
      const rarity = rarityPreset ? rollRarity(rarityPreset) : null;
      const { traits, traitPrompt } = generateTraitSet(rarity || 'common', fullTraits);

      batchPromises.push(
        new Promise(resolve => setTimeout(resolve, (i - batchStart) * STAGGER_MS))
          .then(async () => {
            try {
              const prompt = buildNftPrompt(style, mascotDesc, traitPrompt);
              const imageBase64 = await generateImage(prompt, {
                referenceImages: refImages,
                timeout: GEMINI_TIMEOUT,
                meta: {
                  call_site: 'nft_collection_piece',
                  caller_id: String(userId),
                  caller_type: 'internal',
                  endpoint: '/nft:generateCollection',
                  params: { collection_id: collectionId, piece_index: i, style_id: style.id },
                },
              });

              const { data } = await supabase.from('nft_pieces').insert({
                collection_id: collectionId,
                group_id: groupId,
                listing_id: listing.id,
                creator_user_id: userId,
                piece_index: i,
                image_base64: imageBase64,
                traits,
                rarity,
                prompt_used: prompt,
              }).select('id').single();

              session.generated++;
              session.pieces.push({
                id: data?.id,
                index: i,
                traits,
                rarity,
                imageBase64,
              });
            } catch (err) {
              console.warn(`[NFT-GEN] Piece ${i} failed: ${err.message}`);
              session.failed++;
            }
          })
      );
    }

    await Promise.allSettled(batchPromises);

    // Update progress count in message
    try {
      const pctDone = Math.floor((session.generated / totalPieces) * 100);
      await bot.editMessageText(
        `🖼 Generating NFT collection\n\`${'▰'.repeat(Math.floor(pctDone / 10))}${'▱'.repeat(10 - Math.floor(pctDone / 10))}\`  ${pctDone}%\n${session.generated}/${totalPieces} pieces`,
        { chat_id: chatId, message_id: statusMsg.message_id, parse_mode: 'Markdown' }
      );
    } catch (_) {}
  }

  await progress.stop('success');

  // Update collection status
  await supabase.from('nft_collections').update({
    status: session.generated > 0 ? 'complete' : 'failed',
    generated_count: session.generated,
  }).eq('id', collectionId);

  // Clean up progress message
  try { await bot.deleteMessage(chatId, statusMsg.message_id); } catch (_) {}

  // Send summary
  const summary = [
    `✅ *NFT Collection Complete!*`,
    ``,
    `🖼 Generated: ${session.generated}/${totalPieces}`,
    session.failed > 0 ? `⚠️ Failed: ${session.failed}` : '',
    `🎨 Style: ${style.label}`,
    ``,
    `Use /nft review to view and curate your collection.`,
  ].filter(Boolean).join('\n');

  await bot.sendMessage(chatId, summary, { parse_mode: 'Markdown' });
  touchSession(session);
}

// ─── Browse & Curate ────────────────────────────────────────────────────────────

/**
 * Show a single piece from the collection with navigation buttons.
 */
async function showBrowsePiece(bot, chatId, session, messageIdToEdit) {
  const piece = session.pieces[session.browseIndex];
  if (!piece) return;

  touchSession(session);
  const total = session.pieces.length;
  const idx = session.browseIndex;
  const rarityTag = piece.rarity ? ` ${RARITY_EMOJI[piece.rarity]} ${RARITY_LABEL[piece.rarity]}` : '';

  // Humanize trait keys (replace _ with space) so Telegram Markdown
  // doesn't interpret underscores as italic markers and crash with
  // "can't parse entities at byte offset N"
  const caption = [
    `🖼 Piece ${idx + 1}/${total}${rarityTag}`,
    '',
    ...Object.entries(piece.traits || {}).map(([k, v]) => {
      if (!v || v === 'None') return null;
      const label = k.replace(/_/g, ' ');
      return `${label.charAt(0).toUpperCase() + label.slice(1)}: ${v}`;
    }).filter(Boolean),
  ].join('\n');

  const buttons = [];
  const navRow = [];
  if (idx > 0) navRow.push({ text: '⬅️ Prev', callback_data: `nft_browse:prev` });
  navRow.push({ text: `${idx + 1}/${total}`, callback_data: `nft_browse:noop` });
  if (idx < total - 1) navRow.push({ text: 'Next ➡️', callback_data: `nft_browse:next` });
  buttons.push(navRow);

  const actionRow = [
    { text: '🗑 Remove', callback_data: `nft_browse:remove:${idx}` },
    { text: '⬇️ Download', callback_data: `nft_browse:dl:${idx}` },
  ];
  buttons.push(actionRow);
  buttons.push([{ text: '📦 Export Collection', callback_data: `nft_browse:export` }]);

  const imgBuf = Buffer.from(piece.imageBase64, 'base64');

  if (messageIdToEdit) {
    try {
      await bot.editMessageMedia(
        { type: 'photo', media: 'attach://nft.png', caption },
        { chat_id: chatId, message_id: messageIdToEdit, reply_markup: { inline_keyboard: buttons } },
        { nft: { source: imgBuf, filename: 'nft.png' } }
      );
      return messageIdToEdit;
    } catch (_) {
      // If edit fails (e.g. first time), send new
    }
  }

  const sent = await bot.sendPhoto(chatId, imgBuf, {
    caption,
    reply_markup: { inline_keyboard: buttons },
  }, { filename: 'nft.png', contentType: 'image/png' });

  return sent.message_id;
}

// ─── Metadata Export ────────────────────────────────────────────────────────────

/**
 * Generate and send metadata JSON for all pieces in a collection.
 */
async function exportMetadata(bot, chatId, session, collectionName) {
  const metadata = session.pieces.map((piece, i) =>
    buildMetadata(piece, collectionName, i)
  );

  const jsonStr = JSON.stringify(metadata, null, 2);
  const buf = Buffer.from(jsonStr, 'utf-8');

  await bot.sendDocument(chatId, buf, {
    caption: `📋 Metadata for ${collectionName} (${metadata.length} pieces)`,
  }, { filename: `${collectionName.replace(/\s+/g, '_')}_metadata.json`, contentType: 'application/json' });
}

// ─── Single Piece Generation (for /nft create during events) ────────────────────

/**
 * Generate a single NFT piece for a community event submission.
 * @param {Object} bot
 * @param {number} chatId
 * @param {Object} listing
 * @param {Object} style - style object
 * @returns {Promise<{imageBase64: string, traits: Object}|null>}
 */
async function generateSinglePiece(bot, chatId, listing, style, meta = null) {
  const mascotDesc = listing.dna_description || listing.mascot_description || listing.token_ticker;
  const logoBase64 = listing.logo_cached_base64;
  const refImages = logoBase64 ? [{ base64: logoBase64 }] : [];

  const statusMsg = await bot.sendMessage(chatId, '🎨 Creating your NFT piece...');
  const progress = startProgressBar(bot,
    { chatId, messageId: statusMsg.message_id },
    { title: '🎨 Creating your NFT piece', expectedSeconds: 30, stages: pickImageStages() }
  );

  try {
    // Random traits (no rarity weighting for event submissions — rarity assigned later by hearts)
    const { traits, traitPrompt } = generateTraitSet('common', true);
    const prompt = buildNftPrompt(style, mascotDesc, traitPrompt);
    const imageBase64 = await generateImage(prompt, { referenceImages: refImages, timeout: GEMINI_TIMEOUT, meta });

    await progress.stop('success');
    try { await bot.deleteMessage(chatId, statusMsg.message_id); } catch (_) {}

    return { imageBase64, traits, promptUsed: prompt };
  } catch (err) {
    console.error(`[NFT-GEN] Single piece failed: ${err.message}`);
    await progress.stop('fail');
    try { await bot.deleteMessage(chatId, statusMsg.message_id); } catch (_) {}
    return null;
  }
}

module.exports = {
  collectionSessions,
  getSession,
  deleteSession,
  generateStylePreviews,
  generateCollection,
  showBrowsePiece,
  exportMetadata,
  generateSinglePiece,
};
