// bot/commands/promote.js
// /promote TICKER — buy ad slots on Katapult
//
// /promote TICKER → shows 3 slot options with prices
// /promote TICKER confirm SLOT_TYPE TX_HASH → confirms payment

const { supabase } = require('../lib/supabase');
const { getListingByTicker } = require('../services/listings');
const { getOrCreateUser } = require('../services/users');
const { getAllPrices, purchaseSlot, confirmPayment, getActiveSlot, getNextAvailableTime } = require('../services/ad-engine');

const RECEIVING_WALLET = process.env.RECEIVING_WALLET;
const ADMIN_IDS = [parseInt(process.env.OWNER_USER_ID || '0', 10), parseInt(process.env.ADMIN_CHAT_ID || '0', 10)].filter(Boolean);

// Track pending purchases per user
const pendingPurchases = new Map();

async function handlePromote(bot, msg, args) {
  if (!args || args.length === 0) {
    return bot.sendMessage(msg.chat.id,
      '📢 *Promote Your Token*\n\n' +
      'Get your token in front of every Katapult user.\n\n' +
      'Usage: `/promote TICKER`\n' +
      'Example: `/promote CROC`',
      { parse_mode: 'Markdown' }
    );
  }

  const ticker = args[0].toUpperCase().replace(/^\$/, '');

  // Confirm flow: /promote TICKER confirm SLOT_TYPE TX_HASH
  if (args[1]?.toLowerCase() === 'confirm') {
    return handleConfirm(bot, msg, ticker, args[2], args[3]);
  }

  const user = await getOrCreateUser(msg.from);
  if (!user) return bot.sendMessage(msg.chat.id, '⚠️ Please /start first.');

  const listing = await getListingByTicker(ticker);
  if (!listing) {
    return bot.sendMessage(msg.chat.id, `⚠️ No listing found for $${ticker}`);
  }

  // Get current prices
  const prices = await getAllPrices();

  // Check slot availability
  const voteStatus = await getSlotStatus('vote_button');
  const briefStatus = await getSlotStatus('brief_spotlight');
  const promoStatus = await getSlotStatus('channel_promo');

  const text =
    `📢 *Promote $${ticker}*\n\n` +
    `Choose an ad slot:\n\n` +
    `${prices.vote_button.emoji} *${prices.vote_button.name}*\n` +
    `${prices.vote_button.desc}\n` +
    `💰 ${prices.vote_button.sol} SOL / ${prices.vote_button.defaultHours}h\n` +
    `${voteStatus}\n\n` +
    `${prices.brief_spotlight.emoji} *${prices.brief_spotlight.name}*\n` +
    `${prices.brief_spotlight.desc}\n` +
    `💰 ${prices.brief_spotlight.sol} SOL / per brief\n` +
    `${briefStatus}\n\n` +
    `${prices.channel_promo.emoji} *${prices.channel_promo.name}*\n` +
    `${prices.channel_promo.desc}\n` +
    `💰 ${prices.channel_promo.sol} SOL / post\n` +
    `${promoStatus}`;

  const keyboard = {
    inline_keyboard: [
      [
        { text: `🗳 Vote Button — ${prices.vote_button.sol} SOL`, callback_data: `promo_${ticker}_vote_button` },
      ],
      [
        { text: `📰 Brief Spotlight — ${prices.brief_spotlight.sol} SOL`, callback_data: `promo_${ticker}_brief_spotlight` },
      ],
      [
        { text: `📢 Channel Promo — ${prices.channel_promo.sol} SOL`, callback_data: `promo_${ticker}_channel_promo` },
      ],
    ],
  };

  return bot.sendMessage(msg.chat.id, text, {
    parse_mode: 'Markdown',
    reply_markup: keyboard,
  });
}

