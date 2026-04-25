/**
 * nft.js
 * /nft command handler — collection generator + community NFT events
 *
 * Subcommands:
 *   /nft collection       — start collection generator (admin)
 *   /nft event            — start community NFT event (admin)
 *   /nft event end        — end event early (admin)
 *   /nft event status     — show event stats
 *   /nft create           — submit NFT piece during active event (member)
 *   /nft browse           — browse admin collection (admin, after generation)
 *   /nft gallery          — browse & heart event pieces (anyone during event)
 *   /nft results          — download winning collection + metadata (admin)
 */

const { supabase } = require('../lib/supabase');
const { getGroupTier, getUserTier, getCombinedArtLimit, getDailyUsage, incrementUsage } = require('../lib/subscription');
const { getAllStyles, getStyleById, RARITY_PRESETS, RARITY_EMOJI, RARITY_LABEL } = require('../lib/nft-traits');
const { isWhitelisted } = require('../lib/whitelist');
const { getArtQueueStatus } = require('../lib/guard');
const { generateImage } = require('../lib/gemini-service');
const { startProgressBar, pickImageStages } = require('../lib/progress-bar');
const {
  collectionSessions, getSession, deleteSession,
  generateStylePreviews, generateCollection, showBrowsePiece, exportMetadata,
  generateSinglePiece,
} = require('../services/nft-generator');
const {
  refreshDashboard, heartPiece, finalizeEvent,
  getGallerySession, setGallerySession, showGalleryPiece,
  scheduleEventEnd,
} = require('../services/nft-event');

// ─── NFT Limits ─────────────────────────────────────────────────────────────────

// NFT collection generation is currently invite-only — moving to per-package
// pricing instead of bundling into Standard/Premium subscriptions. Whitelisted
// users (see lib/whitelist.js) get full premium-tier capabilities for testing.
// /nft demo bypasses this gate entirely (see handleNft).
const NFT_LIMITS = {
  free:     { enabled: false },
  standard: { enabled: false },
  premium:  { enabled: false },
  // Capabilities granted to whitelisted users — kept under a synthetic key so
  // the rest of the codebase keeps reading from one source of truth.
  whitelist: {
    enabled: true,
    collection_max: 100,
    event_max_days: 14,
    event_max_winners: 50,
    full_traits: true,
    rarity_weighting: true,
    metadata_export: true,
    premium_styles: true,
  },
};

function getNftLimits(tier) {
  return NFT_LIMITS[tier] || NFT_LIMITS.free;
}

// ─── Helpers ────────────────────────────────────────────────────────────────────

async function isGroupAdmin(bot, chatId, userId) {
  try {
    const member = await bot.getChatMember(chatId, userId);
    return ['administrator', 'creator'].includes(member.status);
  } catch (_) { return false; }
}

async function getGroupListing(chatId) {
  const { data } = await supabase
    .from('token_listings')
    .select('*, token_health(*)')
    .eq('group_chat_id', String(chatId))
    .in('status', ['active', 'low_score'])
    .limit(1)
    .single();
  return data;
}

async function getActiveEvent(groupId) {
  const { data } = await supabase
    .from('nft_events')
    .select('*')
    .eq('group_id', groupId)
    .eq('status', 'active')
    .single();
  return data;
}

// ─── Pending Wizard States ──────────────────────────────────────────────────────

const pendingCollections = new Map(); // key: `${chatId}:${userId}`
const pendingEvents = new Map();

function wizKey(chatId, userId) { return `${chatId}:${userId}`; }

// ─── Main Handler ───────────────────────────────────────────────────────────────

async function handleNft(bot, msg, args) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const sub = (args[0] || '').toLowerCase();

  // /nft demo works in any chat (DM or group) and any tier.
  // Quota / queue / in-flight gates live inside handleNftDemo so we don't fall
  // through the group-only and subscription checks below.
  if (sub === 'demo') return handleNftDemo(bot, msg);
  if (sub === 'test-lock') return handleNftTestLock(bot, msg);

  const isGroup = msg.chat.type === 'group' || msg.chat.type === 'supergroup';

  if (!isGroup) {
    return bot.sendMessage(chatId, '⚠️ NFT commands only work in group chats.');
  }

  const groupId = String(chatId);
  const groupTier = await getGroupTier(chatId);
  // Whitelisted users (Symon + ADMIN_CHAT_ID env) get full collection-gen
  // capabilities. Everyone else falls through to the locked-out gate below.
  let limits = isWhitelisted(userId)
    ? getNftLimits('whitelist')
    : getNftLimits(groupTier);

  if (!limits.enabled) {
    return bot.sendMessage(chatId,
      `🔒 *NFT collection generation is invite-only right now.*\n\n` +
      `Per-package pricing is coming soon. In the meantime, try \`/nft demo\` ` +
      `for a free single-piece sample!\n\n_(your user id: ${userId})_`,
      { parse_mode: 'Markdown' }
    );
  }

  // ── Collection generator (v3 atom engine — primary) ──
  // /nft new is the canonical entry. /nft v3 + /nft collection are kept as aliases.
  if (sub === 'new')        return handleV3(bot, msg, args.slice(1), groupId, groupTier, limits);
  if (sub === 'v3')         return handleV3(bot, msg, args.slice(1), groupId, groupTier, limits);
  if (sub === 'collection') return handleV3(bot, msg, args.slice(1), groupId, groupTier, limits);

  // ── Collection management ──
  if (sub === 'browse')     return handleBrowse(bot, msg, groupId);
  if (sub === 'review')     return handleV3Review(bot, msg, groupId);
  if (sub === 'resume')     return handleV3Resume(bot, msg, groupId);

  // ── Community Events ──
  if (sub === 'event')      return handleEvent(bot, msg, args.slice(1), groupId, groupTier, limits);
  if (sub === 'results')    return handleResults(bot, msg, groupId, groupTier, limits);

  // ── Member commands (during active event) ──
  if (sub === 'create')     return handleCreate(bot, msg, groupId, groupTier, limits);
  if (sub === 'gallery')    return handleGallery(bot, msg, groupId);

  // No subcommand — show grouped help
  const help = [
    `🖼 *Katapult NFT System*`,
    ``,
    `*🎨 Collection Generation* (admin)`,
    `/nft new — Generate a new collection`,
    `/nft browse — Browse your collections`,
    `/nft review — Review & curate pieces`,
    `/nft resume — Resume interrupted job`,
    ``,
    `*🎉 Community Events* (admin)`,
    `/nft event — Start or manage an event`,
    `/nft results — Download winning collection`,
    ``,
    `*👥 During an active event* (members)`,
    `/nft create — Submit a piece`,
    `/nft gallery — Browse & vote on pieces`,
    ``,
    `*🎲 Try It* (anyone, any chat)`,
    `/nft demo — Upload an image, get one v3 piece back`,
  ];

  return bot.sendMessage(chatId, help.join('\n'), { parse_mode: 'Markdown' });
}

// ─── Mode 1: Collection Generator ──────────────────────────────────────────────

async function handleCollection(bot, msg, groupId, groupTier, limits) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;

  if (!await isGroupAdmin(bot, chatId, userId)) {
    return bot.sendMessage(chatId, '⚠️ Only admins can generate NFT collections.');
  }

  const listing = await getGroupListing(chatId);
  if (!listing) {
    return bot.sendMessage(chatId, '⚠️ No active token listing found for this group. Use /submit first.');
  }

  if (!listing.dna_description && !listing.mascot_description) {
    return bot.sendMessage(chatId, '⚠️ No mascot DNA found. Run /art first so the bot can scan your token logo.');
  }

  // Show style picker
  const styles = getAllStyles(groupTier);
  const styleButtons = styles.map(s => ([
    { text: s.label, callback_data: `nft_col:style:${s.id}` }
  ]));

  pendingCollections.set(wizKey(chatId, userId), {
    listing,
    groupId,
    groupTier,
    limits,
    step: 'style',
  });

  await bot.sendMessage(chatId,
    `🎨 *NFT Collection Generator*\n\nPick an art style for your $${listing.token_ticker} collection:`,
    { parse_mode: 'Markdown', reply_markup: { inline_keyboard: styleButtons } }
  );
}

async function handleCollectionCallback(bot, query, action, value) {
  const chatId = query.message.chat.id;
  const userId = query.from.id;
  const key = wizKey(chatId, userId);
  const pending = pendingCollections.get(key);

  if (!pending) {
    return bot.answerCallbackQuery(query.id, { text: 'Session expired. Run /nft collection again.', show_alert: true });
  }

  if (action === 'style') {
    const style = getStyleById(value);
    pending.style = style;
    pending.step = 'count';

    // Ask how many pieces
    const maxPieces = pending.limits.collection_max;
    const countButtons = [];
    const options = [10, 25];
    if (maxPieces >= 50) options.push(50);
    if (maxPieces >= 100) options.push(100);

    for (const n of options) {
      countButtons.push([{ text: `${n} pieces`, callback_data: `nft_col:count:${n}` }]);
    }

    await bot.answerCallbackQuery(query.id);
    await bot.editMessageText(
      `🎨 Style: *${style.label}*\n\nHow many pieces? (max ${maxPieces})`,
      {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: countButtons },
      }
    );
  }

  if (action === 'count') {
    const count = parseInt(value);
    if (isNaN(count) || count < 1 || count > pending.limits.collection_max) {
      return bot.answerCallbackQuery(query.id, { text: 'Invalid count.', show_alert: true });
    }

    pending.totalPieces = count;

    // If premium, ask rarity preset
    if (pending.limits.rarity_weighting) {
      pending.step = 'rarity';
      const rarityButtons = [
        [{ text: '📊 Standard (60/25/10/5)', callback_data: 'nft_col:rarity:standard' }],
        [{ text: '📈 Steep (50/25/15/10)', callback_data: 'nft_col:rarity:steep' }],
        [{ text: '📉 Flat (40/30/20/10)', callback_data: 'nft_col:rarity:flat' }],
      ];

      await bot.answerCallbackQuery(query.id);
      await bot.editMessageText(
        `🎨 Style: *${pending.style.label}*  |  🖼 ${count} pieces\n\nChoose rarity distribution:`,
        {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: rarityButtons },
        }
      );
    } else {
      // Standard tier — no rarity, start generation
      await bot.answerCallbackQuery(query.id);
      await bot.editMessageText(
        `🚀 Starting generation: *${pending.style.label}* × ${count} pieces...`,
        { chat_id: chatId, message_id: query.message.message_id, parse_mode: 'Markdown' }
      );
      pendingCollections.delete(key);
      return startCollectionGeneration(bot, chatId, pending, null);
    }
  }

  if (action === 'rarity') {
    const preset = value;
    await bot.answerCallbackQuery(query.id);
    await bot.editMessageText(
      `🚀 Starting generation: *${pending.style.label}* × ${pending.totalPieces} pieces (${preset} rarity)...`,
      { chat_id: chatId, message_id: query.message.message_id, parse_mode: 'Markdown' }
    );
    pendingCollections.delete(key);
    return startCollectionGeneration(bot, chatId, pending, preset);
  }
}

async function startCollectionGeneration(bot, chatId, pending, rarityPreset) {
  const { listing, style, totalPieces, limits, groupId } = pending;
  const userId = String(pending.listing.telegram_user_id || 'admin');

  // Create collection record
  const { data: collection } = await supabase.from('nft_collections').insert({
    group_id: groupId,
    listing_id: listing.id,
    name: `$${listing.token_ticker} Collection`,
    style: style.id,
    total_pieces: totalPieces,
    status: 'generating',
    dna_snapshot: {
      mascot_description: listing.mascot_description,
      dna_description: listing.dna_description,
      mascot_type: listing.mascot_type,
    },
    created_by: userId,
  }).select('id').single();

  if (!collection) {
    return bot.sendMessage(chatId, '⚠️ Failed to create collection record.');
  }

  // Fire generation (runs in background)
  generateCollection(bot, chatId, {
    collectionId: collection.id,
    listing,
    style,
    totalPieces,
    rarityPreset,
    fullTraits: limits.full_traits,
    userId,
    groupId,
  }).catch(err => {
    console.error('[NFT] Collection generation error:', err.message);
    bot.sendMessage(chatId, '⚠️ Collection generation failed. Try again.');
  });
}

