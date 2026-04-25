// bot/commands/buybot-art.js
// /buybot art — Admin DM wizard for generating buy card art
// Staggered one-at-a-time generation with back/forward tier navigation
// DM-only wizard, group summary posted at end

const sharp = require('sharp');
const { assemblePrompt } = require('../config/buybot-scenes/buybot-scene-library');

// ================================================================
// CONSTANTS
// ================================================================

const TIERS = {
  1: { label: 'BUY', color: '#00ff88', emoji: '🟢', intensity: 'Clean, minimal, professional. Subtle ambient light.' },
  2: { label: 'NOTABLE BUY', color: '#00bbff', emoji: '🔵', intensity: 'Building momentum. Sparks, holographic elements, stone pillars.' },
  3: { label: 'BIG BUY', color: '#aa66ff', emoji: '🟣', intensity: 'Intense. Cyberpunk, debris, energy particles, tactical gear.' },
  4: { label: 'WHALE ALERT', color: '#ff8800', emoji: '🟠', intensity: 'Maximum epic. Shockwave, candlestick charts surging, lightning, volcanic energy.' },
};

const { getPoolLimit } = require('../lib/subscription');
const { startProgressBar, pickImageStages } = require('../lib/progress-bar');
const REGEN_PER_TIER = { free: 5, standard: 10, premium: 20 };
const WEEKLY_REGEN_CAP = { free: 12, standard: 28, premium: 40 };
const SESSION_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes

// In-memory wizard sessions
// Key: chatId (one session per chat/listing)
// Value: { userId, listingId, ticker, mascotDescription, groupTier,
//          tierStates: { 1: { status, base64, prompt, poolEntryId }, ... },
//          currentTier, regensUsed: { 1: N, 2: N, ... }, regensThisWeek,
//          tiersActive, poolCounts, timeout, dmChatId }
const wizardSessions = new Map();

// ================================================================
// PROMPT ENGINE
// ================================================================

function buildDna(mascotDescription, mascotType, mascotConfidence) {
  const { isMascotType } = require('../lib/mascot-utils');
  if (isMascotType(mascotType)) {
    // Mascot token — always use mascot mode, even if description is empty
    return { mode: 'mascot', description: mascotDescription || "the token's mascot character (shown in the attached logo image)", mascot_confidence: mascotConfidence || 5 };
  }
  if (mascotDescription) {
    // Non-mascot with description — logo mode (archetype will be used)
    return { mode: 'logo', description: mascotDescription, mascot_confidence: mascotConfidence || 5 };
  }
  return null;
}

function cleanPrompt(prompt) {
  // Strip any leftover {text}/{ticker} placeholders (old format safety net)
  if (prompt.includes('{text}') || prompt.includes('{ticker}')) {
    const sentences = prompt.split(/(?<=\.)\s+/);
    prompt = sentences.filter(s => !s.includes('{text}') && !s.includes('{ticker}')).join(' ');
    prompt = prompt.replace(/\{text\}/g, '').replace(/\{ticker\}/g, '');
  }
  return prompt;
}

async function buildArtPrompt(mascotDescription, mascotType, tier, ticker, textConfig, mascotConfidence) {
  const dna = buildDna(mascotDescription, mascotType, mascotConfidence);

  // Try Core 2 DB first
  try {
    const { assembleCore2Prompt } = require('../lib/buybot-assembler');
    const result = await assembleCore2Prompt({ scene: 'button_slam', tier, dna, ticker, textConfig });
    if (result) {
      console.log(`[DEBUG-PROMPT] Core2 static variant=${result.variant}, preview: ${result.prompt.substring(0, 200)}`);
      return result.prompt;
    }
  } catch (e) { console.warn('[BUYBOT-ART] Core2 failed, falling back:', e.message); }

  // Fall back to old JS assembler
  let { prompt, includeText } = assemblePrompt({ tier, themeId: 'button_slam', dna, ticker, buybotOnly: true, textConfig });
  prompt = cleanPrompt(prompt);
  console.log(`[DEBUG-PROMPT] legacy static includeText=${includeText}, preview: ${prompt.substring(0, 200)}`);
  return prompt;
}

