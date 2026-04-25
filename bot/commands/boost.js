// bot/commands/boost.js
// /boost — competitive trending system with decay
//
// Boost adds points to your token. Points decay (12h half-life).
// Top 5 tokens by score appear in 🔥 TRENDING on the leaderboard.
// Boost as many times as you want — it's a competition.

const {
  getTrendingTokens,
  getTokenBoostScore,
  isTxUsed,
  verifySolanaTransaction,
  activateBoost,
  BOOST_TIERS,
  TRENDING_SLOTS,
  HALF_LIFE_HOURS,
  POINTS_PER_SOL,
  RECEIVING_WALLET
} = require('../services/boosts');
const { checkBoostEvents, isDethroneActive, DETHRONE_MULTIPLIER } = require('../services/boost-events');
const { getListingsByGroup, getLeaderboard } = require('../services/listings');
const { supabase } = require('../lib/supabase');

// Pending boost tier selections: { `${userId}:${ticker}` → { tier, timestamp } }
const pendingBoostTier = new Map();

// Auto-cleanup stale selections after 10 min
setInterval(() => {
  const now = Date.now();
  for (const [key, val] of pendingBoostTier) {
    if (now - val.timestamp > 10 * 60 * 1000) pendingBoostTier.delete(key);
  }
}, 60 * 1000);

async function handleBoost(bot, msg, args) {
  const chatId = msg.chat.id;
  const userId = msg.from.id.toString();

  // /boost with no args — show trending info
  if (!args || args.length === 0) {
    return showBoostInfo(bot, chatId);
  }

  // /boost TICKER — show tier picker
  if (args.length === 1) {
    const ticker = args[0].toUpperCase();
    return showBoostTierPicker(bot, chatId, ticker);
  }

  // /boost TICKER TX_HASH — activate boost
  const ticker = args[0].toUpperCase();
  const txHash = args[1];

  // Validate tx hash format
  if (txHash.length < 80 || txHash.length > 100) {
    return bot.sendMessage(chatId, '❌ That doesn\'t look like a valid Solana transaction signature.');
  }

  // Look up which tier user selected (default to cheapest)
  const tierKey = `${userId}:${ticker}`;
  const selected = pendingBoostTier.get(tierKey);
  const tier = selected ? selected.tier : BOOST_TIERS[0];

  // Find the token
  const { data: listing, error: listErr } = await supabase
    .from('token_listings')
    .select('id, token_ticker, token_name')
    .ilike('token_ticker', ticker)
    .limit(1)
    .single();

  if (listErr || !listing) {
    return bot.sendMessage(chatId, `❌ Token *${ticker}* not found. Submit it first with /submit.`, { parse_mode: 'Markdown' });
  }

  // Check if tx hash already used
  const txUsed = await isTxUsed(txHash);
  if (txUsed) {
    return bot.sendMessage(chatId, '❌ This transaction has already been used.');
  }

  // Verify on-chain
  const verifyMsg = await bot.sendMessage(chatId, '🔍 Verifying transaction on Solana...');
  const verification = await verifySolanaTransaction(txHash, tier.sol);

  if (!verification.valid) {
    return bot.editMessageText(
      `❌ Verification failed: ${verification.error}`,
      { chat_id: chatId, message_id: verifyMsg.message_id }
    );
  }

  // Check dethrone bonus — 1.5x points if king held #1 for 12+ hours
  const dethrone = isDethroneActive();
  let effectiveAmount = verification.amount;
  let bonusText = '';
  if (dethrone && dethrone.listingId !== listing.id) {
    effectiveAmount = verification.amount * DETHRONE_MULTIPLIER;
    bonusText = `\n🗡️ *Dethrone bonus active!* ${DETHRONE_MULTIPLIER}x points (${dethrone.ticker} held #1 for ${dethrone.hoursHeld}h)`;
  }

  // Record boost with effective amount (includes dethrone multiplier)
  const result = await activateBoost(listing.id, userId, txHash, effectiveAmount);

  if (!result.success) {
    return bot.editMessageText(
      `❌ ${result.error}`,
      { chat_id: chatId, message_id: verifyMsg.message_id }
    );
  }

  // Cleanup pending selection
  pendingBoostTier.delete(tierKey);

  // Fire competitive event checks (overtake, defend, war, challenger)
  await checkBoostEvents(bot, listing.token_ticker, listing.id, result.points);

  // Get current rank
  const trending = await getTrendingTokens();
  const rank = trending.findIndex(t => t.listing_id === listing.id) + 1;
  const currentScore = await getTokenBoostScore(listing.id);
  const rankText = rank > 0 ? `📊 Trending rank: *#${rank}*` : '📊 Climbing the trending board...';

  await bot.editMessageText(
    `🚀 *$${listing.token_ticker} BOOSTED!*\n\n` +
    `✅ +${result.points} boost points (${verification.amount.toFixed(4)} SOL)${bonusText}\n` +
    `⚡ Total score: *${Math.round(currentScore)} pts*\n` +
    `${rankText}\n\n` +
    `_Points decay over time (${HALF_LIFE_HOURS}h half-life). Boost again to stay on top!_`,
    { chat_id: chatId, message_id: verifyMsg.message_id, parse_mode: 'Markdown' }
  );
}