// ─── /nft browse — Browse admin collection ──────────────────────────────────────

async function handleBrowse(bot, msg, groupId) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;

  if (!await isGroupAdmin(bot, chatId, userId)) {
    return bot.sendMessage(chatId, '⚠️ Only admins can browse collections.');
  }

  // List the group's last 10 completed collections (v2 + v3 unified)
  const { data: collections } = await supabase
    .from('nft_collections')
    .select('id, name, style, theme_slug, total_pieces, generated_count, created_at')
    .eq('group_id', groupId)
    .eq('status', 'complete')
    .order('created_at', { ascending: false })
    .limit(10);

  if (!collections || collections.length === 0) {
    return bot.sendMessage(chatId, '📭 No completed collections found. Run /nft new to generate one.');
  }

  // Single collection? Open it directly.
  if (collections.length === 1) {
    return openCollectionForBrowse(bot, chatId, userId, groupId, collections[0]);
  }

  // Multiple — show picker
  const lines = [`📂 *Your Collections* (${collections.length})\n\nPick one to browse:`];
  const buttons = collections.map(c => {
    const date = new Date(c.created_at).toLocaleDateString();
    const engine = c.theme_slug ? '✨' : '🎨'; // ✨ = v3, 🎨 = v2
    const label = `${engine} ${c.name || 'Collection'} — ${c.generated_count || 0} pieces (${date})`;
    return [{ text: label.slice(0, 64), callback_data: `nft_browse:open:${c.id}` }];
  });

  return bot.sendMessage(chatId, lines.join('\n'), {
    parse_mode: 'Markdown',
    reply_markup: { inline_keyboard: buttons },
  });
}

async function openCollectionForBrowse(bot, chatId, userId, groupId, collection) {
  const { data: pieces } = await supabase
    .from('nft_pieces')
    .select('id, piece_index, traits, rarity, image_base64')
    .eq('collection_id', collection.id)
    .order('piece_index', { ascending: true });

  if (!pieces || pieces.length === 0) {
    return bot.sendMessage(chatId, '⚠️ This collection has no pieces.');
  }

  const browseSession = {
    groupId,
    userId: String(userId),
    collectionId: collection.id,
    collectionName: collection.name,
    pieces: pieces.map(p => ({
      id: p.id,
      index: p.piece_index,
      traits: p.traits,
      rarity: p.rarity,
      imageBase64: p.image_base64,
    })),
    browseIndex: 0,
    generated: pieces.length,
    failed: 0,
    totalPieces: collection.generated_count,
    ttlTimer: null,
  };
  collectionSessions.set(`${groupId}:${userId}`, browseSession);

  return showBrowsePiece(bot, chatId, browseSession, null);
}

async function handleBrowseCallback(bot, query, action, value) {
  const chatId = query.message.chat.id;
  const userId = query.from.id;
  const groupId = String(chatId);

  // Open a specific collection from the picker — no existing session required
  if (action === 'open' && value) {
    const { data: collection } = await supabase
      .from('nft_collections')
      .select('id, name, style, theme_slug, total_pieces, generated_count')
      .eq('id', value)
      .single();
    if (!collection) {
      return bot.answerCallbackQuery(query.id, { text: 'Collection not found.', show_alert: true });
    }
    await bot.answerCallbackQuery(query.id);
    try { await bot.deleteMessage(chatId, query.message.message_id); } catch (_) {}
    return openCollectionForBrowse(bot, chatId, userId, groupId, collection);
  }

  const session = getSession(groupId, String(userId));

  if (!session) {
    return bot.answerCallbackQuery(query.id, { text: 'Session expired. Run /nft browse again.', show_alert: true });
  }

  if (action === 'prev') {
    session.browseIndex = Math.max(0, session.browseIndex - 1);
    await bot.answerCallbackQuery(query.id);
    return showBrowsePiece(bot, chatId, session, query.message.message_id);
  }
  if (action === 'next') {
    session.browseIndex = Math.min(session.pieces.length - 1, session.browseIndex + 1);
    await bot.answerCallbackQuery(query.id);
    return showBrowsePiece(bot, chatId, session, query.message.message_id);
  }
  if (action === 'noop') {
    return bot.answerCallbackQuery(query.id);
  }
  if (action === 'remove') {
    const idx = parseInt(value);
    if (isNaN(idx) || idx < 0 || idx >= session.pieces.length) {
      return bot.answerCallbackQuery(query.id, { text: 'Invalid piece.', show_alert: true });
    }
    const removed = session.pieces.splice(idx, 1)[0];
    if (removed?.id) {
      await supabase.from('nft_pieces').delete().eq('id', removed.id);
    }
    session.browseIndex = Math.min(session.browseIndex, session.pieces.length - 1);
    await bot.answerCallbackQuery(query.id, { text: '🗑 Piece removed.' });

    if (session.pieces.length === 0) {
      return bot.editMessageText('📭 Collection is now empty.', {
        chat_id: chatId, message_id: query.message.message_id,
      });
    }
    return showBrowsePiece(bot, chatId, session, query.message.message_id);
  }
  if (action === 'dl') {
    const idx = parseInt(value);
    const piece = session.pieces[idx];
    if (!piece?.imageBase64) {
      return bot.answerCallbackQuery(query.id, { text: 'Image not available.', show_alert: true });
    }
    const buf = Buffer.from(piece.imageBase64, 'base64');
    await bot.sendDocument(chatId, buf, {
      caption: `NFT Piece ${idx + 1}`,
    }, { filename: `nft_${idx + 1}.png`, contentType: 'image/png' });
    return bot.answerCallbackQuery(query.id, { text: '⬇️ Sent as file.' });
  }
  if (action === 'export') {
    const groupTier = await getGroupTier(chatId);
    const limits = getNftLimits(groupTier);
    if (!limits.metadata_export) {
      return bot.answerCallbackQuery(query.id, { text: '🔒 Metadata export is Premium only.', show_alert: true });
    }
    await bot.answerCallbackQuery(query.id, { text: '📦 Exporting...' });
    const listing = await getGroupListing(chatId);
    const name = `$${listing?.token_ticker || 'TOKEN'} Collection`;
    return exportMetadata(bot, chatId, session, name);
  }
}

// ─── Mode 2: Community NFT Event ────────────────────────────────────────────────

async function handleEvent(bot, msg, subArgs, groupId, groupTier, limits) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const sub = (subArgs[0] || '').toLowerCase();

  if (sub === 'end') return handleEventEnd(bot, msg, groupId);
  if (sub === 'status') return handleEventStatus(bot, msg, groupId);

  // Start new event — admin only
  if (!await isGroupAdmin(bot, chatId, userId)) {
    return bot.sendMessage(chatId, '⚠️ Only admins can start NFT events.');
  }

  // Check no active event
  const existing = await getActiveEvent(groupId);
  if (existing) {
    return bot.sendMessage(chatId, '⚠️ An NFT event is already active. Use /nft event end to finish it first.');
  }

  const listing = await getGroupListing(chatId);
  if (!listing) {
    return bot.sendMessage(chatId, '⚠️ No active token listing found. Use /submit first.');
  }

  // Setup wizard — step 1: duration
  const maxDays = limits.event_max_days;
  const durationButtons = [];
  for (const d of [3, 5, 7]) {
    if (d <= maxDays) durationButtons.push([{ text: `${d} days`, callback_data: `nft_evt:dur:${d}` }]);
  }
  if (maxDays >= 14) durationButtons.push([{ text: '14 days', callback_data: 'nft_evt:dur:14' }]);

  pendingEvents.set(wizKey(chatId, userId), {
    listing,
    groupId,
    groupTier,
    limits,
    step: 'duration',
  });

  await bot.sendMessage(chatId,
    `🎪 *NFT Event Setup*\n\nHow long should the event run?`,
    { parse_mode: 'Markdown', reply_markup: { inline_keyboard: durationButtons } }
  );
}

async function handleEventCallback(bot, query, action, value) {
  const chatId = query.message.chat.id;
  const userId = query.from.id;
  const key = wizKey(chatId, userId);
  const pending = pendingEvents.get(key);

  if (!pending) {
    return bot.answerCallbackQuery(query.id, { text: 'Session expired. Run /nft event again.', show_alert: true });
  }

  if (action === 'dur') {
    pending.duration = parseInt(value);
    pending.step = 'size';

    const maxWinners = pending.limits.event_max_winners;
    const sizeButtons = [];
    for (const n of [10, 15, 25]) {
      if (n <= maxWinners) sizeButtons.push([{ text: `${n} winners`, callback_data: `nft_evt:size:${n}` }]);
    }
    if (maxWinners >= 50) sizeButtons.push([{ text: '50 winners', callback_data: 'nft_evt:size:50' }]);

    await bot.answerCallbackQuery(query.id);
    await bot.editMessageText(
      `🎪 Duration: *${pending.duration} days*\n\nHow many winners?`,
      {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: sizeButtons },
      }
    );
  }

  if (action === 'size') {
    pending.collectionSize = parseInt(value);
    pending.step = 'threshold';

    const thresholdButtons = [
      [{ text: '🔥 3 hearts (easy)', callback_data: 'nft_evt:thr:3' }],
      [{ text: '🔥 5 hearts (medium)', callback_data: 'nft_evt:thr:5' }],
      [{ text: '🔥 10 hearts (hard)', callback_data: 'nft_evt:thr:10' }],
    ];

    await bot.answerCallbackQuery(query.id);
    await bot.editMessageText(
      `🎪 Duration: *${pending.duration} days*  |  🏆 ${pending.collectionSize} winners\n\nHeart threshold to qualify?`,
      {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: thresholdButtons },
      }
    );
  }

  if (action === 'thr') {
    pending.heartThreshold = parseInt(value);

    // Premium gets rarity preset picker
    if (pending.limits.rarity_weighting) {
      pending.step = 'rarity';
      const rarityButtons = [
        [{ text: '📊 Standard (60/25/10/5)', callback_data: 'nft_evt:rar:standard' }],
        [{ text: '📈 Steep (50/25/15/10)', callback_data: 'nft_evt:rar:steep' }],
        [{ text: '📉 Flat (40/30/20/10)', callback_data: 'nft_evt:rar:flat' }],
      ];

      await bot.answerCallbackQuery(query.id);
      await bot.editMessageText(
        `🎪 Duration: *${pending.duration}d*  |  🏆 ${pending.collectionSize}  |  🔥 ${pending.heartThreshold}\n\nRarity distribution?`,
        {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: rarityButtons },
        }
      );
    } else {
      // Standard tier — use default preset, start event
      await bot.answerCallbackQuery(query.id);
      pendingEvents.delete(key);
      return launchEvent(bot, chatId, pending, 'standard');
    }
  }

  if (action === 'rar') {
    await bot.answerCallbackQuery(query.id);
    pendingEvents.delete(key);
    return launchEvent(bot, chatId, pending, value);
  }

  // Style picker for event (optional — pick from first available style)
  if (action === 'style') {
    pending.style = value;
    await bot.answerCallbackQuery(query.id);
    pendingEvents.delete(key);
    return launchEvent(bot, chatId, pending, pending.rarityPreset || 'standard');
  }
}

