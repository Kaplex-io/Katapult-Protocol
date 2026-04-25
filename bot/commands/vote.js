const { castVote } = require('../services/votes');
const { supabase } = require('../lib/supabase');
const { getListingByTicker, getLeaderboard, getListingById, getListingsByGroup } = require('../services/listings');
const { getOrCreateUser } = require('../services/users');
const { isWelcomePackComplete } = require('../services/welcome-pack');
const { getAdapter } = require('../adapters/telegram/singleton');
const { chan, asInteraction, compatActionsFromInlineKeyboard, guildFromChat, userFromId } = require('../adapters/telegram/compat');

function escapeMd(text) {
  return String(text).replace(/[_*[\]()~`>#+\-=|{}.!]/g, '\\$&');
}
function escapeHtml(text) {
  return String(text).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}
const { compositeVoteCard, getVoteCardBackground, getActiveAd } = require('../services/art-engine');
const { ce, EMOJI } = require('../lib/custom-emoji');
async function handleVote(bot, msg, ticker, overrideChatId) {
  // Defensive: ensure ticker is always a string (may receive match array from wrappers)
  if (ticker && typeof ticker !== 'string') ticker = String(ticker);
  if (!ticker) {
    const chatId = overrideChatId || msg.chat.id;
    const isGroup = msg.chat.type === 'group' || msg.chat.type === 'supergroup';

    let tokens = [];

    // In a group: show only tokens submitted from this group
    if (isGroup) {
      tokens = await getListingsByGroup(msg.chat.id);
    }

    // Fallback to global top 10 if no group tokens or in DM
    if (tokens.length === 0 && !isGroup) {
      tokens = await getLeaderboard('today', 10);
    }

    if (!tokens || tokens.length === 0) {
      const hint = isGroup
        ? '🗳 No tokens linked to this group yet.\n\nUse /submit to list your token here.'
        : '🗳 No tokens listed yet. Be the first — /submit';
      return getAdapter().sendAnnouncement(chan(chatId), { text: hint, raw: true });
    }

        // If only 1 token available, auto-vote directly
    if (tokens.length === 1) {
      const t = tokens[0];
      const user = await getOrCreateUser(msg.from);
      if (!user) return getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ Please /start first.' });
      if (!(await isWelcomePackComplete(t.id))) {
        return getAdapter().sendAnnouncement(chan(chatId), {
          text: `⏳ Voting for *$${t.token_ticker}* opens once the welcome pack is complete.\n\nFinish setup with /welcomepack in the token's group.`,
          raw: true,
        });
      }
      if (!user.verified) {
        const a = Math.floor(Math.random() * 10) + 1;
        const b = Math.floor(Math.random() * 10) + 1;
        pendingCaptchas.set(msg.from.id, {
          answer: a + b,
          listingId: t.id,
          chatId,
          expiresAt: Date.now() + 5 * 60 * 1000,
        });
        try {
          await getAdapter().sendAnnouncement(chan(msg.from.id), {
            text: `🔒 *One-time verification*\n\nSolve this to prove you're human:\n\n*What is ${a} + ${b}?*\n\nReply with the number.`,
            raw: true,
          });
          return getAdapter().sendAnnouncement(chan(chatId), { text: '🔒 Check your DMs — quick one-time verification needed!' });
        } catch (e) {
          const displayName = msg.from.username ? `@${msg.from.username}` : msg.from.first_name;
          const kb = [[{ text: '✅ Verify Now', url: `https://t.me/KatapultLaunchBot?start=verify_${t.id}` }]];
          return getAdapter().sendAnnouncement(chan(chatId), {
            text: `👋 Hey ${displayName}! Vote for *$${t.token_ticker}* — verify once to start voting!\n\nOne-time setup, takes 2 seconds.`,
            raw: true,
            actions: compatActionsFromInlineKeyboard(kb),
          });
        }
      }
      const result = await castVote(t.id, msg.from.id);
      if (result.error === 'already_voted') {
        return getAdapter().sendAnnouncement(chan(chatId), { text: `⏳ You already voted for $${t.token_ticker} this hour. Try again soon!` });
      }
      if (result.error) {
        return getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ Vote failed. Try again.' });
      }
      const fullListing = await getListingById(t.id);
      return sendVoteCard(bot, chatId, fullListing || t, result.newTotal);
    }

    // Multiple tokens — show grid
    const buttons = [];
    for (let i = 0; i < tokens.length; i += 2) {
      const row = [{ text: `🗳 $${tokens[i].token_ticker}`, callback_data: `vote_${tokens[i].id}` }];
      if (tokens[i + 1]) {
        row.push({ text: `🗳 $${tokens[i + 1].token_ticker}`, callback_data: `vote_${tokens[i + 1].id}` });
      }
      buttons.push(row);
    }

    return getAdapter().sendAnnouncement(chan(chatId), {
      text: '🗳 *Vote for a token*\n\nTap to vote (1 per token per hour):',
      raw: true,
      actions: compatActionsFromInlineKeyboard(buttons),
    });
  }

  const user = await getOrCreateUser(msg.from);
  if (!user) return getAdapter().sendAnnouncement(chan(msg.chat.id), { text: '⚠️ Please /start first.' });

  const listing = await getListingByTicker(ticker);
  if (!listing) {
    return getAdapter().sendAnnouncement(chan(msg.chat.id), { text: `⚠️ No active listing found for $${ticker.toUpperCase()}` });
  }

  if (!(await isWelcomePackComplete(listing.id))) {
    return getAdapter().sendAnnouncement(chan(msg.chat.id), {
      text: `⏳ Voting for *$${listing.token_ticker}* opens once the welcome pack is complete.\n\nFinish setup with /welcomepack in the token's group.`,
      raw: true,
    });
  }

    // First-time captcha check
  if (!user.verified) {
    const a = Math.floor(Math.random() * 10) + 1;
    const b = Math.floor(Math.random() * 10) + 1;
    pendingCaptchas.set(msg.from.id, {
      answer: a + b,
      listingId: listing.id,
      chatId: msg.chat.id,
      expiresAt: Date.now() + 5 * 60 * 1000,
    });
    try {
      await getAdapter().sendAnnouncement(chan(msg.from.id), {
        text: `🔒 *One-time verification*\n\nSolve this to prove you're human:\n\n*What is ${a} + ${b}?*\n\nReply with the number.`,
        raw: true,
      });
      return getAdapter().sendAnnouncement(chan(msg.chat.id), { text: '🔒 Check your DMs — quick one-time verification needed!' });
    } catch (e) {
      const displayName = msg.from.username ? `@${msg.from.username}` : msg.from.first_name;
      const kb = [[{ text: '✅ Verify Now', url: `https://t.me/KatapultLaunchBot?start=verify_${listing.id}` }]];
      return getAdapter().sendAnnouncement(chan(msg.chat.id), {
        text: `👋 Hey ${displayName}! Vote for *$${ticker.toUpperCase()}* — verify once to start voting!\n\nOne-time setup, takes 2 seconds.`,
        raw: true,
        actions: compatActionsFromInlineKeyboard(kb),
      });
    }
  }

  const result = await castVote(listing.id, msg.from.id);

  if (result.error === 'already_voted') {
    return getAdapter().sendAnnouncement(chan(msg.chat.id), { text: `⏳ You already voted for $${listing.token_ticker} this hour. Try again soon!` });

  }

  if (result.error) {
    return getAdapter().sendAnnouncement(chan(msg.chat.id), { text: '⚠️ Vote failed. Try again.' });
  }

  // Send branded vote card image
  await sendVoteCard(bot, msg.chat.id, listing, result.newTotal);
}

