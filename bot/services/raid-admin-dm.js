// bot/services/raid-admin-dm.js
// Admin DM flow for live raid editing.
// Admin taps "Edit Raid" on raid card → bot DMs admin with control menu.

const { supabase } = require('../lib/supabase');
const { isAdmin } = require('../lib/admin-check');

/**
 * Send admin control DM for an active raid
 * @param {Object} bot
 * @param {Object} query - callback query from "Edit Raid" button
 * @param {string} raidId
 */
async function sendAdminControls(bot, query, raidId) {
  const chatId = query.message.chat.id;
  const userId = query.from.id;

  const admin = await isAdmin(bot, chatId, userId);
  if (!admin) {
    return bot.answerCallbackQuery(query.id, { text: 'Admin only.' });
  }

  await bot.answerCallbackQuery(query.id);

  const { data: raid } = await supabase
    .from('raid_events')
    .select('*')
    .eq('id', raidId)
    .single();

  if (!raid || raid.status !== 'active') {
    return bot.sendMessage(userId, '⚠️ This raid is no longer active.');
  }

  const ticker = raid.ticker || 'TOKEN';
  const thresholds = raid.thresholds || {};
  const refire = raid.refire_interval_seconds || 300;

  let text = `🎯 <b>RAID CONTROLS — $${ticker}</b>\n\n`;
  text += `Current thresholds:\n`;
  text += `  👍 Likes: ${thresholds.likes || 'none'}\n`;
  text += `  🔁 Reposts: ${thresholds.reposts || 'none'}\n`;
  text += `  💬 Replies: ${thresholds.replies || 'none'}\n`;
  text += `  👁 Views: ${thresholds.views || 'none'}\n\n`;
  text += `Refire: every ${Math.round(refire / 60)}m\n`;

  const remaining = Math.max(0, new Date(raid.expires_at).getTime() - Date.now());
  text += `Time left: ${Math.ceil(remaining / 60000)}m`;

  const buttons = {
    inline_keyboard: [
      [{ text: '📊 Adjust Thresholds', callback_data: `radm_thresh:${raidId}` }],
      [
        { text: '⏱ 1m', callback_data: `radm_refire:${raidId}:60` },
        { text: '3m', callback_data: `radm_refire:${raidId}:180` },
        { text: '5m', callback_data: `radm_refire:${raidId}:300` },
        { text: '10m', callback_data: `radm_refire:${raidId}:600` },
        { text: '15m', callback_data: `radm_refire:${raidId}:900` },
      ],
      [
        { text: '➕ +30m', callback_data: `radm_extend:${raidId}:1800` },
        { text: '+1hr', callback_data: `radm_extend:${raidId}:3600` },
        { text: '+2hr', callback_data: `radm_extend:${raidId}:7200` },
      ],
      [{ text: '⏹ Stop Raid', callback_data: `radm_stop:${raidId}` }],
    ],
  };

  try {
    await bot.sendMessage(userId, text, { parse_mode: 'HTML', reply_markup: buttons });
  } catch (e) {
    await bot.sendMessage(chatId, '⚠️ I couldn\'t DM you. Start a chat with me first: @KatapultLaunchBot');
  }
}

/**
 * Handle admin DM callbacks
 */