async function launchEvent(bot, chatId, pending, rarityPreset) {
  const { listing, groupId, duration, collectionSize, heartThreshold } = pending;
  const ticker = listing.token_ticker;
  const endsAt = new Date(Date.now() + duration * 24 * 60 * 60 * 1000);

  // Create event record
  const { data: event, error } = await supabase.from('nft_events').insert({
    group_id: groupId,
    listing_id: listing.id,
    status: 'active',
    duration_days: duration,
    collection_size: collectionSize,
    heart_threshold: heartThreshold,
    rarity_preset: rarityPreset,
    started_by: String(pending.listing.telegram_user_id || 'admin'),
    ends_at: endsAt.toISOString(),
  }).select('*').single();

  if (error || !event) {
    return bot.sendMessage(chatId, '⚠️ Failed to create NFT event.');
  }

  // Post announcement
  const announcement = [
    `🖼 *$${ticker} NFT COLLECTION EVENT STARTED!*`,
    ``,
    `🎨 Create your best NFT art for $${ticker}`,
    `🔥 Get ${heartThreshold}+ hearts to qualify`,
    `🏆 Top ${collectionSize} pieces make the collection`,
    `⏱ Event ends in ${duration} days`,
    ``,
    `Use /nft create to make your piece`,
    `Use /nft gallery to browse & heart others`,
  ].join('\n');

  const announcementMsg = await bot.sendMessage(chatId, announcement, { parse_mode: 'Markdown' });

  // Pin announcement
  try {
    await bot.pinChatMessage(chatId, announcementMsg.message_id, { disable_notification: true });
  } catch (_) {}

  // Post dashboard
  const { renderDashboard } = require('../services/nft-event');
  const dashboardText = renderDashboard(event, [], listing);
  const dashboardMsg = await bot.sendMessage(chatId, dashboardText, { parse_mode: 'Markdown' });

  // Save message IDs
  await supabase.from('nft_events').update({
    pinned_message_id: announcementMsg.message_id,
    dashboard_message_id: dashboardMsg.message_id,
  }).eq('id', event.id);

  // Schedule auto-end
  scheduleEventEnd(bot, { ...event, dashboard_message_id: dashboardMsg.message_id });
}

// ─── /nft event end ─────────────────────────────────────────────────────────────

async function handleEventEnd(bot, msg, groupId) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;

  if (!await isGroupAdmin(bot, chatId, userId)) {
    return bot.sendMessage(chatId, '⚠️ Only admins can end events.');
  }

  const event = await getActiveEvent(groupId);
  if (!event) {
    return bot.sendMessage(chatId, '⚠️ No active NFT event found.');
  }

  await bot.sendMessage(chatId, '⏰ *Ending NFT event early...* Finalizing results.', { parse_mode: 'Markdown' });
  await finalizeEvent(bot, event);
}

// ─── /nft event status ──────────────────────────────────────────────────────────

async function handleEventStatus(bot, msg, groupId) {
  const chatId = msg.chat.id;
  const event = await getActiveEvent(groupId);

  if (!event) {
    return bot.sendMessage(chatId, '📭 No active NFT event.');
  }

  // Refresh dashboard
  await refreshDashboard(bot, event);
  return bot.sendMessage(chatId, '📊 Dashboard refreshed above ↑');
}

// ─── /nft create — Submit a piece during an event ───────────────────────────────

async function handleCreate(bot, msg, groupId, groupTier, limits) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const username = msg.from.username || msg.from.first_name || 'Anon';

  const event = await getActiveEvent(groupId);
  if (!event) {
    return bot.sendMessage(chatId, '⚠️ No active NFT event. Wait for an admin to start one.');
  }

  // Check daily art limit (shared with /art)
  const combined = await getCombinedArtLimit(chatId, userId);
  const usage = await getDailyUsage('user', userId);
  if (usage.artGens >= combined) {
    return bot.sendMessage(chatId,
      `⚠️ Daily art limit reached (${usage.artGens}/${combined}). Try again tomorrow.\n_NFT creates share your /art daily limit._`,
      { parse_mode: 'Markdown' }
    );
  }

  const listing = await getGroupListing(chatId);
  if (!listing) {
    return bot.sendMessage(chatId, '⚠️ No active listing found.');
  }

  // Pick a random style for variety
  const styles = getAllStyles(groupTier);
  const style = styles[Math.floor(Math.random() * styles.length)];

  // Generate piece
  const result = await generateSinglePiece(bot, chatId, listing, style, {
    call_site: 'nft_collection_piece',
    caller_id: String(userId),
    caller_type: 'internal',
    endpoint: '/nft:event_single_piece',
    params: { event_id: event?.id, listing_id: listing.id, style_id: style.id },
  });
  if (!result) {
    return bot.sendMessage(chatId, '⚠️ Generation failed. Try again.');
  }

  // Increment daily usage
  await incrementUsage('user', userId, 'art_gens');
  if (chatId < 0) await incrementUsage('group', chatId, 'art_gens');

  // Save to DB
  const { data: piece } = await supabase.from('nft_pieces').insert({
    event_id: event.id,
    group_id: groupId,
    listing_id: listing.id,
    creator_user_id: String(userId),
    creator_username: username,
    image_base64: result.imageBase64,
    traits: result.traits,
    prompt_used: result.promptUsed,
  }).select('id').single();

  // Update event submission count
  await supabase.from('nft_events').update({
    total_submissions: event.total_submissions + 1,
  }).eq('id', event.id);

  if (!piece) {
    return bot.sendMessage(chatId, '⚠️ Failed to save piece.');
  }

  // Post piece with heart button
  const traitLines = Object.entries(result.traits || {})
    .filter(([, v]) => v && v !== 'None')
    .map(([k, v]) => `${k.charAt(0).toUpperCase() + k.slice(1)}: ${v}`);

  const caption = [
    `🖼 *NFT Piece* by @${username}`,
    `🎨 Style: ${style.label}`,
    ...traitLines,
    ``,
    `Tap 🔥 to heart! ${event.heart_threshold} hearts to qualify.`,
  ].join('\n');

  const imgBuf = Buffer.from(result.imageBase64, 'base64');
  const sent = await bot.sendPhoto(chatId, imgBuf, {
    caption,
    parse_mode: 'Markdown',
    reply_markup: {
      inline_keyboard: [[
        { text: `🔥 Heart (0)`, callback_data: `nft_heart:${piece.id}` },
      ]],
    },
  }, { filename: 'nft.png', contentType: 'image/png' });

  // Save message_id for later reference
  await supabase.from('nft_pieces').update({ message_id: sent.message_id }).eq('id', piece.id);

  // Refresh dashboard periodically (every 5 submissions)
  if ((event.total_submissions + 1) % 5 === 0) {
    refreshDashboard(bot, event).catch(() => {});
  }
}

// ─── /nft gallery — Browse & heart event pieces ─────────────────────────────────

async function handleGallery(bot, msg, groupId) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;

  const event = await getActiveEvent(groupId);
  if (!event) {
    // Check completed events
    const { data: completed } = await supabase
      .from('nft_events')
      .select('id')
      .eq('group_id', groupId)
      .eq('status', 'completed')
      .order('created_at', { ascending: false })
      .limit(1)
      .single();

    if (!completed) {
      return bot.sendMessage(chatId, '📭 No NFT event found.');
    }

    // Show completed event gallery (read-only)
    const { data: pieces } = await supabase
      .from('nft_pieces')
      .select('id, creator_username, hearts, qualified, rarity, auto_locked, traits')
      .eq('event_id', completed.id)
      .eq('is_winner', true)
      .order('hearts', { ascending: false });

    if (!pieces || pieces.length === 0) {
      return bot.sendMessage(chatId, '📭 No winning pieces found.');
    }

    setGallerySession(chatId, userId, {
      eventId: completed.id,
      pieces,
      index: 0,
      heartThreshold: 0,
    });

    return showGalleryPiece(bot, chatId, getGallerySession(chatId, userId), null);
  }

  // Active event — show all pieces
  const { data: pieces } = await supabase
    .from('nft_pieces')
    .select('id, creator_username, hearts, qualified, rarity, auto_locked, traits')
    .eq('event_id', event.id)
    .order('hearts', { ascending: false });

  if (!pieces || pieces.length === 0) {
    return bot.sendMessage(chatId, '📭 No pieces submitted yet. Use /nft create to be the first!');
  }

  setGallerySession(chatId, userId, {
    eventId: event.id,
    pieces,
    index: 0,
    heartThreshold: event.heart_threshold,
  });

  return showGalleryPiece(bot, chatId, getGallerySession(chatId, userId), null);
}

async function handleGalleryCallback(bot, query, action) {
  const chatId = query.message.chat.id;
  const userId = query.from.id;
  const session = getGallerySession(chatId, userId);

  if (!session) {
    return bot.answerCallbackQuery(query.id, { text: 'Session expired. Run /nft gallery again.', show_alert: true });
  }

  if (action === 'prev') {
    session.index = Math.max(0, session.index - 1);
    await bot.answerCallbackQuery(query.id);
    return showGalleryPiece(bot, chatId, session, query.message.message_id);
  }
  if (action === 'next') {
    session.index = Math.min(session.pieces.length - 1, session.index + 1);
    await bot.answerCallbackQuery(query.id);
    return showGalleryPiece(bot, chatId, session, query.message.message_id);
  }
  if (action === 'noop') {
    return bot.answerCallbackQuery(query.id);
  }
}

// ─── Heart Callback ─────────────────────────────────────────────────────────────

async function handleHeartCallback(bot, query, pieceId) {
  const chatId = query.message.chat.id;
  const userId = String(query.from.id);
  const username = query.from.username || query.from.first_name || 'Anon';

  // Get the piece's event to find heart threshold
  const { data: piece } = await supabase
    .from('nft_pieces')
    .select('event_id, creator_user_id')
    .eq('id', pieceId)
    .single();

  if (!piece) {
    return bot.answerCallbackQuery(query.id, { text: 'Piece not found.', show_alert: true });
  }

  // Prevent self-hearting
  if (piece.creator_user_id === userId) {
    return bot.answerCallbackQuery(query.id, { text: "You can't heart your own piece!", show_alert: true });
  }

  let threshold = 3;
  if (piece.event_id) {
    const { data: event } = await supabase
      .from('nft_events')
      .select('heart_threshold')
      .eq('id', piece.event_id)
      .single();
    if (event) threshold = event.heart_threshold;
  }

  const result = await heartPiece(pieceId, userId, username, threshold);

  if (result.alreadyHearted) {
    return bot.answerCallbackQuery(query.id, { text: '🔥 Already hearted!', show_alert: false });
  }

  // Update the button text with new count
  const newText = `🔥 Heart (${result.hearts})`;
  try {
    await bot.editMessageReplyMarkup({
      inline_keyboard: [[
        { text: newText, callback_data: `nft_heart:${pieceId}` },
      ]],
    }, { chat_id: chatId, message_id: query.message.message_id });
  } catch (_) {}

  if (result.qualified) {
    await bot.answerCallbackQuery(query.id, { text: `🔥 Hearted! This piece just QUALIFIED! (${result.hearts}/${threshold})`, show_alert: true });

    // Announce qualification
    const { data: qualPiece } = await supabase
      .from('nft_pieces')
      .select('creator_username')
      .eq('id', pieceId)
      .single();

    await bot.sendMessage(chatId,
      `✅ *QUALIFIED!* @${qualPiece?.creator_username || 'anon'}'s piece reached ${result.hearts} hearts!`,
      { parse_mode: 'Markdown' }
    );

    // Refresh dashboard
    if (piece.event_id) {
      const { data: event } = await supabase.from('nft_events').select('*').eq('id', piece.event_id).single();
      if (event) refreshDashboard(bot, event).catch(() => {});
    }
  } else {
    await bot.answerCallbackQuery(query.id, { text: `🔥 Hearted! (${result.hearts}/${threshold})`, show_alert: false });
  }
}

// ─── /nft results — Download winning collection ─────────────────────────────────

