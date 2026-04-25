// bot/commands/buybot-pool.js
// /buybot manage — Admin buy card art pool management (DM-based)
// Browse, remove, replace, download pool art AND video per tier

const { supabase } = require('../lib/supabase');
const { getGroupTier, getPoolLimit } = require('../lib/subscription');
const { getPoolCounts } = require('./buybot-art');

// Tier display config
const TIER_INFO = {
  1: { emoji: '🟢', name: 'Nibble', color: 'green' },
  2: { emoji: '🔵', name: 'Notable Buy', color: 'blue' },
  3: { emoji: '🟣', name: 'Big Buy', color: 'purple' },
  4: { emoji: '🟠', name: 'Whale Alert', color: 'orange' },
};

// In-memory browse sessions
// Key: `${userId}` → { listingId, tier, entries[], currentIndex, groupChatId, ticker, mode }
const browseSessions = new Map();

// ================================================================
// Progress bar builder
// ================================================================

function buildProgressBar(count, max, width = 6) {
  const filled = Math.min(Math.round((count / max) * width), width);
  const empty = width - filled;
  return '█'.repeat(filled) + '░'.repeat(empty);
}

// ================================================================
// Get video pool counts per tier from buybot_videos
// ================================================================

async function getVideoPoolCounts(groupChatId, tokenAddress) {
  const counts = { 1: 0, 2: 0, 3: 0, 4: 0 };

  const { data } = await supabase
    .from('buybot_videos')
    .select('tier')
    .eq('group_id', String(groupChatId))
    .eq('token_address', tokenAddress);

  if (data) {
    for (const row of data) {
      counts[row.tier] = (counts[row.tier] || 0) + 1;
    }
  }
  return counts;
}

// ================================================================
// /buybot manage — Entry point (group chat → sends DM)
// ================================================================

async function handleBuybotManage(bot, msg, supabaseClient) {
  const chatId = msg.chat.id;
  const userId = msg.from.id.toString();
  const isGroup = msg.chat.type === 'group' || msg.chat.type === 'supergroup';

  if (!isGroup) {
    return bot.sendMessage(chatId, '⚠️ Run `/buybot manage` in your token\'s group chat.', { parse_mode: 'Markdown' });
  }

  // Admin check
  const admins = await bot.getChatAdministrators(chatId);
  const isAdmin = admins.some((a) => a.user.id.toString() === userId);
  if (!isAdmin) {
    return bot.sendMessage(chatId, '⛔ Only admins can manage the art pool.');
  }

  // Get listing
  const { data: listing } = await supabase
    .from('token_listings')
    .select('id, token_ticker, contract_address')
    .eq('group_chat_id', String(chatId))
    .in('status', ['active', 'low_score'])
    .single();

  if (!listing) {
    return bot.sendMessage(chatId, '❌ No token listing found. Run /list first.');
  }

  // Try to DM the admin
  try {
    await sendDashboard(bot, userId, listing, chatId);
    await bot.sendMessage(chatId, `🎨 Art manager sent to your DMs @${msg.from.username || 'admin'}.`);
  } catch (err) {
    return bot.sendMessage(chatId,
      '❌ I can\'t DM you. Start a chat with me first (@KatapultLaunchBot), then try again.'
    );
  }
}

// ================================================================
// Dashboard — sent to DM
// ================================================================

