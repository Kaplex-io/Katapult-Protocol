// bot/commands/art-events.js
// Community Art Event System for Buy Bot
// /buybot artevent — Admin starts a timed art event
// /buyart — Users generate art during active events
// Includes tier voting, admin review, pool insertion with capacity checks

const { generateArt, buildArtPrompt, getPoolCounts, TIERS } = require('./buybot-art');
const { getPoolLimit } = require('../lib/subscription');
const { startProgressBar, pickImageStages } = require('../lib/progress-bar');

// Tier emoji mapping for vote buttons
const TIER_EMOJI = { 1: '🟢', 2: '🔵', 3: '🟣', 4: '🟠' };

// Raffle entries per tier
const RAFFLE_ENTRIES = { 1: 1, 2: 2, 3: 3, 4: 5 };

// ================================================================
// /buybot artevent — Start a community art event
// ================================================================

async function handleArtEvent(bot, msg, supabase, args) {
  const chatId = msg.chat.id;
  const userId = msg.from.id.toString();

  // Admin check
  const admins = await bot.getChatAdministrators(chatId);
  const isAdmin = admins.some((a) => a.user.id.toString() === userId);
  if (!isAdmin) {
    return bot.sendMessage(chatId, '⛔ Only admins can start art events.');
  }

  // Check for active event
  const { data: activeEvent } = await supabase
    .from('art_events')
    .select('id, ends_at')
    .eq('chat_id', chatId.toString())
    .eq('status', 'active')
    .single();

  if (activeEvent) {
    const remaining = Math.round((new Date(activeEvent.ends_at) - Date.now()) / 60000);
    return bot.sendMessage(chatId, `⚠️ An art event is already running! ${remaining} minutes remaining.\nUse /buybot artevent end to end it early.`);
  }

  // Get listing
  const { data: listing } = await supabase
    .from('token_listings')
    .select('id, token_ticker, token_name, mascot_description')
    .eq('group_chat_id', chatId.toString())
    .single();

  if (!listing) {
    return bot.sendMessage(chatId, '❌ No token listing found. Run /list first.');
  }

  // Get config
  const { data: config } = await supabase
    .from('buy_bot_config')
    .select('tiers_active, is_premium')
    .eq('listing_id', listing.id)
    .single();

  const tiersActive = config?.tiers_active || 4;
  const isPremium = config?.is_premium || false;

  // Pre-flight pool capacity check
  const poolCounts = await getPoolCounts(supabase, listing.id);
  const poolLimit = getPoolLimit(isPremium ? 'premium' : 'free', 'image');

  const fullTiers = [];
  for (let t = 1; t <= tiersActive; t++) {
    if ((poolCounts[t] || 0) >= poolLimit) fullTiers.push(t);
  }

  // Parse duration
  let durationMinutes = 120;
  if (args && args[0]) {
    const parsed = parseInt(args[0]);
    if (parsed >= 15 && parsed <= 480) durationMinutes = parsed;
  }

  // Check if first-time setup
  const isSetupEvent = !config;
  const eventType = isSetupEvent ? 'setup' : 'standard';

  const endsAt = new Date(Date.now() + durationMinutes * 60000);

  // Create event
  const { data: event, error } = await supabase
    .from('art_events')
    .insert({
      listing_id: listing.id,
      chat_id: chatId.toString(),
      started_by: userId,
      duration_minutes: durationMinutes,
      ends_at: endsAt.toISOString(),
      event_type: eventType,
      status: 'active',
    })
    .select()
    .single();

  if (error) {
    console.error('Failed to create art event:', error);
    return bot.sendMessage(chatId, '❌ Failed to start event. Try again.');
  }

  // Build announcement
  const hours = Math.floor(durationMinutes / 60);
  const mins = durationMinutes % 60;
  const timeStr = hours > 0 ? `${hours}h${mins > 0 ? ` ${mins}m` : ''}` : `${mins}m`;

  let announcement;
  if (isSetupEvent) {
    announcement =
      `🎨🚀 BUY BOT ART SETUP EVENT\n\n` +
      `We're setting up our buy bot! Everyone use /buyart to generate epic buy card art for $${listing.token_ticker}.\n\n` +
      `⏱ Duration: ${timeStr}\n` +
      `🖼 Use /buyart to generate art\n` +
      `🗳 Vote on each piece for which buy tier it fits\n\n` +
      `Let's make our buy alerts legendary! 🔥`;
  } else {
    announcement =
      `🎨 COMMUNITY ART EVENT\n\n` +
      `Generate buy card art for $${listing.token_ticker}!\n\n` +
      `⏱ Duration: ${timeStr}\n` +
      `🖼 Use /buyart to generate\n` +
      `🗳 Vote on tier placement\n\n` +
      `Best pieces get added to the buy alert pool! 🏆`;
  }

  // Pool capacity warning
  if (fullTiers.length > 0) {
    const fullLabels = fullTiers.map((t) => `${TIER_EMOJI[t]} T${t}`).join(', ');
    announcement += `\n\n⚠️ Note: ${fullLabels} pool${fullTiers.length > 1 ? 's are' : ' is'} full. Art can still be generated and voted on — admin can manage pool space with /buybot pool.`;
  }

  const pinMsg = await bot.sendMessage(chatId, announcement);

  try { await bot.pinChatMessage(chatId, pinMsg.message_id); } catch (e) { console.warn('[ART-EVENTS] pin message failed:', e.message); }

  await supabase
    .from('art_events')
    .update({ pinned_message_id: pinMsg.message_id.toString() })
    .eq('id', event.id);

  // Schedule auto-end
  setTimeout(async () => {
    await endArtEvent(bot, supabase, event.id, chatId);
  }, durationMinutes * 60000);

  // Create config if setup event
  if (isSetupEvent) {
    await supabase.from('buy_bot_config').insert({ listing_id: listing.id, enabled: false });
  }
}