async function handlePromoCallback(bot, query, ticker, slotType) {
  const user = await getOrCreateUser(query.from);
  if (!user) {
    return bot.answerCallbackQuery(query.id, { text: 'Please /start first', show_alert: true });
  }

  const listing = await getListingByTicker(ticker);
  if (!listing) {
    return bot.answerCallbackQuery(query.id, { text: 'Token not found', show_alert: true });
  }

  await bot.answerCallbackQuery(query.id);

  // Create pending purchase
  const result = await purchaseSlot(slotType, listing.id, query.from.id,
    `Check out $${ticker}`,
    `https://t.me/KatapultLaunchBot?start=vote`
  );

  if (result.error) {
    return bot.sendMessage(query.message.chat.id, `⚠️ ${result.error}`);
  }

  // Store pending purchase for this user
  pendingPurchases.set(query.from.id, {
    adSlotId: result.id,
    ticker,
    slotType,
    price: result.price,
    createdAt: Date.now(),
  });

  let queueNote = '';
  if (result.isQueued) {
    queueNote = `\n\n⏳ *Queued* — current slot expires in ~${result.waitHours}h. Your ad will activate automatically after.`;
  }

  const text =
    `💰 *Purchase: ${getSlotLabel(slotType)}*\n\n` +
    `Token: $${ticker}\n` +
    `Price: *${result.price} SOL*\n` +
    `Duration: ${result.isQueued ? `Starts in ~${result.waitHours}h` : 'Starts immediately'}\n\n` +
    `Send *${result.price} SOL* or more to:\n` +
    `\`${RECEIVING_WALLET}\`\n\n` +
    `Then run:\n` +
    `\`/promote ${ticker} confirm ${slotType} YOUR_TX_HASH\`` +
    queueNote;

  await bot.editMessageText(text, {
    chat_id: query.message.chat.id,
    message_id: query.message.message_id,
    parse_mode: 'Markdown',
  });
}

async function handleConfirm(bot, msg, ticker, slotType, txHash) {
  if (!slotType || !txHash) {
    return bot.sendMessage(msg.chat.id,
      '⚠️ Usage: `/promote TICKER confirm SLOT_TYPE TX_HASH`\n\n' +
      'Example: `/promote CROC confirm vote_button 5abc...xyz`',
      { parse_mode: 'Markdown' }
    );
  }

  // Find pending purchase
  const pending = pendingPurchases.get(msg.from.id);
  if (!pending || pending.ticker !== ticker || pending.slotType !== slotType) {
    // Try to find by listing
    const listing = await getListingByTicker(ticker);
    if (!listing) return bot.sendMessage(msg.chat.id, `⚠️ No listing found for $${ticker}`);

    const { data: slot } = await supabase
      .from('ad_slots')
      .select('id')
      .eq('listing_id', listing.id)
      .eq('slot_type', slotType)
      .eq('buyer_telegram_id', String(msg.from.id))
      .eq('status', 'pending')
      .order('created_at', { ascending: false })
      .limit(1)
      .single();

    if (!slot) {
      return bot.sendMessage(msg.chat.id, '⚠️ No pending purchase found. Run `/promote ' + ticker + '` first.', { parse_mode: 'Markdown' });
    }

    const result = await confirmPayment(slot.id, txHash);
    return handleConfirmResult(bot, msg, ticker, slotType, result);
  }

  const result = await confirmPayment(pending.adSlotId, txHash);
  pendingPurchases.delete(msg.from.id);
  return handleConfirmResult(bot, msg, ticker, slotType, result);
}

