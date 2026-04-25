// bot/commands/video.js
// /video — AI video generation for subscribed users
// Quick flow: random scene, auto-generate
// Director flow: user picks scene + tier, previews still, animates for 1 credit

const { supabase } = require('../lib/supabase');
const { getUserTier, getGroupTier } = require('../lib/subscription');
const { getOrCreateCredits, consumeCredit, getWeeklyAllowance, addPurchasedCredits, CREDIT_PACKS } = require('../services/video-credits');
const { findMatchingTransaction } = require('../lib/payment-match');
const { REVENUE_WALLET } = require('../lib/subscription');
const { assembleCore2Prompt } = require('../lib/buybot-assembler');
const { generateImage } = require('../lib/gemini-service');
const { generateVideo } = require('../services/video-generator');
const { startProgressBar, pickImageStages, pickVideoStages } = require('../lib/progress-bar');

// In-memory wizard sessions + generation locks
const videoSessions = new Map(); // userId → { scene, tier, stillBase64, chatId, listingId, ... }
const generatingUsers = new Set(); // userId → prevents concurrent generation

// Daily still regen limits by tier
const STILL_LIMITS = { free: 0, standard: 30, premium: 60 };

async function getStillCount(userId) {
  const today = new Date().toISOString().split('T')[0];
  const { data } = await supabase
    .from('daily_usage')
    .select('video_still_regens')
    .eq('entity_type', 'user')
    .eq('entity_id', String(userId))
    .eq('usage_date', today)
    .single();
  return data?.video_still_regens || 0;
}

async function incrementStillCount(userId) {
  const today = new Date().toISOString().split('T')[0];
  const { data: existing } = await supabase
    .from('daily_usage')
    .select('id, video_still_regens')
    .eq('entity_type', 'user')
    .eq('entity_id', String(userId))
    .eq('usage_date', today)
    .single();

  if (existing) {
    await supabase.from('daily_usage')
      .update({ video_still_regens: (existing.video_still_regens || 0) + 1 })
      .eq('id', existing.id);
  } else {
    await supabase.from('daily_usage')
      .insert({ entity_type: 'user', entity_id: String(userId), usage_date: today, video_still_regens: 1 });
  }
}

// Scene config
const SCENES = {
  button_slam:   { label: 'Button Slam',   icon: '⚡', gate: 'standard' },
  power_up:      { label: 'Power Up',      icon: '💪', gate: 'standard' },
  meteor_strike: { label: 'Meteor Strike', icon: '☄️', gate: 'standard' },
  rally_cry:     { label: 'Rally Cry',     icon: '📢', gate: 'standard' },
  titan_rise:    { label: 'Titan Rise',    icon: '🗿', gate: 'standard' },
  rocket_launch: { label: 'Rocket Launch', icon: '🚀', gate: 'standard' },
  gold_rush:     { label: 'Gold Rush',     icon: '💰', gate: 'premium' },
  money_reign:   { label: 'Money Reign',   icon: '👑', gate: 'premium' },
  supercar:      { label: 'Supercar',      icon: '🏎️', gate: 'premium' },
};

const TIER_LABELS = { 1: 'T1 — Street Level', 2: 'T2 — City Scale', 3: 'T3 — Epic', 4: 'T4 — Cosmic' };

// Camera motion presets — short direct prompts for Grok Imagine
// Grok only sees the image + this text. Keep it simple and specific.
const CAMERA_MOTIONS = {
  epic_pullback: {
    label: '🎬 Zoom Out',
    prompt: 'Camera starts close on the subject then slowly zooms out, pulling back to reveal the full environment and scale of the scene.',
  },
  slow_orbit: {
    label: '🌀 Orbit',
    prompt: 'Camera slowly orbits around the subject in a circular motion, rotating around them while keeping them centered in frame.',
  },
  dramatic_push: {
    label: '🎯 Push In',
    prompt: 'Camera slowly pushes forward toward the subject, getting closer and closer, building intensity as the subject fills more of the frame.',
  },
  sweeping_pan: {
    label: '📐 Pan',
    prompt: 'Camera pans smoothly from left to right across the full scene, sweeping laterally to reveal the entire environment.',
  },
  slowmo: {
    label: '⏱️ Slowmo',
    prompt: 'Camera holds steady while everything moves in ultra slow motion. Particles hang in air, effects crawl, fabric drifts. Time nearly frozen.',
  },
  none: {
    label: '⏭️ Just Animate',
    prompt: 'Camera holds steady. Subject has subtle natural movement. Environmental particles and atmosphere shift gently.',
  },
};