async function sendDashboard(bot, userId, listing, groupChatId, editMessageId) {
  // Pool capacity tracks the GROUP's subscription — the buybot pool is shared
  // infrastructure for the group, so an admin's personal Premium sub doesn't
  // inflate the group's pool limits.
  const effectiveTier = await getGroupTier(groupChatId);

  const poolCounts = await getPoolCounts(supabase, listing.id);
  const maxImage = getPoolLimit(effectiveTier, 'image');
  const maxVideo = getPoolLimit(effectiveTier, 'video');

  // Get video pool counts
  const videoCounts = await getVideoPoolCounts(groupChatId, listing.contract_address);

  // Get config for tiers_active
  const { data: config } = await supabase
    .from('buy_bot_config')
    .select('tiers_active')
    .eq('listing_id', listing.id)
    .single();
  const tiersActive = config?.tiers_active || 4;

  // Build dashboard
  let text = `🎨 <b>Buy Card Art Manager — $${listing.token_ticker}</b>\n\n`;

  // Static art section
  text += `━━━ Static Art Pool ━━━\n`;
  for (let t = 1; t <= tiersActive; t++) {
    const info = TIER_INFO[t];
    const count = poolCounts[t] || 0;
    const bar = buildProgressBar(count, maxImage);
    text += `${info.emoji} T${t} ${info.name}  ${bar}  ${count}/${maxImage}\n`;
  }

  // Video section
  text += `\n━━━ Video Alerts ━━━\n`;
  for (let t = 1; t <= tiersActive; t++) {
    const info = TIER_INFO[t];
    const count = videoCounts[t] || 0;
    const bar = buildProgressBar(count, maxVideo);
    text += `🎬 T${t} ${info.name}  ${bar}  ${count}/${maxVideo}\n`;
  }

  text += `\nChoose a pool to manage:`;

  // Mode selection buttons
  const keyboard = [
    [
      { text: '🖼 Static Art', callback_data: `pool:mode:image:${listing.id}` },
      { text: '🎬 Video Alerts', callback_data: `pool:mode:video:${listing.id}` },
    ],
    [{ text: '❌ Close', callback_data: 'pool:close' }],
  ];

  const opts = {
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: keyboard },
  };

  // Store session info
  browseSessions.set(userId, {
    listingId: listing.id,
    ticker: listing.token_ticker,
    tokenAddress: listing.contract_address,
    groupChatId: String(groupChatId),
    groupTier: effectiveTier,
    tiersActive,
  });

  if (editMessageId) {
    await bot.editMessageText(text, { chat_id: userId, message_id: editMessageId, ...opts });
  } else {
    await bot.sendMessage(userId, text, opts);
  }
}

// ================================================================
// Mode selector — show per-tier browse buttons for image or video
// ================================================================

async function showModeMenu(bot, userId, listingId, mode) {
  const session = browseSessions.get(userId);
  if (!session) return;

  session.mode = mode;
  const tiersActive = session.tiersActive || 4;
  const modeLabel = mode === 'video' ? '🎬 Video Alerts' : '🖼 Static Art';

  let text = `${modeLabel} — <b>$${session.ticker}</b>\n\n`;
  text += `Tap a tier to browse, remove, or manage:`;

  // Tier browse buttons
  const tierButtons = [];
  for (let t = 1; t <= tiersActive; t += 2) {
    const row = [];
    const emoji = mode === 'video' ? '🎬' : TIER_INFO[t].emoji;
    row.push({ text: `${emoji} T${t} Browse`, callback_data: `pool:browse:${listingId}:${t}` });
    if (t + 1 <= tiersActive) {
      const emoji2 = mode === 'video' ? '🎬' : TIER_INFO[t + 1].emoji;
      row.push({ text: `${emoji2} T${t + 1} Browse`, callback_data: `pool:browse:${listingId}:${t + 1}` });
    }
    tierButtons.push(row);
  }

  const keyboard = [
    ...tierButtons,
    [{ text: '⬅️ Back to Dashboard', callback_data: 'pool:dashboard' }],
  ];

  await bot.sendMessage(userId, text, {
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: keyboard },
  });
}

// ================================================================
// Browse tier — image pool (existing logic)
// ================================================================

