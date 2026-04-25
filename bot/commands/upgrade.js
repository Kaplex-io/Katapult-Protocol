// bot/commands/upgrade.js
// /upgrade — group admin subscription payment flow

const { supabase } = require('../lib/supabase');
const { isAdmin } = require('../lib/admin-check');
const { getGroupTier, PRICING, REVENUE_WALLET, clearCache } = require('../lib/subscription');
const { findMatchingTransaction } = require('../lib/payment-match');

// Track pending payments: `${userId}` -> { tier, chatId, timestamp, messageId }
const pendingPayments = new Map();

async function handleUpgrade(bot, msg) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const isGroup = msg.chat.type === 'group' || msg.chat.type === 'supergroup';

  if (!isGroup) {
    return bot.sendMessage(chatId, '⚠️ Use /upgrade in a group chat to upgrade that group\'s subscription.');
  }

  // Check user is admin
  const userIsAdmin = await isAdmin(bot, chatId, userId);
  if (!userIsAdmin) {
    return bot.sendMessage(chatId, '⚠️ Only group admins can upgrade. Ask your admin to run /upgrade.');
  }

  // Send DM with options
  const currentTier = await getGroupTier(chatId);
  const tierEmoji = { free: '🆓', standard: '⭐', premium: '👑' };
  const chatTitle = msg.chat.title || `Group ${chatId}`;

  try {
    await bot.sendMessage(userId,
      `🏢 <b>Group Subscription — ${chatTitle}</b>\n\n` +
      `Current tier: ${tierEmoji[currentTier]} ${currentTier.charAt(0).toUpperCase() + currentTier.slice(1)}\n\n` +
      `Choose your plan:\n\n` +
      `⭐ <b>Standard — 0.5 SOL/month</b>\n` +
      `• 3-tier buybot config\n` +
      `• Video alerts (6 standard scenes)\n` +
      `• 5 art gens/day <i>per member</i>\n` +
      `• Art pool: 20 per token\n` +
      `• No watermark\n\n` +
      `👑 <b>Premium — 1.0 SOL/month</b>\n` +
      `• 4-tier buybot config\n` +
      `• Video alerts (all 9 scenes + Director mode)\n` +
      `• 10 art gens/day <i>per member</i>\n` +
      `• Art pool: 100 per token\n` +
      `• No watermark\n` +
      `• Priority generation`,
      {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [{ text: '⭐ Standard — 0.5 SOL', callback_data: `upgrade:standard:${chatId}` }],
            [{ text: '👑 Premium — 1.0 SOL', callback_data: `upgrade:premium:${chatId}` }],
            [{ text: '❌ Cancel', callback_data: 'upgrade:cancel' }],
          ],
        },
      }
    );
    await bot.sendMessage(chatId, '📩 Check your DMs — I sent you the upgrade options!');
  } catch (e) {
    await bot.sendMessage(chatId,
      '⚠️ I couldn\'t send you a DM. Please start a chat with me first: @KatapultLaunchBot'
    );
  }
}

