/**
 * nft-event.js
 * Community NFT Event lifecycle — pinned dashboard, heart-based qualification,
 * rarity assignment, auto-lock, contested highlighting, collection preview.
 */

const { supabase } = require('../lib/supabase');
const {
  RARITY_PRESETS,
  RARITY_ORDER,
  RARITY_EMOJI,
  RARITY_LABEL,
  assignRarities,
  findAutoLocked,
  findContested,
} = require('../lib/nft-traits');

// ─── Dashboard Rendering ────────────────────────────────────────────────────────

/**
 * Render the living pinned dashboard text for an active NFT event.
 * @param {Object} event - nft_events row
 * @param {Object[]} pieces - nft_pieces rows sorted by hearts desc
 * @param {Object} listing - token_listings row
 * @returns {string} Markdown dashboard text
 */
function renderDashboard(event, pieces, listing) {
  const ticker = listing?.token_ticker || 'TOKEN';
  const now = new Date();
  const endsAt = new Date(event.ends_at);
  const remaining = Math.max(0, endsAt - now);
  const daysLeft = Math.floor(remaining / (1000 * 60 * 60 * 24));
  const hoursLeft = Math.floor((remaining % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));

  const qualified = pieces.filter(p => p.qualified);
  const total = pieces.length;
  const pct = event.collection_size > 0 ? Math.floor((qualified.length / event.collection_size) * 100) : 0;

  // Rarity preview (if enough qualified pieces)
  let rarityBreakdown = '';
  if (qualified.length >= 3) {
    const rarityMap = assignRarities(
      qualified.map(p => ({ id: p.id, hearts: p.hearts })),
      event.rarity_preset,
      event.collection_size
    );
    const autoLocked = findAutoLocked(
      qualified.sort((a, b) => b.hearts - a.hearts),
      rarityMap
    );
    const contested = findContested(
      qualified.sort((a, b) => b.hearts - a.hearts),
      rarityMap
    );

    const counts = {};
    for (const r of RARITY_ORDER) counts[r] = 0;
    for (const [, r] of rarityMap) counts[r]++;

    rarityBreakdown = '\n*Rarity Preview:*\n' +
      RARITY_ORDER.map(r =>
        `${RARITY_EMOJI[r]} ${RARITY_LABEL[r]}: ${counts[r]}`
      ).join('\n');

    if (autoLocked.size > 0) {
      rarityBreakdown += `\n🔒 Auto-locked: ${autoLocked.size}`;
    }
    if (contested.size > 0) {
      rarityBreakdown += `\n⚔️ Contested: ${contested.size}`;
    }
  }

  // Top pieces
  let topPieces = '';
  if (qualified.length > 0) {
    const top5 = qualified.sort((a, b) => b.hearts - a.hearts).slice(0, 5);
    topPieces = '\n*Top Pieces:*\n' +
      top5.map((p, i) => {
        const medal = ['🥇', '🥈', '🥉', '4️⃣', '5️⃣'][i];
        return `${medal} @${p.creator_username || 'anon'} — 🔥 ${p.hearts}`;
      }).join('\n');
  }

  // Milestone alerts
  let milestone = '';
  if (pct >= 100) milestone = '\n\n🎉 *COLLECTION FULL!* All slots filled.';
  else if (pct >= 90) milestone = '\n\n🔥 *90% filled!* Almost there!';
  else if (pct >= 75) milestone = '\n\n⚡ *75% filled!* Keep creating!';

  const lines = [
    `🖼 *$${ticker} NFT COLLECTION EVENT*`,
    ``,
    `⏱ ${event.status === 'active' ? `${daysLeft}d ${hoursLeft}h remaining` : `Event ${event.status}`}`,
    `📊 Submissions: ${total}  |  Qualified: ${qualified.length}/${event.collection_size}`,
    `🔥 Heart threshold: ${event.heart_threshold}`,
    `📐 Rarity: ${event.rarity_preset}`,
    rarityBreakdown,
    topPieces,
    milestone,
    ``,
    `Use /nft create to submit  |  /nft gallery to browse & vote`,
  ];

  return lines.filter(l => l !== undefined).join('\n');
}