async function handleResults(bot, msg, groupId, groupTier, limits) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;

  if (!await isGroupAdmin(bot, chatId, userId)) {
    return bot.sendMessage(chatId, '⚠️ Only admins can download results.');
  }

  const { data: event } = await supabase
    .from('nft_events')
    .select('*')
    .eq('group_id', groupId)
    .eq('status', 'completed')
    .order('created_at', { ascending: false })
    .limit(1)
    .single();

  if (!event) {
    return bot.sendMessage(chatId, '📭 No completed NFT events found.');
  }

  const { data: winners } = await supabase
    .from('nft_pieces')
    .select('id, piece_index, traits, rarity, hearts, creator_username, image_base64')
    .eq('event_id', event.id)
    .eq('is_winner', true)
    .order('hearts', { ascending: false });

  if (!winners || winners.length === 0) {
    return bot.sendMessage(chatId, '📭 No winning pieces found.');
  }

  // Send images in batches of 10
  await bot.sendMessage(chatId, `📦 Sending ${winners.length} winning pieces...`);

  for (let i = 0; i < winners.length; i += 10) {
    const batch = winners.slice(i, i + 10);
    const mediaGroup = batch.map((w, j) => {
      const rarityTag = w.rarity ? `${RARITY_EMOJI[w.rarity]} ${RARITY_LABEL[w.rarity]}` : '';
      return {
        type: 'photo',
        media: `data:image/png;base64,${w.image_base64}`,
        caption: j === 0 ? `Pieces ${i + 1}-${Math.min(i + 10, winners.length)}` : undefined,
      };
    });

    // Send individually since base64 media groups can be tricky
    for (const w of batch) {
      const buf = Buffer.from(w.image_base64, 'base64');
      const rarityTag = w.rarity ? ` ${RARITY_EMOJI[w.rarity]} ${RARITY_LABEL[w.rarity]}` : '';
      await bot.sendPhoto(chatId, buf, {
        caption: `🖼 #${winners.indexOf(w) + 1} by @${w.creator_username || 'anon'} — 🔥 ${w.hearts}${rarityTag}`,
      }, { filename: 'nft.png', contentType: 'image/png' });
    }
  }

  // Export metadata if premium
  if (limits.metadata_export) {
    const listing = await getGroupListing(chatId);
    const collectionName = `$${listing?.token_ticker || 'TOKEN'} Collection`;
    const { buildMetadata } = require('../lib/nft-traits');
    const metadata = winners.map((w, i) => buildMetadata(w, collectionName, i));
    const jsonBuf = Buffer.from(JSON.stringify(metadata, null, 2), 'utf-8');
    await bot.sendDocument(chatId, jsonBuf, {
      caption: `📋 Metadata — ${metadata.length} pieces`,
    }, { filename: `${collectionName.replace(/\s+/g, '_')}_metadata.json`, contentType: 'application/json' });
  }
}

// ════════════════════════════════════════════════════════════════════════════════
// NFT V3 — ATOM ENGINE WIZARD
// ════════════════════════════════════════════════════════════════════════════════

const {
  getAllThemes, getTheme, CATEGORIES: V3_CATEGORIES, DEFAULT_RARITY_DIST,
  sampleAtomsForPiece, buildPromptForPiece, determinePieceRarity,
} = require('../services/nft-trait-engine');
const { scanLogoCapabilities, ALL_TRAIT_SLOTS } = require('../services/nft-logo-scanner');
const { startGenerationJob, createSlotsForJob, cancelJob } = require('../services/nft-generation-worker');
const { sanitizeBaseline, CATEGORY_LABELS } = require('../services/nft-baseline-sanitizer');

// V3 wizard state keyed by `${chatId}:${userId}`
const pendingV3 = new Map();
// Pending photo uploads for "Upload Base Image" wizard step
const pendingV3Uploads = new Map();
// Review session state per admin
const reviewSessions = new Map();
// /nft demo — pending photo replies, keyed by `${chatId}:${userId}`
// Value: { promptMessageId, expiresAt }
const pendingDemoUploads = new Map();
// /nft demo — users currently mid-generation. One demo per user at a time.
const inFlightDemos = new Set();

// ─── V3 Entry Point ─────────────────────────────────────────────────────────────

async function handleV3(bot, msg, args, groupId, groupTier, limits) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;

  if (!await isGroupAdmin(bot, chatId, userId)) {
    return bot.sendMessage(chatId, '⚠️ Only admins can generate NFT collections.');
  }

  // Listing is optional in v3 — admin uploads their own base image.
  // If a listing exists, the "Use Token Logo" base option becomes available.
  const listing = await getGroupListing(chatId);

  pendingV3.set(wizKey(chatId, userId), {
    step: 'theme',
    listing,                          // may be null
    chatTitle: msg.chat.title || null,
    adminUserId: userId,
    groupId,
    groupTier,
    limits,
    themeSlug: null,
    baseImageBase64: null,
    baseImageSource: null,
    capabilities: null,
    collectionSize: null,
    rarityDist: DEFAULT_RARITY_DIST,
    categoriesEnabled: null,
    backgroundStyle: 'scene',
    chaosEnabled: false,
    stripSelection: [],   // Mode 2 baseline-sanitizer picks
  });

  return showV3ThemePicker(bot, chatId);
}

// ─── Step 1: Theme Picker ───────────────────────────────────────────────────────

async function showV3ThemePicker(bot, chatId) {
  const themes = getAllThemes();
  const buttons = [];
  for (let i = 0; i < themes.length; i += 2) {
    const row = [{ text: themes[i].label, callback_data: `nft_wiz:theme:${themes[i].slug}` }];
    if (themes[i + 1]) row.push({ text: themes[i + 1].label, callback_data: `nft_wiz:theme:${themes[i + 1].slug}` });
    buttons.push(row);
  }
  buttons.push([{ text: '❌ Cancel', callback_data: 'nft_wiz:cancel' }]);

  return bot.sendMessage(chatId,
    `🎨 *NFT V3 Collection Generator*\n\nStep 1/9 — Pick a style theme:`,
    { parse_mode: 'Markdown', reply_markup: { inline_keyboard: buttons } }
  );
}

// ─── Step 3: Baseline Scan Report (post-upload) ─────────────────────────────────

async function showV3ScanReport(bot, chatId, userId, capabilities) {
  const occupied = capabilities?.occupied_categories || [];
  const accessories = capabilities?.existing_accessories || [];
  const hasHands = capabilities?.has_visible_hands;
  const isFullBody = capabilities?.is_full_character;

  const lines = [
    `🔍 *Step 3/9 — Baseline Scan*`,
    ``,
    `Framing: ${isFullBody ? 'full body' : 'shoulders-up portrait'}`,
    `Hands visible: ${hasHands ? 'yes' : "no — atoms requiring hands won't apply"}`,
    ``,
  ];

  if (accessories.length > 0) {
    lines.push(`*Already on the mascot:*`);
    for (const acc of accessories) lines.push(`  • ${acc}`);
    lines.push(``);
    lines.push(`⚠️ ${occupied.length} categor${occupied.length === 1 ? 'y is' : 'ies are'} locked. Every piece in your collection will keep these accessories on the mascot.`);
    lines.push(``);
    lines.push(`*Options:*`);
    lines.push(`✨ Strip the listed items and get a clean baseline (more variety)`);
    lines.push(`▶️ Continue with what you uploaded (locks them in)`);
  } else {
    lines.push(`✅ Clean baseline — no existing accessories detected.`);
    lines.push(``);
    lines.push(`Ready to continue.`);
  }

  const buttons = [];
  if (accessories.length > 0) {
    buttons.push([{ text: '✨ Strip & Clean', callback_data: 'nft_wiz:scan:strip' }]);
  }
  buttons.push([{ text: '▶️ Continue As-Is', callback_data: 'nft_wiz:scan:continue' }]);
  buttons.push([{ text: '❌ Cancel', callback_data: 'nft_wiz:cancel' }]);

  return bot.sendMessage(chatId, lines.join('\n'), {
    parse_mode: 'Markdown',
    reply_markup: { inline_keyboard: buttons },
  });
}

// ─── Mode 2: Strip Picker (post scan-report) ────────────────────────────────────

async function showV3StripPicker(bot, chatId, userId, messageId) {
  const wiz = pendingV3.get(wizKey(chatId, userId));
  if (!wiz) return;

  const occupied = wiz.capabilities?.occupied_categories || [];
  const accessories = wiz.capabilities?.existing_accessories || [];

  if (!wiz.stripSelection || wiz.stripSelection.length === 0) {
    wiz.stripSelection = [...occupied];
  }

  const lines = [
    `✨ *Strip & Clean*`,
    ``,
    `Select which items to remove. ✅ = will be stripped.`,
    ``,
    `Detected on baseline: ${accessories.join(', ') || 'no accessories'}`,
    ``,
  ];

  const buttons = [];
  for (const cat of occupied) {
    const checked = wiz.stripSelection.includes(cat);
    const check = checked ? '✅' : '⬜';
    buttons.push([{
      text: `${check} ${cat.replace(/_/g, ' ')}`,
      callback_data: `nft_wiz:strip:${cat}`,
    }]);
  }

  buttons.push([{ text: '🚀 Run Strip', callback_data: 'nft_wiz:strip:run' }]);
  buttons.push([
    { text: '⬅️ Back to Scan', callback_data: 'nft_wiz:back:scan' },
    { text: '❌ Cancel', callback_data: 'nft_wiz:cancel' },
  ]);

  if (messageId) {
    try {
      return await bot.editMessageText(lines.join('\n'), {
        chat_id: chatId, message_id: messageId, parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: buttons },
      });
    } catch (_) { /* fall through to send new */ }
  }
  return bot.sendMessage(chatId, lines.join('\n'), {
    parse_mode: 'Markdown',
    reply_markup: { inline_keyboard: buttons },
  });
}

async function runV3Sanitize(bot, chatId, userId, messageId) {
  const wiz = pendingV3.get(wizKey(chatId, userId));
  if (!wiz) return;

  const toStrip = wiz.stripSelection || [];
  if (toStrip.length === 0) {
    return bot.sendMessage(chatId, '⚠️ Nothing selected. Pick at least one item to strip.');
  }

  try {
    await bot.editMessageText(
      `🧪 *Stripping baseline...*\n\nThis takes 20-40 seconds. Asking the engine to redraw your mascot without:\n${toStrip.map(c => `• ${c.replace(/_/g, ' ')}`).join('\n')}`,
      { chat_id: chatId, message_id: messageId, parse_mode: 'Markdown' }
    );
  } catch (_) {}

  try {
    const cleaned = await sanitizeBaseline(wiz.baseImageBase64, toStrip, {
      call_site: 'nft_baseline_sanitize',
      caller_id: String(userId),
      caller_type: 'internal',
      endpoint: '/nft:sanitize',
      params: { categories: toStrip },
    });

    wiz.baseImageBase64 = cleaned;

    // Re-scan the cleaned baseline so capabilities reflect the new state
    const newCaps = await scanLogoCapabilities(cleaned);
    wiz.capabilities = newCaps;
    wiz.categoriesEnabled = [...(newCaps.available_trait_slots || ALL_TRAIT_SLOTS)];
    wiz.stripSelection = [];

    const buttons = [
      [
        { text: '✅ Looks Good — Continue', callback_data: 'nft_wiz:strip:accept' },
        { text: '🔄 Redo Strip', callback_data: 'nft_wiz:strip:redo' },
      ],
      [{ text: '❌ Cancel', callback_data: 'nft_wiz:cancel' }],
    ];

    try { await bot.deleteMessage(chatId, messageId); } catch (_) {}

    const buf = Buffer.from(cleaned, 'base64');
    await bot.sendPhoto(chatId, buf, {
      caption: `🧼 *Cleaned baseline*\n\nThe stripped version is above. Looks good?\n\nTap *Continue* to use this baseline for your collection.\nTap *Redo Strip* to try again.`,
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: buttons },
    }, { filename: 'cleaned.png', contentType: 'image/png' });
  } catch (err) {
    console.error('[NFT-V3 SANITIZE] Failed:', err.message);
    try {
      await bot.editMessageText(
        `⚠️ Strip failed: ${err.message}\n\nYou can retry or continue with the original image.`,
        {
          chat_id: chatId, message_id: messageId,
          reply_markup: {
            inline_keyboard: [[
              { text: '🔄 Retry Strip', callback_data: 'nft_wiz:strip:redo' },
              { text: '▶️ Use Original', callback_data: 'nft_wiz:scan:continue' },
            ]],
          },
        }
      );
    } catch (_) {
      await bot.sendMessage(chatId, `⚠️ Strip failed: ${err.message}`).catch(() => {});
    }
  }
}

// ─── Step 2: Base Image Source ──────────────────────────────────────────────────

