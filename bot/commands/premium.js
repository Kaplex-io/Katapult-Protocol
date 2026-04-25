// bot/commands/premium.js
// /premium — user personal subscription payment flow (DM only)

const { supabase } = require('../lib/supabase');
const { getUserTier, PRICING, REVENUE_WALLET, clearCache } = require('../lib/subscription');
const { findMatchingTransaction } = require('../lib/payment-match');

async function handlePremium(bot, msg) {
  const userId = msg.from.id;

  if (msg.chat.type !== 'private') {
    return bot.sendMessage(msg.chat.id, '📩 Use /premium in DMs with me to manage your personal subscription.');
  }

  const currentTier = await getUserTier(userId);
  const tierEmoji = { free: '🆓', standard: '⭐', premium: '👑' };

  await bot.sendMessage(userId,
    `👤 <b>Personal Subscription</b>\n\n` +
    `Current tier: ${tierEmoji[currentTier]} ${currentTier.charAt(0).toUpperCase() + currentTier.slice(1)}\n\n` +
    `Choose your plan:\n\n` +
    `⭐ <b>Standard — 0.15 SOL/month</b>\n` +
    `• 15 art gens/day\n` +
    `• 10 video credits/week (6 scenes)\n` +
    `• No watermark\n` +
    `• Cat 1-3 art themes\n` +
    `• Credit packs available\n\n` +
    `👑 <b>Premium — 0.3 SOL/month</b>\n` +
    `• 30 art gens/day\n` +
    `• 30 video credits/week (all 9 scenes + Director mode)\n` +
    `• No watermark\n` +
    `• All art categories including multi-reference\n` +
    `• Priority queue`,
    {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [{ text: '⭐ Standard — 0.15 SOL', callback_data: 'usersub:standard' }],
          [{ text: '👑 Premium — 0.3 SOL', callback_data: 'usersub:premium' }],
          [{ text: '❌ Cancel', callback_data: 'usersub:cancel' }],
        ],
      },
    }
  );
}

async function handlePremiumCallback(bot, query) {
  const data = query.data;
  const userId = query.from.id;

  if (data === 'usersub:cancel') {
    return bot.editMessageText('❌ Cancelled.', {
      chat_id: query.message.chat.id,
      message_id: query.message.message_id,
    });
  }

  // Tier selection
  if (data === 'usersub:standard' || data === 'usersub:premium') {
    const tier = data.split(':')[1];
    const amount = PRICING.user[tier].sol;
    const timestamp = Date.now();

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
            [{ text: '✅ Verify Payment', callback_data: `usersubverify:${tier}:${timestamp}` }],
            [{ text: '❌ Cancel', callback_data: 'usersub:cancel' }],
          ],
        },
      }
    );
    return bot.answerCallbackQuery(query.id);
  }

  // Payment verification
  if (data.startsWith('usersubverify:')) {
    const parts = data.split(':');
    const tier = parts[1];
    const timestamp = parseInt(parts[2]);
    const expectedAmount = PRICING.user[tier].sol;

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
              [{ text: '🔄 Retry Verification', callback_data: `usersubverify:${tier}:${timestamp}` }],
              [{ text: '❌ Cancel', callback_data: 'usersub:cancel' }],
            ],
          },
        }
      );
      return;
    }

    const currentTier = await getUserTier(userId);

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 30);

    await supabase
      .from('subscriptions')
      .upsert({
        entity_type: 'user',
        entity_id: userId,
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
        entity_type: 'user',
        entity_id: userId,
        tier,
        previous_tier: currentTier,
        action: currentTier === 'free' ? 'upgrade' : 'renew',
        paid_by: userId,
        tx_signature: tx.signature,
        amount_sol: expectedAmount,
      });

    clearCache('user', userId);

    const tierEmoji = tier === 'premium' ? '👑' : '⭐';
    const expiryStr = expiresAt.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });

    await bot.editMessageText(
      `✅ <b>${tierEmoji} ${tier.charAt(0).toUpperCase() + tier.slice(1)} activated!</b>\n\n` +
      `Expires: ${expiryStr}\n\n` +
      `📌 <b>How it works:</b>\n` +
      `• In a group with Katapult → your commands use that group's token\n` +
      `• In DMs with me → specify any token ticker\n` +
      `• Your sub works in ALL groups where Katapult is active\n\n` +
      `Try: /art [ticker] to generate your first premium art!\n\n` +
      `💡 Want to upgrade your group too? Run /upgrade in any group for premium buy alerts, themes & gating.`,
      { chat_id: query.message.chat.id, message_id: query.message.message_id, parse_mode: 'HTML' }
    );

    // Video guide — show after subscription
    try {
      const weeklyCredits = tier === 'premium' ? 30 : 10;
      const sceneCount = tier === 'premium' ? '9 scenes' : '6 scenes';
      await bot.sendMessage(query.message.chat.id,
        `🎬 <b>Video Generation — Quick Guide</b>\n\n` +
        `You now have <b>${weeklyCredits} video credits/week</b> (${sceneCount}).\n\n` +
        `<b>Two ways to create videos:</b>\n\n` +
        `⚡ <b>/video</b> — Quick mode\n` +
        `Random scene + tier, generates instantly. Great for fast content.\n\n` +
        `🎬 <b>/video direct</b> — Director mode\n` +
        `Pick your scene + tier → preview the still (free) → animate if you like it (1 credit).\n\n` +
        `<b>How credits work:</b>\n` +
        `• Still previews are <b>free</b> — generate as many as you want\n` +
        `• Animating a still costs <b>1 credit</b>\n` +
        `• Credits reset every Monday\n` +
        `• Need more? Buy credit packs anytime\n\n` +
        `<i>Run /video in any group where Katapult is active to start!</i>`,
        { parse_mode: 'HTML' }
      );
    } catch (e) { console.warn('[PREMIUM] video guide msg failed:', e.message); }
  }
}

module.exports = { handlePremium, handlePremiumCallback };