function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

// Session cleanup every 10 min
setInterval(() => {
  const now = Date.now();
  for (const [id, s] of videoSessions) {
    if (now - (s.lastActivity || s.createdAt) > 30 * 60 * 1000) videoSessions.delete(id);
  }
}, 10 * 60 * 1000);

// ════════════════════════════════════════════
// GET TOKEN + DNA FOR GROUP
// ════════════════════════════════════════════

async function getGroupToken(chatId) {
  const { data: listing } = await supabase
    .from('token_listings')
    .select('id, token_ticker, token_name, mascot_description, mascot_type, mascot_confidence, logo_cached_base64, dna_description, dna_mode')
    .eq('group_chat_id', chatId.toString())
    .eq('status', 'active')
    .limit(1)
    .single();
  return listing;
}

function buildDna(listing) {
  const desc = listing.mascot_description || listing.dna_description || null;
  const mode = listing.dna_mode || (listing.mascot_type ? 'mascot' : 'logo');
  if (!desc) return null;
  return { mode, description: desc, mascot_type: listing.mascot_type, mascot_confidence: listing.mascot_confidence || 5 };
}

// ════════════════════════════════════════════
// /video — ENTRY POINT
// ════════════════════════════════════════════

async function handleVideo(bot, msg, args) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;

  // Must be in a group
  if (chatId > 0) {
    return bot.sendMessage(chatId, '🎬 Use /video in a group where a token is configured.');
  }

  // Check concurrent generation
  if (generatingUsers.has(userId)) {
    return bot.sendMessage(chatId, '⏳ You already have a video generating. Please wait for it to finish.');
  }

  // Get token
  const listing = await getGroupToken(chatId);
  if (!listing) {
    return bot.sendMessage(chatId, '⚠️ No token configured in this group. An admin needs to run /buybot wizard first.');
  }

  // Check user tier + credits
  const userTier = await getUserTier(userId);
  const allowance = getWeeklyAllowance(userTier);

  if (allowance === 0) {
    // Build scene preview showing what they'd unlock
    const standardScenes = Object.entries(SCENES).filter(([_, s]) => s.gate === 'standard');
    const premiumScenes = Object.entries(SCENES).filter(([_, s]) => s.gate === 'premium');

    let sceneList = standardScenes.map(([_, s]) => `${s.icon} ${s.label}`).join(' · ');
    let premList = premiumScenes.map(([_, s]) => `${s.icon} ${s.label}`).join(' · ');

    return bot.sendMessage(chatId,
      `🎬 *AI Video Generation*\n\n` +
      `Create cinematic videos for your token with AI.\n\n` +
      `⭐ *Standard — 0.15 SOL/mo:*\n` +
      `10 videos/week · ${standardScenes.length} scenes\n` +
      `${sceneList}\n\n` +
      `👑 *Premium — 0.3 SOL/mo:*\n` +
      `30 videos/week · All ${standardScenes.length + premiumScenes.length} scenes + Director mode\n` +
      `${premList}\n\n` +
      `_Each video is a unique AI-generated cinematic clip for your token._`,
      {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [{ text: '⭐ Upgrade to Standard', callback_data: 'sub_menu' }],
            [{ text: '👑 Go Premium', callback_data: 'sub_menu' }],
          ],
        },
      }
    );
  }

  const credits = await getOrCreateCredits(userId, userTier);
  if (credits.credits_remaining <= 0) {
    const resetDate = new Date(credits.period_end).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const packButtons = CREDIT_PACKS.map(p => ({
      text: `${p.credits} Credits — ${p.solPrice} SOL`,
      callback_data: `vidpack:${p.id}:${chatId}`,
    }));

    return bot.sendMessage(chatId,
      `🎬 You've used all ${credits.credits_used} video credits this week.\n\n` +
      `Credits reset on ${resetDate}.\n\n` +
      `💎 *Buy a credit pack* to keep generating:`,
      {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            packButtons,
            [{ text: '⭐ Upgrade for More Weekly Credits', callback_data: 'sub_menu' }],
          ],
        },
      }
    );
  }

  // Direct args bypass — /video quick or /video studio
  if (args?.[0]?.toLowerCase() === 'quick') {
    return quickGenerate(bot, chatId, userId, listing, userTier, credits);
  }
  if (['direct', 'director', 'studio'].includes(args?.[0]?.toLowerCase())) {
    return showScenePicker(bot, chatId, userId, listing, userTier, credits);
  }

  // Default: show mode picker
  return bot.sendMessage(chatId,
    `🎬 *Video Generator — $${listing.token_ticker}*\n\n` +
    `🎟️ Credits: ${credits.credits_remaining} remaining\n\n` +
    `Choose your mode:`,
    {
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          [
            { text: '⚡ Quick Generate', callback_data: `vid_quick:${listing.id}:${userId}` },
            { text: '🎬 Studio Mode', callback_data: `vid_studio:${listing.id}:${userId}` },
          ],
          [{ text: '❌ Cancel', callback_data: `vid_cancel:${userId}` }],
        ],
      },
    }
  );
}