async function buildVideoStillPrompt(mascotDescription, mascotType, tier, ticker, textConfig, tiersActive, mascotConfidence) {
  const dna = buildDna(mascotDescription, mascotType, mascotConfidence);

  // Map tier to prompt intensity — free users with 2 tiers get T2→T4 (most epic)
  const { mapPromptTier } = require('../lib/prompt-tier-map');
  const promptTier = mapPromptTier(tier, tiersActive || 4);
  if (promptTier !== tier) console.log(`[VIDEO-STILL] Tier mapped: T${tier} → T${promptTier} (${tiersActive} tiers active)`);

  // Try Core 2 DB first (video-ready only)
  try {
    const { assembleCore2Prompt } = require('../lib/buybot-assembler');
    const result = await assembleCore2Prompt({ scene: 'button_slam', tier: promptTier, dna, ticker, textConfig, videoOnly: true });
    if (result) {
      console.log(`[DEBUG-PROMPT] Core2 video variant=${result.variant}, preview: ${result.prompt.substring(0, 200)}`);
      return result.prompt;
    }
  } catch (e) { console.warn('[BUYBOT-ART] Core2 video failed, falling back:', e.message); }

  // Fall back to old JS assembler
  let { prompt, includeText } = assemblePrompt({ tier: promptTier, themeId: 'button_slam', dna, ticker, buybotOnly: true, textConfig, videoOnly: true });
  prompt = cleanPrompt(prompt);
  console.log(`[DEBUG-PROMPT] legacy video includeText=${includeText}, preview: ${prompt.substring(0, 200)}`);
  return prompt;
}

// ================================================================
// GEMINI IMAGE GENERATION
// ================================================================

async function generateArt(prompt, logoBase64 = null, meta = null) {
  const { generateImage } = require('../lib/gemini-service');
  const referenceImages = logoBase64 ? [{ base64: logoBase64 }] : [];
  if (logoBase64) {
    console.log(`[BUYBOT-ART] Gemini call: logo attached (${logoBase64.length} chars)`);
  } else {
    console.warn('[BUYBOT-ART] Gemini call: NO logo — mascot may not appear');
  }
  return generateImage(prompt, { referenceImages, meta });
}

// ================================================================
// WEEKLY REGEN TRACKING
// ================================================================

async function getWeeklyRegenCount(supabase, listingId) {
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

  const { count } = await supabase
    .from('buy_card_pool')
    .select('id', { count: 'exact', head: true })
    .eq('listing_id', listingId)
    .eq('source', 'wizard')
    .gte('created_at', sevenDaysAgo);

  return count || 0;
}

// ================================================================
// POOL CAPACITY CHECK
// ================================================================

async function getPoolCounts(supabase, listingId) {
  const counts = { 1: 0, 2: 0, 3: 0, 4: 0 };

  const { data } = await supabase
    .from('buy_card_pool')
    .select('tier')
    .eq('listing_id', listingId)
    .eq('active', true);

  if (data) {
    for (const row of data) {
      counts[row.tier] = (counts[row.tier] || 0) + 1;
    }
  }
  return counts;
}

function buildPoolDashboard(poolCounts, groupTier, tiersActive) {
  const limit = getPoolLimit(groupTier, 'image');
  const lines = [];
  for (let t = 1; t <= tiersActive; t++) {
    const count = poolCounts[t] || 0;
    const full = count >= limit;
    const bar = full ? '🔴' : count > 0 ? '🟡' : '⚪';
    lines.push(`${bar} ${TIERS[t].emoji} T${t} ${TIERS[t].label}: ${count}/${limit}${full ? ' FULL' : ''}`);
  }
  return lines.join('\n');
}

// ================================================================
// SESSION MANAGEMENT
// ================================================================

function createSession(chatId, userId, dmChatId, listing, groupTier, tiersActive, poolCounts, weeklyRegens) {
  clearSession(chatId);

  const tierStates = {};
  for (let t = 1; t <= tiersActive; t++) {
    tierStates[t] = { status: 'empty', base64: null, prompt: null, poolEntryId: null };
    // status: 'empty' | 'pending' | 'kept' | 'skipped'
  }

  const session = {
    userId,
    dmChatId,
    listingId: listing.id,
    ticker: listing.token_ticker,
    mascotDescription: listing.mascot_description,
    mascotType: listing.mascot_type,
    mascotConfidence: listing.mascot_confidence || 5,
    logoBase64: listing.logo_cached_base64 || null,
    groupTier,
    tiersActive,
    tierStates,
    currentTier: 1,
    regensUsed: {},
    regensThisWeek: weeklyRegens,
    poolCounts,
    timeout: setTimeout(() => {
      cleanupSession(chatId);
    }, SESSION_TIMEOUT_MS),
  };

  wizardSessions.set(chatId.toString(), session);
  return session;
}