async function handleUpgradeCallback(bot, query) {
  const data = query.data;
  const userId = query.from.id;

  if (data === 'upgrade:cancel') {
    pendingPayments.delete(userId);
    return bot.editMessageText('❌ Upgrade cancelled.', {
      chat_id: query.message.chat.id,
      message_id: query.message.message_id,
    });
  }

  // Tier selection: upgrade:standard:chatId or upgrade:premium:chatId
  if (data.startsWith('upgrade:standard:') || data.startsWith('upgrade:premium:')) {
    const parts = data.split(':');
    const tier = parts[1];
    const chatId = parseInt(parts[2]);
    const amount = PRICING.group[tier].sol;
    const timestamp = Date.now();

    pendingPayments.set(userId, { tier, chatId, timestamp, entityType: 'group' });

    await bot.editMessageText(
      `💳 <b>Payment — ${tier.charAt(0).toUpperCase() + tier.slice(1)} (${amount} SOL/month)</b>\n\n` +
      `Send <b>${amount} SOL</b> or more to:\n` +
      `<code>${REVENUE_WALLET}</code>\n\n` +
      `⚠️ Send from a wallet you control (not an exchange).\n\n` +
      `After sending, tap "Verify Payment" below.\n` +
      `Payment window: 30 minutes.`,
      {
        chat_id: query.message.chat.id,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [{ text: '✅ Verify Payment', callback_data: `upgradeverify:${tier}:${chatId}:${timestamp}` }],
            [{ text: '❌ Cancel', callback_data: 'upgrade:cancel' }],
          ],
        },
      }
    );
    return bot.answerCallbackQuery(query.id);
  }

  // Payment verification
  if (data.startsWith('upgradeverify:')) {
    const parts = data.split(':');
    const tier = parts[1];
    const chatId = parseInt(parts[2]);
    const timestamp = parseInt(parts[3]);
    const expectedAmount = PRICING.group[tier].sol;

    await bot.answerCallbackQuery(query.id, { text: '🔍 Checking blockchain...' });
    await bot.editMessageText(
      '🔍 <b>Verifying payment on Solana...</b>\n\nThis may take up to 30 seconds.',
      { chat_id: query.message.chat.id, message_id: query.message.message_id, parse_mode: 'HTML' }
    );

    const tx = await findMatchingTransaction({
      expectedAmount,
      afterTimestamp: timestamp - (30 * 60 * 1000),
      beforeTimestamp: Date.now(),
    });

    if (!tx) {
      await bot.editMessageText(
        '❌ <b>No matching transaction found.</b>\n\n' +
        'Make sure you sent at least the right amount. If you just sent it, wait a minute and try again.',
        {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [
              [{ text: '🔄 Retry Verification', callback_data: `upgradeverify:${tier}:${chatId}:${timestamp}` }],
              [{ text: '❌ Cancel', callback_data: 'upgrade:cancel' }],
            ],
          },
        }
      );
      return;
    }

    // Fetch current tier for history
    const currentTier = await getGroupTier(chatId);

    // Activate subscription
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 30);

    await supabase
      .from('subscriptions')
      .upsert({
        entity_type: 'group',
        entity_id: chatId,
        tier,
        paid_by: userId,
        tx_signature: tx.signature,
        amount_sol: expectedAmount,
        started_at: new Date().toISOString(),
        expires_at: expiresAt.toISOString(),
        updated_at: new Date().toISOString(),
      }, { onConflict: 'entity_type,entity_id' });

    await supabase
      .from('subscription_history')
      .insert({
        entity_type: 'group',
        entity_id: chatId,
        tier,
        previous_tier: currentTier,
        action: currentTier === 'free' ? 'upgrade' : 'renew',
        paid_by: userId,
        tx_signature: tx.signature,
        amount_sol: expectedAmount,
      });

    clearCache('group', chatId);
    pendingPayments.delete(userId);

    // Announce in group
    const { announceUpgrade } = require('../lib/upgrade-announcer');
    await announceUpgrade(bot, chatId, tier, currentTier, 'payment');

    const tierEmoji = tier === 'premium' ? '👑' : '⭐';
    const expiryStr = expiresAt.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });

    // Confirm in DM
    await bot.editMessageText(
      `✅ <b>Payment verified!</b>\n\nGroup upgraded to ${tierEmoji} ${tier.charAt(0).toUpperCase() + tier.slice(1)}.\nExpires: ${expiryStr}`,
      { chat_id: query.message.chat.id, message_id: query.message.message_id, parse_mode: 'HTML' }
    );

    // Cross-sell personal subscription
    try {
      await bot.sendMessage(query.message.chat.id,
        `💡 <b>Did you know?</b>\n\n` +
        `You can also get a personal subscription for unlimited art in ANY group.\n\n` +
        `⭐ Standard: 15 art/day · 10 videos/week · 0.15 SOL/mo\n` +
        `👑 Premium: 30 art/day · 30 videos/week · all 9 scenes · 0.3 SOL/mo\n\n` +
        `Use /premium to explore.`,
        { parse_mode: 'HTML' }
      );
    } catch (e) { console.warn('[UPGRADE] cross-sell msg failed:', e.message); }

    // Announce in group
    const username = query.from.username ? `@${query.from.username}` : query.from.first_name;
    try {
      await bot.sendMessage(chatId,
        `🎉 <b>Upgraded to ${tierEmoji} ${tier.charAt(0).toUpperCase() + tier.slice(1)}!</b>\n\n` +
        `Expires: ${expiryStr}\n` +
        `Paid by: ${username}\n\n` +
        `Thank you for supporting your community! 💎`,
        { parse_mode: 'HTML' }
      );
    } catch (e) { console.warn('[UPGRADE] upgrade announcement failed:', e.message); }
  }
}

module.exports = { handleUpgrade, handleUpgradeCallback };