// Pending captcha verifications
const pendingCaptchas = new Map();

// Cleanup expired captchas every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [userId, captcha] of pendingCaptchas) {
    if (now > captcha.expiresAt) pendingCaptchas.delete(userId);
  }
}, 5 * 60 * 1000);

async function handleVoteCallback(bot, query, listingId) {
  const user = await getOrCreateUser(query.from);
  if (!user) {
    return getAdapter().replyEphemeral(asInteraction(query), { text: 'Please /start first', raw: true });
  }

  if (!(await isWelcomePackComplete(listingId))) {
    await getAdapter().replyEphemeral(asInteraction(query), {
      text: '⏳ Welcome pack not complete yet — finish the 3 vote cards first!',
      raw: true,
    });
    return false;
  }

  // First-time captcha check
  if (!user.verified) {
    const a = Math.floor(Math.random() * 10) + 1;
    const b = Math.floor(Math.random() * 10) + 1;
    const answer = a + b;
    pendingCaptchas.set(query.from.id, {
      answer,
      listingId,
      chatId: query.message.chat.id,
      expiresAt: Date.now() + 5 * 60 * 1000,
    });
    await getAdapter().replyEphemeral(asInteraction(query), { text: '🔒 Quick verification needed!', raw: true });

    // Always show contextual prompt in the group
    const displayName = query.from.username ? `@${query.from.username}` : query.from.first_name;
    const kb = [[{ text: '✅ Verify Now → DM', url: `https://t.me/KatapultLaunchBot?start=verify_${listingId}` }]];
    await getAdapter().sendAnnouncement(chan(query.message.chat.id), {
      text: `👋 Hey ${displayName}! You need to verify once before voting.\n\nTakes 2 seconds — tap below:`,
      raw: true,
      actions: compatActionsFromInlineKeyboard(kb),
    });

    // Also try to send captcha directly to DM
    try {
      await getAdapter().sendAnnouncement(chan(query.from.id), {
        text: `🔒 *One-time verification*\n\nSolve this to prove you're human:\n\n*What is ${a} + ${b}?*\n\nReply with the number.`,
        raw: true,
      });
    } catch (e) {
      // DM failed — user hasn't started bot yet, the group button will handle it
    }
    return false;
  }

  const result = await castVote(listingId, query.from.id);

  if (result.error === 'already_voted') {
    await getAdapter().replyEphemeral(asInteraction(query), { text: 'Already voted this hour! Try again soon.', raw: true });
    return false;
  }

  if (result.error) {
    await getAdapter().replyEphemeral(asInteraction(query), { text: 'Vote failed. Try again.', raw: true });
    return false;
  }

  // Check for active raffle
  let raffleNote = '';
  try {
    const { data: activeRaffle } = await supabase
      .from('raffles')
      .select('prize')
      .eq('listing_id', listingId)
      .eq('status', 'active')
      .gt('ends_at', new Date().toISOString())
      .limit(1)
      .single();
    if (activeRaffle) raffleNote = ` 🎟️ +1 raffle entry!`;
  } catch (e) { console.warn('[VOTE] raffle check:', e.message); }

  await getAdapter().replyEphemeral(asInteraction(query), { text: `✅ Voted! (${result.newTotal} today)${raffleNote}`, raw: true });

  // Fetch listing data for the vote card
  const listing = await getListingById(listingId);
  if (listing) {
    await sendVoteCard(bot, query.message.chat.id, listing, result.newTotal);
  }

  return true;
}