async function showV3BaseImagePicker(bot, chatId, userId, messageId) {
  const wiz = pendingV3.get(wizKey(chatId, userId));
  const hasLogo = !!wiz?.listing?.logo_cached_base64;

  const buttons = [];
  if (hasLogo) buttons.push([{ text: '🖼 Use Token Logo', callback_data: 'nft_wiz:base:logo' }]);
  buttons.push([{ text: '📤 Upload Base Image', callback_data: 'nft_wiz:base:upload' }]);
  buttons.push([
    { text: '⬅️ Back', callback_data: 'nft_wiz:back:theme' },
    { text: '❌ Cancel', callback_data: 'nft_wiz:cancel' },
  ]);

  const text = `🖼 *Step 2/9 — Base Image*\n\nTheme: *${getTheme(wiz.themeSlug).label}*\n\nWhere does your character image come from?`;
  return bot.editMessageText(text, {
    chat_id: chatId, message_id: messageId, parse_mode: 'Markdown',
    reply_markup: { inline_keyboard: buttons },
  });
}

// ─── Step 3: Collection Size ────────────────────────────────────────────────────

async function showV3SizePicker(bot, chatId, userId, messageId) {
  const wiz = pendingV3.get(wizKey(chatId, userId));
  const maxPieces = wiz.limits.collection_max;
  const sizeOptions = [10, 25, 50, 100].filter(n => n <= maxPieces);

  const buttons = sizeOptions.map(n => [{ text: `${n} pieces`, callback_data: `nft_wiz:size:${n}` }]);
  buttons.push([
    { text: '⬅️ Back', callback_data: 'nft_wiz:back:base' },
    { text: '❌ Cancel', callback_data: 'nft_wiz:cancel' },
  ]);

  const slotsText = (wiz.capabilities?.available_trait_slots || []).join(', ') || '(scanning…)';
  const text = `📐 *Step 4/9 — Collection Size*\n\nTheme: *${getTheme(wiz.themeSlug).label}*\nSlots detected: ${slotsText}\n\nHow many pieces?`;

  return bot.editMessageText(text, {
    chat_id: chatId, message_id: messageId, parse_mode: 'Markdown',
    reply_markup: { inline_keyboard: buttons },
  });
}

// ─── Step 4: Category Enable/Disable + scanner-lock override ────────────────────

async function showV3CategoryPicker(bot, chatId, userId, messageId) {
  const wiz = pendingV3.get(wizKey(chatId, userId));
  const caps = wiz.capabilities || {};
  const auto = caps.available_trait_slots || ALL_TRAIT_SLOTS;
  const occupiedCats = caps.occupied_categories || [];

  // All non-background categories are togglable (scanner-blocked ones default OFF)
  const togglable = V3_CATEGORIES.filter(c => c !== 'background_scene' && c !== 'background_minimal');

  // First time through: enable all auto-available categories, leave scanner-locked off
  if (!wiz.categoriesEnabled) {
    wiz.categoriesEnabled = togglable.filter(c => auto.includes(c) && !occupiedCats.includes(c));
  }

  const buttons = [];
  for (const cat of togglable) {
    const enabled = wiz.categoriesEnabled.includes(cat);
    const isLocked = occupiedCats.includes(cat);

    if (isLocked) {
      // Hard-locked from baseline scan — display only, not toggleable.
      // To free a locked slot, user must Strip & Clean from the scan report.
      buttons.push([{
        text: `🔒 ${cat.replace(/_/g, ' ')} (locked from baseline)`,
        callback_data: 'nft_wiz:cat:locked',
      }]);
    } else {
      const check = enabled ? '✅' : '⬜';
      buttons.push([{
        text: `${check} ${cat.replace(/_/g, ' ')}`,
        callback_data: `nft_wiz:cat:${cat}`,
      }]);
    }
  }
  buttons.push([{ text: '✅ Confirm Categories', callback_data: 'nft_wiz:catdone' }]);
  buttons.push([
    { text: '⬅️ Back', callback_data: 'nft_wiz:back:size' },
    { text: '❌ Cancel', callback_data: 'nft_wiz:cancel' },
  ]);

  const enabledCount = wiz.categoriesEnabled.length;

  // Scanner summary header
  const detected = (caps.existing_accessories || []).slice(0, 4).join(', ') || 'no obvious accessories';
  const lockedCount = occupiedCats.length;

  const lines = [
    `🏷 Step 5/9 — Trait Categories`,
    ``,
    `Scanner detected: ${detected}`,
    lockedCount > 0
      ? `🔒 ${lockedCount} categor${lockedCount === 1 ? 'y is' : 'ies are'} hard-locked by your baseline. To free a locked slot, restart and pick *Strip & Clean* on the scan report.`
      : `No categories auto-blocked.`,
    ``,
    `${enabledCount}/${togglable.length - lockedCount} togglable enabled. Backgrounds picked separately next step.`,
  ];

  return bot.editMessageText(lines.join('\n'), {
    chat_id: chatId, message_id: messageId,
    reply_markup: { inline_keyboard: buttons },
  });
}

// ─── Step 5: Background Style ───────────────────────────────────────────────────

async function showV3BackgroundPicker(bot, chatId, userId, messageId) {
  const wiz = pendingV3.get(wizKey(chatId, userId));
  if (!wiz.backgroundStyle) wiz.backgroundStyle = 'scene';

  const opts = [
    { id: 'scene',   label: '🌆 Detailed Scenes', desc: 'cyberpunk cities, cosmic vistas, etc.' },
    { id: 'minimal', label: '⬜ Solid / Gradient', desc: 'clean backdrops, no scenery' },
    { id: 'none',    label: '🚫 None', desc: 'keep base image background as-is' },
  ];

  const buttons = opts.map(o => [{
    text: `${wiz.backgroundStyle === o.id ? '✅ ' : ''}${o.label}`,
    callback_data: `nft_wiz:bg:${o.id}`,
  }]);
  buttons.push([{ text: '✅ Continue', callback_data: 'nft_wiz:bgdone' }]);
  buttons.push([
    { text: '⬅️ Back', callback_data: 'nft_wiz:back:cat' },
    { text: '❌ Cancel', callback_data: 'nft_wiz:cancel' },
  ]);

  const currentDesc = opts.find(o => o.id === wiz.backgroundStyle)?.desc || '';
  const lines = [
    `🖼 Step 6/9 — Background Style`,
    ``,
    `Each piece varies its background according to your choice:`,
    `• Detailed Scenes — atmospheric, environmental backgrounds`,
    `• Solid / Gradient — clean colors with no scene detail`,
    `• None — leave whatever was in your base image untouched`,
    ``,
    `Current: ${wiz.backgroundStyle} — ${currentDesc}`,
  ];

  return bot.editMessageText(lines.join('\n'), {
    chat_id: chatId, message_id: messageId,
    reply_markup: { inline_keyboard: buttons },
  });
}

// ─── Step 6: Rarity Distribution ────────────────────────────────────────────────

const RARITY_PRESET_OPTS = [
  { id: 'standard', label: '📊 Standard', dist: { common: 0.60, uncommon: 0.25, rare: 0.10, legendary: 0.05 }, desc: '60% common, 25% uncommon, 10% rare, 5% legendary' },
  { id: 'steep',    label: '📈 Steep',    dist: { common: 0.50, uncommon: 0.25, rare: 0.15, legendary: 0.10 }, desc: '50/25/15/10 — more rare and legendary' },
  { id: 'flat',     label: '📉 Flat',     dist: { common: 0.40, uncommon: 0.30, rare: 0.20, legendary: 0.10 }, desc: '40/30/20/10 — flatter, more variety' },
];

async function showV3RarityPicker(bot, chatId, userId, messageId) {
  const wiz = pendingV3.get(wizKey(chatId, userId));
  if (!wiz.rarityPreset) wiz.rarityPreset = 'standard';

  const buttons = RARITY_PRESET_OPTS.map(o => [{
    text: `${wiz.rarityPreset === o.id ? '✅ ' : ''}${o.label}`,
    callback_data: `nft_wiz:rar:${o.id}`,
  }]);
  buttons.push([{ text: '✅ Continue', callback_data: 'nft_wiz:rardone' }]);
  buttons.push([
    { text: '⬅️ Back', callback_data: 'nft_wiz:back:bg' },
    { text: '❌ Cancel', callback_data: 'nft_wiz:cancel' },
  ]);

  const current = RARITY_PRESET_OPTS.find(o => o.id === wiz.rarityPreset);
  const lines = [
    `📊 Step 7/9 — Rarity Distribution`,
    ``,
    `Controls the % of common/uncommon/rare/legendary pieces.`,
    ``,
    ...RARITY_PRESET_OPTS.map(o => `• ${o.label.replace(/^[^\s]+\s/, '')} — ${o.desc}`),
    ``,
    `Current: ${current?.desc || 'standard'}`,
  ];

  return bot.editMessageText(lines.join('\n'), {
    chat_id: chatId, message_id: messageId,
    reply_markup: { inline_keyboard: buttons },
  });
}

// ─── Step 7: Chaos Toggle ───────────────────────────────────────────────────────

async function showV3ChaosToggle(bot, chatId, userId, messageId) {
  const wiz = pendingV3.get(wizKey(chatId, userId));
  const buttons = [
    [{ text: wiz.chaosEnabled ? '🔴 Chaos: ON' : '⚪ Chaos: OFF', callback_data: 'nft_wiz:chaos:toggle' }],
    [{ text: '✅ Continue', callback_data: 'nft_wiz:chaosdone' }],
    [
      { text: '⬅️ Back', callback_data: 'nft_wiz:back:rar' },
      { text: '❌ Cancel', callback_data: 'nft_wiz:cancel' },
    ],
  ];

  const text = `🌀 Step 8/9 — Chaos Mode\n\nChaos atoms add wild traits — character mutations, glitch effects, surreal elements.\n\nChaos: ${wiz.chaosEnabled ? 'ON' : 'OFF'}`;
  return bot.editMessageText(text, {
    chat_id: chatId, message_id: messageId,
    reply_markup: { inline_keyboard: buttons },
  });
}

// ─── Step 8: Confirmation ───────────────────────────────────────────────────────

async function showV3Confirm(bot, chatId, userId, messageId) {
  const wiz = pendingV3.get(wizKey(chatId, userId));
  const theme = getTheme(wiz.themeSlug);
  const enabledCats = (wiz.categoriesEnabled || []);
  const occupiedCats = wiz.capabilities?.occupied_categories || [];
  const overrides = enabledCats.filter(c => occupiedCats.includes(c));
  const rarityPreset = wiz.rarityPreset || 'standard';
  const rarityDesc = RARITY_PRESET_OPTS.find(o => o.id === rarityPreset)?.desc || rarityPreset;

  // Add background to the count of variation categories
  const bgCount = wiz.backgroundStyle && wiz.backgroundStyle !== 'none' ? 1 : 0;
  const totalVariationCats = enabledCats.length + bgCount;

  const lines = [
    `📋 Step 9/9 — Confirm Collection`,
    ``,
    `🎨 Theme: ${theme.label}`,
    `🖼 Base: ${wiz.baseImageSource === 'logo' ? 'Token Logo' : 'Uploaded Image'}`,
    `📐 Size: ${wiz.collectionSize} pieces`,
    `🏷 Categories: ${enabledCats.length} enabled${overrides.length > 0 ? ` (${overrides.length} scanner-override)` : ''}`,
    `🖼 Background: ${wiz.backgroundStyle || 'scene'}`,
    `📊 Rarity: ${rarityDesc}`,
    `🌀 Chaos: ${wiz.chaosEnabled ? 'ON' : 'OFF'}`,
    `🚀 Mode: Fire-and-forget`,
    ``,
    `🔬 Engine will sample from ${totalVariationCats} variation source${totalVariationCats === 1 ? '' : 's'} per piece.`,
    totalVariationCats < 4
      ? `⚠️ Low variation source count — pieces may look similar. Consider toggling more categories ON or picking a less-occupied base image.`
      : ``,
    ``,
    `Ready to generate?`,
  ].filter(Boolean).join('\n');

  const buttons = [
    [{ text: '✅ Start Generation', callback_data: 'nft_wiz:confirm' }],
    [
      { text: '⬅️ Back', callback_data: 'nft_wiz:back:chaos' },
      { text: '❌ Cancel', callback_data: 'nft_wiz:cancel' },
    ],
  ];

  return bot.editMessageText(lines, {
    chat_id: chatId, message_id: messageId,
    reply_markup: { inline_keyboard: buttons },
  });
}

