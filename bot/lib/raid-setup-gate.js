// bot/lib/raid-setup-gate.js
// Checks if a group has completed /raid setup before allowing raid commands.

const { supabase } = require('./supabase');

/**
 * Returns true if the group has completed raid setup.
 * @param {string} groupId - Telegram group chat ID
 * @returns {Promise<boolean>}
 */
async function isRaidSetup(groupId) {
  const { data } = await supabase
    .from('raid_config')
    .select('setup_complete')
    .eq('group_id', String(groupId))
    .single();

  return data?.setup_complete === true;
}

/**
 * Sends the "not set up" message and returns true (handled).
 * Call this in command handlers — if it returns true, bail out.
 */
async function requireRaidSetup(bot, chatId) {
  const ready = await isRaidSetup(chatId);
  if (ready) return false; // setup done, proceed

  await bot.sendMessage(chatId,
    '⚔️ <b>Raids aren\'t set up yet!</b>\n\n' +
    'An admin needs to run <code>/raid setup</code> to pick a theme and generate art before raids can start.',
    { parse_mode: 'HTML' }
  );
  return true; // blocked — caller should return
}

module.exports = { isRaidSetup, requireRaidSetup };