async function startImageBrowse(bot, userId, listingId, tier) {
  const session = browseSessions.get(userId) || {};

  // Show active + removed items together so admins can restore or hard-delete
  // removed items. Active first (ascending by age), then removed (so the
  // user sees their current pool before the recycle bin).
  const { data: entries } = await supabase
    .from('buy_card_pool')
    .select('id, created_by_username, source, used_count, created_at, active')
    .eq('listing_id', listingId)
    .eq('tier', tier)
    .order('active', { ascending: false })
    .order('created_at', { ascending: true });

  // Get pool capacity
  const effectiveTier = session.groupTier || 'free';
  const maxPool = getPoolLimit(effectiveTier, 'image');

  if (!entries || entries.length === 0) {
    const info = TIER_INFO[tier];
    await bot.sendMessage(userId,
      `${info.emoji} T${tier} ${info.name} — Pool is empty.\n` +
      `🎨 Pool: 0/${maxPool} slots\n\n` +
      `Generate art with the buybot wizard in your group, or upload your own.`,
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: '📤 Upload', callback_data: `pool:upload:${listingId}:${tier}` }],
            [{ text: '⬅️ Back', callback_data: 'pool:dashboard' }],
          ],
        },
      }
    );
    return;
  }

  session.tier = tier;
  session.listingId = listingId;
  session.entries = entries.map(e => e.id);
  session.currentIndex = 0;
  session.entryData = {};
  for (const e of entries) session.entryData[e.id] = e;
  browseSessions.set(userId, session);

  await showImageEntry(bot, userId, session);
}

// ================================================================
// Show a single image pool entry
// ================================================================

async function showImageEntry(bot, userId, session) {
  const entryId = session.entries[session.currentIndex];
  const tier = session.tier;
  const info = TIER_INFO[tier];
  const total = session.entries.length;
  const index = session.currentIndex;

  // Fetch image
  const { data: entry } = await supabase
    .from('buy_card_pool')
    .select('id, image_base64, created_by_username, source, used_count, created_at, active')
    .eq('id', entryId)
    .single();

  if (!entry) {
    await bot.sendMessage(userId, '⚠️ Entry not found. It may have been removed.');
    return;
  }

  session.entryData[entryId] = entry;

  const sourceLabel = { community: '🗳 Community', upload: '📤 Upload', wizard: '🧙 Wizard', wizard_upload: '📤 Upload', event: '🎨 Event' };
  const createdDate = entry.created_at ? new Date(entry.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—';

  // Pool capacity + active/total split — the "X/max" slot display tracks
  // active entries only, since removed entries don't occupy pool slots.
  const effectiveTier = session.groupTier || 'free';
  const maxPool = getPoolLimit(effectiveTier, 'image');
  const activeTotal = session.entries.reduce(
    (n, id) => n + (session.entryData[id]?.active ? 1 : 0), 0
  );
  const statusLine = entry.active ? '✅ Active in pool' : '🗑 Removed (restorable)';

  const caption =
    `${info.emoji} T${tier} ${info.name} — Image ${index + 1} of ${total}\n` +
    `${statusLine}\n` +
    `🎨 Pool: ${activeTotal}/${maxPool} active slots\n` +
    `📊 Used ${entry.used_count || 0} times | ${sourceLabel[entry.source] || entry.source}\n` +
    `🕐 Created ${createdDate}`;

  const navRow = [];
  if (index > 0) navRow.push({ text: '◀️ Prev', callback_data: 'pool:nav:prev' });
  if (index < total - 1) navRow.push({ text: '▶️ Next', callback_data: 'pool:nav:next' });

  // Active items: remove (soft). Removed items: restore or delete forever.
  const actionRow = entry.active
    ? [
        { text: '🗑 Remove', callback_data: `pool:remove:${entry.id}` },
        { text: '📥 Download', callback_data: `pool:download:${entry.id}` },
      ]
    : [
        { text: '♻️ Add Back', callback_data: `pool:restore:${entry.id}` },
        { text: '📥 Download', callback_data: `pool:download:${entry.id}` },
      ];
  const destructiveRow = entry.active
    ? []
    : [{ text: '🗑🗑 Delete Forever', callback_data: `pool:harddelete:${entry.id}` }];

  const addRow = activeTotal < maxPool
    ? [{ text: '📤 Upload', callback_data: `pool:upload:${session.listingId}:${tier}` }]
    : [];

  const exitRow = [
    { text: '✅ Done', callback_data: 'pool:dashboard' },
  ];

  const keyboard = [];
  if (navRow.length) keyboard.push(navRow);
  keyboard.push(actionRow);
  if (destructiveRow.length) keyboard.push(destructiveRow);
  if (addRow.length) keyboard.push(addRow);
  keyboard.push(exitRow);

  if (entry.image_base64) {
    const imgBuffer = Buffer.from(entry.image_base64, 'base64');
    await bot.sendPhoto(userId, imgBuffer, {
      caption,
      reply_markup: { inline_keyboard: keyboard },
    });
  } else {
    await bot.sendMessage(userId, caption + '\n\n⚠️ Image data not available.', {
      reply_markup: { inline_keyboard: keyboard },
    });
  }
}

// ================================================================
// Browse tier — video pool
// ================================================================

async function startVideoBrowse(bot, userId, tier) {
  const session = browseSessions.get(userId);
  if (!session) return;

  const { data: entries } = await supabase
    .from('buybot_videos')
    .select('id, tier, direction_preset, duration, file_size_bytes, updated_at')
    .eq('group_id', session.groupChatId)
    .eq('token_address', session.tokenAddress)
    .eq('tier', tier)
    .order('updated_at', { ascending: true });

  const effectiveTier = session?.groupTier || 'free';
  const maxVideo = getPoolLimit(effectiveTier, 'video');

  if (!entries || entries.length === 0) {
    const info = TIER_INFO[tier];
    await bot.sendMessage(userId,
      `🎬 T${tier} ${info.name} — No videos yet.\n` +
      `🎬 Pool: 0/${maxVideo} slots\n\n` +
      `Generate videos with the buybot wizard or /video command.`,
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: '⬅️ Back', callback_data: 'pool:dashboard' }],
          ],
        },
      }
    );
    return;
  }

  session.tier = tier;
  session.entries = entries.map(e => e.id);
  session.currentIndex = 0;
  session.entryData = {};
  for (const e of entries) session.entryData[e.id] = e;
  browseSessions.set(userId, session);

  await showVideoEntry(bot, userId, session);
}