/**
 * Generate and send a branded vote card image to the chat.
 * Falls back to text-only if art engine fails.
 */
async function sendVoteCard(bot, chatId, listing, newTotal) {
  console.log(`[VOTE-CARD] sendVoteCard entered — chatId=${chatId} ticker=${listing?.token_ticker}`);
  try {
    // Get rank from current leaderboard
    const leaderboard = await getLeaderboard('today', 50);
    const rank = leaderboard.findIndex(t => t.id === listing.id) + 1;
    console.log(`[VOTE-CARD] rank resolved — ${listing.token_ticker} rank=${rank}`);

    // Get badge from token_listings
    let badge = listing.badge || null;

    // Get group tier for badge — uses the chatId this card is being posted to
    // (was broken: referenced `query` which isn't in scope here, causing every
    // vote card to silently fall back to 'free' tier badge).
    let voteTierBadge = 'free';
    try {
      const { getGroupTier } = require('../lib/subscription');
      voteTierBadge = await getGroupTier(chatId);
    } catch (e) { console.warn('[VOTE] group tier fetch failed:', e.message); }

    // Alternate between today's votes and all-time votes (50/50)
    const showAllTime = Math.random() < 0.5;
    const displayVotes = showAllTime ? (listing.votes_all_time || newTotal) : newTotal;
    const voteLabel = showAllTime ? 'ALL TIME' : 'TODAY';

    // Build data object for the composite engine
    const cardData = {
      ticker: listing.token_ticker,
      tokenName: listing.token_name,
      votes: displayVotes,
      voteLabel,
      rank: rank > 0 ? rank : null,
      badge,
      logoBase64: listing.logo_cached_base64 || null,
      tierBadge: voteTierBadge,
    };

    // Get background (token pool first, fallback to daily batch)
    const backgroundBuffer = await getVoteCardBackground(listing.id);

    // Composite the vote card
    const imageBuffer = await compositeVoteCard(cardData, backgroundBuffer);

    // Check for active ad to show as button
    let ad = null;
    try {
      const { getActiveVoteButtonAd } = require('../services/ad-engine');
      const activeAd = await getActiveVoteButtonAd();
      if (activeAd) {
        ad = { label: activeAd.label, url: activeAd.url };
      }
    } catch (e) { console.warn('[VOTE] ad engine:', e.message); }

    // Build inline keyboard
    const keyboard = [
      [{ text: `🗳 Vote for $${listing.token_ticker}`, callback_data: `vote_${listing.id}` }],
      [{ text: '📋 Leaderboard', callback_data: 'leaderboard_today' }],
      [
        { text: `⚡ Boost $${listing.token_ticker}`, callback_data: `boost_${listing.id}` },
        { text: '💎 Go Premium', callback_data: 'sub_menu' },
      ],
    ];

    // Add ad button if active
    if (ad && ad.label && ad.url) {
      keyboard.push([{ text: `⚡ ${ad.label}`, url: ad.url }]);
    }

    // Send the branded card
    // Check for active raffle
    let raffleCaption = '';
    try {
      const { data: raffle } = await supabase
        .from('raffles')
        .select('prize')
        .eq('listing_id', listing.id)
        .eq('status', 'active')
        .gt('ends_at', new Date().toISOString())
        .limit(1)
        .single();
      if (raffle) {
        raffleCaption = `\n🎟️ Raffle active! Prize: <b>${escapeHtml(raffle.prize)}</b> — vote to enter`;
      }
    } catch (e) { console.warn('[VOTE] raffle fetch:', e.message); }

    // Caption with animated custom emoji bolts reserved for top 3 only, so
    // the bolts keep meaning instead of every vote looking like a peak moment.
    //   #1       → 2 bolts each side
    //   #2 / #3  → 1 bolt each side
    //   #4+      → no bolts, original 🗳 ballot caption
    // Premium users see the bolts animate; others see plain ⚡ fallbacks.
    const boltCount = rank === 1 ? 2 : (rank === 2 || rank === 3) ? 1 : 0;
    const ticker = escapeHtml(listing.token_ticker);
    const voteWord = escapeHtml(voteLabel.toLowerCase());
    const rankSuffix = rank > 0 ? `  •  Rank #${rank}` : '';
    const caption = boltCount > 0
      ? (() => {
          const bolts = ce(EMOJI.bolt, '⚡').repeat(boltCount);
          return `${bolts}  <b>New vote for $${ticker}!</b>  (${displayVotes} ${voteWord})${rankSuffix}  ${bolts}${raffleCaption}`;
        })()
      : `🗳 <b>New vote for $${ticker}!</b>  (${displayVotes} ${voteWord})${rankSuffix}${raffleCaption}`;

    console.log(`[VOTE-CARD] Sending — ticker=${listing.token_ticker} rank=${rank} bolts=${boltCount} captionLen=${caption.length}`);
    try {
      await getAdapter().sendAlertCard(chan(chatId), {
        image: { buffer: imageBuffer, filename: 'card.png', mimeType: 'image/png' },
        caption,
        actions: compatActionsFromInlineKeyboard(keyboard),
      });
      console.log(`[VOTE-CARD] Sent OK — ticker=${listing.token_ticker}`);
    } catch (sendErr) {
      console.error(`[VOTE-CARD] sendPhoto threw — ticker=${listing.token_ticker} msg=${sendErr.message}`);
      console.error(`[VOTE-CARD] caption was:\n${caption}`);
      throw sendErr; // rethrow so outer catch runs fallback
    }

  } catch (e) {
    console.error('[VOTE-CARD] sendVoteCard failed, falling back to text:', e.message, e.stack);
    // Fallback: text-only confirmation (never let art failure block voting)
    try {
      await getAdapter().sendAnnouncement(chan(chatId), {
        text: `✅ Voted for *$${escapeMd(listing.token_ticker)}*! (${newTotal} votes today)\n\n` +
        `Share: "Vote for $${escapeMd(listing.token_ticker)} on ${process.env.BOT_USERNAME || '@YourBotHandle'}"`,
        raw: true,
      });
    } catch (fallbackErr) {
      console.error('[VOTE-CARD] Even the fallback text send failed:', fallbackErr.message);
    }
  }
}