// ════════════════════════════════════════════
// QUICK FLOW
// ════════════════════════════════════════════

async function quickGenerate(bot, chatId, userId, listing, userTier, credits) {
  // Pick random scene appropriate to tier
  const availableScenes = Object.entries(SCENES)
    .filter(([_, cfg]) => cfg.gate === 'standard' || (cfg.gate === 'premium' && userTier === 'premium'))
    .map(([id]) => id);

  const sceneId = pick(availableScenes);
  const tier = pick([3, 4]); // high-impact tiers for quick flow

  // Store session (same as director flow)
  videoSessions.set(userId.toString(), {
    createdAt: Date.now(),
    chatId,
    listingId: listing.id,
    listing,
    userTier,
    credits,
    sceneId,
    tier,
    flowType: 'quick',
  });

  const session = videoSessions.get(userId.toString());
  await generateStillPreview(bot, chatId, userId.toString(), session, sceneId, tier);
}

// ════════════════════════════════════════════
// DIRECTOR FLOW — SCENE PICKER
// ════════════════════════════════════════════

async function showScenePicker(bot, chatId, userId, listing, userTier, credits) {
  const rows = [];
  const sceneEntries = Object.entries(SCENES);

  for (let i = 0; i < sceneEntries.length; i += 3) {
    const row = [];
    for (let j = i; j < Math.min(i + 3, sceneEntries.length); j++) {
      const [id, cfg] = sceneEntries[j];
      const locked = cfg.gate === 'premium' && userTier !== 'premium';
      if (locked) {
        row.push({ text: `🔒 ${cfg.label}`, callback_data: `vid_locked` });
      } else {
        row.push({ text: `${cfg.icon} ${cfg.label}`, callback_data: `vid_scene:${id}:${listing.id}` });
      }
    }
    rows.push(row);
  }
  rows.push([{ text: '❌ Cancel', callback_data: `vid_cancel:${userId}` }]);

  // Store session
  videoSessions.set(userId.toString(), {
    createdAt: Date.now(),
    chatId,
    listingId: listing.id,
    listing,
    userTier,
    credits,
  });

  await bot.sendMessage(chatId,
    `🎬 *Video Director — $${listing.token_ticker}*\n\n` +
    `Credits: ${credits.credits_remaining} remaining\n` +
    `Pick a scene:`,
    { parse_mode: 'Markdown', reply_markup: { inline_keyboard: rows } }
  );
}

// ════════════════════════════════════════════
// DIRECTOR FLOW — TIER PICKER
// ════════════════════════════════════════════

async function handleSceneCallback(bot, query, sceneId, listingId) {
  const userId = query.from.id.toString();
  const session = videoSessions.get(userId);
  if (!session) return bot.answerCallbackQuery(query.id, { text: 'Session expired. Run /video direct again.' });

  await bot.answerCallbackQuery(query.id);
  session.sceneId = sceneId;

  // Check if scene has T1/T2 (premium scenes only have T3/T4)
  const isPremiumScene = SCENES[sceneId]?.gate === 'premium';
  const tiers = isPremiumScene ? [3, 4] : [1, 2, 3, 4];

  const rows = [];
  for (let i = 0; i < tiers.length; i += 2) {
    const row = [];
    for (let j = i; j < Math.min(i + 2, tiers.length); j++) {
      const t = tiers[j];
      row.push({ text: TIER_LABELS[t], callback_data: `vid_tier:${t}:${sceneId}` });
    }
    rows.push(row);
  }
  rows.push([{ text: '⬅️ Back', callback_data: `vid_back_scenes:${listingId}` }, { text: '❌ Cancel', callback_data: `vid_cancel:${userId}` }]);

  await bot.editMessageText(
    `🎬 *${SCENES[sceneId].icon} ${SCENES[sceneId].label}*\n\nPick intensity:`,
    {
      chat_id: query.message.chat.id,
      message_id: query.message.message_id,
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: rows },
    }
  );
}