// ================================================================
// /buybot artevent end — End event early
// ================================================================

async function handleArtEventEnd(bot, msg, supabase) {
  const chatId = msg.chat.id;
  const userId = msg.from.id.toString();

  const admins = await bot.getChatAdministrators(chatId);
  const isAdmin = admins.some((a) => a.user.id.toString() === userId);
  if (!isAdmin) return;

  const { data: event } = await supabase
    .from('art_events')
    .select('id')
    .eq('chat_id', chatId.toString())
    .eq('status', 'active')
    .single();

  if (!event) return bot.sendMessage(chatId, 'No active art event to end.');

  await supabase.from('art_events').update({ ended_early: true }).eq('id', event.id);
  await endArtEvent(bot, supabase, event.id, chatId);
}

// ================================================================
// /buyart — User generates art during active event
// ================================================================

async function handleBuyArt(bot, msg, supabase) {
  const chatId = msg.chat.id;
  const userId = msg.from.id.toString();
  const username = msg.from.username || null;

  // Check for active event
  const { data: event } = await supabase
    .from('art_events')
    .select('id, listing_id, max_submissions_per_user, ends_at')
    .eq('chat_id', chatId.toString())
    .eq('status', 'active')
    .single();

  if (!event) {
    return bot.sendMessage(chatId, '🔒 /buyart is only available during art events.\nAsk an admin to start one with /buybot artevent');
  }

  if (new Date(event.ends_at) < new Date()) {
    return bot.sendMessage(chatId, '⏰ This art event has ended!');
  }

  // Check submission limit
  const { count } = await supabase
    .from('art_event_submissions')
    .select('id', { count: 'exact', head: true })
    .eq('event_id', event.id)
    .eq('user_id', userId);

  if (count >= event.max_submissions_per_user) {
    return bot.sendMessage(chatId, `⚠️ You've reached the max of ${event.max_submissions_per_user} submissions for this event.`);
  }

  // Get listing
  const { data: listing } = await supabase
    .from('token_listings')
    .select('token_ticker, mascot_description, mascot_type, logo_cached_base64')
    .eq('id', event.listing_id)
    .single();

  // Random tier for variety
  const randomTier = Math.floor(Math.random() * 4) + 1;
  const prompt = await buildArtPrompt(listing?.mascot_description, listing?.mascot_type, randomTier, listing?.token_ticker);

  const statusMsg = await bot.sendMessage(chatId, '🎨 Generating your buy card art...', { parse_mode: 'Markdown' });
  const eventProgress = startProgressBar(bot, { chatId, messageId: statusMsg.message_id }, {
    title: '🎨 Generating your buy card art',
    expectedSeconds: 35,
    stages: pickImageStages(),
  });

  try {
    const base64 = await generateArt(prompt, listing?.logo_cached_base64, {
      call_site: 'art_events',
      caller_id: userId,
      caller_type: 'internal',
      endpoint: '/buyart',
      params: { listing_id: event.listing_id, event_id: event.id, tier: randomTier },
    });
    const imgBuffer = Buffer.from(base64, 'base64');

    // Bar stays at 95% until image is ready — stop + delete right before sending
    await eventProgress.stop('success');
    bot.deleteMessage(chatId, statusMsg.message_id).catch(e => console.warn('[ART-EVENTS] delete status msg failed:', e.message));

    // Post art with vote buttons + download
    const artMsg = await bot.sendPhoto(chatId, imgBuffer, {
      caption: `🎨 Buy card art by @${username || 'anonymous'}\nVote for which tier this fits:`,
      reply_markup: {
        inline_keyboard: [
          [
            { text: `${TIER_EMOJI[1]} T1 Buy`, callback_data: 'artvote:1' },
            { text: `${TIER_EMOJI[2]} T2 Notable`, callback_data: 'artvote:2' },
          ],
          [
            { text: `${TIER_EMOJI[3]} T3 Big`, callback_data: 'artvote:3' },
            { text: `${TIER_EMOJI[4]} T4 Whale`, callback_data: 'artvote:4' },
          ],
          [
            { text: '📥 Download', callback_data: 'artdl' },
          ],
        ],
      },
    });

    // Store submission
    await supabase.from('art_event_submissions').insert({
      event_id: event.id,
      listing_id: event.listing_id,
      user_id: userId,
      username,
      image_base64: base64,
      prompt_used: prompt,
      message_id: artMsg.message_id.toString(),
    });

    // Update event stats
    await supabase.rpc('increment_event_submissions', { event_uuid: event.id });

  } catch (err) {
    console.error('Art generation failed:', err.message);
    await eventProgress.stop('fail');
    await bot.editMessageText('❌ Generation failed. Try again!', {
      chat_id: chatId,
      message_id: statusMsg.message_id,
    });
  }
}