async function handleVotePickCallback(bot, query) {
  const chatId = query.message.chat.id;
  const isGroup = query.message.chat.type === 'group' || query.message.chat.type === 'supergroup';
  await getAdapter().dismissInteraction(asInteraction(query));

  let tokens = [];
  if (isGroup) {
    tokens = await getListingsByGroup(chatId);
  }
  if (tokens.length === 0) {
    tokens = await getLeaderboard('today', 10);
  }

  if (!tokens || tokens.length === 0) {
    return getAdapter().sendAnnouncement(chan(chatId), { text: '🗳 No tokens listed yet. Be the first — /submit' });
  }

  // Single token — auto-vote directly
  if (tokens.length === 1) {
    const t = tokens[0];
    const result = await castVote(t.id, query.from.id);
    if (result.error === 'already_voted') {
      return getAdapter().sendAnnouncement(chan(chatId), { text: `⏳ Already voted for $${t.token_ticker} this hour. Try again soon!` });
    }
    if (result.error) {
      return getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ Vote failed. Try again.' });
    }
    const listing = await getListingById(t.id);
    return sendVoteCard(bot, chatId, listing || t, result.newTotal);
  }

  const buttons = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const row = [{ text: `🗳 $${tokens[i].token_ticker}`, callback_data: `vote_${tokens[i].id}` }];
    if (tokens[i + 1]) {
      row.push({ text: `🗳 $${tokens[i + 1].token_ticker}`, callback_data: `vote_${tokens[i + 1].id}` });
    }
    buttons.push(row);
  }
  return getAdapter().sendAnnouncement(chan(chatId), {
    text: '🗳 *Vote for a token*\n\nTap to vote (1 per token per hour):',
    raw: true,
    actions: compatActionsFromInlineKeyboard(buttons),
  });
}

async function handleCaptchaResponse(bot, msg) {
  if (!pendingCaptchas.has(msg.from.id)) return false;

  const captcha = pendingCaptchas.get(msg.from.id);

  // Expired
  if (Date.now() > captcha.expiresAt) {
    pendingCaptchas.delete(msg.from.id);
    await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: '⏰ Verification expired. Try voting again.' });
    return true;
  }

  const userAnswer = parseInt(msg.text.trim());
  if (userAnswer !== captcha.answer) {
    await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: '❌ Wrong answer. Try voting again to get a new question.' });
    pendingCaptchas.delete(msg.from.id);
    return true;
  }

  // Correct — mark verified forever
  pendingCaptchas.delete(msg.from.id);
  await supabase
    .from('users')
    .update({ verified: true })
    .eq('telegram_user_id', msg.from.id);

  await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: '✅ *Verified!* You can now vote freely. Go back and tap that vote button!', raw: true });
  return true;
}

module.exports = { handleVote, handleVoteCallback, handleVotePickCallback, handleCaptchaResponse };