// ─── Dashboard Updates ──────────────────────────────────────────────────────────

/**
 * Refresh the pinned dashboard message for an active event.
 */
async function refreshDashboard(bot, event) {
  if (!event.dashboard_message_id) return;

  const { data: listing } = await supabase
    .from('token_listings')
    .select('token_ticker')
    .eq('id', event.listing_id)
    .single();

  const { data: pieces } = await supabase
    .from('nft_pieces')
    .select('id, creator_username, hearts, qualified, auto_locked')
    .eq('event_id', event.id)
    .order('hearts', { ascending: false });

  const text = renderDashboard(event, pieces || [], listing);

  try {
    await bot.editMessageText(text, {
      chat_id: event.group_id,
      message_id: event.dashboard_message_id,
      parse_mode: 'Markdown',
    });
  } catch (e) {
    const msg = e.message || '';
    if (!/not modified|message to edit not found/i.test(msg)) {
      console.warn('[NFT-EVENT] Dashboard refresh failed:', msg);
    }
  }
}

// ─── Heart Processing ───────────────────────────────────────────────────────────

/**
 * Process a heart on an NFT piece. Returns updated heart count.
 * @param {string} pieceId
 * @param {string} userId
 * @param {string} username
 * @param {number} heartThreshold
 * @returns {Promise<{hearts: number, qualified: boolean, alreadyHearted: boolean}>}
 */
async function heartPiece(pieceId, userId, username, heartThreshold) {
  // Check existing
  const { data: existing } = await supabase
    .from('nft_hearts')
    .select('id')
    .eq('piece_id', pieceId)
    .eq('user_id', userId)
    .single();

  if (existing) return { hearts: -1, qualified: false, alreadyHearted: true };

  // Insert heart
  await supabase.from('nft_hearts').insert({
    piece_id: pieceId,
    user_id: userId,
    username,
  });

  // Count hearts
  const { count } = await supabase
    .from('nft_hearts')
    .select('id', { count: 'exact', head: true })
    .eq('piece_id', pieceId);

  const hearts = count || 0;
  const qualified = hearts >= heartThreshold;

  // Update piece
  await supabase.from('nft_pieces').update({ hearts, qualified }).eq('id', pieceId);

  // Increment event total
  await supabase.rpc('increment_counter', {
    table_name: 'nft_events',
    column_name: 'total_hearts',
    row_id: (await supabase.from('nft_pieces').select('event_id').eq('id', pieceId).single()).data?.event_id,
  }).catch(() => {
    // Fallback: manual increment if RPC doesn't exist
  });

  return { hearts, qualified, alreadyHearted: false };
}

// ─── Event Finalization ─────────────────────────────────────────────────────────

/**
 * Finalize an NFT event — assign rarities, lock winners, post results.
 * @param {Object} bot
 * @param {Object} event - nft_events row
 */