function getSession(chatId) {
  return wizardSessions.get(chatId.toString()) || null;
}

function clearSession(chatId) {
  const session = wizardSessions.get(chatId.toString());
  if (session) {
    clearTimeout(session.timeout);
    wizardSessions.delete(chatId.toString());
  }
}

async function cleanupSession(chatId, bot, supabase) {
  const session = getSession(chatId);
  if (!session) return;

  // Delete any inactive (uncommitted) pool entries from this session
  if (supabase) {
    for (const [tier, state] of Object.entries(session.tierStates)) {
      if (state.status === 'pending' && state.poolEntryId) {
        await supabase.from('buy_card_pool').delete().eq('id', state.poolEntryId);
      }
    }
  }

  if (bot && session.dmChatId) {
    try {
      await bot.sendMessage(session.dmChatId, '⏰ Art wizard session expired. Run /buybot art in your group to start again.');
    } catch (e) { console.warn('[BUYBOT-ART] session expiry notification:', e.message); }
  }

  clearSession(chatId);
}

// ================================================================
// RENDER TIER VIEW (the main wizard screen)
// ================================================================

async function renderTierView(bot, session, supabase) {
  const { dmChatId, currentTier, tierStates, tiersActive, groupTier, ticker, poolCounts } = session;
  const state = tierStates[currentTier];
  const tierInfo = TIERS[currentTier];
  const poolLimit = getPoolLimit(groupTier, 'image');
  const poolCount = poolCounts[currentTier] || 0;

  const regenLimit = REGEN_PER_TIER[groupTier] || REGEN_PER_TIER.free;
  const regensUsed = session.regensUsed[currentTier] || 0;
  const regensLeft = regenLimit - regensUsed;

  const weeklyLimit = WEEKLY_REGEN_CAP[groupTier] || WEEKLY_REGEN_CAP.free;
  const weeklyLeft = weeklyLimit - session.regensThisWeek;

  // --- Handle each tier state ---

  if (state.status === 'empty') {
    // Auto-generate on first visit
    if (weeklyLeft <= 0) {
      await bot.sendMessage(dmChatId,
        `⚠️ Weekly generation limit reached (${weeklyLimit}/${weeklyLimit}).\n` +
        `Resets on a rolling 7-day window. Try again later or upgrade to Premium.`,
        { reply_markup: { inline_keyboard: [buildNavRow(session), [{ text: '✅ Done', callback_data: 'wiz:done' }]] } }
      );
      return;
    }

    const statusMsg = await bot.sendMessage(dmChatId,
      `🎨 Generating ${tierInfo.emoji} T${currentTier} ${tierInfo.label} art for $${ticker}...`,
      { parse_mode: 'HTML' }
    );
    const artProgress = startProgressBar(bot, { chatId: dmChatId, messageId: statusMsg.message_id }, {
      title: `🎨 Generating ${tierInfo.emoji} T${currentTier} ${tierInfo.label} art for $${ticker}`,
      expectedSeconds: 35,
      stages: pickImageStages(),
    });

    try {
      // Text config for wizard art preview — assemblePrompt() enforces free tier T1/T2 only
      // regardless of text_enabled flags, so setting true for all is safe
      const wizTextConfig = {
        subscriptionTier: session.groupTier || 'free',
        text_enabled_t1: true, text_enabled_t2: true, text_enabled_t3: true, text_enabled_t4: true,
        text_mode_t1: 'pool', text_mode_t2: 'pool', text_mode_t3: 'pool', text_mode_t4: 'pool',
      };
      const { mapPromptTier } = require('../lib/prompt-tier-map');
      const promptTier = mapPromptTier(currentTier, session.tiersActive);
      const prompt = await buildArtPrompt(session.mascotDescription, session.mascotType, promptTier, session.ticker, wizTextConfig, session.mascotConfidence);
      console.log(`[BUYBOT-ART] T${currentTier} $${session.ticker} — logo loaded: ${!!session.logoBase64}, size: ${session.logoBase64?.length || 0}, mascot: ${session.mascotType || 'none'}, desc: ${(session.mascotDescription || '').substring(0, 60)}`);
      const base64 = await generateArt(prompt, session.logoBase64, {
        call_site: 'buybot_art',
        caller_id: String(session.userId),
        caller_type: 'internal',
        endpoint: 'buybot_wizard:tier_preview',
        params: { listing_id: session.listingId, tier: currentTier },
      });

      // Store as inactive pool entry
      const { data: poolEntry } = await supabase
        .from('buy_card_pool')
        .insert({
          listing_id: session.listingId,
          tier: currentTier,
          media_type: 'image',
          image_base64: base64,
          source: 'wizard',
          prompt_used: prompt,
          active: false,
          admin_approved: false,
          created_by_user_id: session.userId,
        })
        .select('id')
        .single();

      state.status = 'pending';
      state.base64 = base64;
      state.prompt = prompt;
      state.poolEntryId = poolEntry?.id || null;
      session.regensThisWeek++;

      // Bar stays at 95% until image is ready — stop + delete right before showing
      await artProgress.stop('success');
      bot.deleteMessage(dmChatId, statusMsg.message_id).catch(e => console.warn('[BUYBOT-ART] delete status msg failed:', e.message));

      await showPendingImage(bot, session);

    } catch (err) {
      console.error(`Art gen failed T${currentTier}:`, err.message);
      await artProgress.stop('fail');
      try { await bot.deleteMessage(dmChatId, statusMsg.message_id); } catch (e) { console.warn('[BUYBOT-ART] delete status msg after error failed:', e.message); }

      const isCap = err.name === 'GeminiCapExceededError';
      const retryRow = [];
      if (!isCap && regensLeft > 0 && weeklyLeft > 1) {
        retryRow.push({ text: '🔄 Retry', callback_data: 'wiz:gen' });
      }
      retryRow.push({ text: '⏭ Skip', callback_data: 'wiz:skip' });

      const msg = isCap
        ? `⏳ Daily art-generation limit reached. Try again in a few hours or tomorrow.`
        : `❌ Generation failed for T${currentTier}.`;

      await bot.sendMessage(dmChatId, msg,
        { reply_markup: { inline_keyboard: [retryRow, buildNavRow(session), [{ text: '✅ Done', callback_data: 'wiz:done' }]] } }
      );
    }
    return;
  }

  if (state.status === 'pending') {
    await showPendingImage(bot, session);
    return;
  }

  if (state.status === 'kept') {
    await showKeptImage(bot, session);
    return;
  }

  if (state.status === 'skipped') {
    const canGen = weeklyLeft > 0;
    const actionRow = [];
    if (canGen) actionRow.push({ text: '🎨 Generate', callback_data: 'wiz:gen' });
    actionRow.push({ text: '⏭ Skip Again', callback_data: 'wiz:skip' });

    await bot.sendMessage(dmChatId,
      `${tierInfo.emoji} T${currentTier} ${tierInfo.label} — Skipped\n${canGen ? 'Generate art for this tier?' : '⚠️ Weekly limit reached.'}`,
      {
        reply_markup: {
          inline_keyboard: [actionRow, buildNavRow(session), [{ text: '✅ Done', callback_data: 'wiz:done' }]],
        },
      }
    );
    return;
  }
}

