// bot/commands/raffle.js
// Katapult Raffle System
//
// Token owners create raffles for their community
// Every vote = 1 raffle entry
// Owner picks prize, sets duration
// Bot draws winner at end
//
// Commands:
//   /raffle TICKER create HOURS PRIZE — create a raffle
//   /raffle TICKER — view active raffle
//   /raffle TICKER draw — manually draw winner (owner only)

const { supabase } = require('../lib/supabase');
const { getListingByTicker } = require('../services/listings');

// Escape Markdown special chars for user-controlled strings (prize, names).
// Prevents a user from typing e.g. "[Click me](http://evil)" as their prize
// and having it render as a clickable link in the group.
function escapeMd(text) {
  return String(text).replace(/[_*[\]()~`>#+\-=|{}.!\\]/g, '\\$&');
}

const ADMIN_IDS = [parseInt(process.env.OWNER_USER_ID || '0', 10), parseInt(process.env.ADMIN_CHAT_ID || '0', 10)].filter(Boolean);

// ============================================
// /raffle TICKER [create HOURS PRIZE | draw]
// ============================================

async function handleRaffle(bot, msg, args) {
  if (!args || args.length === 0) {
    return bot.sendMessage(msg.chat.id,
      '🎟️ *Katapult Raffles*\n\n' +
      'Token owners can create raffles to drive votes!\n' +
      'Every vote for your token = 1 raffle entry.\n\n' +
      '*Commands:*\n' +
      '`/raffle TICKER` — View active raffle\n' +
      '`/raffle TICKER create 24 1 SOL` — Create 24hr raffle\n' +
      '`/raffle TICKER draw` — Draw winner manually\n\n' +
      '_Only the token owner can create/draw._',
      { parse_mode: 'Markdown' }
    );
  }

  const ticker = args[0].toUpperCase().replace(/^\$/, '');
  const action = args[1]?.toLowerCase();

  const listing = await getListingByTicker(ticker);
  if (!listing) {
    return bot.sendMessage(msg.chat.id, `⚠️ No active listing found for $${ticker}`);
  }

  // View active raffle
  if (!action) {
    return showActiveRaffle(bot, msg.chat.id, listing);
  }

  // Create raffle
  if (action === 'create') {
    const isOwner = listing.telegram_user_id === msg.from.id || ADMIN_IDS.includes(msg.from.id);
    if (!isOwner) {
      return bot.sendMessage(msg.chat.id, '⚠️ Only the token owner can create raffles.');
    }

    const hours = parseInt(args[2]);
    const prize = args.slice(3).join(' ');

    if (!hours || hours < 1 || hours > 168) {
      return bot.sendMessage(msg.chat.id, '⚠️ Duration must be 1-168 hours (1 week max).');
    }
    if (!prize || prize.length < 2) {
      return bot.sendMessage(msg.chat.id, '⚠️ Specify a prize.\nExample: `/raffle CROC create 24 1 SOL`', { parse_mode: 'Markdown' });
    }

    // Check for existing active raffle
    const { data: existing } = await supabase
      .from('raffles')
      .select('id')
      .eq('listing_id', listing.id)
      .eq('status', 'active')
      .limit(1);

    if (existing && existing.length > 0) {
      return bot.sendMessage(msg.chat.id, '⚠️ $' + ticker + ' already has an active raffle. Draw it first or wait for it to expire.');
    }

    const endsAt = new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();

    const { data: raffle, error } = await supabase
      .from('raffles')
      .insert({
        listing_id: listing.id,
        created_by: msg.from.id,
        prize,
        duration_hours: hours,
        ends_at: endsAt,
        status: 'active',
      })
      .select()
      .single();

    if (error) {
      console.error('[RAFFLE] Create failed:', error.message);
      return bot.sendMessage(msg.chat.id, '⚠️ Failed to create raffle.');
    }

    const text =
      `🎟️ *RAFFLE LIVE — $${ticker}!*\n\n` +
      `🎁 Prize: *${escapeMd(prize)}*\n` +
      `⏰ Ends: ${hours} hours\n` +
      `🗳 Every vote for $${ticker} = 1 entry!\n\n` +
      `Vote now to enter: /vote ${ticker}`;

    // Post to group if available
    if (listing.group_chat_id) {
      try {
        await bot.sendMessage(listing.group_chat_id, text, {
          parse_mode: 'Markdown',
          reply_markup: {
            inline_keyboard: [
              [{ text: '🗳 Vote to Enter', callback_data: `vote_${listing.id}` }],
            ],
          },
        });
      } catch (e) {
        console.warn('[RAFFLE] Group post failed:', e.message);
      }
    }

    return bot.sendMessage(msg.chat.id, text, { parse_mode: 'Markdown' });
  }

  // Draw winner
  if (action === 'draw') {
    const isOwner = listing.telegram_user_id === msg.from.id || ADMIN_IDS.includes(msg.from.id);
    if (!isOwner) {
      return bot.sendMessage(msg.chat.id, '⚠️ Only the token owner can draw raffles.');
    }

    return drawRaffle(bot, msg.chat.id, listing);
  }

  return bot.sendMessage(msg.chat.id, '⚠️ Unknown raffle action. Use `create` or `draw`.', { parse_mode: 'Markdown' });
}

// ============================================
// SHOW ACTIVE RAFFLE
// ============================================

async function showActiveRaffle(bot, chatId, listing) {
  const { data: raffle } = await supabase
    .from('raffles')
    .select('*')
    .eq('listing_id', listing.id)
    .eq('status', 'active')
    .order('created_at', { ascending: false })
    .limit(1)
    .single();

  if (!raffle) {
    return bot.sendMessage(chatId, `🎟️ No active raffle for $${listing.token_ticker}.\n\nToken owners can create one: \`/raffle ${listing.token_ticker} create 24 Prize here\``, { parse_mode: 'Markdown' });
  }

  // Count entries (votes during raffle period)
  const { count: entryCount } = await supabase
    .from('votes')
    .select('*', { count: 'exact', head: true })
    .eq('listing_id', listing.id)
    .gte('created_at', raffle.created_at);

  // Count unique voters
  const { data: voters } = await supabase
    .from('votes')
    .select('telegram_user_id')
    .eq('listing_id', listing.id)
    .gte('created_at', raffle.created_at);

  const uniqueVoters = new Set(voters?.map(v => v.telegram_user_id)).size;

  const endsAt = new Date(raffle.ends_at);
  const now = new Date();
  const hoursLeft = Math.max(0, Math.round((endsAt - now) / (1000 * 60 * 60) * 10) / 10);

  const text =
    `🎟️ *Active Raffle — $${listing.token_ticker}*\n\n` +
    `🎁 Prize: *${escapeMd(raffle.prize)}*\n` +
    `⏰ Ends in: ${hoursLeft} hours\n` +
    `🗳 Entries: ${entryCount || 0} votes from ${uniqueVoters} voters\n\n` +
    `Vote to enter: /vote ${listing.token_ticker}`;

  return bot.sendMessage(chatId, text, {
    parse_mode: 'Markdown',
    reply_markup: {
      inline_keyboard: [
        [{ text: '🗳 Vote to Enter', callback_data: `vote_${listing.id}` }],
      ],
    },
  });
}