// ─── V3 Wizard Callback Router ──────────────────────────────────────────────────

async function handleV3WizCallback(bot, query, action, value) {
  const chatId = query.message.chat.id;
  const userId = query.from.id;
  const key = wizKey(chatId, userId);
  const wiz = pendingV3.get(key);
  const msgId = query.message.message_id;

  if (action === 'cancel') {
    pendingV3.delete(key);
    pendingV3Uploads.delete(key);
    await bot.answerCallbackQuery(query.id);
    return bot.editMessageText('❌ Collection wizard cancelled.', { chat_id: chatId, message_id: msgId });
  }

  if (!wiz) {
    return bot.answerCallbackQuery(query.id, { text: 'Wizard expired. Run /nft v3 again.', show_alert: true });
  }

  await bot.answerCallbackQuery(query.id);

  if (action === 'back') {
    if (value === 'theme') {
      try { await bot.deleteMessage(chatId, msgId); } catch (_) {}
      return showV3ThemePicker(bot, chatId);
    }
    if (value === 'base') return showV3BaseImagePicker(bot, chatId, userId, msgId);
    if (value === 'scan') {
      try { await bot.deleteMessage(chatId, msgId); } catch (_) {}
      return showV3ScanReport(bot, chatId, userId, wiz.capabilities);
    }
    if (value === 'size') return showV3SizePicker(bot, chatId, userId, msgId);
    if (value === 'cat')  return showV3CategoryPicker(bot, chatId, userId, msgId);
    if (value === 'bg')   return showV3BackgroundPicker(bot, chatId, userId, msgId);
    if (value === 'rar')  return showV3RarityPicker(bot, chatId, userId, msgId);
    if (value === 'chaos') return showV3ChaosToggle(bot, chatId, userId, msgId);
  }

  if (action === 'scan') {
    if (value === 'continue') {
      wiz.step = 'size';
      try { await bot.deleteMessage(chatId, msgId); } catch (_) {}
      const newMsg = await bot.sendMessage(chatId, 'Loading next step…');
      return showV3SizePicker(bot, chatId, userId, newMsg.message_id);
    }
    if (value === 'strip') {
      wiz.step = 'strip_picker';
      try { await bot.deleteMessage(chatId, msgId); } catch (_) {}
      const newMsg = await bot.sendMessage(chatId, 'Loading…');
      return showV3StripPicker(bot, chatId, userId, newMsg.message_id);
    }
  }

  if (action === 'strip') {
    if (value === 'run') {
      return runV3Sanitize(bot, chatId, userId, msgId);
    }
    if (value === 'accept') {
      wiz.step = 'size';
      try { await bot.deleteMessage(chatId, msgId); } catch (_) {}
      const newMsg = await bot.sendMessage(chatId, 'Loading next step…');
      return showV3SizePicker(bot, chatId, userId, newMsg.message_id);
    }
    if (value === 'redo') {
      wiz.step = 'strip_picker';
      try { await bot.deleteMessage(chatId, msgId); } catch (_) {}
      const newMsg = await bot.sendMessage(chatId, 'Loading…');
      return showV3StripPicker(bot, chatId, userId, newMsg.message_id);
    }
    // Toggle a category in stripSelection
    if (CATEGORY_LABELS[value]) {
      if (!wiz.stripSelection) wiz.stripSelection = [];
      if (wiz.stripSelection.includes(value)) {
        wiz.stripSelection = wiz.stripSelection.filter(c => c !== value);
      } else {
        wiz.stripSelection.push(value);
      }
      return showV3StripPicker(bot, chatId, userId, msgId);
    }
  }

  if (action === 'theme') {
    wiz.themeSlug = value;
    wiz.step = 'base';
    return showV3BaseImagePicker(bot, chatId, userId, msgId);
  }

  if (action === 'base') {
    if (value === 'logo') {
      wiz.baseImageBase64 = wiz.listing.logo_cached_base64;
      wiz.baseImageSource = 'logo';
      await bot.editMessageText('🔍 *Scanning character capabilities...*', {
        chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
      });
      wiz.capabilities = await scanLogoCapabilities(wiz.baseImageBase64);
      wiz.categoriesEnabled = [...(wiz.capabilities.available_trait_slots || ALL_TRAIT_SLOTS)];
      wiz.step = 'scan_report';
      try { await bot.deleteMessage(chatId, msgId); } catch (_) {}
      return showV3ScanReport(bot, chatId, userId, wiz.capabilities);
    }
    if (value === 'upload') {
      wiz.step = 'upload_waiting';
      pendingV3Uploads.set(key, wiz);
      return bot.editMessageText(
        '📤 *Send your base character image now.*\n\nUpload as a photo in this chat. I\'ll scan it and continue.',
        { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown' }
      );
    }
  }

  if (action === 'size') {
    const size = parseInt(value);
    if (isNaN(size) || size < 1 || size > wiz.limits.collection_max) return;
    wiz.collectionSize = size;
    wiz.step = 'categories';
    return showV3CategoryPicker(bot, chatId, userId, msgId);
  }

  if (action === 'cat') {
    if (value === 'locked') {
      return bot.answerCallbackQuery(query.id, {
        text: 'This slot is locked by your baseline image. Strip & Clean to free it up.',
        show_alert: true,
      });
    }
    const occupiedCats = wiz.capabilities?.occupied_categories || [];
    if (occupiedCats.includes(value)) {
      return bot.answerCallbackQuery(query.id, {
        text: 'This slot is locked. Re-upload with Strip & Clean to free it up.',
        show_alert: true,
      });
    }
    if (wiz.categoriesEnabled.includes(value)) {
      wiz.categoriesEnabled = wiz.categoriesEnabled.filter(c => c !== value);
    } else {
      wiz.categoriesEnabled.push(value);
    }
    return showV3CategoryPicker(bot, chatId, userId, msgId);
  }
  if (action === 'catdone') {
    wiz.step = 'background';
    return showV3BackgroundPicker(bot, chatId, userId, msgId);
  }

  if (action === 'bg') {
    // 'mixed' was dropped from the wizard but kept as a valid engine value
    if (['scene', 'minimal', 'none', 'mixed'].includes(value)) {
      wiz.backgroundStyle = value;
      return showV3BackgroundPicker(bot, chatId, userId, msgId);
    }
  }
  if (action === 'bgdone') {
    wiz.step = 'rarity';
    return showV3RarityPicker(bot, chatId, userId, msgId);
  }

  if (action === 'rar') {
    if (['standard', 'steep', 'flat'].includes(value)) {
      wiz.rarityPreset = value;
      const opt = RARITY_PRESET_OPTS.find(o => o.id === value);
      if (opt) wiz.rarityDist = opt.dist;
      return showV3RarityPicker(bot, chatId, userId, msgId);
    }
  }
  if (action === 'rardone') {
    wiz.step = 'chaos';
    return showV3ChaosToggle(bot, chatId, userId, msgId);
  }

  if (action === 'chaos' && value === 'toggle') {
    wiz.chaosEnabled = !wiz.chaosEnabled;
    return showV3ChaosToggle(bot, chatId, userId, msgId);
  }
  if (action === 'chaosdone') {
    wiz.step = 'confirm';
    return showV3Confirm(bot, chatId, userId, msgId);
  }

  if (action === 'confirm') {
    pendingV3.delete(key);
    await bot.editMessageText('🚀 Launching collection generation...', {
      chat_id: chatId, message_id: msgId,
    });
    return launchV3Generation(bot, wiz);
  }
}

// ─── V3 Photo Upload Handler (called from message handler) ──────────────────────

async function handleV3PhotoUpload(bot, msg) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const key = wizKey(chatId, userId);
  const wiz = pendingV3Uploads.get(key);
  if (!wiz || wiz.step !== 'upload_waiting') return false;

  const photo = msg.photo?.[msg.photo.length - 1];
  if (!photo) return false;

  pendingV3Uploads.delete(key);

  // Phase 1: download + scan. Failures here are real upload/scan errors.
  try {
    const file = await bot.getFile(photo.file_id);
    const url = `https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`;
    const resp = await fetch(url);
    const buf = Buffer.from(await resp.arrayBuffer());
    wiz.baseImageBase64 = buf.toString('base64');
    wiz.baseImageSource = 'upload';

    await bot.sendMessage(chatId, '🔍 Scanning character capabilities...').catch(() => {});

    wiz.capabilities = await scanLogoCapabilities(wiz.baseImageBase64);
    wiz.categoriesEnabled = [...(wiz.capabilities.available_trait_slots || ALL_TRAIT_SLOTS)];
    wiz.step = 'size';
    pendingV3.set(key, wiz);
  } catch (err) {
    console.error('[NFT-V3] Photo upload failed:', err.message);
    pendingV3.delete(key);
    await bot.sendMessage(chatId, '⚠️ Failed to process image. Run /nft v3 to restart.').catch(() => {});
    return true;
  }

  // Phase 2: surface scan findings + Strip & Clean offer.
  try {
    wiz.step = 'scan_report';
    await showV3ScanReport(bot, chatId, userId, wiz.capabilities);
  } catch (err) {
    console.error('[NFT-V3] Scan report render failed:', err.message);
    await bot.sendMessage(chatId, '⚠️ Could not display scan report. Run /nft v3 to retry.').catch(() => {});
  }
  return true;
}

// ─── V3 Launch Generation ───────────────────────────────────────────────────────

async function launchV3Generation(bot, wiz) {
  const { listing, chatTitle, adminUserId, groupId, themeSlug, baseImageBase64,
    capabilities, collectionSize, rarityDist, categoriesEnabled, chaosEnabled,
    backgroundStyle } = wiz;
  const bgStyle = backgroundStyle || 'scene';

  // Derive collection name + creator from listing if present, else fall back
  const collectionName = listing
    ? `$${listing.token_ticker} Collection`
    : `${chatTitle || 'NFT'} Collection`;
  const createdBy = String(listing?.telegram_user_id || adminUserId || 'admin');
  const listingId = listing?.id || null;

  const { data: collection } = await supabase.from('nft_collections').insert({
    group_id: groupId,
    listing_id: listingId,
    name: collectionName,
    style: themeSlug,
    total_pieces: collectionSize,
    status: 'generating',
    theme_slug: themeSlug,
    base_image_base64: baseImageBase64,
    capability_scan: capabilities,
    chaos_enabled: chaosEnabled,
    background_style: bgStyle,
    created_by: createdBy,
  }).select('id').single();

  if (!collection) {
    return bot.sendMessage(groupId, '⚠️ Failed to create collection record.');
  }

  const { data: job } = await supabase.from('nft_generation_jobs').insert({
    collection_id: collection.id,
    admin_user_id: createdBy,
    collection_name: collectionName,
    collection_size: collectionSize,
    theme_slug: themeSlug,
    base_image_base64: baseImageBase64,
    capability_scan: capabilities,
    rarity_distribution: rarityDist,
    categories_enabled: categoriesEnabled,
    chaos_settings: { enabled: chaosEnabled },
    generation_mode: 'batch',
    preserve_character: true,
    status: 'pending',
    group_id: groupId,
    listing_id: listingId,
  }).select('id').single();

  if (!job) {
    return bot.sendMessage(groupId, '⚠️ Failed to create generation job.');
  }

  await supabase.from('nft_collections').update({ generation_job_id: job.id }).eq('id', collection.id);
  await createSlotsForJob(job.id, collectionSize, rarityDist);

  startGenerationJob(job.id, bot).catch(err => {
    console.error('[NFT-V3] Generation failed:', err.message);
    bot.sendMessage(groupId, '⚠️ Generation failed. Use /nft resume to retry.').catch(() => {});
  });
}