// ════════════════════════════════════════════
// DIRECTOR FLOW — TIER SELECTED → GENERATE STILL
// ════════════════════════════════════════════

async function handleTierCallback(bot, query, tier, sceneId) {
  const userId = query.from.id.toString();
  const session = videoSessions.get(userId);
  if (!session) return bot.answerCallbackQuery(query.id, { text: 'Session expired.' });

  await bot.answerCallbackQuery(query.id);
  session.sceneId = sceneId;
  session.tier = tier;

  // Show "generating" status by editing the tier picker message
  const chatId = query.message.chat.id;
  await bot.editMessageText(
    `🎨 Generating still preview...\n⏳ 10-15 seconds.\n_AI generation may produce unexpected results._`,
    { chat_id: chatId, message_id: query.message.message_id, parse_mode: 'Markdown' }
  );

  const statusMsgId = query.message.message_id;
  await generateStillPreview(bot, chatId, userId, session, sceneId, tier, statusMsgId);
}

// ════════════════════════════════════════════
// SHARED: GENERATE STILL PREVIEW
// ════════════════════════════════════════════

/**
 * Generate a still preview and send it with action buttons.
 * @param {number|null} statusMsgId — if provided, deletes this message after sending photo
 */
async function generateStillPreview(bot, chatId, userId, session, sceneId, tier, statusMsgId) {
  // Check daily still limit
  const stillLimit = STILL_LIMITS[session.userTier] || STILL_LIMITS.standard;
  const stillCount = await getStillCount(userId);
  if (stillCount >= stillLimit) {
    const msg = `🎨 Daily still limit reached (${stillCount}/${stillLimit}).\n\n💎 Upgrade for more: /upgrade`;
    if (statusMsgId) {
      return bot.editMessageText(msg, { chat_id: chatId, message_id: statusMsgId, parse_mode: 'Markdown' });
    }
    return bot.sendMessage(chatId, msg, { parse_mode: 'Markdown' });
  }

  // Send a status message if we don't already have one
  let cleanupMsgId = statusMsgId;
  if (!cleanupMsgId) {
    const statusMsg = await bot.sendMessage(chatId,
      `🎨 Generating still preview...`,
      { parse_mode: 'Markdown' }
    );
    cleanupMsgId = statusMsg.message_id;
  }

  const progress = startProgressBar(bot, { chatId, messageId: cleanupMsgId }, {
    title: '🎨 Generating still preview',
    expectedSeconds: 20,
    stages: pickImageStages(),
  });

  try {
    const listing = session.listing;
    const dna = buildDna(listing);

    // Assemble prompt — all text disabled for video stills
    const noTextConfig = { subscriptionTier: 'free', text_enabled_t1: false, text_enabled_t2: false, text_enabled_t3: false, text_enabled_t4: false };
    const result = await assembleCore2Prompt({
      scene: sceneId,
      tier,
      dna,
      ticker: listing.token_ticker,
      videoOnly: true,
      textConfig: noTextConfig,
    });

    if (!result) throw new Error('No prompts available for this scene/tier');
    // Same pipeline as buybot — use the assembled prompt with reference image
    // No-text instruction is already in assembler negatives for videoOnly
    const referenceImages = listing.logo_cached_base64 ? [{ base64: listing.logo_cached_base64 }] : [];
    const finalPrompt = result.prompt;
    console.log(`[VIDEO-DEBUG] Scene: ${sceneId} T${tier} | Prompt: ${finalPrompt.substring(0, 200)}`);
    const stillBase64 = await generateImage(finalPrompt, {
      referenceImages,
      meta: {
        call_site: 'video_stills',
        caller_id: String(userId),
        caller_type: 'internal',
        endpoint: `/video:${session.flowType || 'studio'}`,
        params: { listing_id: listing.id, scene_id: sceneId, tier },
      },
    });

    session.stillBase64 = stillBase64;
    session.prompt = result.prompt;

    // Track daily still usage
    await incrementStillCount(userId).catch(e => console.warn('[VIDEO] still count increment:', e.message));

    // Determine regen callback based on flow type
    const regenCallback = session.flowType === 'quick'
      ? `vid_quickregen:${sceneId}:${tier}`
      : `vid_regen:${sceneId}:${tier}`;

    // Send still preview with action buttons
    const imgBuffer = Buffer.from(stillBase64, 'base64');

    // Studio mode: show camera picker. Quick mode: show direct animate button.
    let actionButtons;
    if (session.flowType === 'quick') {
      actionButtons = [
        [
          { text: '🎬 Animate (1 credit)', callback_data: `vid_animate:${sceneId}:${tier}` },
          { text: '🔄 New Still', callback_data: regenCallback },
        ],
        [{ text: '❌ Cancel', callback_data: `vid_cancel:${userId}` }],
      ];
    } else {
      actionButtons = [
        [
          { text: '🎬 Choose Camera (1 credit)', callback_data: `vid_camera:${sceneId}:${tier}` },
          { text: '🔄 New Still', callback_data: regenCallback },
        ],
        [{ text: '❌ Cancel', callback_data: `vid_cancel:${userId}` }],
      ];
    }

    await progress.stop('success');
    await bot.sendPhoto(chatId, imgBuffer, {
      caption: `🎬 *Still Preview* — $${listing.token_ticker}\n` +
        `${SCENES[sceneId].icon} ${SCENES[sceneId].label} | T${tier}\n` +
        `🎟️ ${session.credits.credits_remaining} credits remaining\n\n` +
        `_Animation costs 1 credit._`,
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: actionButtons },
    });

    // Clean up the status message
    try { await bot.deleteMessage(chatId, cleanupMsgId); } catch (_) {}

  } catch (e) {
    console.error('[VIDEO-CMD] Still gen failed:', e.message);
    await progress.stop('fail');
    try {
      await bot.editMessageText(
        `❌ Still generation failed. Try again.\n_${e.message}_`,
        { chat_id: chatId, message_id: cleanupMsgId, parse_mode: 'Markdown' }
      );
    } catch (_) {
      await bot.sendMessage(chatId, `❌ Still generation failed. Try /video again.\n_${e.message}_`, { parse_mode: 'Markdown' });
    }
  }
}