// ============================================
// DRAW RAFFLE WINNER
// ============================================

async function drawRaffle(bot, chatId, listing) {
  const { data: raffle } = await supabase
    .from('raffles')
    .select('*')
    .eq('listing_id', listing.id)
    .eq('status', 'active')
    .order('created_at', { ascending: false })
    .limit(1)
    .single();

  if (!raffle) {
    return bot.sendMessage(chatId, `⚠️ No active raffle for $${listing.token_ticker}.`);
  }

  // Get all votes during raffle period (each vote = 1 entry)
  const { data: entries } = await supabase
    .from('votes')
    .select('telegram_user_id')
    .eq('listing_id', listing.id)
    .gte('created_at', raffle.created_at);

  if (!entries || entries.length === 0) {
    // Close raffle with no winner
    await supabase
      .from('raffles')
      .update({ status: 'completed', winner_telegram_id: null })
      .eq('id', raffle.id);

    return bot.sendMessage(chatId, `🎟️ Raffle ended for $${listing.token_ticker} — no entries. Better luck next time!`);
  }

  // Pick random winner (weighted by vote count — more votes = more entries)
  const winnerEntry = entries[Math.floor(Math.random() * entries.length)];
  const winnerId = winnerEntry.telegram_user_id;

  // Get winner info
  const { data: winner } = await supabase
    .from('users')
    .select('telegram_username, first_name')
    .eq('telegram_user_id', winnerId)
    .single();

  const winnerName = winner?.telegram_username
    ? `@${winner.telegram_username.replace(/_/g, '\\_')}`
    : winner?.first_name || `User ${winnerId}`;

  // Count winner's entries
  const winnerEntries = entries.filter(e => e.telegram_user_id === winnerId).length;
  const uniqueVoters = new Set(entries.map(e => e.telegram_user_id)).size;

  // Close raffle
  await supabase
    .from('raffles')
    .update({ status: 'completed', winner_telegram_id: winnerId })
    .eq('id', raffle.id);

  const text =
    `🎟️🎉 *RAFFLE WINNER — $${listing.token_ticker}!*\n\n` +
    `🏆 Winner: *${escapeMd(winnerName)}*\n` +
    `🎁 Prize: *${escapeMd(raffle.prize)}*\n` +
    `🗳 ${winnerEntries} entries out of ${entries.length} total (${uniqueVoters} voters)\n\n` +
    `Congratulations! 🎊`;

  // Post to group if available
  if (listing.group_chat_id) {
    try {
      await bot.sendMessage(listing.group_chat_id, text, { parse_mode: 'Markdown' });
    } catch (e) {
      console.warn('[RAFFLE] Group announcement failed:', e.message);
    }
  }

  // Post to trending channel
  try {
    const TRENDING_CHANNEL_ID = process.env.TRENDING_CHANNEL_ID || '@KatapultTrending';
    await bot.sendMessage(TRENDING_CHANNEL_ID,
      `🎟️🎉 *RAFFLE WINNER!*\n\n` +
      `$${listing.token_ticker} — Prize: *${escapeMd(raffle.prize)}*\n` +
      `🏆 Winner: *${escapeMd(winnerName)}*\n` +
      `🗳 ${entries.length} entries from ${uniqueVoters} voters\n\n` +
      `_Create raffles with /raffle — @KatapultLaunchBot_`,
      { parse_mode: 'Markdown' }
    );
  } catch (e) { console.warn('[RAFFLE] Trending post failed:', e.message); }

  return bot.sendMessage(chatId, text, { parse_mode: 'Markdown' });
}

