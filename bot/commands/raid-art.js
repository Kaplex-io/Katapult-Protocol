// bot/commands/raid-art.js
// /raidart manage — Raid art pool management (mirrors buybot-pool.js patterns)
// Browse, upload, remove, regen pool art per escalation tier (T1-T5)

const { supabase } = require('../lib/supabase');
const { isAdmin } = require('../lib/admin-check');
const { getGroupTier, getRaidLimits } = require('../lib/subscription');
const { STAGE_LABELS } = require('../config/raid-themes');

// Tier display config for raid stages
const TIER_INFO = {
  1: { emoji: '⚔️', name: 'Assembling' },
  2: { emoji: '🗡️', name: 'Charging' },
  3: { emoji: '🔥', name: 'Rallying' },
  4: { emoji: '💥', name: 'Full Force' },
  5: { emoji: '🚀', name: 'Legendary' },
};

// In-memory browse sessions
const browseSessions = new Map(); // userId → session state

// Pending uploads
const pendingUploads = new Map(); // chatId:userId → { groupId, tier, timestamp }

// ── Pool counts helper ──────────────────────────────────────────────────────
async function getRaidPoolCounts(groupId, theme) {
  const counts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  const { data } = await supabase
    .from('raid_art_pool')
    .select('tier')
    .eq('group_id', String(groupId))
    .eq('theme', theme || 'war_room')
    .eq('active', true);

  if (data) {
    for (const row of data) {
      counts[row.tier] = (counts[row.tier] || 0) + 1;
    }
  }
  return counts;
}

function buildProgressBar(count, max, width = 6) {
  const filled = Math.min(Math.round((count / max) * width), width);
  return '█'.repeat(filled) + '░'.repeat(Math.max(width - filled, 0));
}

// ── /raidart manage — entry point ─────────────────────────────────────────────────
async function handleRaidArt(bot, msg) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const isGroup = msg.chat.type === 'group' || msg.chat.type === 'supergroup';

  if (!isGroup) {
    return bot.sendMessage(chatId, '⚠️ Run /raidart manage in your group chat.');
  }

  const admin = await isAdmin(bot, chatId, userId);
  if (!admin) {
    return bot.sendMessage(chatId, '⛔ Only admins can manage raid art.');
  }

  // Get config
  const { data: config } = await supabase
    .from('raid_config')
    .select('theme')
    .eq('group_id', String(chatId))
    .single();

  const theme = config?.theme || 'war_room';
  const groupTier = await getGroupTier(chatId);
  const limits = getRaidLimits(groupTier);
  const counts = await getRaidPoolCounts(chatId, theme);

  const maxImg = limits.art_per_tier;
  const maxVid = limits.video_per_tier;

  let text = `🎨 <b>Raid Art Pool</b>\n`;
  text += `Theme: <b>${theme.replace(/_/g, ' ')}</b>\n\n`;

  for (let tier = 1; tier <= 5; tier++) {
    const info = TIER_INFO[tier];
    const count = counts[tier] || 0;
    const max = tier === 5 && maxVid > 0 ? maxImg + maxVid : maxImg;
    const bar = buildProgressBar(count, Math.max(max, 1));
    text += `${info.emoji} <b>T${tier} ${info.name}</b>: ${count}/${max} <code>${bar}</code>\n`;
  }

  if (maxImg <= 1) {
    text += `\n<i>Upgrade for more art pool slots! /upgrade</i>`;
  }

  // Tier browse buttons
  const buttons = [];
  for (let tier = 1; tier <= 5; tier += 3) {
    const row = [];
    for (let t = tier; t <= Math.min(tier + 2, 5); t++) {
      const info = TIER_INFO[t];
      row.push({ text: `${info.emoji} T${t}`, callback_data: `rart:browse:${t}` });
    }
    buttons.push(row);
  }
  buttons.push([{ text: '📤 Upload Art', callback_data: 'rart:upload_pick' }]);

  try {
    await bot.sendMessage(userId, text, {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: buttons },
    });
    if (isGroup) {
      await bot.sendMessage(chatId, '📩 Check your DMs — I sent the raid art manager!');
    }
  } catch (e) {
    await bot.sendMessage(chatId, '⚠️ I couldn\'t DM you. Start a chat with me first: @KatapultLaunchBot');
  }
}