async function showPendingImage(bot, session) {
  const { dmChatId, currentTier, tierStates, groupTier, ticker, poolCounts } = session;
  const state = tierStates[currentTier];
  const tierInfo = TIERS[currentTier];

  const regenLimit = REGEN_PER_TIER[groupTier] || REGEN_PER_TIER.free;
  const regensUsed = session.regensUsed[currentTier] || 0;
  const regensLeft = regenLimit - regensUsed;
  const weeklyLimit = WEEKLY_REGEN_CAP[groupTier] || WEEKLY_REGEN_CAP.free;
  const weeklyLeft = weeklyLimit - session.regensThisWeek;
  const canRegen = regensLeft > 0 && weeklyLeft > 0;

  const poolLimit = getPoolLimit(groupTier, 'image');
  const poolCount = poolCounts[currentTier] || 0;
  const poolFull = poolCount >= poolLimit;

  const imgBuffer = Buffer.from(state.base64, 'base64');

  const caption =
    `${tierInfo.emoji} T${currentTier} ${tierInfo.label} — $${ticker}\n` +
    `Pool: ${poolCount}/${poolLimit}${poolFull ? ' ⚠️ FULL' : ''}\n` +
    `Regens: ${regensLeft}/${regenLimit} this tier | ${weeklyLeft} this week`;

  const actionRow = [{ text: '✅ Keep', callback_data: 'wiz:keep' }];
  if (canRegen) actionRow.push({ text: `🔄 Regen (${regensLeft})`, callback_data: 'wiz:regen' });
  actionRow.push({ text: '⏭ Skip', callback_data: 'wiz:skip' });

  const utilRow = [
    { text: '📥 Download', callback_data: 'wiz:download' },
    { text: '✅ Done', callback_data: 'wiz:done' },
  ];

  await bot.sendPhoto(dmChatId, imgBuffer, {
    caption,
    reply_markup: {
      inline_keyboard: [actionRow, buildNavRow(session), utilRow],
    },
  });
}