async function finalizeEvent(bot, event) {
  // Update status to finalizing
  await supabase.from('nft_events').update({ status: 'finalizing' }).eq('id', event.id);

  const { data: listing } = await supabase
    .from('token_listings')
    .select('token_ticker')
    .eq('id', event.listing_id)
    .single();

  const ticker = listing?.token_ticker || 'TOKEN';

  // Get qualified pieces
  const { data: allPieces } = await supabase
    .from('nft_pieces')
    .select('id, hearts, creator_username, creator_user_id, traits')
    .eq('event_id', event.id)
    .eq('qualified', true)
    .order('hearts', { ascending: false });

  if (!allPieces || allPieces.length === 0) {
    await bot.sendMessage(event.group_id, '⚠️ No pieces qualified for the collection. Event ended.');
    await supabase.from('nft_events').update({ status: 'completed' }).eq('id', event.id);
    return;
  }

  // Assign rarities based on heart ranking
  const rarityMap = assignRarities(
    allPieces.map(p => ({ id: p.id, hearts: p.hearts })),
    event.rarity_preset,
    event.collection_size
  );

  const sorted = allPieces.sort((a, b) => b.hearts - a.hearts);
  const autoLocked = findAutoLocked(sorted.map(p => ({ id: p.id, hearts: p.hearts })), rarityMap);
  const contested = findContested(sorted.map(p => ({ id: p.id, hearts: p.hearts })), rarityMap);

  // Update pieces in DB
  const winners = [];
  for (const piece of sorted) {
    const rarity = rarityMap.get(piece.id);
    if (!rarity) continue;
    winners.push(piece);

    await supabase.from('nft_pieces').update({
      rarity,
      is_winner: true,
      auto_locked: autoLocked.has(piece.id),
    }).eq('id', piece.id);
  }

  // Mark status complete
  await supabase.from('nft_events').update({ status: 'completed' }).eq('id', event.id);

  // Build results summary
  const rarityCounts = {};
  for (const r of RARITY_ORDER) rarityCounts[r] = 0;
  for (const [, r] of rarityMap) rarityCounts[r]++;

  const topWinners = winners.slice(0, 10);
  const winnerList = topWinners.map((p, i) => {
    const r = rarityMap.get(p.id);
    const emoji = RARITY_EMOJI[r] || '⬜';
    const lock = autoLocked.has(p.id) ? ' 🔒' : '';
    const fight = contested.has(p.id) ? ' ⚔️' : '';
    return `${i + 1}. @${p.creator_username || 'anon'} — 🔥 ${p.hearts} ${emoji} ${RARITY_LABEL[r]}${lock}${fight}`;
  }).join('\n');

  const summary = [
    `🏆 *$${ticker} NFT COLLECTION COMPLETE!*`,
    ``,
    `📊 *Results:*`,
    `Total submissions: ${event.total_submissions}`,
    `Collection size: ${winners.length}`,
    `Total hearts cast: ${event.total_hearts}`,
    ``,
    `*Rarity Distribution:*`,
    ...RARITY_ORDER.map(r => `${RARITY_EMOJI[r]} ${RARITY_LABEL[r]}: ${rarityCounts[r]}`),
    ``,
    `*Top Pieces:*`,
    winnerList,
    ``,
    winners.length > 10 ? `...and ${winners.length - 10} more` : '',
    ``,
    `🔒 = Auto-locked (clear winner)  ⚔️ = Contested (close race)`,
    ``,
    `Admin: Use /nft results to download the collection + metadata.`,
  ].filter(Boolean).join('\n');

  await bot.sendMessage(event.group_id, summary, { parse_mode: 'Markdown' });

  // Update dashboard one final time
  await refreshDashboard(bot, { ...event, status: 'completed' });
}

// ─── Gallery Pagination ─────────────────────────────────────────────────────────

const gallerySessions = new Map(); // key: `${chatId}:${userId}`
const GALLERY_TTL_MS = 10 * 60 * 1000;

function getGallerySession(chatId, userId) {
  return gallerySessions.get(`${chatId}:${userId}`);
}

function setGallerySession(chatId, userId, session) {
  session.ttlTimer = setTimeout(() => {
    gallerySessions.delete(`${chatId}:${userId}`);
  }, GALLERY_TTL_MS);
  gallerySessions.set(`${chatId}:${userId}`, session);
}

function deleteGallerySession(chatId, userId) {
  const key = `${chatId}:${userId}`;
  const session = gallerySessions.get(key);
  if (session?.ttlTimer) clearTimeout(session.ttlTimer);
  gallerySessions.delete(key);
}

/**
 * Show a gallery piece with heart button and navigation.
 */
