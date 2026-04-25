// bot/commands/remove.js
// /remove TICKER — remove a token listing so it can be re-submitted fresh
// Only the original submitter or admin can remove.

const { getListingByTicker, removeListing } = require('../services/listings');
const { supabase } = require('../lib/supabase');
const { getAdapter } = require('../adapters/telegram/singleton');
const { chan, asInteraction, compatActionsFromInlineKeyboard, guildFromChat, userFromId } = require('../adapters/telegram/compat');

const ADMIN_IDS = [parseInt(process.env.OWNER_USER_ID || '0', 10), parseInt(process.env.ADMIN_CHAT_ID || '0', 10)].filter(Boolean);

async function handleRemove(bot, msg, ticker) {
  if (ticker && typeof ticker !== 'string') ticker = String(ticker);
  if (!ticker) {
    return getAdapter().sendAnnouncement(chan(msg.chat.id), { text:
      '🗑️ *Remove a Token Listing*\n\n' +
      'Usage: `/remove TICKER`\n' +
      'Example: `/remove CROC`\n\n' +
      'This permanently removes the listing, votes, and art.\n' +
      'You can re-submit the same token fresh afterward.',
      raw: true
    });
  }

  const listing = await getListingByTicker(ticker);
  if (!listing) {
    return getAdapter().sendAnnouncement(chan(msg.chat.id), { text: `⚠️ No listing found for $${ticker.toUpperCase()}` });
  }

  // Check permission: original submitter or admin
  const isOwner = listing.telegram_user_id === msg.from.id;
  const isAdmin = ADMIN_IDS.includes(msg.from.id);

  if (!isOwner && !isAdmin) {
    return getAdapter().sendAnnouncement(chan(msg.chat.id), { text: `⚠️ Only the person who submitted $${listing.token_ticker} can remove it.` });
  }

  // Confirmation step
  const confirmKb = [
          [
            { text: '🗑️ Yes, Remove', callback_data: `remove_confirm_${listing.id}` },
            { text: '❌ Cancel', callback_data: 'remove_cancel' },
          ],
        ];
  await getAdapter().sendAnnouncement(chan(msg.chat.id), {
    text: `🗑️ *Remove $${listing.token_ticker}?*\n\n` +
    `This will permanently delete:\n` +
    `• The listing and all token data\n` +
    `• All votes (${listing.votes_today || 0} today, ${listing.votes_all_time || 0} all-time)\n` +
    `• All generated art cards\n` +
    `• Health score data\n\n` +
    `You can re-submit the same contract address afterward.\n\n` +
    `*This cannot be undone.*`,
    raw: true,
    actions: compatActionsFromInlineKeyboard(confirmKb),
  });
}

async function handleRemoveConfirm(bot, query, listingId) {
  const listing = await require('../services/listings').getListingById(listingId);
  if (!listing) {
    return getAdapter().replyEphemeral(asInteraction(query), { text: 'Listing not found.', raw: true });
  }

  // Re-check permission
  const isOwner = listing.telegram_user_id === query.from.id;
  const isAdmin = ADMIN_IDS.includes(query.from.id);

  if (!isOwner && !isAdmin) {
    return getAdapter().replyEphemeral(asInteraction(query), { text: 'Not authorized.', raw: true });
  }

  await getAdapter().replyEphemeral(asInteraction(query), { text: '🗑️ Removing...', raw: true });

  const result = await removeListing(listing.id);

  if (result.error) {
    return getAdapter().editMessage(chan(query.message.chat.id), String(query.message.message_id), { text: `⚠️ Failed to remove $${listing.token_ticker}. Try again.` });
  }

  await getAdapter().editMessage(chan(query.message.chat.id), String(query.message.message_id), {
    text: `✅ *$${listing.token_ticker} has been removed.*\n\n` +
    `You can re-submit this token anytime with /submit`,
    raw: true,
  });
}

async function handleRemoveCancel(bot, query) {
  await getAdapter().replyEphemeral(asInteraction(query), { text: 'Cancelled.', raw: true });
  await getAdapter().editMessage(chan(query.message.chat.id), String(query.message.message_id), { text: '❌ Remove cancelled.' });
}

module.exports = {
  handleRemove,
  handleRemoveConfirm,
  handleRemoveCancel,
};