// ================================================================
// Download callback for event art
// ================================================================

async function handleArtDownloadCallback(bot, callbackQuery, supabase) {
  const messageId = callbackQuery.message.message_id.toString();
  const chatId = callbackQuery.message.chat.id;
  const userId = callbackQuery.from.id.toString();

  const { data: submission } = await supabase
    .from('art_event_submissions')
    .select('image_base64, listing_id')
    .eq('message_id', messageId)
    .single();

  if (!submission || !submission.image_base64) {
    return bot.answerCallbackQuery(callbackQuery.id, { text: 'Image not found.' });
  }

  await bot.answerCallbackQuery(callbackQuery.id, { text: '📥 Sending file...' });

  const imgBuffer = Buffer.from(submission.image_base64, 'base64');

  // DM the file to the user
  try {
    await bot.sendDocument(userId, imgBuffer, {
      caption: '🎨 Buy card art — downloaded from community event',
    }, {
      filename: `buycard_event_art.png`,
      contentType: 'image/png',
    });
  } catch (err) {
    // Can't DM — send as document reply in group
    await bot.sendDocument(chatId, imgBuffer, {
      caption: `📥 @${callbackQuery.from.username || 'user'}`,
    }, {
      filename: `buycard_event_art.png`,
      contentType: 'image/png',
    });
  }
}

// ================================================================
// Vote callback handler
// ================================================================

async function handleArtVoteCallback(bot, callbackQuery, supabase) {
  const tier = parseInt(callbackQuery.data.split(':')[1]);
  const voterId = callbackQuery.from.id.toString();
  const messageId = callbackQuery.message.message_id.toString();

  if (tier < 1 || tier > 4) {
    return bot.answerCallbackQuery(callbackQuery.id, { text: 'Invalid tier.' });
  }

  const { data: submission } = await supabase
    .from('art_event_submissions')
    .select('id, user_id, event_id, votes_t1, votes_t2, votes_t3, votes_t4, total_votes')
    .eq('message_id', messageId)
    .single();

  if (!submission) {
    return bot.answerCallbackQuery(callbackQuery.id, { text: 'Submission not found.' });
  }

  if (submission.user_id === voterId) {
    return bot.answerCallbackQuery(callbackQuery.id, { text: "Can't vote on your own art!" });
  }

  // Check for existing vote
  const { data: existingVote } = await supabase
    .from('art_event_votes')
    .select('id, tier_voted')
    .eq('submission_id', submission.id)
    .eq('voter_id', voterId)
    .single();

  if (existingVote) {
    if (existingVote.tier_voted === tier) {
      return bot.answerCallbackQuery(callbackQuery.id, { text: `Already voted ${TIER_EMOJI[tier]} T${tier}` });
    }

    // Change vote
    const oldCol = `votes_t${existingVote.tier_voted}`;
    const newCol = `votes_t${tier}`;

    await supabase.from('art_event_votes').update({ tier_voted: tier }).eq('id', existingVote.id);

    const updates = {};
    updates[oldCol] = Math.max(0, (submission[oldCol] || 0) - 1);
    updates[newCol] = (submission[newCol] || 0) + 1;
    await supabase.from('art_event_submissions').update(updates).eq('id', submission.id);

    return bot.answerCallbackQuery(callbackQuery.id, { text: `Changed to ${TIER_EMOJI[tier]} T${tier}!` });
  }

  // New vote
  const { error } = await supabase.from('art_event_votes').insert({
    submission_id: submission.id,
    voter_id: voterId,
    tier_voted: tier,
  });

  if (error) return bot.answerCallbackQuery(callbackQuery.id, { text: 'Vote failed.' });

  const tierCol = `votes_t${tier}`;
  const updates = {};
  updates[tierCol] = (submission[tierCol] || 0) + 1;
  updates['total_votes'] = (submission.total_votes || 0) + 1;
  await supabase.from('art_event_submissions').update(updates).eq('id', submission.id);

  return bot.answerCallbackQuery(callbackQuery.id, {
    text: `${TIER_EMOJI[tier]} Voted T${tier}! (${updates.total_votes} total)`,
  });
}