// ════════════════════════════════════════════
// DIRECTOR FLOW — ANIMATE
// ════════════════════════════════════════════

async function handleAnimateCallback(bot, query, sceneId, tier) {
  const userId = query.from.id.toString();
  const session = videoSessions.get(userId);
  if (!session || !session.stillBase64) return bot.answerCallbackQuery(query.id, { text: 'Session expired.' });

  if (generatingUsers.has(parseInt(userId))) {
    return bot.answerCallbackQuery(query.id, { text: '⏳ Already generating. Please wait.' });
  }

  await bot.answerCallbackQuery(query.id, { text: '🎬 Animating...' });
  generatingUsers.add(parseInt(userId));

  const chatId = query.message.chat.id;
  const listing = session.listing;

  const statusMsg = await bot.sendMessage(chatId,
    `🎬 Animating $${listing.token_ticker}...`,
    { parse_mode: 'Markdown' }
  );
  const progress = startProgressBar(bot, { chatId, messageId: statusMsg.message_id }, {
    title: `🎬 Animating $${listing.token_ticker}`,
    expectedSeconds: 150,
    stages: pickVideoStages(),
  });

  try {
    // Use selected camera motion or random for quick flow
    const motionId = session.cameraMotion || pick(Object.keys(CAMERA_MOTIONS));
    const motion = CAMERA_MOTIONS[motionId];
    const animPrompt = motion.prompt;

    const result = await generateVideo({
      imageBase64: session.stillBase64,
      prompt: animPrompt,
      duration: 6,
    });

    if (!result?.buffer) throw new Error('No video returned');
    await progress.stop('success');

    // Send video
    await bot.sendVideo(chatId, result.buffer, {
      caption: `🎬 *${listing.token_name || listing.token_ticker}* | ${SCENES[sceneId].label}\n` +
        `${motion.label} | T${tier}\n` +
        `🎟️ ${session.credits.credits_remaining - 1} credits remaining`,
      parse_mode: 'Markdown',
      supports_streaming: true,
    });

    // Consume credit
    await consumeCredit(parseInt(userId));

    // Log
    const flowType = session.flowType || 'director';
    await logGeneration(parseInt(userId), chatId, listing.id, sceneId, tier, flowType, session.prompt, null, null);

    try { await bot.deleteMessage(chatId, statusMsg.message_id); } catch (_) {}

  } catch (e) {
    console.error('[VIDEO-CMD] Animate failed:', e.message);
    await progress.stop('fail');

    // Send the still image as consolation
    try {
      const imgBuf = Buffer.from(session.stillBase64, 'base64');
      await bot.sendPhoto(chatId, imgBuf, {
        caption: `❌ Video generation temporarily unavailable. No credit consumed.\nHere's your still image:`,
      });
    } catch (_) {}

    try { await bot.deleteMessage(chatId, statusMsg.message_id); } catch (_) {}
  } finally {
    generatingUsers.delete(parseInt(userId));
    videoSessions.delete(userId);
  }
}