// ─── /nft review ────────────────────────────────────────────────────────────────

async function handleV3Review(bot, msg, groupId) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;

  if (!await isGroupAdmin(bot, chatId, userId)) {
    return bot.sendMessage(chatId, '⚠️ Only admins can review collections.');
  }

  const { data: job } = await supabase
    .from('nft_generation_jobs')
    .select('id, collection_id, collection_size')
    .eq('group_id', groupId)
    .in('status', ['complete', 'paused'])
    .order('created_at', { ascending: false })
    .limit(1)
    .single();

  if (!job) return bot.sendMessage(chatId, '📭 No completed v3 collections to review.');

  const { data: slots } = await supabase
    .from('nft_generation_slots')
    .select('id, slot_index, piece_rarity, status, piece_id')
    .eq('job_id', job.id)
    .in('status', ['generated', 'failed'])
    .order('slot_index', { ascending: true });

  if (!slots || slots.length === 0) return bot.sendMessage(chatId, '📭 No pieces to review.');

  reviewSessions.set(wizKey(chatId, userId), { jobId: job.id, slots, index: 0 });
  return showV3ReviewPiece(bot, chatId, userId, null);
}

async function showV3ReviewPiece(bot, chatId, userId, messageIdToEdit) {
  const session = reviewSessions.get(wizKey(chatId, userId));
  if (!session) return;
  const slot = session.slots[session.index];
  if (!slot) return;

  if (slot.status === 'failed') {
    const text = `⚠️ *Piece ${slot.slot_index + 1}* — FAILED\nRarity: ${slot.piece_rarity}\n\nRegen or skip?`;
    const buttons = [
      [
        { text: '🔄 Regen', callback_data: `nft_review:regen:${slot.id}` },
        { text: '⏭ Skip', callback_data: `nft_review:next:${slot.id}` },
      ],
      [{ text: '🏁 Finish Review', callback_data: 'nft_review:done' }],
    ];
    if (messageIdToEdit) {
      try {
        return bot.editMessageText(text, {
          chat_id: chatId, message_id: messageIdToEdit, parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: buttons },
        });
      } catch (_) {}
    }
    return bot.sendMessage(chatId, text, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: buttons } });
  }

  if (!slot.piece_id) return;

  const { data: piece } = await supabase
    .from('nft_pieces')
    .select('image_base64, traits, rarity')
    .eq('id', slot.piece_id)
    .single();

  if (!piece?.image_base64) return;

  const traitLines = Object.entries(piece.traits || {})
    .filter(([, v]) => v)
    .map(([k, v]) => `${k.replace(/_/g, ' ')}: ${v}`);

  const caption = [
    `🖼 *Piece ${slot.slot_index + 1}/${session.slots.length}*`,
    `Rarity: ${slot.piece_rarity}`,
    ...traitLines,
  ].join('\n');

  // Encode current slot.id in nav callbacks so we can restore the session from
  // DB if the in-memory Map was wiped (e.g. bot restart mid-review).
  const navRow = [];
  if (session.index > 0) navRow.push({ text: '⬅️', callback_data: `nft_review:prev:${slot.id}` });
  navRow.push({ text: `${session.index + 1}/${session.slots.length}`, callback_data: `nft_review:noop:${slot.id}` });
  if (session.index < session.slots.length - 1) navRow.push({ text: '➡️', callback_data: `nft_review:next:${slot.id}` });

  const actionRow = [
    { text: '👍 Keep', callback_data: `nft_review:approve:${slot.id}` },
    { text: '🔄 Regen', callback_data: `nft_review:regen:${slot.id}` },
    { text: '🗑 Discard', callback_data: `nft_review:discard:${slot.id}` },
  ];
  const buttons = [navRow, actionRow, [{ text: '🏁 Finish Review', callback_data: 'nft_review:done' }]];
  const imgBuf = Buffer.from(piece.image_base64, 'base64');

  if (messageIdToEdit) {
    try {
      await bot.editMessageMedia(
        { type: 'photo', media: 'attach://nft.png', caption, parse_mode: 'Markdown' },
        { chat_id: chatId, message_id: messageIdToEdit, reply_markup: { inline_keyboard: buttons } },
        { nft: { source: imgBuf, filename: 'nft.png' } }
      );
      return;
    } catch (_) {}
  }

  await bot.sendPhoto(chatId, imgBuf, {
    caption, parse_mode: 'Markdown',
    reply_markup: { inline_keyboard: buttons },
  }, { filename: 'nft.png', contentType: 'image/png' });
}

// Rebuild a review session from DB. Used when the in-memory Map was wiped
// (e.g. bot restart mid-review). currentSlotId tells us where the user was
// so we restore them to the same piece instead of jumping to slot 0.
async function restoreReviewSession(chatId, userId, currentSlotId) {
  const { data: job } = await supabase
    .from('nft_generation_jobs')
    .select('id, group_id')
    .eq('group_id', String(chatId))
    .in('status', ['complete', 'paused', 'in_progress'])
    .order('created_at', { ascending: false })
    .limit(1)
    .single();
  if (!job) return null;

  const { data: slots } = await supabase
    .from('nft_generation_slots')
    .select('id, slot_index, piece_rarity, status, piece_id')
    .eq('job_id', job.id)
    // Include approved/rejected so user lands on the same slot they were viewing
    // even if they already actioned it before the restart.
    .in('status', ['generated', 'failed', 'approved', 'rejected'])
    .order('slot_index', { ascending: true });

  if (!slots || slots.length === 0) return null;

  const idx = currentSlotId
    ? Math.max(0, slots.findIndex(s => s.id === currentSlotId))
    : 0;

  const session = { jobId: job.id, slots, index: idx };
  reviewSessions.set(wizKey(chatId, userId), session);
  return session;
}

async function handleV3ReviewCallback(bot, query, action, value) {
  const chatId = query.message.chat.id;
  const userId = query.from.id;
  let session = reviewSessions.get(wizKey(chatId, userId));

  // Done has no slot context and just acks — handle without session.
  if (action === 'done') {
    reviewSessions.delete(wizKey(chatId, userId));
    await bot.answerCallbackQuery(query.id);
    return bot.editMessageText('✅ Review complete.', {
      chat_id: chatId, message_id: query.message.message_id,
    }).catch(() => {});
  }

  // Restore from DB if the in-memory session is gone (bot restart, etc).
  // `value` carries the current slot.id for nav callbacks AND the action's
  // target slot.id for approve/regen/discard — either way, it's the slot
  // the user is currently looking at.
  if (!session) {
    session = await restoreReviewSession(chatId, userId, value);
    if (!session) {
      return bot.answerCallbackQuery(query.id, {
        text: 'Review session could not be restored. Run /nft review again.',
        show_alert: true,
      });
    }
  }

  if (action === 'noop') return bot.answerCallbackQuery(query.id);

  await bot.answerCallbackQuery(query.id);

  if (action === 'prev') {
    session.index = Math.max(0, session.index - 1);
    return showV3ReviewPiece(bot, chatId, userId, query.message.message_id);
  }
  if (action === 'next') {
    session.index = Math.min(session.slots.length - 1, session.index + 1);
    return showV3ReviewPiece(bot, chatId, userId, query.message.message_id);
  }
  if (action === 'approve') {
    await supabase.from('nft_generation_slots').update({
      status: 'approved', updated_at: new Date().toISOString(),
    }).eq('id', value);
    session.index = Math.min(session.slots.length - 1, session.index + 1);
    return showV3ReviewPiece(bot, chatId, userId, query.message.message_id);
  }
  if (action === 'discard') {
    const slot = session.slots.find(s => s.id === value);
    if (slot?.piece_id) {
      await supabase.from('nft_pieces').delete().eq('id', slot.piece_id);
    }
    await supabase.from('nft_generation_slots').update({
      status: 'rejected', updated_at: new Date().toISOString(),
    }).eq('id', value);
    session.index = Math.min(session.slots.length - 1, session.index + 1);
    return showV3ReviewPiece(bot, chatId, userId, query.message.message_id);
  }
  if (action === 'regen') {
    await supabase.from('nft_generation_slots').update({
      status: 'pending', atoms_selected: null, prompt_assembled: null,
      updated_at: new Date().toISOString(),
    }).eq('id', value);
    return bot.sendMessage(chatId, '🔄 Queued for regeneration. Use /nft resume to process.');
  }
  // 'done' is handled in the early-return at the top of this function so it
  // works even after a restart wiped the session.
}

// ─── /nft resume ────────────────────────────────────────────────────────────────

async function handleV3Resume(bot, msg, groupId) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;

  if (!await isGroupAdmin(bot, chatId, userId)) {
    return bot.sendMessage(chatId, '⚠️ Only admins can resume jobs.');
  }

  const { data: pausedJob } = await supabase
    .from('nft_generation_jobs')
    .select('id, collection_size, completed_count, collection_name')
    .eq('group_id', groupId)
    .eq('status', 'paused')
    .order('created_at', { ascending: false })
    .limit(1)
    .single();

  if (!pausedJob) return bot.sendMessage(chatId, '📭 No paused jobs found.');

  const text = `⏸ *"${pausedJob.collection_name || 'Collection'}"* paused at ${pausedJob.completed_count}/${pausedJob.collection_size} pieces.\n\nResume?`;
  const buttons = [[
    { text: '▶️ Resume', callback_data: `nft_resume:resume:${pausedJob.id}` },
    { text: '❌ Cancel Job', callback_data: `nft_resume:cancel:${pausedJob.id}` },
  ]];

  return bot.sendMessage(chatId, text, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: buttons } });
}

async function handleV3ResumeCallback(bot, query, action, value) {
  const chatId = query.message.chat.id;
  await bot.answerCallbackQuery(query.id);

  if (action === 'cancel') {
    await cancelJob(value);
    return bot.editMessageText('❌ Job cancelled.', {
      chat_id: chatId, message_id: query.message.message_id,
    });
  }

  if (action === 'finish') {
    await supabase.from('nft_generation_slots').update({
      status: 'rejected', updated_at: new Date().toISOString(),
    }).eq('job_id', value).eq('status', 'pending');
    await supabase.from('nft_generation_jobs').update({
      status: 'complete', completed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }).eq('id', value);
    return bot.editMessageText('🏁 Job finished early.', {
      chat_id: chatId, message_id: query.message.message_id,
    });
  }

  // Default: resume (action === 'resume')
  await bot.editMessageText('▶️ *Resuming generation...*', {
    chat_id: chatId, message_id: query.message.message_id, parse_mode: 'Markdown',
  });
  startGenerationJob(value, bot).catch(err => {
    console.error('[NFT-V3] Resume failed:', err.message);
    bot.sendMessage(chatId, '⚠️ Resume failed. Try /nft resume again.').catch(() => {});
  });
}

// ════════════════════════════════════════════════════════════════════════════════
// /nft demo — single-piece upload demo (any chat, any tier, 1/day for free users)
// ════════════════════════════════════════════════════════════════════════════════

const DEMO_PROMPT_TTL_MS = 60 * 1000;
const DEMO_QUEUE_SOFT_CAP = 15; // matches MAX_QUEUE_SIZE in lib/guard.js
const DEMO_GEMINI_TIMEOUT = 50000;
// Skewed toward rare/legendary so demos feel impressive — pure mystery-box.
const DEMO_RARITY_DIST = { common: 0.10, uncommon: 0.25, rare: 0.40, legendary: 0.25 };

function rollDemoRarity() {
  const roll = Math.random();
  let cum = 0;
  for (const [r, w] of Object.entries(DEMO_RARITY_DIST)) {
    cum += w;
    if (roll < cum) return r;
  }
  return 'legendary';
}