async function handleConfirmResult(bot, msg, ticker, slotType, result) {
  if (result.error) {
    return bot.sendMessage(msg.chat.id, `❌ ${result.error}`);
  }

  const statusText = result.activated
    ? '✅ *Your ad is LIVE!*'
    : '⏳ *Payment confirmed — ad is queued!*\n\nIt will activate automatically when the current slot expires.';

  await bot.sendMessage(msg.chat.id,
    `${statusText}\n\n` +
    `📢 ${getSlotLabel(slotType)} for $${ticker}\n` +
    `Tx: \`${result.slot.tx_hash || 'confirmed'}\``,
    { parse_mode: 'Markdown' }
  );

  // Notify admin of new ad purchase
  try {
    const adminId = parseInt(process.env.OWNER_USER_ID || '0', 10);
    await bot.sendMessage(adminId,
      `💰 *New Ad Purchase!*\n\n` +
      `Buyer: ${msg.from.username ? '@' + msg.from.username : msg.from.first_name}\n` +
      `Token: $${ticker}\n` +
      `Slot: ${getSlotLabel(slotType)}\n` +
      `Amount: ${result.slot.amount_sol} SOL\n` +
      `Status: ${result.activated ? 'LIVE' : 'QUEUED'}`,
      { parse_mode: 'Markdown' }
    ).catch(e => console.warn('[PROMOTE] activation notification failed:', e.message));
  } catch (e) {
    console.error('[PROMOTE] Slot activation notification failed:', e.message);
    await bot.sendMessage(chatId, '⚠️ Promotion may not have activated correctly. Contact admin.').catch(e => console.warn('[PROMOTE] error notification failed:', e.message));
  }

  // If channel promo — post it now
  if (slotType === 'channel_promo' && result.activated) {
    try {
      const listing = await getListingByTicker(ticker);
      if (listing) {
        await postChannelPromo(bot, listing, result.slot);
      }
    } catch (e) {
      console.error('[PROMO] Channel promo post failed:', e.message);
    }
  }
}

async function postChannelPromo(bot, listing, slot) {
  const channelId = process.env.TRENDING_CHANNEL_ID || '@KatapultTrending';

  // Get health data
  let score = null, holders = null, liquidity = null;
  try {
    const { data: health } = await supabase
      .from('token_health')
      .select('katapult_score, holder_count, liquidity_usd')
      .eq('listing_id', listing.id)
      .single();
    if (health) {
      score = health.katapult_score;
      holders = health.holder_count;
      liquidity = health.liquidity_usd;
    }
  } catch (e) {
    console.error('[PROMOTE] Channel promo data fetch failed:', e.message);
  }

  const fmt = (n) => {
    if (!n) return '—';
    if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
    if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
    return String(n);
  };

  let text = `⚡ *SPONSORED — $${listing.token_ticker}*\n\n`;
  text += `${listing.token_name}\n\n`;
  const details = [];
  if (score) details.push(`📊 KS: ${score}/100`);
  if (holders) details.push(`👥 ${fmt(holders)} holders`);
  if (liquidity) details.push(`💧 $${fmt(liquidity)} liq`);
  if (details.length > 0) text += details.join(' · ') + '\n\n';
  text += `_Promoted on Katapult_`;

  await bot.sendMessage(channelId, text, {
    parse_mode: 'Markdown',
    reply_markup: {
      inline_keyboard: [
        [
          { text: `🗳 Vote for $${listing.token_ticker}`, url: 'https://t.me/KatapultLaunchBot?start=vote' },
          { text: '📊 Score', url: 'https://t.me/KatapultLaunchBot' },
        ],
      ],
    },
  });
}

// Helper
async function getSlotStatus(slotType) {
  const active = await getActiveSlot(slotType);
  if (!active) return '🟢 Available now';
  const hoursLeft = Math.max(0, Math.round((new Date(active.expires_at) - Date.now()) / (1000 * 60 * 60)));
  const ticker = active.token_listings?.token_ticker || '???';
  return `🔴 Taken by $${ticker} (${hoursLeft}h left) — you'll be queued`;
}

function getSlotLabel(slotType) {
  const labels = {
    vote_button: '🗳 Vote Card Button',
    brief_spotlight: '📰 Brief Spotlight',
    channel_promo: '📢 Channel Promo',
  };
  return labels[slotType] || slotType;
}

module.exports = {
  handlePromote,
  handlePromoCallback,
  postChannelPromo,
};