// ================================================================
// Show a single video pool entry
// ================================================================

async function showVideoEntry(bot, userId, session) {
  const entryId = session.entries[session.currentIndex];
  const tier = session.tier;
  const info = TIER_INFO[tier];
  const total = session.entries.length;
  const index = session.currentIndex;

  const entry = session.entryData[entryId];
  if (!entry) {
    await bot.sendMessage(userId, '⚠️ Video not found. It may have been removed.');
    return;
  }

  const updatedDate = entry.updated_at ? new Date(entry.updated_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—';
  const sizeMB = entry.file_size_bytes ? (entry.file_size_bytes / 1024 / 1024).toFixed(1) + ' MB' : '—';
  const durationStr = entry.duration ? `${entry.duration}s` : '—';
  const direction = entry.direction_preset || 'default';

  const effectiveTier = session.groupTier || 'free';
  const maxVideo = getPoolLimit(effectiveTier, 'video');

  const caption =
    `🎬 T${tier} ${info.name} — Video ${index + 1} of ${total}\n` +
    `🎬 Pool: ${total}/${maxVideo} slots filled\n` +
    `🎥 Direction: ${direction}\n` +
    `⏱ Duration: ${durationStr} | 📦 ${sizeMB}\n` +
    `🕐 Created ${updatedDate}`;

  const navRow = [];
  if (index > 0) navRow.push({ text: '◀️ Prev', callback_data: 'pool:nav:prev' });
  if (index < total - 1) navRow.push({ text: '▶️ Next', callback_data: 'pool:nav:next' });

  const actionRow = [
    { text: '🗑 Remove', callback_data: `pool:vidremove:${entry.id}` },
    { text: '📥 Download', callback_data: `pool:viddownload:${entry.id}` },
  ];

  const exitRow = [
    { text: '✅ Done', callback_data: 'pool:dashboard' },
  ];

  const keyboard = [];
  if (navRow.length) keyboard.push(navRow);
  keyboard.push(actionRow);
  keyboard.push(exitRow);

  // Try to send the actual video
  try {
    const { data: videoData } = await supabase
      .from('buybot_videos')
      .select('video_base64')
      .eq('id', entryId)
      .single();

    if (videoData?.video_base64) {
      const vidBuffer = Buffer.from(videoData.video_base64, 'base64');
      await bot.sendVideo(userId, vidBuffer, {
        caption,
        reply_markup: { inline_keyboard: keyboard },
        supports_streaming: true,
      });
      return;
    }
  } catch (e) {
    console.warn('[POOL] Video fetch failed:', e.message);
  }

  // Fallback to text-only
  await bot.sendMessage(userId, caption + '\n\n⚠️ Video data not available.', {
    reply_markup: { inline_keyboard: keyboard },
  });
}

// ================================================================
// Pool callback router (called from DM)
// ================================================================

async function handlePoolCallback(bot, callbackQuery) {
  const data = callbackQuery.data;
  const userId = callbackQuery.from.id.toString();
  const dmChatId = callbackQuery.message.chat.id;

  // SECURITY: every pool callback requires an active session for the
  // clicker. Session is only created by /buybot manage, which checks
  // group admin status at entry. Callbacks that carry a listingId in
  // callback_data must match the session's listingId — otherwise a
  // user who's admin of group A could craft a callback with group B's
  // listingId and modify B's pool. Rejecting cross-listing pivots.
  const gateSession = browseSessions.get(userId);
  const callbackListingIdIndex = {
    'pool:upload:': 2,
    'pool:mode:':   3,
    'pool:browse:': 2,
  };
  let callbackListingId = null;
  for (const [prefix, idx] of Object.entries(callbackListingIdIndex)) {
    if (data.startsWith(prefix)) {
      callbackListingId = data.split(':')[idx];
      break;
    }
  }
  // Actions that carry a listingId in their data must have a matching session.
  // Actions that don't carry listingId (pool:nav, pool:remove, pool:restore,
  // pool:harddelete, pool:download, pool:dashboard, pool:close) operate on
  // the session's own entries, which are already session-scoped.
  if (callbackListingId) {
    if (!gateSession) {
      return bot.answerCallbackQuery(callbackQuery.id, {
        text: 'Session expired — run /buybot manage again.',
        show_alert: true,
      });
    }
    if (gateSession.listingId !== callbackListingId) {
      return bot.answerCallbackQuery(callbackQuery.id, {
        text: '🔒 This button is for a different group\'s pool.',
        show_alert: true,
      });
    }
  }

  // --- Upload prompt ---
  if (data.startsWith('pool:upload:')) {
    const parts = data.split(':');
    const tier = parseInt(parts[3]);
    await bot.answerCallbackQuery(callbackQuery.id);
    await bot.sendMessage(userId,
      `📤 To upload art for T${tier}, send me the image as a photo in this DM.\n\n` +
      `Or use \`/buybot upload\` in your group chat for the full upload flow.`,
      { parse_mode: 'Markdown' }
    );
    return;
  }

  // --- Mode selection ---
  if (data.startsWith('pool:mode:')) {
    const parts = data.split(':');
    const mode = parts[2]; // 'image' or 'video'
    const listingId = parts[3];
    await bot.answerCallbackQuery(callbackQuery.id);
    await showModeMenu(bot, userId, listingId, mode);
    return;
  }

  // --- Browse tier ---
  if (data.startsWith('pool:browse:')) {
    const parts = data.split(':');
    const listingId = parts[2];
    const tier = parseInt(parts[3]);
    const session = browseSessions.get(userId);
    await bot.answerCallbackQuery(callbackQuery.id);

    if (session?.mode === 'video') {
      await startVideoBrowse(bot, userId, tier);
    } else {
      await startImageBrowse(bot, userId, listingId, tier);
    }
    return;
  }

  // --- Dashboard ---
  if (data === 'pool:dashboard') {
    const session = browseSessions.get(userId);
    if (!session?.listingId) {
      return bot.answerCallbackQuery(callbackQuery.id, { text: 'Session expired. Run /buybot manage again.' });
    }
    await bot.answerCallbackQuery(callbackQuery.id);
    const listing = { id: session.listingId, token_ticker: session.ticker, contract_address: session.tokenAddress };
    await sendDashboard(bot, userId, listing, session.groupChatId);
    return;
  }

  // --- Close ---
  if (data === 'pool:close') {
    browseSessions.delete(userId);
    await bot.answerCallbackQuery(callbackQuery.id, { text: 'Closed.' });
    await bot.deleteMessage(dmChatId, callbackQuery.message.message_id).catch(e => console.warn('[POOL] delete failed:', e.message));
    return;
  }

  // --- Navigation (works for both image and video) ---
  if (data === 'pool:nav:prev' || data === 'pool:nav:next') {
    const session = browseSessions.get(userId);
    if (!session?.entries) {
      return bot.answerCallbackQuery(callbackQuery.id, { text: 'Session expired.' });
    }

    if (data === 'pool:nav:prev' && session.currentIndex > 0) session.currentIndex--;
    else if (data === 'pool:nav:next' && session.currentIndex < session.entries.length - 1) session.currentIndex++;

    await bot.answerCallbackQuery(callbackQuery.id);
    if (session.mode === 'video') {
      await showVideoEntry(bot, userId, session);
    } else {
      await showImageEntry(bot, userId, session);
    }
    return;
  }

  // --- Remove image (soft-delete — sets active=false, stays in session) ---
  if (data.startsWith('pool:remove:')) {
    const entryId = data.split(':')[2];
    const session = browseSessions.get(userId);

    await supabase.from('buy_card_pool').update({ active: false }).eq('id', entryId);
    await bot.answerCallbackQuery(callbackQuery.id, { text: '🗑 Removed from pool. Can still be restored.' });

    if (session?.entryData?.[entryId]) session.entryData[entryId].active = false;
    // Stay on the same entry so the user now sees Restore / Delete Forever buttons.
    await showImageEntry(bot, userId, session);
    return;
  }

  // --- Restore image (un-soft-delete — sets active=true) ---
  if (data.startsWith('pool:restore:')) {
    const entryId = data.split(':')[2];
    const session = browseSessions.get(userId);
    if (!session) return bot.answerCallbackQuery(callbackQuery.id, { text: 'Session expired.' });

    // Guard: don't restore past the pool limit
    const effectiveTier = session.groupTier || 'free';
    const maxPool = getPoolLimit(effectiveTier, 'image');
    const activeTotal = session.entries.reduce(
      (n, id) => n + (session.entryData[id]?.active ? 1 : 0), 0
    );
    if (activeTotal >= maxPool) {
      return bot.answerCallbackQuery(callbackQuery.id, {
        text: `Pool is full (${activeTotal}/${maxPool}). Remove another item first.`,
        show_alert: true,
      });
    }

    await supabase.from('buy_card_pool').update({ active: true }).eq('id', entryId);
    await bot.answerCallbackQuery(callbackQuery.id, { text: '♻️ Added back to pool.' });

    if (session.entryData?.[entryId]) session.entryData[entryId].active = true;
    await showImageEntry(bot, userId, session);
    return;
  }

  // --- Delete image forever (hard-delete from DB) ---
  if (data.startsWith('pool:harddelete:')) {
    const entryId = data.split(':')[2];
    const session = browseSessions.get(userId);

    await supabase.from('buy_card_pool').delete().eq('id', entryId);
    await bot.answerCallbackQuery(callbackQuery.id, { text: '🗑 Deleted forever.' });

    if (session?.entries) {
      session.entries = session.entries.filter(id => id !== entryId);
      if (session.entryData) delete session.entryData[entryId];
      if (session.entries.length === 0) {
        const info = TIER_INFO[session.tier];
        await bot.sendMessage(userId, `${info.emoji} T${session.tier} ${info.name} pool is now empty.`);
        const listing = { id: session.listingId, token_ticker: session.ticker, contract_address: session.tokenAddress };
        await sendDashboard(bot, userId, listing, session.groupChatId);
        return;
      }
      if (session.currentIndex >= session.entries.length) {
        session.currentIndex = session.entries.length - 1;
      }
      await showImageEntry(bot, userId, session);
    }
    return;
  }

  // --- Remove video ---
  if (data.startsWith('pool:vidremove:')) {
    const entryId = data.split(':')[2];
    const session = browseSessions.get(userId);

    await supabase.from('buybot_videos').delete().eq('id', entryId);
    await bot.answerCallbackQuery(callbackQuery.id, { text: '🗑 Video removed.' });

    if (session?.entries) {
      session.entries = session.entries.filter(id => id !== entryId);
      if (session.entries.length === 0) {
        const info = TIER_INFO[session.tier];
        await bot.sendMessage(userId, `🎬 T${session.tier} ${info.name} video pool is now empty.`);
        const listing = { id: session.listingId, token_ticker: session.ticker, contract_address: session.tokenAddress };
        await sendDashboard(bot, userId, listing, session.groupChatId);
        return;
      }
      if (session.currentIndex >= session.entries.length) {
        session.currentIndex = session.entries.length - 1;
      }
      await showVideoEntry(bot, userId, session);
    }
    return;
  }

  // --- Download image ---
  if (data.startsWith('pool:download:')) {
    const entryId = data.split(':')[2];

    const { data: entry } = await supabase
      .from('buy_card_pool')
      .select('image_base64, tier')
      .eq('id', entryId)
      .single();

    if (!entry?.image_base64) {
      return bot.answerCallbackQuery(callbackQuery.id, { text: 'No image data available.' });
    }

    await bot.answerCallbackQuery(callbackQuery.id, { text: '📥 Sending file...' });

    const imgBuffer = Buffer.from(entry.image_base64, 'base64');
    const info = TIER_INFO[entry.tier] || TIER_INFO[1];
    await bot.sendDocument(userId, imgBuffer, {
      caption: `${info.emoji} T${entry.tier} ${info.name} buy card art`,
    }, {
      filename: `buycard_T${entry.tier}_${entryId.slice(0, 8)}.png`,
      contentType: 'image/png',
    });
    return;
  }

  // --- Download video ---
  if (data.startsWith('pool:viddownload:')) {
    const entryId = data.split(':')[2];

    const { data: entry } = await supabase
      .from('buybot_videos')
      .select('video_base64, tier')
      .eq('id', entryId)
      .single();

    if (!entry?.video_base64) {
      return bot.answerCallbackQuery(callbackQuery.id, { text: 'No video data available.' });
    }

    await bot.answerCallbackQuery(callbackQuery.id, { text: '📥 Sending file...' });

    const vidBuffer = Buffer.from(entry.video_base64, 'base64');
    const info = TIER_INFO[entry.tier] || TIER_INFO[1];
    await bot.sendDocument(userId, vidBuffer, {
      caption: `🎬 T${entry.tier} ${info.name} buy alert video`,
    }, {
      filename: `buyvideo_T${entry.tier}_${entryId.slice(0, 8)}.mp4`,
      contentType: 'video/mp4',
    });
    return;
  }
}

// ================================================================
// EXPORTS
// ================================================================

module.exports = {
  handleBuybotManage,
  handlePoolCallback,
};