async function showKeptImage(bot, session) {
  const { dmChatId, currentTier, tierStates, groupTier, ticker } = session;
  const state = tierStates[currentTier];
  const tierInfo = TIERS[currentTier];

  const regenLimit = REGEN_PER_TIER[groupTier] || REGEN_PER_TIER.free;
  const regensUsed = session.regensUsed[currentTier] || 0;
  const regensLeft = regenLimit - regensUsed;
  const weeklyLimit = WEEKLY_REGEN_CAP[groupTier] || WEEKLY_REGEN_CAP.free;
  const weeklyLeft = weeklyLimit - session.regensThisWeek;
  const canRegen = regensLeft > 0 && weeklyLeft > 0;

  const imgBuffer = Buffer.from(state.base64, 'base64');
  const caption = `✅ ${tierInfo.emoji} T${currentTier} ${tierInfo.label} — KEPT\n$${ticker}`;

  const actionRow = [];
  if (canRegen) actionRow.push({ text: `🔄 Replace (${regensLeft} regens)`, callback_data: 'wiz:regen' });
  actionRow.push({ text: '✅ Keep as-is', callback_data: 'wiz:next' });

  const utilRow = [
    { text: '📥 Download', callback_data: 'wiz:download' },
    { text: '✅ Done', callback_data: 'wiz:done' },
  ];

  await bot.sendPhoto(dmChatId, imgBuffer, {
    caption,
    reply_markup: {
      inline_keyboard: [actionRow, buildNavRow(session), utilRow],
    },
  });
}

// ================================================================
// NAVIGATION ROW
// ================================================================

function buildNavRow(session) {
  const { currentTier, tiersActive } = session;
  const row = [];

  if (currentTier > 1) {
    const prevTier = currentTier - 1;
    row.push({ text: `◀️ T${prevTier} ${TIERS[prevTier].label}`, callback_data: `wiz:goto:${prevTier}` });
  }

  if (currentTier < tiersActive) {
    const nextTier = currentTier + 1;
    row.push({ text: `T${nextTier} ${TIERS[nextTier].label} ▶️`, callback_data: `wiz:goto:${nextTier}` });
  }

  return row;
}

// ================================================================
// ENTRY POINT — /buybot art (called from group chat)
// ================================================================