// ── Browse tier ─────────────────────────────────────────────────────────────
async function handleBrowseTier(bot, query, tier) {
  const chatId = query.message.chat.id;
  const userId = String(query.from.id);
  await bot.answerCallbackQuery(query.id);

  // Get entries for this tier
  const { data: entries } = await supabase
    .from('raid_art_pool')
    .select('id, tier, media_type, image_base64, source, created_at')
    .eq('group_id', String(chatId)) // This won't work in DM — need group context
    .eq('tier', tier)
    .eq('active', true)
    .order('created_at', { ascending: false });

  // Store browse session
  const session = browseSessions.get(userId);
  const groupId = session?.groupId || String(chatId);

  // Re-fetch with correct groupId if we have it from session
  let poolEntries = entries;
  if (session?.groupId && session.groupId !== String(chatId)) {
    const { data: reEntries } = await supabase
      .from('raid_art_pool')
      .select('id, tier, media_type, image_base64, source, created_at')
      .eq('group_id', session.groupId)
      .eq('tier', tier)
      .eq('active', true)
      .order('created_at', { ascending: false });
    poolEntries = reEntries;
  }

  if (!poolEntries?.length) {
    return bot.sendMessage(chatId,
      `${TIER_INFO[tier].emoji} T${tier} ${TIER_INFO[tier].name} — No art yet.\n\nUse the wizard (/raidart manage) or upload custom art.`
    );
  }

  browseSessions.set(userId, {
    groupId,
    tier,
    entries: poolEntries,
    currentIndex: 0,
  });

  return showBrowseEntry(bot, chatId, userId);
}

async function showBrowseEntry(bot, chatId, userId) {
  const session = browseSessions.get(userId);
  if (!session) return;

  const entry = session.entries[session.currentIndex];
  if (!entry) return;

  const pos = `${session.currentIndex + 1}/${session.entries.length}`;
  const info = TIER_INFO[session.tier];
  const caption = `${info.emoji} <b>T${session.tier} ${info.name}</b> — ${pos}\n` +
    `Source: ${entry.source} · ${entry.media_type}`;

  const buttons = [];
  const navRow = [];
  if (session.currentIndex > 0) navRow.push({ text: '◀️', callback_data: 'rart:nav:prev' });
  navRow.push({ text: `${pos}`, callback_data: 'rart:noop' });
  if (session.currentIndex < session.entries.length - 1) navRow.push({ text: '▶️', callback_data: 'rart:nav:next' });
  buttons.push(navRow);
  buttons.push([
    { text: '🗑 Remove', callback_data: `rart:remove:${entry.id}` },
  ]);
  buttons.push([{ text: '🔙 Back', callback_data: 'rart:back' }]);

  if (entry.image_base64) {
    try {
      const buf = Buffer.from(entry.image_base64, 'base64');
      await bot.sendPhoto(chatId, buf, {
        caption,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: buttons },
      });
      return;
    } catch (e) { /* fall through to text */ }
  }

  await bot.sendMessage(chatId, caption, {
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: buttons },
  });
}

// ── Remove entry ────────────────────────────────────────────────────────────
async function handleRemoveEntry(bot, query, entryId) {
  await bot.answerCallbackQuery(query.id);

  await supabase
    .from('raid_art_pool')
    .update({ active: false })
    .eq('id', entryId);

  await bot.sendMessage(query.message.chat.id, '🗑 Art removed from pool.');
}

// ── Upload flow ─────────────────────────────────────────────────────────────
async function handleUploadPick(bot, query) {
  await bot.answerCallbackQuery(query.id);

  const buttons = [];
  for (let tier = 1; tier <= 5; tier++) {
    buttons.push([{
      text: `${TIER_INFO[tier].emoji} T${tier} ${TIER_INFO[tier].name}`,
      callback_data: `rart:upload:${tier}`,
    }]);
  }

  await bot.sendMessage(query.message.chat.id, '📤 Which tier do you want to upload art for?', {
    reply_markup: { inline_keyboard: buttons },
  });
}

async function handleUploadTier(bot, query, tier) {
  const chatId = query.message.chat.id;
  const userId = String(query.from.id);
  await bot.answerCallbackQuery(query.id);

  const session = browseSessions.get(userId);
  pendingUploads.set(`${chatId}:${userId}`, {
    groupId: session?.groupId || String(chatId),
    tier,
    timestamp: Date.now(),
  });

  await bot.sendMessage(chatId,
    `📤 Send me an image for <b>T${tier} ${TIER_INFO[tier].name}</b>.\n\n` +
    `<i>You have 2 minutes.</i>`,
    { parse_mode: 'HTML' }
  );
}