async function showBoostTierPicker(bot, chatId, ticker) {
  // Get current score if token exists
  const { data: listing } = await supabase
    .from('token_listings')
    .select('id, token_ticker')
    .ilike('token_ticker', ticker)
    .limit(1)
    .single();

  let currentScore = 0;
  if (listing) {
    currentScore = await getTokenBoostScore(listing.id);
  }

  let text = `⚡ *Boost $${ticker}*\n\n`;
  if (currentScore > 0) {
    text += `Current score: *${Math.round(currentScore)} pts*\n\n`;
  }

  // Check dethrone bonus
  const dethrone = isDethroneActive();
  if (dethrone && listing && dethrone.listingId !== listing.id) {
    text += `🗡️ *DETHRONE BONUS ACTIVE!*\n`;
    text += `$${dethrone.ticker} has held #1 for ${dethrone.hoursHeld}h\n`;
    text += `All boosts get *${DETHRONE_MULTIPLIER}x points!*\n\n`;
  }

  text += `Choose your boost:\n\n`;
  BOOST_TIERS.forEach(t => {
    const pts = dethrone && listing && dethrone.listingId !== listing.id
      ? Math.round(t.points * DETHRONE_MULTIPLIER) : t.points;
    text += `${t.label} — ${t.sol} SOL (+${pts} pts)\n`;
  });
  text += `\n_Points decay with a ${HALF_LIFE_HOURS}h half-life._\n`;
  text += `_Top ${TRENDING_SLOTS} tokens by score show in 🔥 TRENDING._\n`;
  text += `_Boost multiple times to stay ahead!_`;

  const buttons = BOOST_TIERS.map(t => ([
    { text: `${t.label} — ${t.sol} SOL`, callback_data: `boost_tier:${ticker}:${t.sol}` }
  ]));
  buttons.push([{ text: '❌ Cancel', callback_data: 'boost_cancel' }]);

  await bot.sendMessage(chatId, text, {
    parse_mode: 'Markdown',
    reply_markup: { inline_keyboard: buttons },
  });
}

async function handleBoostCallback(bot, query) {
  const data = query.data;
  const chatId = query.message.chat.id;
  const userId = query.from.id.toString();

  await bot.answerCallbackQuery(query.id);

  if (data === 'boost_cancel') {
    return bot.editMessageText('❌ Boost cancelled.', { chat_id: chatId, message_id: query.message.id });
  }

  // boost_pick_tok:TICKER — from the token picker, open tier picker
  if (data.startsWith('boost_pick_tok:')) {
    const ticker = data.split(':')[1];
    return showBoostTierPicker(bot, chatId, ticker);
  }

  // boost_tier:TICKER:SOL
  if (data.startsWith('boost_tier:')) {
    const parts = data.split(':');
    const ticker = parts[1];
    const sol = parseFloat(parts[2]);
    const tier = BOOST_TIERS.find(t => t.sol === sol);
    if (!tier) return;

    // Store tier selection
    pendingBoostTier.set(`${userId}:${ticker}`, { tier, timestamp: Date.now() });

    return bot.editMessageText(
      `${tier.label} *for $${ticker}*\n\n` +
      `Send *${tier.sol} SOL* to:\n\n` +
      `\`${RECEIVING_WALLET}\`\n\n` +
      `Then confirm with:\n` +
      `/boost ${ticker} YOUR\\_TX\\_HASH`,
      { chat_id: chatId, message_id: query.message.id, parse_mode: 'Markdown' }
    );
  }
}