async function showGalleryPiece(bot, chatId, session, messageIdToEdit) {
  const piece = session.pieces[session.index];
  if (!piece) return null;

  const rarityTag = piece.rarity ? ` ${RARITY_EMOJI[piece.rarity]} ${RARITY_LABEL[piece.rarity]}` : '';
  const qualifiedTag = piece.qualified ? ' ✅ Qualified' : ` 🔥 ${piece.hearts}/${session.heartThreshold}`;
  const lockedTag = piece.auto_locked ? ' 🔒' : '';

  const caption = [
    `🖼 *Piece ${session.index + 1}/${session.pieces.length}*${rarityTag}${lockedTag}`,
    `By @${piece.creator_username || 'anon'}${qualifiedTag}`,
    '',
    ...Object.entries(piece.traits || {}).map(([k, v]) =>
      v && v !== 'None' ? `${k.charAt(0).toUpperCase() + k.slice(1)}: ${v}` : null
    ).filter(Boolean),
  ].join('\n');

  const navRow = [];
  if (session.index > 0) navRow.push({ text: '⬅️', callback_data: 'nft_gal:prev' });
  navRow.push({ text: `${session.index + 1}/${session.pieces.length}`, callback_data: 'nft_gal:noop' });
  if (session.index < session.pieces.length - 1) navRow.push({ text: '➡️', callback_data: 'nft_gal:next' });

  const actionRow = [
    { text: `🔥 Heart (${piece.hearts})`, callback_data: `nft_heart:${piece.id}` },
  ];

  const buttons = [navRow, actionRow];

  // Load image from DB if not cached in session
  let imageBase64 = piece.imageBase64;
  if (!imageBase64) {
    const { data } = await supabase
      .from('nft_pieces')
      .select('image_base64')
      .eq('id', piece.id)
      .single();
    imageBase64 = data?.image_base64;
  }
  if (!imageBase64) return null;

  const imgBuf = Buffer.from(imageBase64, 'base64');

  if (messageIdToEdit) {
    try {
      await bot.editMessageMedia(
        { type: 'photo', media: 'attach://nft.png', caption, parse_mode: 'Markdown' },
        { chat_id: chatId, message_id: messageIdToEdit, reply_markup: { inline_keyboard: buttons } },
        { nft: { source: imgBuf, filename: 'nft.png' } }
      );
      return messageIdToEdit;
    } catch (_) {}
  }

  const sent = await bot.sendPhoto(chatId, imgBuf, {
    caption,
    parse_mode: 'Markdown',
    reply_markup: { inline_keyboard: buttons },
  }, { filename: 'nft.png', contentType: 'image/png' });

  return sent.message_id;
}

// ─── Event Auto-End Timer ───────────────────────────────────────────────────────

const eventTimers = new Map(); // eventId → setTimeout handle

function scheduleEventEnd(bot, event) {
  const now = Date.now();
  const endsAt = new Date(event.ends_at).getTime();
  const delay = Math.max(0, endsAt - now);

  if (eventTimers.has(event.id)) clearTimeout(eventTimers.get(event.id));

  const timer = setTimeout(async () => {
    eventTimers.delete(event.id);
    try {
      // Re-fetch to check if still active (admin may have ended early)
      const { data: fresh } = await supabase
        .from('nft_events')
        .select('*')
        .eq('id', event.id)
        .single();
      if (fresh && fresh.status === 'active') {
        await bot.sendMessage(event.group_id, '⏰ *NFT Collection Event has ended!* Finalizing results...', { parse_mode: 'Markdown' });
        await finalizeEvent(bot, fresh);
      }
    } catch (err) {
      console.error(`[NFT-EVENT] Auto-end failed for event ${event.id}:`, err.message);
    }
  }, delay);

  eventTimers.set(event.id, timer);
  console.log(`[NFT-EVENT] Scheduled auto-end for event ${event.id} in ${Math.floor(delay / 1000 / 60)} minutes`);
}

/**
 * Restore timers for any active events on bot startup.
 */
async function restoreEventTimers(bot) {
  const { data: activeEvents } = await supabase
    .from('nft_events')
    .select('*')
    .eq('status', 'active');

  if (!activeEvents) return;
  for (const event of activeEvents) {
    scheduleEventEnd(bot, event);
  }
  if (activeEvents.length > 0) {
    console.log(`[NFT-EVENT] Restored ${activeEvents.length} active event timer(s)`);
  }
}

module.exports = {
  renderDashboard,
  refreshDashboard,
  heartPiece,
  finalizeEvent,
  gallerySessions,
  getGallerySession,
  setGallerySession,
  deleteGallerySession,
  showGalleryPiece,
  scheduleEventEnd,
  restoreEventTimers,
  eventTimers,
};
