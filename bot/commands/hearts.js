// bot/commands/hearts.js
// Heart system — community art curation
//
// ❤️ button on /art cards → community votes → threshold reached → card enters vote pool
// One heart per user per card. Token owner or admin can set threshold.

const { supabase } = require('../lib/supabase');
const { getListingByTicker } = require('../services/listings');
const { getGroupTier, getArtPoolLimit } = require('../lib/subscription');

const ADMIN_IDS = [parseInt(process.env.OWNER_USER_ID || '0', 10), parseInt(process.env.ADMIN_CHAT_ID || '0', 10)].filter(Boolean);
const DEFAULT_THRESHOLD = 3;

// ============================================
// HANDLE HEART BUTTON TAP
// ============================================

async function handleHeartCallback(bot, query, promoCardId) {
  const userId = query.from.id;
  const username = query.from.username || query.from.first_name || 'Anon';

  // Check if already hearted
  const { data: existing } = await supabase
    .from('card_hearts')
    .select('id')
    .eq('promo_card_id', promoCardId)
    .eq('telegram_user_id', userId)
    .single();

  if (existing) {
    return bot.answerCallbackQuery(query.id, { text: '🔥 Already fired!', show_alert: false });
  }

  // Insert heart
  const { error: heartError } = await supabase
    .from('card_hearts')
    .insert({ promo_card_id: promoCardId, telegram_user_id: userId });

  if (heartError) {
    console.error('[HEARTS] Insert failed:', heartError.message);
    return bot.answerCallbackQuery(query.id, { text: 'Failed to fire. Try again.', show_alert: true });
  }

  // Get updated heart count
  const { count: heartCount } = await supabase
    .from('card_hearts')
    .select('*', { count: 'exact', head: true })
    .eq('promo_card_id', promoCardId);

  // Update hearts count on promo_cards
  await supabase
    .from('promo_cards')
    .update({ hearts: heartCount || 1 })
    .eq('id', promoCardId);

  // Check if threshold reached
  const { data: card } = await supabase
    .from('promo_cards')
    .select('listing_id, in_vote_pool, creator_username')
    .eq('id', promoCardId)
    .single();

  if (card && !card.in_vote_pool) {
    // Get threshold for this token
    const { data: listing } = await supabase
      .from('token_listings')
      .select('heart_threshold, token_ticker')
      .eq('id', card.listing_id)
      .single();

    const threshold = listing?.heart_threshold || DEFAULT_THRESHOLD;

    if (heartCount >= threshold) {
      // Check pool capacity before auto-adding
      const chatId = query.message.chat.id;
      const groupTier = await getGroupTier(chatId);
      const maxPool = getArtPoolLimit(groupTier);
      const { count: currentPool } = await supabase
        .from('promo_cards')
        .select('*', { count: 'exact', head: true })
        .eq('listing_id', card.listing_id)
        .eq('card_type', 'art_command')
        .eq('in_vote_pool', true);

      if ((currentPool || 0) >= maxPool) {
        // Pool full — fire counts, but card doesn't auto-enter pool
        await bot.answerCallbackQuery(query.id, { text: `🔥 ${heartCount} fires! Pool is full — admin can swap via /art manage`, show_alert: true });
        try {
          const upgradeNote = groupTier === 'free' ? '\n💡 /upgrade to expand the pool.' : '';
          await bot.sendMessage(chatId,
            `🔥 This art hit ${heartCount} fires but the pool is full (${currentPool}/${maxPool})!\n` +
            `Admin can swap it in via /art manage.${upgradeNote}`,
            { parse_mode: 'Markdown' }
          );
        } catch (e) { console.warn('[HEARTS] pool full notification failed:', e.message); }
        return;
      }

      // Pool has space — add to vote pool
      await supabase
        .from('promo_cards')
        .update({
          in_vote_pool: true,
          added_to_pool_at: new Date().toISOString(),
        })
        .eq('id', promoCardId);

      await bot.answerCallbackQuery(query.id, { text: `🎉 ${heartCount} fires! Card added to vote pool!`, show_alert: true });

      const credit = card.creator_username ? `\n🎨 Created by @${card.creator_username.replace(/_/g, '\\_')}` : '';
      await bot.sendMessage(chatId,
        `🏆 *Community Pick — Added to Vote Pool!*\n\n` +
        `$${listing.token_ticker} just got a new vote card!` +
        `${credit}\n\n` +
        `🔥 ${heartCount}/${threshold} fires — community approved\n` +
        `This art will now rotate when people vote for $${listing.token_ticker}`,
        {
          parse_mode: 'Markdown',
          reply_markup: {
            inline_keyboard: [
              [{ text: `🗳 Vote for $${listing.token_ticker}`, callback_data: `vote_${card.listing_id}` }],
              [{ text: '🎨 Create More Art', callback_data: `artmenu_${listing.token_ticker}` }],
            ],
          },
        }
      );
      return;
    }
  }

    await bot.answerCallbackQuery(query.id, { text: `🔥 ${heartCount} fires!`, show_alert: false });


  // Update inline keyboard with new heart count
  try {
    const currentMarkup = query.message.reply_markup;
    if (currentMarkup && currentMarkup.inline_keyboard) {
      const newKeyboard = currentMarkup.inline_keyboard.map(row =>
        row.map(btn => {
          if (btn.callback_data && btn.callback_data.startsWith('heart_')) {
            return { ...btn, text: `🔥 ${heartCount} Fire` };
          }
          return btn;
        })
      );

      await bot.editMessageReplyMarkup(
        { inline_keyboard: newKeyboard },
        { chat_id: query.message.chat.id, message_id: query.message.message_id }
      );
    }
  } catch (e) {
    // Retry once on failure
    try {
      await new Promise(r => setTimeout(r, 500));
      const currentMarkup = query.message.reply_markup;
      if (currentMarkup?.inline_keyboard) {
        const retryKeyboard = currentMarkup.inline_keyboard.map(row =>
          row.map(btn => {
            if (btn.callback_data?.startsWith('heart_')) {
              return { ...btn, text: `🔥 ${heartCount} Fire` };
            }
            return btn;
          })
        );
        await bot.editMessageReplyMarkup(
          { inline_keyboard: retryKeyboard },
          { chat_id: query.message.chat.id, message_id: query.message.message_id }
        );
      }
    } catch (e2) {
      // Truly failed — user sees stale count but DB is correct
    }
  }
}