// ================================================================
// End event — tally votes, move to admin review
// ================================================================

async function endArtEvent(bot, supabase, eventId, chatId) {
  const { data: event } = await supabase
    .from('art_events')
    .select('*')
    .eq('id', eventId)
    .single();

  if (!event || event.status !== 'active') return;

  await supabase.from('art_events').update({ status: 'review' }).eq('id', eventId);

  const { data: submissions } = await supabase
    .from('art_event_submissions')
    .select('*')
    .eq('event_id', eventId)
    .order('total_votes', { ascending: false });

  if (!submissions || submissions.length === 0) {
    await bot.sendMessage(chatId, '🎨 Art event ended — no submissions received.');
    await supabase.from('art_events').update({ status: 'completed' }).eq('id', eventId);
    return;
  }

  // Get pool capacity for context in review
  const poolCounts = await getPoolCounts(supabase, event.listing_id);
  const { data: config } = await supabase
    .from('buy_bot_config')
    .select('tiers_active, is_premium')
    .eq('listing_id', event.listing_id)
    .single();

  const isPremium = config?.is_premium || false;
  const poolLimit = getPoolLimit(isPremium ? 'premium' : 'free', 'image');

  // Tally winning tier per submission
  for (const sub of submissions) {
    const votes = [
      { tier: 1, count: sub.votes_t1 || 0 },
      { tier: 2, count: sub.votes_t2 || 0 },
      { tier: 3, count: sub.votes_t3 || 0 },
      { tier: 4, count: sub.votes_t4 || 0 },
    ];
    votes.sort((a, b) => b.count - a.count);
    const winningTier = votes[0].count > 0 ? votes[0].tier : null;

    await supabase
      .from('art_event_submissions')
      .update({ voted_tier: winningTier, final_tier: winningTier })
      .eq('id', sub.id);

    sub.voted_tier = winningTier;
    sub.final_tier = winningTier;
  }

  // Stats
  const uniqueUsers = new Set(submissions.map((s) => s.user_id));
  const totalVotes = submissions.reduce((sum, s) => sum + (s.total_votes || 0), 0);

  await supabase.from('art_events').update({
    total_submissions: submissions.length,
    total_votes: totalVotes,
    total_participants: uniqueUsers.size,
  }).eq('id', eventId);

  // Summary
  const summary =
    `🎨 ART EVENT COMPLETE\n\n` +
    `📊 ${submissions.length} submissions from ${uniqueUsers.size} artists\n` +
    `🗳 ${totalVotes} total votes\n\n` +
    `Admin: review and approve the best pieces 👇`;

  const summaryMsg = await bot.sendMessage(chatId, summary);
  await supabase.from('art_events').update({ summary_message_id: summaryMsg.message_id.toString() }).eq('id', eventId);

  // Post top 10 for review with pool capacity context
  const topSubs = submissions.slice(0, 10);
  for (const sub of topSubs) {
    const votedTier = sub.voted_tier || 1;
    const tierLabel = TIERS[votedTier]?.label || 'Unvoted';
    const voteBreakdown = `T1:${sub.votes_t1} T2:${sub.votes_t2} T3:${sub.votes_t3} T4:${sub.votes_t4}`;

    // Pool capacity for voted tier
    const tierCount = poolCounts[votedTier] || 0;
    const tierFull = tierCount >= poolLimit;
    const poolInfo = tierFull
      ? `\n⚠️ T${votedTier} pool FULL (${tierCount}/${poolLimit})`
      : `\nPool: T${votedTier} has ${poolLimit - tierCount} slot${poolLimit - tierCount !== 1 ? 's' : ''} left`;

    try {
      const imgBuffer = Buffer.from(sub.image_base64, 'base64');
      await bot.sendPhoto(chatId, imgBuffer, {
        caption:
          `By @${sub.username || 'anonymous'} | Voted: ${TIER_EMOJI[votedTier] || '❓'} ${tierLabel}\n` +
          `Votes: ${voteBreakdown} | Total: ${sub.total_votes}${poolInfo}`,
        reply_markup: {
          inline_keyboard: [
            [
              { text: '✅ Approve', callback_data: `artreview:${sub.id}:approve` },
              { text: '❌ Reject', callback_data: `artreview:${sub.id}:reject` },
            ],
            [
              { text: `${TIER_EMOJI[1]} T1`, callback_data: `artreview:${sub.id}:tier:1` },
              { text: `${TIER_EMOJI[2]} T2`, callback_data: `artreview:${sub.id}:tier:2` },
              { text: `${TIER_EMOJI[3]} T3`, callback_data: `artreview:${sub.id}:tier:3` },
              { text: `${TIER_EMOJI[4]} T4`, callback_data: `artreview:${sub.id}:tier:4` },
            ],
            [
              { text: '📥 Download', callback_data: `artreview:${sub.id}:download` },
            ],
          ],
        },
      });
    } catch (err) {
      console.error(`Failed to post review for ${sub.id}:`, err.message);
    }
  }
}