// ════════════════════════════════════════════
// LOG GENERATION
// ════════════════════════════════════════════

async function logGeneration(userId, chatId, listingId, scene, tier, flowType, promptText, stillUrl, videoUrl) {
  try {
    await supabase.from('video_generations').insert({
      user_id: userId,
      chat_id: chatId,
      listing_id: listingId,
      scene,
      tier,
      flow_type: flowType,
      prompt_text: promptText?.substring(0, 2000),
      still_image_url: stillUrl,
      video_url: videoUrl,
      status: 'completed',
    });
  } catch (e) {
    console.warn('[VIDEO-CMD] Log failed:', e.message);
  }
}

// ════════════════════════════════════════════
// CALLBACK ROUTER
// ════════════════════════════════════════════

async function handleVideoCallback(bot, query) {
  const data = query.data;
  const clickerId = query.from.id.toString();

  // SECURITY: every video callback now bakes the originating user's ID
  // as the LAST `:`-separated segment. If a stranger in the same group
  // clicks a button on someone else's wizard, the IDs won't match and
  // we deny the click instead of mutating the owner's session/message.
  // (Older callbacks without an ID — vid_locked, vid_back_scenes — pass through.)
  // Backward-compat: callbacks issued before this patch won't carry an
  // owner suffix; we accept those (they'll behave as before) so in-flight
  // wizards from the previous deploy don't break on Railway redeploy.
  if (data === 'vid_cancel') {
    // Legacy un-suffixed cancel — accept (pre-deploy session)
    videoSessions.delete(clickerId);
    await bot.answerCallbackQuery(query.id, { text: 'Cancelled.' });
    try { await bot.deleteMessage(query.message.chat.id, query.message.message_id); } catch (_) {}
    return;
  }

  if (data.startsWith('vid_cancel:')) {
    const ownerId = data.split(':')[1];
    if (ownerId !== clickerId) {
      return bot.answerCallbackQuery(query.id, { text: '🔒 Not your wizard — only the user who started it can cancel.', show_alert: true });
    }
    videoSessions.delete(clickerId);
    await bot.answerCallbackQuery(query.id, { text: 'Cancelled.' });
    try { await bot.deleteMessage(query.message.chat.id, query.message.message_id); } catch (_) {}
    return;
  }

  if (data === 'vid_locked') {
    return bot.answerCallbackQuery(query.id, { text: '🔒 Premium scene. Use /upgrade (group) or /premium (DM) to unlock!', show_alert: true });
  }

  // Mode picker callbacks — vid_quick:listingId:ownerId, vid_studio:listingId:ownerId
  if (data.startsWith('vid_quick:') || data.startsWith('vid_studio:')) {
    const parts = data.split(':');
    const listingId = parts[1];
    const ownerId = parts[2]; // may be undefined for legacy pre-deploy clicks
    if (ownerId && ownerId !== clickerId) {
      return bot.answerCallbackQuery(query.id, { text: '🔒 Not your wizard — run /video to start your own.', show_alert: true });
    }
    const userId = query.from.id;
    const chatId = query.message.chat.id;
    await bot.answerCallbackQuery(query.id);
    try { await bot.deleteMessage(chatId, query.message.message_id); } catch (_) {}

    const { data: listing } = await supabase
      .from('token_listings')
      .select('id, token_ticker, token_name, mascot_description, mascot_type, mascot_confidence, logo_cached_base64, dna_description, dna_mode')
      .eq('id', listingId)
      .single();
    if (!listing) return bot.sendMessage(chatId, '⚠️ Token not found.');

    const userTier = await getUserTier(userId);
    const credits = await getOrCreateCredits(userId, userTier);

    if (data.startsWith('vid_quick:')) {
      return quickGenerate(bot, chatId, userId, listing, userTier, credits);
    } else {
      return showScenePicker(bot, chatId, userId, listing, userTier, credits);
    }
  }

  // User scoping — only the session owner can interact with video buttons
  // If session expired (deploy restart, timeout), show a friendly message
  if (data.startsWith('vid_scene:') || data.startsWith('vid_tier:') || data.startsWith('vid_animate:') || data.startsWith('vid_regen:') || data.startsWith('vid_quickregen:') || data.startsWith('vid_camera:') || data.startsWith('vid_motion:')) {
    const userId = query.from.id.toString();
    const session = videoSessions.get(userId);
    if (!session) {
      return bot.answerCallbackQuery(query.id, { text: 'Session expired — run /video again to restart.', show_alert: true });
    }
    // Keep session alive on any interaction
    session.lastActivity = Date.now();
  }

  if (data.startsWith('vid_scene:')) {
    const [, sceneId, listingId] = data.split(':');
    return handleSceneCallback(bot, query, sceneId, listingId);
  }

  if (data.startsWith('vid_tier:')) {
    const [, tier, sceneId] = data.split(':');
    return handleTierCallback(bot, query, parseInt(tier), sceneId);
  }

  // Camera picker — show motion options
  if (data.startsWith('vid_camera:')) {
    const [, sceneId, tier] = data.split(':');
    const userId = query.from.id.toString();
    const session = videoSessions.get(userId);
    if (!session) return bot.answerCallbackQuery(query.id, { text: 'Session expired.' });

    await bot.answerCallbackQuery(query.id);
    const motionButtons = Object.entries(CAMERA_MOTIONS).map(([id, m]) => ([
      { text: m.label, callback_data: `vid_motion:${id}:${sceneId}:${tier}` }
    ]));
    motionButtons.push([{ text: '❌ Cancel', callback_data: `vid_cancel:${userId}` }]);

    await bot.sendMessage(query.message.chat.id,
      `🎬 *Choose Camera Motion*\n\n_Pick how you want the scene to move:_`,
      { parse_mode: 'Markdown', reply_markup: { inline_keyboard: motionButtons } }
    );
    return;
  }

  // Motion selected — animate with chosen camera
  if (data.startsWith('vid_motion:')) {
    const [, motionId, sceneId, tier] = data.split(':');
    const userId = query.from.id.toString();
    const session = videoSessions.get(userId);
    if (!session) return bot.answerCallbackQuery(query.id, { text: 'Session expired.' });
    session.cameraMotion = motionId;
    try { await bot.deleteMessage(query.message.chat.id, query.message.message_id); } catch (_) {}
    return handleAnimateCallback(bot, query, sceneId, parseInt(tier));
  }

  if (data.startsWith('vid_animate:')) {
    const [, sceneId, tier] = data.split(':');
    return handleAnimateCallback(bot, query, sceneId, parseInt(tier));
  }

  if (data.startsWith('vid_regen:')) {
    const [, sceneId, tier] = data.split(':');
    const userId = query.from.id.toString();
    const session = videoSessions.get(userId);
    if (!session) return bot.answerCallbackQuery(query.id, { text: 'Session expired.' });

    await bot.answerCallbackQuery(query.id);
    const chatId = query.message.chat.id;
    try { await bot.deleteMessage(chatId, query.message.message_id); } catch (_) {}
    return generateStillPreview(bot, chatId, userId, session, sceneId, parseInt(tier));
  }

  if (data.startsWith('vid_quickregen:')) {
    // Quick flow regen — new random scene + tier
    const userId = query.from.id.toString();
    const session = videoSessions.get(userId);
    if (!session) return bot.answerCallbackQuery(query.id, { text: 'Session expired. Run /video again.' });

    await bot.answerCallbackQuery(query.id);

    const availableScenes = Object.entries(SCENES)
      .filter(([_, cfg]) => cfg.gate === 'standard' || (cfg.gate === 'premium' && session.userTier === 'premium'))
      .map(([id]) => id);

    const newScene = pick(availableScenes);
    const newTier = pick([3, 4]);
    session.sceneId = newScene;
    session.tier = newTier;

    // Delete old photo, generate new still inline
    const chatId = query.message.chat.id;
    try { await bot.deleteMessage(chatId, query.message.message_id); } catch (_) {}
    return generateStillPreview(bot, chatId, userId, session, newScene, newTier);
  }

  if (data.startsWith('vid_back_scenes:')) {
    const listingId = data.split(':')[1];
    const session = videoSessions.get(query.from.id.toString());
    if (session) {
      return showScenePicker(bot, query.message.chat.id, query.from.id, session.listing, session.userTier, session.credits);
    }
  }

  // Credit pack purchase
  if (data === 'vidpack:cancel') {
    return bot.editMessageText('❌ Cancelled.', {
      chat_id: query.message.chat.id,
      message_id: query.message.message_id,
    });
  }

  if (data.startsWith('vidpack:') && !data.startsWith('vidpackverify:')) {
    const [, packId, groupChatId] = data.split(':');
    return handlePackSelect(bot, query, packId, groupChatId);
  }

  if (data.startsWith('vidpackverify:')) {
    const [, packId, groupChatId, timestamp] = data.split(':');
    return handlePackVerify(bot, query, packId, groupChatId, parseInt(timestamp));
  }
}