function humanizeCategory(cat) {
  return cat.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

// Whitelist-only test harness: same upload + theme picker as /nft demo, but
// the upload handler fans out 6 generations against the SAME atom set so we
// can see whether pose/style/framing locks hold across regenerations.
async function handleNftTestLock(bot, msg) {
  const chatId = msg.chat.id;
  const userId = msg.from?.id;
  if (!userId) return;
  const key = wizKey(chatId, userId);

  if (!isWhitelisted(userId)) {
    return bot.sendMessage(chatId, '🔒 /nft test-lock is whitelist-only.');
  }

  if (inFlightDemos.has(userId)) {
    return bot.sendMessage(chatId, '⏳ Wait for your current demo to finish.');
  }

  const allThemes = getAllThemes();
  const themeRows = [];
  for (let i = 0; i < allThemes.length; i += 2) {
    const row = allThemes.slice(i, i + 2).map(t => ({
      text: t.label,
      callback_data: `nft_demo:theme:${t.slug}`,
    }));
    themeRows.push(row);
  }
  themeRows.push([{ text: '🎲 Surprise Me', callback_data: 'nft_demo:theme:random' }]);

  const promptMsg = await bot.sendMessage(chatId,
    '🧪 *Test Lock Mode*\n\n' +
    "Pick a theme, then upload an image. I'll generate 6 pieces with the SAME atom set so you can visually verify the lock.",
    { parse_mode: 'Markdown', reply_markup: { inline_keyboard: themeRows } }
  );

  pendingDemoUploads.set(key, {
    stage: 'pick_theme',
    testLock: true,
    pickerMessageId: promptMsg.message_id,
    expiresAt: Date.now() + DEMO_PROMPT_TTL_MS,
  });
}

async function handleNftDemo(bot, msg) {
  const chatId = msg.chat.id;
  const userId = msg.from?.id;
  if (!userId) return;
  const key = wizKey(chatId, userId);

  // Free-tier daily quota — shares the daily_usage.art_gens budget so /nft demo
  // and /art draw from the same image allowance for free users.
  if (!isWhitelisted(userId)) {
    const usage = await getDailyUsage('user', userId);
    if ((usage.artGens || 0) >= 1) {
      return bot.sendMessage(chatId,
        '🎨 Daily demo limit reached (1/1). Resets at midnight UTC. Upgrade or come back tomorrow.'
      );
    }
  }

  if (inFlightDemos.has(userId)) {
    return bot.sendMessage(chatId, '⏳ Wait for your current demo to finish.');
  }

  // Engine queue throttle — peek the /art queue length, don't consume quota
  // if we'd just stack on top of a backlog.
  const q = getArtQueueStatus();
  if (q.queued >= DEMO_QUEUE_SOFT_CAP) {
    return bot.sendMessage(chatId, '🎨 Engine busy, try again in a minute.');
  }

  // Build theme picker — 2 per row + a "Surprise Me" final row
  const allThemes = getAllThemes();
  const themeRows = [];
  for (let i = 0; i < allThemes.length; i += 2) {
    const row = allThemes.slice(i, i + 2).map(t => ({
      text: t.label,
      callback_data: `nft_demo:theme:${t.slug}`,
    }));
    themeRows.push(row);
  }
  themeRows.push([{ text: '🎲 Surprise Me', callback_data: 'nft_demo:theme:random' }]);

  const promptMsg = await bot.sendMessage(chatId,
    '🎨 *Pick a theme for your demo piece*\n\n' +
    'Rarity and chaos are randomized — theme is your call.',
    { parse_mode: 'Markdown', reply_markup: { inline_keyboard: themeRows } }
  );

  pendingDemoUploads.set(key, {
    stage: 'pick_theme',
    pickerMessageId: promptMsg.message_id,
    expiresAt: Date.now() + DEMO_PROMPT_TTL_MS,
  });
}

async function handleNftDemoCallback(bot, query, action, value) {
  const chatId = query.message.chat.id;
  const userId = query.from.id;
  const key = wizKey(chatId, userId);
  const pending = pendingDemoUploads.get(key);

  if (!pending || pending.stage !== 'pick_theme') {
    return bot.answerCallbackQuery(query.id, {
      text: 'Demo prompt expired. Run /nft demo again.',
      show_alert: true,
    });
  }

  if (action !== 'theme') return bot.answerCallbackQuery(query.id);

  // Resolve theme: explicit slug or random
  let themeSlug = value;
  if (themeSlug === 'random') {
    const all = getAllThemes();
    themeSlug = all[Math.floor(Math.random() * all.length)].slug;
  }
  const theme = getTheme(themeSlug);

  pendingDemoUploads.set(key, {
    stage: 'await_upload',
    themeSlug,
    testLock: pending.testLock === true,  // carry through from /nft test-lock
    expiresAt: Date.now() + DEMO_PROMPT_TTL_MS, // refresh TTL on theme tap
  });

  await bot.answerCallbackQuery(query.id);
  await bot.editMessageText(
    `🎨 *Theme:* ${theme?.label || themeSlug}\n\n` +
    '📸 Upload an image of your character or mascot now.\n\n' +
    '⏱ Expires in 60 seconds.',
    {
      chat_id: chatId,
      message_id: query.message.message_id,
      parse_mode: 'Markdown',
    }
  );
}

async function handleNftDemoUpload(bot, msg) {
  const chatId = msg.chat.id;
  const userId = msg.from?.id;
  if (!userId) return false;
  const key = wizKey(chatId, userId);
  const pending = pendingDemoUploads.get(key);

  // Not in demo state, or theme not yet picked — let the photo fall through.
  if (!pending) return false;
  if (pending.stage !== 'await_upload' || !pending.themeSlug) return false;

  const photo = msg.photo?.[msg.photo.length - 1];
  if (!photo) return false;

  // Expired prompt — silently drop. Return true because we OWN this reply
  // and don't want it to fall through to the wizard handler.
  if (Date.now() > pending.expiresAt) {
    pendingDemoUploads.delete(key);
    return true;
  }

  if (inFlightDemos.has(userId)) {
    await bot.sendMessage(chatId, '⏳ Wait for your current demo to finish.', {
      reply_to_message_id: msg.message_id,
    }).catch(() => {});
    return true;
  }

  const themeSlug = pending.themeSlug;
  const isTestLock = pending.testLock === true;
  pendingDemoUploads.delete(key);
  inFlightDemos.add(userId);

  const theme = getTheme(themeSlug);
  const themeLabel = theme?.label || themeSlug;

  let progressMsgId = null;
  let progressBar = null;
  try {
    const progress = await bot.sendMessage(chatId,
      `🎨 *Generating ${themeLabel} demo piece...*`,
      { parse_mode: 'Markdown' }
    ).catch(() => null);
    progressMsgId = progress?.message_id;

    if (progressMsgId) {
      progressBar = startProgressBar(bot, { chatId, messageId: progressMsgId }, {
        title: `🎨 Generating ${themeLabel} demo piece`,
        expectedSeconds: 35,
        stages: pickImageStages(),
      });
    }

    // Download the upload + run the same scanner /nft new uses
    const file = await bot.getFile(photo.file_id);
    const url = `https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`;
    const resp = await fetch(url);
    const baseImageBase64 = Buffer.from(await resp.arrayBuffer()).toString('base64');
    const capabilities = await scanLogoCapabilities(baseImageBase64);

    // Demo respects scanner output (no override — we don't want weird artifacts
    // on a mystery-box demo). Rarity rolled per piece for variety.
    const pieceRarity = rollDemoRarity();
    const categoriesEnabled = capabilities.available_trait_slots || [...V3_CATEGORIES];

    // Sample atoms; retry up to 3x if engine returned empty (rare edge case)
    let atoms = [], traits = {};
    for (let attempt = 0; attempt < 3 && atoms.length === 0; attempt++) {
      const result = await sampleAtomsForPiece({
        pieceRarity,
        capabilities,
        categoriesEnabled,
        chaosSettings: { enabled: true },
        collectionSize: 10,
        heroesUsed: new Set(),
        preserveCharacter: true,
        backgroundStyle: 'scene',
      });
      atoms = result.atoms;
      traits = result.traits;
    }

    if (atoms.length === 0) throw new Error('NO_ATOMS');

    const promptText = buildPromptForPiece({
      themeSlug,
      atoms,
      collectionName: 'Demo',
      pieceIndex: 0,
      totalPieces: 1,
      capabilities,
    });

    const imageBase64 = await generateImage(promptText, {
      referenceImages: [{ base64: baseImageBase64 }],
      timeout: DEMO_GEMINI_TIMEOUT,
      meta: {
        call_site: 'nft_demo',
        caller_id: String(userId),
        caller_type: 'internal',
        endpoint: '/nft:demo',
        params: { theme_slug: themeSlug },
      },
    });

    // Successful generation — burn quota (whitelisted users skip)
    if (!isWhitelisted(userId)) {
      await incrementUsage('user', userId, 'art_gens').catch(() => {});
    }

    const finalRarity = determinePieceRarity(atoms);
    const traitLines = atoms
      .filter(a => a.label)
      .map(a => `• ${humanizeCategory(a.category)}: ${a.label}`);

    const caption = [
      '🎨 NFT v3 demo piece',
      `🎭 Theme: ${themeLabel}`,
      `💎 Rarity: ${finalRarity}`,
      '🎲 Chaos: on',
      '',
      'Traits rolled:',
      ...traitLines,
      '',
      '/nft demo to try again',
    ].join('\n');

    // Send the photo before stopping the bar so the gap between bar-disappears
    // and image-arrives is as short as possible (matches /art pattern).
    await bot.sendPhoto(chatId, Buffer.from(imageBase64, 'base64'), {
      caption: isTestLock ? `Test piece 1/6 (locked atom set)\n\n${caption}` : caption,
    });

    if (progressBar) await progressBar.stop('success');
    if (progressMsgId) {
      try { await bot.deleteMessage(chatId, progressMsgId); } catch (_) {}
    }

    // /nft test-lock — generate 5 more pieces with the SAME atom set so we
    // can visually verify pose/style/framing locks across regenerations.
    if (isTestLock) {
      for (let i = 1; i < 6; i++) {
        try {
          const additionalImage = await generateImage(promptText, {
            referenceImages: [{ base64: baseImageBase64 }],
            timeout: DEMO_GEMINI_TIMEOUT,
            meta: {
              call_site: 'nft_test_lock',
              caller_id: String(userId),
              caller_type: 'internal',
              endpoint: '/nft:test-lock',
              params: { theme_slug: themeSlug, iteration: i },
            },
          });
          await bot.sendPhoto(chatId, Buffer.from(additionalImage, 'base64'), {
            caption: `Test piece ${i + 1}/6 (same atom set)`,
          });
        } catch (e) {
          await bot.sendMessage(chatId, `Test piece ${i + 1} failed: ${e.message}`).catch(() => {});
        }
      }
      await bot.sendMessage(chatId,
        '🧪 *Test complete.* Compare the 6 pieces above for pose drift, style drift, framing drift.',
        { parse_mode: 'Markdown' }).catch(() => {});
    }
  } catch (err) {
    console.error('[NFT-DEMO] Failed:', err.message);
    if (progressBar) await progressBar.stop('fail');
    const userMsg = err.message === 'NO_ATOMS'
      ? '🎨 I couldn\'t find any traits to add to this character. Try an image with more visible features (face, hands, open torso).'
      : '⚠️ Demo generation failed. Try again with a different image.';
    if (progressMsgId) {
      try {
        await bot.editMessageText(userMsg, { chat_id: chatId, message_id: progressMsgId });
      } catch (_) {
        await bot.sendMessage(chatId, userMsg).catch(() => {});
      }
    } else {
      await bot.sendMessage(chatId, userMsg).catch(() => {});
    }
  } finally {
    inFlightDemos.delete(userId);
  }

  return true;
}

// ─── Exports ────────────────────────────────────────────────────────────────────

module.exports = {
  handleNft,
  handleCollectionCallback,
  handleBrowseCallback,
  handleEventCallback,
  handleGalleryCallback,
  handleHeartCallback: handleHeartCallback,
  // v3
  handleV3WizCallback,
  handleV3ReviewCallback,
  handleV3ResumeCallback,
  handleV3PhotoUpload,
  pendingV3Uploads,
  // demo
  handleNftDemoUpload,
  handleNftDemoCallback,
  pendingDemoUploads,
  getNftLimits,
  NFT_LIMITS,
};