// ============================================
// /threshold TICKER NUMBER — set heart threshold
// ============================================

async function handleThreshold(bot, msg, args) {
  if (!args || args.length < 2) {
    return bot.sendMessage(msg.chat.id,
      '⚙️ *Set Fire Threshold*\n\n' +
      'Usage: `/threshold TICKER NUMBER`\n' +
      'Example: `/threshold CROC 5`\n\n' +
      'Art cards need this many 🔥 to enter the vote pool.\n' +
      'Default: ' + DEFAULT_THRESHOLD,
      { parse_mode: 'Markdown' }
    );
  }

  const ticker = args[0].toUpperCase();
  const threshold = parseInt(args[1]);

  if (isNaN(threshold) || threshold < 1 || threshold > 100) {
    return bot.sendMessage(msg.chat.id, '⚠️ Threshold must be between 1 and 100.');
  }

  const listing = await getListingByTicker(ticker);
  if (!listing) {
    return bot.sendMessage(msg.chat.id, `⚠️ No listing found for $${ticker}`);
  }

  // Check permission: token owner or admin
  const isOwner = listing.telegram_user_id === msg.from.id;
  const isAdmin = ADMIN_IDS.includes(msg.from.id);

  if (!isOwner && !isAdmin) {
    return bot.sendMessage(msg.chat.id, `⚠️ Only the token owner or admin can change the threshold.`);
  }

  const { error } = await supabase
    .from('token_listings')
    .update({ heart_threshold: threshold })
    .eq('id', listing.id);

  if (error) {
    return bot.sendMessage(msg.chat.id, '⚠️ Failed to update threshold. Try again.');
  }

  await bot.sendMessage(msg.chat.id,
    `✅ Fire threshold for $${ticker} set to *${threshold}*.\n\n` +
    `Art cards need ${threshold} 🔥 to enter the vote pool.`,
    { parse_mode: 'Markdown' }
  );
}

module.exports = {
  handleHeartCallback,
  handleThreshold,
};