// ════════════════════════════════════════════
// CREDIT PACK PURCHASE FLOW
// ════════════════════════════════════════════

async function handlePackSelect(bot, query, packId, groupChatId) {
  const userId = query.from.id;
  const pack = CREDIT_PACKS.find(p => p.id === packId);
  if (!pack) return bot.answerCallbackQuery(query.id, { text: 'Invalid pack.' });

  await bot.answerCallbackQuery(query.id);
  const timestamp = Date.now();

  // Send payment instructions in DM
  try {
    await bot.sendMessage(userId,
      `🎬 <b>Video Credit Pack — ${pack.credits} Credits</b>\n\n` +
      `Send <b>${pack.solPrice} SOL</b> or more to:\n` +
      `<code>${REVENUE_WALLET}</code>\n\n` +
      `⚠️ Send from a wallet you control (not an exchange).\n\n` +
      `After sending, tap "Verify Payment" below.\n` +
      `Payment window: 30 minutes.`,
      {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [{ text: '✅ Verify Payment', callback_data: `vidpackverify:${packId}:${groupChatId}:${timestamp}` }],
            [{ text: '❌ Cancel', callback_data: 'vidpack:cancel' }],
          ],
        },
      }
    );

    // Notify in group that DM was sent
    if (groupChatId && parseInt(groupChatId) < 0) {
      await bot.sendMessage(groupChatId, `📩 @${query.from.username || query.from.first_name} — check your DMs for the credit pack payment!`);
    }
  } catch (e) {
    await bot.sendMessage(query.message.chat.id,
      '⚠️ I couldn\'t DM you. Start a chat with me first: @KatapultLaunchBot'
    );
  }
}