// ============================================
// AUTO-DRAW EXPIRED RAFFLES (called from cron)
// ============================================

async function autoDrawExpiredRaffles(bot) {
  const now = new Date().toISOString();

  const { data: expired } = await supabase
    .from('raffles')
    .select('*, token_listings(id, token_name, token_ticker, group_chat_id)')
    .eq('status', 'active')
    .lt('ends_at', now);

  if (!expired || expired.length === 0) return 0;

  let drawn = 0;
  for (const raffle of expired) {
    const listing = raffle.token_listings;
    if (!listing) continue;

    try {
      // Get entries
      const { data: entries } = await supabase
        .from('votes')
        .select('telegram_user_id')
        .eq('listing_id', listing.id)
        .gte('created_at', raffle.created_at);

      if (!entries || entries.length === 0) {
        await supabase.from('raffles').update({ status: 'completed', winner_telegram_id: null }).eq('id', raffle.id);
        continue;
      }

      const winnerEntry = entries[Math.floor(Math.random() * entries.length)];
      const winnerId = winnerEntry.telegram_user_id;

      const { data: winner } = await supabase
        .from('users')
        .select('telegram_username, first_name')
        .eq('telegram_user_id', winnerId)
        .single();

      const winnerName = winner?.username
            ? `@${winner.telegram_username.replace(/_/g, '\\_')}`

        : winner?.first_name || `User ${winnerId}`;

      await supabase.from('raffles').update({ status: 'completed', winner_telegram_id: winnerId }).eq('id', raffle.id);

      const text =
        `🎟️🎉 *RAFFLE WINNER — $${listing.token_ticker}!*\n\n` +
        `🏆 Winner: *${winnerName}*\n` +
        `🎁 Prize: *${raffle.prize}*\n` +
        `🗳 ${entries.length} total entries\n\n` +
        `Congratulations! 🎊`;

      if (listing.group_chat_id) {
        await bot.sendMessage(listing.group_chat_id, text, { parse_mode: 'Markdown' }).catch(e => console.warn('[RAFFLE] group winner notification failed:', e.message));
      }

      // Notify creator
      await bot.sendMessage(raffle.created_by, text, { parse_mode: 'Markdown' }).catch(e => console.warn('[RAFFLE] creator winner notification failed:', e.message));

      drawn++;
    } catch (e) {
      console.error(`[RAFFLE] Auto-draw failed for raffle ${raffle.id}:`, e.message);
      await supabase.from('raffles').update({ status: 'expired' }).eq('id', raffle.id);
    }
  }

  return drawn;
}

module.exports = { handleRaffle, autoDrawExpiredRaffles };