// bot/commands/boost-sub.js
// /boost — community members can boost a group's subscription tier

const { supabase } = require('../lib/supabase');
const { getGroupTier, PRICING, REVENUE_WALLET, clearCache } = require('../lib/subscription');
const { findMatchingTransaction } = require('../lib/payment-match');

async function handleBoost(bot, msg) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const isGroup = msg.chat.type === 'group' || msg.chat.type === 'supergroup';

  if (!isGroup) {
    return bot.sendMessage(chatId, '⚠️ Use /boost in a group chat to boost that group\'s subscription.');
  }

  // Check if group has a token configured
  const { data: listing } = await supabase
    .from('token_listings')
    .select('id')
    .eq('group_chat_id', chatId.toString())
    .in('status', ['active', 'low_score'])
    .limit(1)
    .single();

  if (!listing) {
    return bot.sendMessage(chatId, '⚠️ No token configured in this group yet. Set up with /buybot first, then boost!');
  }

  const currentTier = await getGroupTier(chatId);
  const tierEmoji = { free: '🆓', standard: '⭐', premium: '👑' };
  const chatTitle = msg.chat.title || `Group ${chatId}`;

  try {
    await bot.sendMessage(userId,
      `🚀 <b>Boost ${chatTitle}</b>\n\n` +
      `Current group tier: ${tierEmoji[currentTier]} ${currentTier.charAt(0).toUpperCase() + currentTier.slice(1)}\n\n` +
      `You can boost this group's subscription!\n` +
      `The upgrade benefits the entire community.\n\n` +
      `⭐ <b>Standard — 0.5 SOL/month</b>\n` +
      `👑 <b>Premium — 1.0 SOL/month</b>`,
      {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [{ text: '⭐ Standard — 0.5 SOL', callback_data: `boost:standard:${chatId}` }],
            [{ text: '👑 Premium — 1.0 SOL', callback_data: `boost:premium:${chatId}` }],
            [{ text: '❌ Cancel', callback_data: 'boost:cancel' }],
          ],
        },
      }
    );
    await bot.sendMessage(chatId, '📩 Check your DMs — I sent you the boost options!');
  } catch (e) {
    await bot.sendMessage(chatId,
      '⚠️ I couldn\'t send you a DM. Please start a chat with me first: @KatapultLaunchBot'
    );
  }
}

async function handleBoostCallback(bot, query) {
  const data = query.data;
  const userId = query.from.id;

  if (data === 'boost:cancel') {
    return bot.editMessageText('❌ Boost cancelled.', {
      chat_id: query.message.chat.id,
      message_id: query.message.message_id,
    });
  }

  if (data.startsWith('boost:standard:') || data.startsWith('boost:premium:')) {
    const parts = data.split(':');
    const tier = parts[1];
    const chatId = parseInt(parts[2]);
    const amount = PRICING.group[tier].sol;
    const timestamp = Date.now();

    await bot.editMessageText(
      `💳 <b>Boost Payment — ${tier.charAt(0).toUpperCase() + tier.slice(1)} (${amount} SOL/month)</b>\n\n` +
      `Send <b>${amount} SOL</b> or more to:\n` +
      `<code>${REVENUE_WALLET}</code>\n\n` +
      `⚠️ Send from a wallet you control (not an exchange).\n\n` +
      `After sending, tap "Verify Payment" below.`,
      {
        chat_id: query.message.chat.id,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [{ text: '✅ Verify Payment', callback_data: `boostverify:${tier}:${chatId}:${timestamp}` }],
            [{ text: '❌ Cancel', callback_data: 'boost:cancel' }],
          ],
        },
      }
    );
    return bot.answerCallbackQuery(query.id);
  }

  if (data.startsWith('boostverify:')) {
    const parts = data.split(':');
    const tier = parts[1];
    const chatId = parseInt(parts[2]);
    const timestamp = parseInt(parts[3]);
    const expectedAmount = PRICING.group[tier].sol;

    await bot.answerCallbackQuery(query.id, { text: '🔍 Checking blockchain...' });
    await bot.editMessageText(
      '🔍 <b>Verifying payment on Solana...</b>',
      { chat_id: query.message.chat.id, message_id: query.message.message_id, parse_mode: 'HTML' }
    );

    const tx = await findMatchingTransaction({
      expectedAmount,
      afterTimestamp: timestamp - (30 * 60 * 1000),
      beforeTimestamp: Date.now(),
    });

    if (!tx) {
      await bot.editMessageText(
        '❌ <b>No matching transaction found.</b>\n\nWait a minute if you just sent it, then retry.',
        {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [
              [{ text: '🔄 Retry', callback_data: `boostverify:${tier}:${chatId}:${timestamp}` }],
              [{ text: '❌ Cancel', callback_data: 'boost:cancel' }],
            ],
          },
        }
      );
      return;
    }

    // Boosts always INSERT a new row (not upsert) — multiple boosts can coexist
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 30);

    await supabase
      .from('subscriptions')
      .insert({
        entity_type: 'group',
        entity_id: chatId,
        tier,
        paid_by: userId,
        tx_signature: tx.signature,
        amount_sol: expectedAmount,
        started_at: new Date().toISOString(),
        expires_at: expiresAt.toISOString(),
      });

    await supabase
      .from('subscription_history')
      .insert({
        entity_type: 'group',
        entity_id: chatId,
        tier,
        action: 'boost',
        paid_by: userId,
        tx_signature: tx.signature,
        amount_sol: expectedAmount,
      });

    clearCache('group', chatId);

    // Announce in group
    const { announceUpgrade } = require('../lib/upgrade-announcer');
    const prevTier = await getGroupTier(chatId);
    await announceUpgrade(bot, chatId, tier, prevTier, 'boost');

    const tierEmoji = tier === 'premium' ? '👑' : '⭐';
    const expiryStr = expiresAt.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });

    // Confirm in DM
    await bot.editMessageText(
      `✅ <b>Boost payment verified!</b>\n\nGroup boosted to ${tierEmoji} ${tier.charAt(0).toUpperCase() + tier.slice(1)} until ${expiryStr}.`,
      { chat_id: query.message.chat.id, message_id: query.message.message_id, parse_mode: 'HTML' }
    );

    // Announce in group
    const username = query.from.username ? `@${query.from.username}` : query.from.first_name;
    try {
      await bot.sendMessage(chatId,
        `🚀 <b>Group boosted to ${tierEmoji} ${tier.charAt(0).toUpperCase() + tier.slice(1)}!</b>\n\n` +
        `Boosted by: ${username} 🚀\n` +
        `New features unlocked for everyone!\n` +
        `Expires: ${expiryStr}\n\n` +
        `Thank you for supporting the community! 💎`,
        { parse_mode: 'HTML' }
      );
    } catch (e) { console.warn('[BOOST-SUB] boost announcement failed:', e.message); }
  }
}

module.exports = { handleBoost, handleBoostCallback };