async function showBoostInfo(bot, chatId) {
  const trending = await getTrendingTokens();

  let text = `🔥 *KATAPULT TRENDING*\n\n`;
  text += `Boost your token to compete for the top ${TRENDING_SLOTS} trending spots!\n\n`;

  text += `💰 *Boost Tiers:*\n`;
  BOOST_TIERS.forEach(t => {
    text += `   ${t.label} — ${t.sol} SOL (+${t.points} pts)\n`;
  });

  text += `\n⏳ Points decay with a *${HALF_LIFE_HOURS}h half-life* — keep boosting to stay on top!\n`;

  // Show dethrone bonus if active
  const dethrone = isDethroneActive();
  if (dethrone) {
    text += `\n🗡️ *DETHRONE BONUS!* $${dethrone.ticker} held #1 for ${dethrone.hoursHeld}h\n`;
    text += `All boosts to OTHER tokens get *${DETHRONE_MULTIPLIER}x points!*\n`;
  }
  text += `\n`;

  if (trending.length > 0) {
    text += `🏆 *Currently Trending:*\n`;
    const medals = ['🥇', '🥈', '🥉', '4️⃣', '5️⃣'];
    trending.forEach((t, i) => {
      text += `${medals[i]} *$${t.token_ticker}* — ${Math.round(t.boost_score)} pts (${t.total_spent.toFixed(1)} SOL spent)\n`;
    });
    text += `\n`;
  } else {
    text += `_No tokens trending yet. Be the first!_\n\n`;
  }

  text += `*How to boost:*\n`;
  text += `/boost TICKER — pick a tier and pay\n\n`;
  text += `Example: \`/boost BONK\``;

  await bot.sendMessage(chatId, text, { parse_mode: 'Markdown' });
}

async function handleBoostListingCallback(bot, query, listingId) {
  const chatId = query.message.chat.id;
  await bot.answerCallbackQuery(query.id);

  const { data: listing, error } = await supabase
    .from('token_listings')
    .select('token_ticker')
    .eq('id', listingId)
    .single();

  if (error || !listing) {
    return bot.sendMessage(chatId, '❌ Token not found.');
  }

  return showBoostTierPicker(bot, chatId, listing.token_ticker);
}

async function handleBoostPickCallback(bot, query) {
  const chatId = query.message.chat.id;
  const isGroup = query.message.chat.type === 'group' || query.message.chat.type === 'supergroup';
  await bot.answerCallbackQuery(query.id);

  let tokens = [];
  if (isGroup) {
    tokens = await getListingsByGroup(chatId);
  }
  if (tokens.length === 0) {
    tokens = await getLeaderboard('today', 10);
  }

  if (!tokens || tokens.length === 0) {
    return bot.sendMessage(chatId, '⚡ No tokens listed yet. Be the first — /submit');
  }

  if (tokens.length === 1) {
    return showBoostTierPicker(bot, chatId, tokens[0].token_ticker);
  }

  const buttons = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const row = [{ text: `⚡ $${tokens[i].token_ticker}`, callback_data: `boost_pick_tok:${tokens[i].token_ticker}` }];
    if (tokens[i + 1]) {
      row.push({ text: `⚡ $${tokens[i + 1].token_ticker}`, callback_data: `boost_pick_tok:${tokens[i + 1].token_ticker}` });
    }
    buttons.push(row);
  }
  return bot.sendMessage(chatId,
    '⚡ *Boost a token*\n\nTap to choose a boost tier:',
    { parse_mode: 'Markdown', reply_markup: { inline_keyboard: buttons } }
  );
}

module.exports = { handleBoost, handleBoostCallback, handleBoostPickCallback, handleBoostListingCallback };