async function handleBuybotArt(bot, msg, supabase) {
  const chatId = msg.chat.id;
  const userId = msg.from.id.toString();

  // Admin check
  const admins = await bot.getChatAdministrators(chatId);
  const isAdmin = admins.some((a) => a.user.id.toString() === userId);
  if (!isAdmin) {
    return bot.sendMessage(chatId, '⛔ Only admins can generate buy card art.');
  }

  // Check for existing session on this chat
  if (wizardSessions.has(chatId.toString())) {
    return bot.sendMessage(chatId, '⚠️ An art wizard is already running for this group.\nFinish or wait for it to expire (30 min), or cancel with /buybot art cancel.');
  }

  // Get listing
  const { data: listing } = await supabase
    .from('token_listings')
    .select('id, token_ticker, token_name, mascot_description, mascot_type, mascot_confidence, logo_cached_base64')
    .eq('group_chat_id', chatId.toString())
    .single();

  if (!listing) {
    return bot.sendMessage(chatId, '❌ No token listing found. Run /list first.');
  }

  // Get config (create default if missing)
  let { data: config } = await supabase
    .from('buy_bot_config')
    .select('tiers_active')
    .eq('listing_id', listing.id)
    .single();

  if (!config) {
    await supabase.from('buy_bot_config').insert({ listing_id: listing.id });
    config = { tiers_active: 4 };
  }

  const tiersActive = config.tiers_active || 4;

  // Get subscription tier for this group
  const { getGroupTier } = require('../lib/subscription');
  const groupTier = await getGroupTier(chatId);

  // Pool counts
  const poolCounts = await getPoolCounts(supabase, listing.id);

  // Weekly regen count
  const weeklyRegens = await getWeeklyRegenCount(supabase, listing.id);
  const weeklyLimit = WEEKLY_REGEN_CAP[groupTier] || WEEKLY_REGEN_CAP.free;

  if (weeklyRegens >= weeklyLimit) {
    return bot.sendMessage(chatId,
      `⚠️ Weekly generation limit reached (${weeklyRegens}/${weeklyLimit}).\n` +
      `Resets on a rolling 7-day window.${groupTier === 'premium' ? '' : ' Upgrade to Premium for 40/week.'}`
    );
  }

  // Try to DM the admin
  const tierBadge = { free: '🆓 Free', standard: '⭐ Standard', premium: '👑 Premium' }[groupTier] || '🆓 Free';
  const poolLimit = getPoolLimit(groupTier, 'image');
  let dmChatId;
  try {
    const dmMsg = await bot.sendMessage(userId,
      `🎨 *Buy Card Art Wizard* — $${listing.token_ticker}\n\n` +
      `${buildPoolDashboard(poolCounts, groupTier, tiersActive)}\n\n` +
      `Weekly generations: ${weeklyRegens}/${weeklyLimit} used\n` +
      `Tier plan: ${tierBadge} (${poolLimit} slots/tier)\n\n` +
      `Starting T1 → T${tiersActive}. Navigate freely with ◀️ ▶️\n` +
      `Generating first image...`,
      { parse_mode: 'Markdown' }
    );
    dmChatId = dmMsg.chat.id;
  } catch (err) {
    return bot.sendMessage(chatId,
      '❌ I need to DM you for the art wizard, but I can\'t reach you.\n' +
      'Please start a chat with me first (@KatapultLaunchBot), then try again.'
    );
  }

  // Confirm in group
  await bot.sendMessage(chatId, `🎨 Art wizard started! Check your DMs @${msg.from.username || 'admin'}.`);

  // Create session
  const session = createSession(chatId, userId, dmChatId, listing, groupTier, tiersActive, poolCounts, weeklyRegens);

  // Start with T1
  await renderTierView(bot, session, supabase);
}

// ================================================================
// WIZARD CALLBACK HANDLER
// callback_data: wiz:{action} or wiz:goto:{tier}
// ================================================================

