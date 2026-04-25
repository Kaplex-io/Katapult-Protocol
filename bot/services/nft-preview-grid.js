/**
 * nft-preview-grid.js
 * Generates a composite grid image of NFT collection pieces.
 * Used for milestone previews at 75%, 90%, 100% of collection fill.
 */

const sharp = require('sharp');
const { RARITY_ORDER } = require('../lib/nft-traits');

const BG_COLOR = { r: 15, g: 15, b: 18, alpha: 255 }; // #0F0F12

const RARITY_BORDER_COLORS = {
  legendary: { r: 255, g: 215, b: 0 },   // gold
  rare:      { r: 65, g: 105, b: 225 },   // blue
  uncommon:  { r: 50, g: 205, b: 50 },    // green
  common:    { r: 160, g: 160, b: 170 },   // grey
};

/**
 * Build a grid image from an array of NFT pieces.
 * @param {Array<{image_base64: string, rarity?: string}>} pieces
 * @param {Object} [options]
 * @param {number} [options.cellSize] - override cell size
 * @param {number} [options.cols] - override column count
 * @param {boolean} [options.showRarityBorders] - draw rarity-colored borders (default true)
 * @returns {Promise<Buffer>} PNG buffer
 */
async function buildCollectionGrid(pieces, options = {}) {
  const count = pieces.length;
  if (count === 0) return null;

  const showBorders = options.showRarityBorders !== false;
  const borderWidth = showBorders ? 4 : 0;

  // Determine cell size based on count
  let cellSize = options.cellSize;
  if (!cellSize) {
    if (count <= 25) cellSize = 200;
    else if (count <= 64) cellSize = 150;
    else cellSize = 100;
  }

  const cols = options.cols || Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / cols);
  const canvasW = cols * cellSize;
  const canvasH = rows * cellSize;

  // Create background canvas
  const composites = [];

  for (let i = 0; i < count; i++) {
    const piece = pieces[i];
    if (!piece.image_base64) continue;

    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = col * cellSize;
    const y = row * cellSize;

    const innerSize = cellSize - borderWidth * 2;

    try {
      // Resize piece image to fit cell
      let imgBuf = await sharp(Buffer.from(piece.image_base64, 'base64'))
        .resize(innerSize, innerSize, { fit: 'cover' })
        .png()
        .toBuffer();

      // Add rarity border if enabled
      if (showBorders && piece.rarity) {
        const borderColor = RARITY_BORDER_COLORS[piece.rarity] || RARITY_BORDER_COLORS.common;
        imgBuf = await sharp({
          create: {
            width: cellSize,
            height: cellSize,
            channels: 3,
            background: borderColor,
          },
        })
          .composite([{ input: imgBuf, left: borderWidth, top: borderWidth }])
          .png()
          .toBuffer();

        composites.push({ input: imgBuf, left: x, top: y });
      } else {
        composites.push({ input: imgBuf, left: x + borderWidth, top: y + borderWidth });
      }
    } catch (e) {
      console.warn(`[NFT-GRID] Piece ${i} failed to composite:`, e.message);
    }
  }

  if (composites.length === 0) return null;

  const result = await sharp({
    create: {
      width: canvasW,
      height: canvasH,
      channels: 4,
      background: BG_COLOR,
    },
  })
    .composite(composites)
    .png()
    .toBuffer();

  return result;
}

/**
 * Check if a milestone preview should be posted, and post it if so.
 * @param {Object} bot
 * @param {Object} event - nft_events row
 * @param {number} qualifiedCount - current qualified count
 */
async function checkAndPostPreview(bot, event, qualifiedCount) {
  const { supabase } = require('../lib/supabase');
  const size = event.collection_size;
  const pct = Math.floor((qualifiedCount / size) * 100);
  const lastPct = event.last_preview_pct || 0;

  // Determine which milestone we just crossed
  let milestone = 0;
  if (pct >= 100 && lastPct < 100) milestone = 100;
  else if (pct >= 90 && lastPct < 90) milestone = 90;
  else if (pct >= 75 && lastPct < 75) milestone = 75;

  if (milestone === 0) return;

  // Fetch qualified pieces with images
  const { data: pieces } = await supabase
    .from('nft_pieces')
    .select('image_base64, rarity')
    .eq('event_id', event.id)
    .eq('qualified', true)
    .order('hearts', { ascending: false })
    .limit(event.collection_size);

  if (!pieces || pieces.length === 0) return;

  const gridBuf = await buildCollectionGrid(pieces);
  if (!gridBuf) return;

  const caption = milestone === 100
    ? `🎉 *Collection is FULL!* ${qualifiedCount}/${size} pieces qualified!`
    : `🎨 *Collection is ${milestone}% full!* ${qualifiedCount}/${size} pieces qualified.`;

  try {
    await bot.sendPhoto(event.group_id, gridBuf, {
      caption,
      parse_mode: 'Markdown',
    }, { filename: 'nft_preview.png', contentType: 'image/png' });
  } catch (e) {
    console.warn('[NFT-GRID] Preview post failed:', e.message);
  }

  // Update last_preview_pct
  await supabase.from('nft_events').update({ last_preview_pct: milestone }).eq('id', event.id);
}

module.exports = { buildCollectionGrid, checkAndPostPreview };
