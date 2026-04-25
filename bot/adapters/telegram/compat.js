/**
 * Telegram Adapter Compatibility Helpers
 *
 * Shared helpers for converting between legacy Telegram-format objects
 * (chat IDs, callback queries, inline keyboards) and the adapter's
 * platform-neutral types (Channel, Interaction, ActionRow).
 *
 * Used by refactored command/service files during Phase 1. Phase 2
 * will eliminate these as handlers are rewritten to consume
 * adapter types natively.
 */

'use strict';

/**
 * Build a platform-neutral Channel reference from a Telegram chat ID.
 * @param {number|string} chatId
 * @param {string} [type='group']
 * @returns {import('../interface').Channel}
 */
function chan(chatId, type = 'group') {
  return { platform: 'telegram', id: String(chatId), type };
}

/**
 * Build a platform-neutral Interaction from a Telegram callback_query.
 * @param {Object} query - Raw Telegram callback_query
 * @returns {import('../interface').Interaction}
 */
function asInteraction(query) {
  return {
    platform: 'telegram',
    id: query.id,
    type: 'callback_query',
    user: {
      platform: 'telegram',
      id: String(query.from.id),
      username: query.from.username,
      displayName: query.from.first_name,
    },
    channel: chan(query.message?.chat?.id || 0),
    messageId: query.message ? String(query.message.message_id) : undefined,
    customData: query.data || '',
    sourceMessage: query.message,
  };
}

/**
 * Convert a Telegram inline_keyboard array to adapter ActionRow[] format.
 * @param {Array<Array<Object>>} inline_keyboard
 * @returns {import('../interface').ActionRow[]|undefined}
 */
function compatActionsFromInlineKeyboard(inline_keyboard) {
  if (!inline_keyboard) return undefined;
  return inline_keyboard.map(row =>
    row.map(btn => ({
      id: btn.callback_data || btn.url || '',
      label: btn.text,
      style: btn.url ? 'link' : 'primary',
      url: btn.url,
    }))
  );
}

/**
 * Build a minimal Guild reference from a Telegram chat ID.
 * @param {number|string} chatId
 * @returns {import('../interface').Guild}
 */
function guildFromChat(chatId) {
  return { platform: 'telegram', id: String(chatId) };
}

/**
 * Build a minimal User reference from a Telegram user ID.
 * @param {number|string} userId
 * @returns {import('../interface').User}
 */
function userFromId(userId) {
  return { platform: 'telegram', id: String(userId) };
}

module.exports = {
  chan,
  asInteraction,
  compatActionsFromInlineKeyboard,
  guildFromChat,
  userFromId,
};