async function handleWizardCallback(bot, callbackQuery, supabase) {
  const dmChatId = callbackQuery.message.chat.id;
  const userId = callbackQuery.from.id.toString();
  const data = callbackQuery.data;

  // Find session by userId (DM callbacks don't have the group chatId)
  let session = null;
  let groupChatId = null;
  for (const [chatId, s] of wizardSessions.entries()) {
    if (s.userId === userId && s.dmChatId === dmChatId) {
      session = s;
      groupChatId = chatId;
      break;
    }
  }

  if (!session) {
    return bot.answerCallbackQuery(callbackQuery.id, { text: 'No active wizard session.' });
  }

  // Reset timeout on any interaction
  clearTimeout(session.timeout);
  session.timeout = setTimeout(() => {
    cleanupSession(groupChatId, bot, supabase);
  }, SESSION_TIMEOUT_MS);

  const action = data.replace('wiz:', '');

  // --- NAVIGATION ---
  if (action.startsWith('goto:')) {
    const targetTier = parseInt(action.split(':')[1]);
    if (targetTier >= 1 && targetTier <= session.tiersActive) {
      session.currentTier = targetTier;
      await bot.answerCallbackQuery(callbackQuery.id);
      await renderTierView(bot, session, supabase);
    }
    return;
  }

  if (action === 'next') {
    if (session.currentTier < session.tiersActive) {
      session.currentTier++;
      await bot.answerCallbackQuery(callbackQuery.id);
      await renderTierView(bot, session, supabase);
    } else {
      await bot.answerCallbackQuery(callbackQuery.id, { text: 'Already on last tier.' });
    }
    return;
  }

  // --- KEEP ---
  if (action === 'keep') {
    const state = session.tierStates[session.currentTier];
    if (state.status !== 'pending') {
      return bot.answerCallbackQuery(callbackQuery.id, { text: 'Nothing to keep.' });
    }

    const poolLimit = getPoolLimit(session.groupTier, 'image');
    const poolCount = session.poolCounts[session.currentTier] || 0;

    if (poolCount >= poolLimit) {
      await bot.answerCallbackQuery(callbackQuery.id);
      await bot.sendMessage(dmChatId,
        `⚠️ T${session.currentTier} pool is full (${poolCount}/${poolLimit}).\n` +
        `Use 📥 Download to save this image.\n` +
        `Free up space with /buybot pool in your group, then re-run the wizard.`
      );
      state.status = 'kept'; // mark locally but not activated in DB
      return;
    }

    // Activate in pool
    if (state.poolEntryId) {
      await supabase
        .from('buy_card_pool')
        .update({ active: true, admin_approved: true })
        .eq('id', state.poolEntryId);
    }

    state.status = 'kept';
    session.poolCounts[session.currentTier] = poolCount + 1;

    await bot.answerCallbackQuery(callbackQuery.id, {
      text: `✅ Kept! T${session.currentTier} pool: ${poolCount + 1}/${poolLimit}`,
    });

    // Auto-advance to next tier if available
    if (session.currentTier < session.tiersActive) {
      session.currentTier++;
      await renderTierView(bot, session, supabase);
    } else {
      await bot.sendMessage(dmChatId, '🎉 Last tier done! Hit ✅ Done to finish, or go back to adjust.');
    }
    return;
  }

  // --- REGEN ---
  if (action === 'regen') {
    const regenLimit = REGEN_PER_TIER[session.groupTier] || REGEN_PER_TIER.free;
    const regensUsed = session.regensUsed[session.currentTier] || 0;
    const weeklyLimit = WEEKLY_REGEN_CAP[session.groupTier] || WEEKLY_REGEN_CAP.free;

    if (regensUsed >= regenLimit) {
      return bot.answerCallbackQuery(callbackQuery.id, { text: `No regens left for T${session.currentTier}.` });
    }
    if (session.regensThisWeek >= weeklyLimit) {
      return bot.answerCallbackQuery(callbackQuery.id, { text: 'Weekly generation limit reached.' });
    }

    await bot.answerCallbackQuery(callbackQuery.id, { text: '🔄 Regenerating...' });

    // Clean up old pool entry
    const state = session.tierStates[session.currentTier];
    if (state.poolEntryId && state.status === 'pending') {
      await supabase.from('buy_card_pool').delete().eq('id', state.poolEntryId);
    }
    if (state.poolEntryId && state.status === 'kept') {
      // Deactivate old kept image (replacing it)
      await supabase.from('buy_card_pool').update({ active: false }).eq('id', state.poolEntryId);
      session.poolCounts[session.currentTier] = Math.max(0, (session.poolCounts[session.currentTier] || 0) - 1);
    }

    // Reset state and increment regen counter
    state.status = 'empty';
    state.base64 = null;
    state.prompt = null;
    state.poolEntryId = null;
    session.regensUsed[session.currentTier] = regensUsed + 1;

    await renderTierView(bot, session, supabase);
    return;
  }

  // --- SKIP ---
  if (action === 'skip') {
    const state = session.tierStates[session.currentTier];

    // Clean up any pending pool entry
    if (state.poolEntryId && state.status === 'pending') {
      await supabase.from('buy_card_pool').delete().eq('id', state.poolEntryId);
    }

    state.status = 'skipped';
    state.base64 = null;
    state.poolEntryId = null;

    await bot.answerCallbackQuery(callbackQuery.id, { text: `Skipped T${session.currentTier}.` });

    // Auto-advance
    if (session.currentTier < session.tiersActive) {
      session.currentTier++;
      await renderTierView(bot, session, supabase);
    } else {
      await bot.sendMessage(dmChatId, 'Last tier reached. Hit ✅ Done to finish, or go back.');
    }
    return;
  }

  // --- GEN (from skipped state) ---
  if (action === 'gen') {
    const state = session.tierStates[session.currentTier];
    state.status = 'empty';
    await bot.answerCallbackQuery(callbackQuery.id);
    await renderTierView(bot, session, supabase);
    return;
  }

  // --- DOWNLOAD ---
  if (action === 'download') {
    const state = session.tierStates[session.currentTier];
    if (!state.base64) {
      return bot.answerCallbackQuery(callbackQuery.id, { text: 'No image to download.' });
    }

    await bot.answerCallbackQuery(callbackQuery.id, { text: '📥 Sending file...' });

    const imgBuffer = Buffer.from(state.base64, 'base64');
    const filename = `${session.ticker}_T${session.currentTier}_buycard.png`;

    await bot.sendDocument(dmChatId, imgBuffer, {
      caption: `${TIERS[session.currentTier].emoji} T${session.currentTier} ${TIERS[session.currentTier].label} — $${session.ticker}`,
    }, {
      filename,
      contentType: 'image/png',
    });
    return;
  }

  // --- DONE ---
  if (action === 'done') {
    await bot.answerCallbackQuery(callbackQuery.id);
    await finishWizard(bot, supabase, groupChatId, session);
    return;
  }
}