async function handleAdminDmCallback(bot, query) {
  const data = query.data;
  const chatId = query.message.chat.id;
  await bot.answerCallbackQuery(query.id);

  // Refire interval change
  if (data.startsWith('radm_refire:')) {
    const parts = data.split(':');
    const raidId = parts[1];
    const seconds = parseInt(parts[2]);
    await supabase
      .from('raid_events')
      .update({ refire_interval_seconds: seconds })
      .eq('id', raidId);
    return bot.sendMessage(chatId, `⏱ Refire interval set to ${Math.round(seconds / 60)} minutes.`);
  }

  // Extend timer
  if (data.startsWith('radm_extend:')) {
    const parts = data.split(':');
    const raidId = parts[1];
    const addSeconds = parseInt(parts[2]);
    const { data: raid } = await supabase
      .from('raid_events')
      .select('expires_at')
      .eq('id', raidId)
      .single();
    if (raid) {
      const newExpiry = new Date(new Date(raid.expires_at).getTime() + addSeconds * 1000);
      await supabase
        .from('raid_events')
        .update({ expires_at: newExpiry.toISOString() })
        .eq('id', raidId);
      return bot.sendMessage(chatId, `➕ Timer extended by ${Math.round(addSeconds / 60)} minutes.`);
    }
  }

  // Stop raid
  if (data.startsWith('radm_stop:')) {
    const raidId = data.split(':')[1];
    // Mark stopped — the engine's expire handler will pick this up
    await supabase
      .from('raid_events')
      .update({ status: 'stopped' })
      .eq('id', raidId);
    return bot.sendMessage(chatId, '⏹ Raid stopped. Closing card will post shortly.');
  }

  // Threshold adjustment menu
  if (data.startsWith('radm_thresh:')) {
    const raidId = data.split(':')[1];
    const { data: raid } = await supabase
      .from('raid_events')
      .select('thresholds, ticker')
      .eq('id', raidId)
      .single();
    if (!raid) return;

    const t = raid.thresholds || {};
    let text = `📊 <b>Adjust Thresholds — $${raid.ticker || 'TOKEN'}</b>\n\n`;
    text += `👍 Likes: ${t.likes || 0}\n`;
    text += `🔁 Reposts: ${t.reposts || 0}\n`;
    text += `💬 Replies: ${t.replies || 0}\n`;
    text += `👁 Views: ${t.views || 0}\n`;

    const buttons = {
      inline_keyboard: [
        [
          { text: '👍 −10', callback_data: `radm_th:${raidId}:likes:-10` },
          { text: '👍 +10', callback_data: `radm_th:${raidId}:likes:10` },
          { text: '👍 +50', callback_data: `radm_th:${raidId}:likes:50` },
        ],
        [
          { text: '🔁 −5', callback_data: `radm_th:${raidId}:reposts:-5` },
          { text: '🔁 +5', callback_data: `radm_th:${raidId}:reposts:5` },
          { text: '🔁 +25', callback_data: `radm_th:${raidId}:reposts:25` },
        ],
        [
          { text: '💬 −5', callback_data: `radm_th:${raidId}:replies:-5` },
          { text: '💬 +5', callback_data: `radm_th:${raidId}:replies:5` },
          { text: '💬 +25', callback_data: `radm_th:${raidId}:replies:25` },
        ],
        [
          { text: '👁 −1K', callback_data: `radm_th:${raidId}:views:-1000` },
          { text: '👁 +1K', callback_data: `radm_th:${raidId}:views:1000` },
          { text: '👁 +5K', callback_data: `radm_th:${raidId}:views:5000` },
        ],
        [{ text: '↩️ Back', callback_data: `radm_back:${raidId}` }],
      ],
    };

    return bot.editMessageText(text, {
      chat_id: chatId,
      message_id: query.message.message_id,
      parse_mode: 'HTML',
      reply_markup: buttons,
    });
  }

  // Threshold value change
  if (data.startsWith('radm_th:')) {
    const parts = data.split(':');
    const raidId = parts[1];
    const metric = parts[2];
    const delta = parseInt(parts[3]);
    const { data: raid } = await supabase
      .from('raid_events')
      .select('thresholds')
      .eq('id', raidId)
      .single();
    if (!raid) return;

    const t = raid.thresholds || {};
    t[metric] = Math.max(0, (t[metric] || 0) + delta);
    await supabase
      .from('raid_events')
      .update({ thresholds: t })
      .eq('id', raidId);

    // Re-render threshold menu
    return handleAdminDmCallback(bot, { ...query, data: `radm_thresh:${raidId}` });
  }

  // Back to main controls
  if (data.startsWith('radm_back:')) {
    const raidId = data.split(':')[1];
    return sendAdminControls(bot, { ...query, message: query.message }, raidId);
  }
}

module.exports = { sendAdminControls, handleAdminDmCallback };