async function handlePackVerify(bot, query, packId, groupChatId, timestamp) {
  const userId = query.from.id;
  const pack = CREDIT_PACKS.find(p => p.id === packId);
  if (!pack) return bot.answerCallbackQuery(query.id, { text: 'Invalid pack.' });

  await bot.answerCallbackQuery(query.id, { text: '🔍 Checking blockchain...' });
  await bot.editMessageText(
    '🔍 <b>Verifying payment on Solana...</b>\n\nThis may take up to 30 seconds.',
    { chat_id: query.message.chat.id, message_id: query.message.message_id, parse_mode: 'HTML' }
  );

  const tx = await findMatchingTransaction({
    expectedAmount: pack.solPrice,
    afterTimestamp: timestamp - (30 * 60 * 1000),
    beforeTimestamp: Date.now(),
  });

  if (!tx) {
    await bot.editMessageText(
      '❌ <b>No matching transaction found.</b>\n\n' +
      `Make sure you sent at least <b>${pack.solPrice} SOL</b>. If you just sent it, wait a minute and try again.`,
      {
        chat_id: query.message.chat.id,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [{ text: '🔄 Retry Verification', callback_data: `vidpackverify:${packId}:${groupChatId}:${timestamp}` }],
            [{ text: '❌ Cancel', callback_data: 'vidpack:cancel' }],
          ],
        },
      }
    );
    return;
  }

  // Payment verified — add credits
  const userTier = await getUserTier(userId);
  const result = await addPurchasedCredits(userId, userTier, pack.credits);

  // Record in subscription_history for replay protection
  await supabase.from('subscription_history').insert({
    entity_type: 'user',
    entity_id: userId,
    tier: userTier,
    previous_tier: userTier,
    action: 'credit_pack',
    paid_by: userId,
    tx_signature: tx.signature,
    amount_sol: pack.solPrice,
  });

  await bot.editMessageText(
    `✅ <b>${pack.credits} video credits added!</b>\n\n` +
    `You now have <b>${result.credits_remaining}</b> credits this week.\n\n` +
    `Head back to your group and use /video to generate!`,
    { chat_id: query.message.chat.id, message_id: query.message.message_id, parse_mode: 'HTML' }
  );
}

module.exports = { handleVideo, handleVideoCallback };