// ================================================================
// FINISH WIZARD — Summary + Group Post
// ================================================================

async function finishWizard(bot, supabase, groupChatId, session) {
  const { dmChatId, tierStates, tiersActive, ticker } = session;

  // Clean up any pending (un-kept) pool entries
  for (let t = 1; t <= tiersActive; t++) {
    const state = tierStates[t];
    if (state.status === 'pending' && state.poolEntryId) {
      await supabase.from('buy_card_pool').delete().eq('id', state.poolEntryId);
    }
  }

  // Build summary
  const keptTiers = [];
  const skippedTiers = [];

  for (let t = 1; t <= tiersActive; t++) {
    if (tierStates[t].status === 'kept') keptTiers.push(t);
    else skippedTiers.push(t);
  }

  // DM summary
  let dmSummary = `🎨 *Art Wizard Complete* — $${ticker}\n\n`;
  if (keptTiers.length > 0) {
    dmSummary += `✅ Art added: ${keptTiers.map(t => `${TIERS[t].emoji} T${t}`).join(', ')}\n`;
  }
  if (skippedTiers.length > 0) {
    dmSummary += `⏭ Skipped: ${skippedTiers.map(t => `T${t}`).join(', ')}\n`;
  }
  dmSummary += `\nManage your pool anytime with /buybot pool`;

  await bot.sendMessage(dmChatId, dmSummary, { parse_mode: 'Markdown' });

  // Group summary
  if (keptTiers.length > 0) {
    const groupSummary =
      `🎨 Buy card art updated for $${ticker}!\n\n` +
      `New art added: ${keptTiers.map(t => `${TIERS[t].emoji} ${TIERS[t].label}`).join(' • ')}\n\n` +
      `Buy alerts are about to look 🔥`;

    await bot.sendMessage(groupChatId, groupSummary);
  }

  clearSession(groupChatId);
}

// ================================================================
// CANCEL COMMAND — /buybot art cancel
// ================================================================

async function handleWizardCancel(bot, msg, supabase) {
  const chatId = msg.chat.id;
  const session = getSession(chatId);

  if (!session) {
    return bot.sendMessage(chatId, 'No active art wizard to cancel.');
  }

  const userId = msg.from.id.toString();
  const admins = await bot.getChatAdministrators(chatId);
  const isAdmin = admins.some((a) => a.user.id.toString() === userId);
  if (!isAdmin) return;

  await cleanupSession(chatId, bot, supabase);
  await bot.sendMessage(chatId, '🛑 Art wizard cancelled. Uncommitted art has been cleaned up.');
}

// ================================================================
// EXPORTS
// ================================================================

module.exports = {
  handleBuybotArt,
  handleWizardCallback,
  handleWizardCancel,
  buildArtPrompt,
  buildVideoStillPrompt,
  generateArt,
  getPoolCounts,
  buildPoolDashboard,
  TIERS,
  REGEN_PER_TIER,
  WEEKLY_REGEN_CAP,
};