// ================================================================
// Admin review callback
// ================================================================

async function handleArtReviewCallback(bot, callbackQuery, supabase) {
  const parts = callbackQuery.data.split(':');
  const submissionId = parts[1];
  const action = parts[2];
  const chatId = callbackQuery.message.chat.id;
  const userId = callbackQuery.from.id.toString();

  const admins = await bot.getChatAdministrators(chatId);
  const isAdmin = admins.some((a) => a.user.id.toString() === userId);
  if (!isAdmin) return bot.answerCallbackQuery(callbackQuery.id, { text: 'Only admins can review.' });

  const { data: submission } = await supabase
    .from('art_event_submissions')
    .select('*')
    .eq('id', submissionId)
    .single();

  if (!submission) return bot.answerCallbackQuery(callbackQuery.id, { text: 'Not found.' });

  // --- DOWNLOAD ---
  if (action === 'download') {
    if (!submission.image_base64) {
      return bot.answerCallbackQuery(callbackQuery.id, { text: 'No image data.' });
    }

    await bot.answerCallbackQuery(callbackQuery.id, { text: '📥 Sending...' });
    const imgBuffer = Buffer.from(submission.image_base64, 'base64');

    try {
      await bot.sendDocument(userId, imgBuffer, {
        caption: `🎨 Event art by @${submission.username || 'anonymous'}`,
      }, { filename: 'buycard_event_art.png', contentType: 'image/png' });
    } catch (_) {
      await bot.sendDocument(chatId, imgBuffer, {
        caption: '📥 Event art download',
      }, { filename: 'buycard_event_art.png', contentType: 'image/png' });
    }
    return;
  }

  // --- APPROVE ---
  if (action === 'approve') {
    const finalTier = submission.admin_tier_override || submission.voted_tier || 1;

    // Check pool capacity
    const poolCounts = await getPoolCounts(supabase, submission.listing_id);
    const { data: config } = await supabase
      .from('buy_bot_config')
      .select('is_premium')
      .eq('listing_id', submission.listing_id)
      .single();

    const isPremium = config?.is_premium || false;
    const poolLimit = getPoolLimit(isPremium ? 'premium' : 'free', 'image');
    const tierCount = poolCounts[finalTier] || 0;

    if (tierCount >= poolLimit) {
      // Pool full — approve but don't add to pool
      await supabase
        .from('art_event_submissions')
        .update({ admin_approved: true, final_tier: finalTier, added_to_pool: false })
        .eq('id', submissionId);

      await bot.answerCallbackQuery(callbackQuery.id, {
        text: `⚠️ T${finalTier} pool full! Art approved but not added. Download it or free space with /buybot pool.`,
      });

      await bot.editMessageCaption(
        `✅ APPROVED — ${TIER_EMOJI[finalTier]} ${TIERS[finalTier].label} (⚠️ pool full, not added)\nBy @${submission.username || 'anonymous'}\n📥 Use download button to save`,
        { chat_id: chatId, message_id: callbackQuery.message.message_id }
      );
      return;
    }

    // Pool has space — add to pool
    await supabase.from('art_event_submissions')
      .update({ admin_approved: true, final_tier: finalTier })
      .eq('id', submissionId);

    const { data: poolEntry } = await supabase
      .from('buy_card_pool')
      .insert({
        listing_id: submission.listing_id,
        tier: finalTier,
        media_type: 'image',
        image_base64: submission.image_base64,
        source: 'community',
        prompt_used: submission.prompt_used,
        created_by_user_id: submission.user_id,
        created_by_username: submission.username,
        active: true,
        admin_approved: true,
      })
      .select('id')
      .single();

    if (poolEntry) {
      await supabase.from('art_event_submissions')
        .update({ added_to_pool: true, pool_entry_id: poolEntry.id })
        .eq('id', submissionId);
    }

    // Raffle entries
    const raffleEntries = RAFFLE_ENTRIES[finalTier] || 1;
    await supabase.from('art_event_submissions')
      .update({ raffle_entries: raffleEntries })
      .eq('id', submissionId);

    const tierLabel = TIERS[finalTier]?.label || `T${finalTier}`;
    await bot.answerCallbackQuery(callbackQuery.id, { text: `✅ Approved → ${tierLabel}!` });
    await bot.editMessageCaption(
      `✅ APPROVED — ${TIER_EMOJI[finalTier]} ${tierLabel} (added to pool)\nBy @${submission.username || 'anonymous'}`,
      { chat_id: chatId, message_id: callbackQuery.message.message_id }
    );

  // --- REJECT ---
  } else if (action === 'reject') {
    await supabase.from('art_event_submissions')
      .update({ admin_approved: false })
      .eq('id', submissionId);

    await bot.answerCallbackQuery(callbackQuery.id, { text: '❌ Rejected.' });
    await bot.editMessageCaption(
      `❌ REJECTED\nBy @${submission.username || 'anonymous'}`,
      { chat_id: chatId, message_id: callbackQuery.message.message_id }
    );

  // --- TIER OVERRIDE ---
  } else if (action === 'tier') {
    const overrideTier = parseInt(parts[3]);
    if (overrideTier < 1 || overrideTier > 4) return;

    await supabase.from('art_event_submissions')
      .update({ admin_tier_override: overrideTier, final_tier: overrideTier })
      .eq('id', submissionId);

    const tierLabel = TIERS[overrideTier]?.label || `T${overrideTier}`;
    await bot.answerCallbackQuery(callbackQuery.id, {
      text: `Tier → ${TIER_EMOJI[overrideTier]} ${tierLabel}. Now approve or reject.`,
    });
  }

  // Check if all reviewed → complete event
  const { data: event } = await supabase
    .from('art_events')
    .select('id')
    .eq('id', submission.event_id)
    .eq('status', 'review')
    .single();

  if (event) {
    const { count: pending } = await supabase
      .from('art_event_submissions')
      .select('id', { count: 'exact', head: true })
      .eq('event_id', event.id)
      .is('admin_approved', null);

    if (pending === 0) {
      await supabase.from('art_events').update({ status: 'completed' }).eq('id', event.id);

      const { count: added } = await supabase
        .from('art_event_submissions')
        .select('id', { count: 'exact', head: true })
        .eq('event_id', event.id)
        .eq('added_to_pool', true);

      await bot.sendMessage(chatId, `🎉 All submissions reviewed! ${added} piece${added !== 1 ? 's' : ''} added to the buy card pool.`);
    }
  }
}

// ================================================================
// Supabase RPC (run in SQL editor):
// CREATE OR REPLACE FUNCTION increment_event_submissions(event_uuid UUID)
// RETURNS void AS $$
// BEGIN
//   UPDATE art_events SET total_submissions = total_submissions + 1 WHERE id = event_uuid;
// END;
// $$ LANGUAGE plpgsql;
// ================================================================

module.exports = {
  handleArtEvent,
  handleArtEventEnd,
  handleBuyArt,
  handleArtDownloadCallback,
  handleArtVoteCallback,
  handleArtReviewCallback,
  endArtEvent,
};