/**
 * Handle incoming photo as raid art upload.
 * Called from index.js when a photo is received in DM with pending upload.
 */
async function handleRaidArtUpload(bot, msg) {
  const chatId = msg.chat.id;
  const userId = String(msg.from.id);
  const key = `${chatId}:${userId}`;

  const pending = pendingUploads.get(key);
  if (!pending) return false;

  // Check timeout
  if (Date.now() - pending.timestamp > 2 * 60 * 1000) {
    pendingUploads.delete(key);
    return false;
  }

  pendingUploads.delete(key);

  // Get the photo
  const photo = msg.photo;
  const doc = msg.document;
  let fileId;

  if (photo?.length) {
    fileId = photo[photo.length - 1].file_id;
  } else if (doc?.mime_type?.startsWith('image/')) {
    fileId = doc.file_id;
  } else {
    await bot.sendMessage(chatId, '❌ Please send an image file.');
    return true;
  }

  // Download and convert to base64
  try {
    const fileUrl = await bot.getFileLink(fileId);
    const res = await fetch(fileUrl);
    const buffer = Buffer.from(await res.arrayBuffer());
    const base64 = buffer.toString('base64');

    // Check pool capacity
    const groupTier = await getGroupTier(pending.groupId);
    const limits = getRaidLimits(groupTier);
    const counts = await getRaidPoolCounts(pending.groupId, 'war_room');
    const currentCount = counts[pending.tier] || 0;

    if (currentCount >= limits.art_per_tier) {
      await bot.sendMessage(chatId,
        `❌ Pool full for T${pending.tier} (${currentCount}/${limits.art_per_tier}). Remove art first or /upgrade.`
      );
      return true;
    }

    // Insert
    await supabase
      .from('raid_art_pool')
      .insert({
        group_id: pending.groupId,
        tier: pending.tier,
        media_type: 'image',
        image_base64: base64,
        source: 'upload',
        is_uploaded: true,
        active: true,
      });

    await bot.sendMessage(chatId,
      `✅ Art uploaded for T${pending.tier} ${TIER_INFO[pending.tier].name}!`
    );
  } catch (e) {
    console.error('[RAID-ART] Upload failed:', e.message);
    await bot.sendMessage(chatId, '❌ Upload failed. Try again.');
  }

  return true;
}

// ── Callback router ─────────────────────────────────────────────────────────
async function handleRaidArtCallback(bot, query) {
  const data = query.data;

  if (data === 'rart:upload_pick') return handleUploadPick(bot, query);
  if (data.startsWith('rart:upload:')) return handleUploadTier(bot, query, parseInt(data.split(':')[2]));
  if (data.startsWith('rart:browse:')) return handleBrowseTier(bot, query, parseInt(data.split(':')[2]));
  if (data.startsWith('rart:remove:')) return handleRemoveEntry(bot, query, data.split(':')[2]);

  if (data === 'rart:nav:prev' || data === 'rart:nav:next') {
    const userId = String(query.from.id);
    const session = browseSessions.get(userId);
    if (!session) return bot.answerCallbackQuery(query.id, { text: 'Session expired.' });

    if (data === 'rart:nav:prev') session.currentIndex = Math.max(0, session.currentIndex - 1);
    else session.currentIndex = Math.min(session.entries.length - 1, session.currentIndex + 1);

    await bot.answerCallbackQuery(query.id);
    return showBrowseEntry(bot, query.message.chat.id, userId);
  }

  if (data === 'rart:back') {
    await bot.answerCallbackQuery(query.id);
    // Could re-show the main pool view — for now just acknowledge
    return bot.sendMessage(query.message.chat.id, '🔙 Use /raidart manage to see the pool again.');
  }

  if (data === 'rart:noop') return bot.answerCallbackQuery(query.id);
}

// Cleanup stale uploads every 5 min
setInterval(() => {
  const now = Date.now();
  for (const [key, val] of pendingUploads) {
    if (now - val.timestamp > 5 * 60 * 1000) pendingUploads.delete(key);
  }
}, 5 * 60 * 1000);

module.exports = {
  handleRaidArt,
  handleRaidArtCallback,
  handleRaidArtUpload,
  getRaidPoolCounts,
  pendingUploads,
};
