// bot/services/raid-wizard.js
// Raid art wizard — mirrors buybot wizard pattern.
// DM-based, per-tier image generation with Keep/Regen/Skip flow.
// Fills the raid_art_pool table.

const { supabase } = require('../lib/supabase');
const { isAdmin } = require('../lib/admin-check');
const { getGroupTier, getRaidLimits } = require('../lib/subscription');
const { getAvailableThemes, canUseRaidTheme, STAGE_LABELS } = require('../config/raid-themes');
const { assembleRaidPrompt, buildRaidVideoStillPrompt } = require('../lib/raid-assembler');
const { startProgressBar, pickImageStages, pickVideoStages } = require('../lib/progress-bar');

// In-memory wizard sessions
const wizardSessions = new Map(); // key: `${chatId}_${userId}` → session state
const WIZARD_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes

// Cleanup stale sessions every 5 min
setInterval(() => {
  const now = Date.now();
  for (const [key, session] of wizardSessions) {
    if (now - session.lastActivity > WIZARD_TIMEOUT_MS) {
      wizardSessions.delete(key);
    }
  }
}, 5 * 60 * 1000);

// Tier info for display
const TIER_INFO = {
  1: { emoji: '⚔️', name: 'Assembling' },
  2: { emoji: '🗡️', name: 'Charging' },
  3: { emoji: '🔥', name: 'Rallying' },
  4: { emoji: '💥', name: 'Full Force' },
  5: { emoji: '🚀', name: 'Legendary' },
};

function getSessionKey(chatId, userId) {
  return `${chatId}_${userId}`;
}

// ── Start wizard ────────────────────────────────────────────────────────────
async function startRaidWizard(bot, msg) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const isGroup = msg.chat.type === 'group' || msg.chat.type === 'supergroup';

  if (!isGroup) {
    return bot.sendMessage(chatId, '⚠️ Run this command in your group chat.');
  }

  const admin = await isAdmin(bot, chatId, userId);
  if (!admin) {
    return bot.sendMessage(chatId, '⛔ Only admins can set up raid art.');
  }

  const groupTier = await getGroupTier(chatId);
  const limits = getRaidLimits(groupTier);
  const themes = getAvailableThemes(groupTier);

  // Get listing for mascot context — required for branded raid art
  const { data: listing } = await supabase
    .from('token_listings')
    .select('id, token_ticker, contract_address, mascot_description, mascot_type, mascot_confidence, logo_cached_base64')
    .eq('group_chat_id', String(chatId))
    .in('status', ['active', 'low_score'])
    .limit(1)
    .single();

  if (!listing) {
    return bot.sendMessage(chatId,
      '⚔️ <b>Token required for raids</b>\n\n' +
      'You need an active token listing before setting up raids. ' +
      'Run /buybot to set up your token first — then come back to /raid setup.',
      { parse_mode: 'HTML' }
    );
  }

  // Show intro message explaining the raid system
  const ticker = listing.token_ticker || '';
  const tierLabel = groupTier === 'premium' ? 'Premium' : groupTier === 'standard' ? 'Standard' : 'Free';

  let intro = `⚔️ <b>Raid Bot Setup — $${ticker}</b>\n\n`;
  intro += `Rally your community around X posts with escalating AI art cards.\n\n`;

  if (groupTier === 'free') {
    intro += `<b>Free plan:</b> ${limits.raids_per_day} raids/day, 1 theme, 1 art per tier\n\n`;
    intro += `<b>💎 Standard — 0.5 SOL/mo</b>\n`;
    intro += `One upgrade powers up your entire group:\n`;
    intro += `• <b>Raid Bot:</b> 5/day, no cooldown, 3 raid themes, XP + leaderboards + streaks\n`;
    intro += `• <b>Buy Bot:</b> rotating art pool, scene picker, watermark-free cards\n`;
    intro += `• <b>Art Engine:</b> 50+ themes, camera angles, T4 buy tier\n\n`;
    intro += `<b>👑 Premium — 1 SOL/mo</b>\n`;
    intro += `The full arsenal:\n`;
    intro += `• <b>Raid Bot:</b> unlimited raids, all 6 themes, 10 art + 3 videos/tier, weekly MVP\n`;
    intro += `• <b>Buy Bot:</b> mood picker, multi-reference art, priority generation\n`;
    intro += `• <b>Art Engine:</b> all categories, custom text, exclusive styles\n\n`;
    intro += `/upgrade to unlock\n`;
  } else if (groupTier === 'standard') {
    intro += `<b>Your plan: Standard</b>\n`;
    intro += `• ${limits.raids_per_day} raids/day, no cooldown, ${themes.length} themes\n`;
    intro += `• ${limits.art_per_tier} art + ${limits.video_per_tier} video per tier\n`;
    intro += `• XP, leaderboards, and streaks\n\n`;
    intro += `<b>👑 Premium — 1 SOL/mo</b>\n`;
    intro += `The full arsenal:\n`;
    intro += `• <b>Raid Bot:</b> unlimited raids, all 6 themes, 10 art + 3 videos/tier, weekly MVP\n`;
    intro += `• <b>Buy Bot:</b> mood picker, multi-reference art, priority generation\n`;
    intro += `• <b>Art Engine:</b> all categories, custom text, exclusive styles\n\n`;
    intro += `/upgrade to unlock\n`;
  } else {
    intro += `<b>Your plan: Premium</b>\n`;
    intro += `• Unlimited raids, no cooldown\n`;
    intro += `• All ${themes.length} themes\n`;
    intro += `• ${limits.art_per_tier} art + ${limits.video_per_tier} videos per tier\n`;
    intro += `• XP, leaderboards, streaks, and weekly MVP\n`;
  }

  // Ask where to run the wizard — group or DMs
  await bot.sendMessage(chatId, intro, {
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [
          { text: '💬 Set up here', callback_data: `rwiz:location:group` },
          { text: '📩 Set up in DMs', callback_data: `rwiz:location:dm` },
        ],
      ],
    },
  });

  // Store pre-session data so the location callback can pick it up
  const key = getSessionKey(chatId, userId);
  wizardSessions.set(key, {
    userId: String(userId),
    groupChatId: String(chatId),
    step: 'location_pick',
    groupTier,
    listing,
    limits,
    themes,
    lastActivity: Date.now(),
  });
}

/**
 * Continue wizard setup after the user picks group or DMs
 */
async function continueSetupInLocation(bot, session, wizardChatId) {
  const { groupTier, listing, limits, themes } = session;

  // Skip theme picker only if there's literally 1 theme
  if (themes.length === 1) {
    Object.assign(session, createSession(session.groupChatId, session.userId, {
      theme: 'war_room',
      groupTier,
      listing,
      limits,
    }));
    session.wizardChatId = String(wizardChatId);

    await bot.sendMessage(wizardChatId,
      `⚔️ <b>Raid Art Wizard</b>\n\n` +
      `Theme: <b>War Room</b>\n` +
      `Setting up art for each raid tier (T1-T5).\n\n` +
      `Starting with T1 ASSEMBLING...`,
      { parse_mode: 'HTML' }
    );
    return checkExistingArt(bot, wizardChatId, session);
  }

  // Theme picker for Standard/Premium
  Object.assign(session, createSession(session.groupChatId, session.userId, {
    theme: null,
    groupTier,
    listing,
    limits,
    step: 'theme_pick',
  }));
  session.wizardChatId = String(wizardChatId);

  const themeButtons = themes.map(t => ([{
    text: `${t.emoji} ${t.label}`,
    callback_data: `rwiz:theme:${t.slug}`,
  }]));

  await bot.sendMessage(wizardChatId,
    `⚔️ <b>Raid Art Wizard</b>\n\n` +
    `Pick a theme for your raid art:`,
    {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: themeButtons },
    }
  );
}

function createSession(groupChatId, userId, opts) {
  return {
    groupChatId: String(groupChatId),
    userId: String(userId),
    theme: opts.theme,
    groupTier: opts.groupTier,
    listingId: opts.listing?.id || null,
    ticker: opts.listing?.token_ticker || '',
    mascotDescription: opts.listing?.mascot_description || '',
    mascotType: opts.listing?.mascot_type || '',
    mascotConfidence: opts.listing?.mascot_confidence || 5,
    logoBase64: opts.listing?.logo_cached_base64 || null,
    limits: opts.limits,
    step: opts.step || 'generating',
    currentTier: 1,
    regensUsed: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
    initialGenDone: { 1: false, 2: false, 3: false, 4: false, 5: false },
    lastActivity: Date.now(),
    pendingBase64: null,
    pendingPrompt: null,
    // Buffer of all generated images per tier for browsing
    imageBuffer: { 1: [], 2: [], 3: [], 4: [], 5: [] },
    bufferIndex: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
  };
}

// ── Preload existing art IDs for all tiers (one query) ─────────────────────
async function preloadExistingArt(session) {
  if (session._existingArtIds) return; // already loaded

  const { data } = await supabase
    .from('raid_art_pool')
    .select('id, tier')
    .eq('group_id', session.groupChatId)
    .eq('theme', session.theme || 'war_room')
    .eq('active', true);

  session._existingArtIds = {};
  if (data) {
    for (const row of data) {
      if (!session._existingArtIds[row.tier]) {
        session._existingArtIds[row.tier] = row.id;
      }
    }
  }
}

// ── Check existing art before generating ────────────────────────────────────
async function checkExistingArt(bot, chatId, session) {
  const tier = session.currentTier;
  const info = TIER_INFO[tier];

  // Skip check if we already decided to generate for this tier
  if (session.initialGenDone[tier]) {
    return generateForCurrentTier(bot, chatId, session);
  }

  // Preload all tiers once (lightweight — no base64)
  await preloadExistingArt(session);

  const existingId = session._existingArtIds?.[tier];
  if (!existingId) {
    return generateForCurrentTier(bot, chatId, session);
  }

  // Fetch the base64 only for this one image to show preview
  const { data: existing } = await supabase
    .from('raid_art_pool')
    .select('id, image_base64')
    .eq('id', existingId)
    .single();

  if (!existing?.image_base64) {
    return generateForCurrentTier(bot, chatId, session);
  }

  // Show existing art with keep/replace choice
  session.step = 'existing_check';
  session.existingPoolId = existing.id;

  const buf = Buffer.from(existing.image_base64, 'base64');
  await bot.sendPhoto(chatId, buf, {
    caption: `${info.emoji} <b>T${tier} ${info.name}</b> — art already exists\n\n` +
      `Keep this or generate a new one?`,
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [
          { text: '✅ Keep', callback_data: 'rwiz:keep_existing' },
          { text: '🔄 Generate New', callback_data: 'rwiz:replace_existing' },
        ],
        [{ text: '⏭ Skip Tier', callback_data: 'rwiz:skip' }],
      ],
    },
  });
}

// ── Generate art for current tier ───────────────────────────────────────────
async function generateForCurrentTier(bot, chatId, session) {
  session.lastActivity = Date.now();
  session.step = 'generating';

  const tier = session.currentTier;
  const info = TIER_INFO[tier];

  // Check pool capacity — free tier limited to art_per_tier
  const maxArt = session.limits.art_per_tier || 1;
  const { count: poolCount } = await supabase
    .from('raid_art_pool')
    .select('id', { count: 'exact', head: true })
    .eq('group_id', session.groupChatId)
    .eq('theme', session.theme || 'war_room')
    .eq('tier', tier)
    .eq('active', true);

  if (poolCount >= maxArt && session.initialGenDone[tier]) {
    await bot.sendMessage(chatId,
      `${info.emoji} T${tier} pool is full (${poolCount}/${maxArt}). Moving on.` +
      (maxArt <= 1 ? '\n\n💎 /upgrade for more art slots per tier' : ''),
      { parse_mode: 'HTML' }
    );
    return advanceToNextTier(bot, chatId, session);
  }

  // Check regen limit
  const regenLimit = session.limits.regens_per_tier || 3;
  if (session.regensUsed[tier] >= regenLimit) {
    await bot.sendMessage(chatId,
      `⚠️ Regen limit reached for T${tier} (${regenLimit} regens). Moving to next tier.`
    );
    return advanceToNextTier(bot, chatId, session);
  }

  // Build prompt
  const promptResult = assembleRaidPrompt({
    theme: session.theme,
    tier,
    ticker: session.ticker,
    mascotDescription: session.mascotDescription,
    mascotType: session.mascotType,
    mascotConfidence: session.mascotConfidence,
  });

  if (!promptResult) {
    await bot.sendMessage(chatId, '⚠️ No prompts available for this theme/tier. Skipping.');
    return advanceToNextTier(bot, chatId, session);
  }

  // Send progress bar
  const statusMsg = await bot.sendMessage(chatId,
    `${info.emoji} Generating T${tier} ${info.name} art...`
  );

  const progress = startProgressBar(bot, { chatId, messageId: statusMsg.message_id }, {
    title: `🎨 T${tier} ${info.name}`,
    expectedSeconds: 20,
    stages: pickImageStages(),
  });

  try {
    // Call art generation — uses same Gemini endpoint as buybot
    // generateArt returns raw base64 string, not an object
    const { generateArt } = require('../commands/buybot-art');

    // Build prompt with the same quality stack as buybot:
    // LOGO REFERENCE → SCENE → STYLE_ANCHOR → NEGATIVES → OUTPUT
    const { STYLE_ANCHOR, buildNegativeRules } = require('../services/batch-generator');
    const { buildLogoReference } = require('../lib/logo-reference');

    let finalPrompt = '';

    // 1. Logo reference instruction (confidence-aware)
    if (session.logoBase64) {
      finalPrompt += buildLogoReference({
        mascotType: session.mascotType,
        mascotDescription: session.mascotDescription,
        confidence: session.mascotConfidence,
        hasLogo: true,
      }) + '\n\n';
    }

    // 2. Scene prompt from assembler
    finalPrompt += promptResult.prompt;

    // 3. Style anchor (cinematic quality baseline)
    finalPrompt += `\n\n${STYLE_ANCHOR}`;

    // 4. Negative rules (environment-aware)
    finalPrompt += `\n\n${buildNegativeRules(promptResult.env_type || 'indoor')}`;

    // 5. Output format
    finalPrompt += '\n\nOutput: square 1:1 composition, high quality, vibrant colors.';

    const base64 = await generateArt(finalPrompt, session.logoBase64);

    if (!base64) {
      progress.stop('fail');
      await bot.sendMessage(chatId,
        `⚠️ Generation failed for T${tier}. Try again or skip.`,
        {
          reply_markup: {
            inline_keyboard: [
              [{ text: '🔄 Retry', callback_data: `rwiz:regen` }],
              [{ text: '⏭ Skip Tier', callback_data: `rwiz:skip` }],
            ],
          },
        }
      );
      return;
    }

    progress.stop('success');

    // Add to buffer and set as current
    session.imageBuffer[tier].push({ base64, prompt: promptResult.prompt });
    session.bufferIndex[tier] = session.imageBuffer[tier].length - 1;
    session.pendingBase64 = base64;
    session.pendingPrompt = promptResult.prompt;

    // First gen doesn't count as a regen
    if (session.initialGenDone[tier]) {
      session.regensUsed[tier]++;
    } else {
      session.initialGenDone[tier] = true;
    }

    // Show preview with browse controls
    const imgIdx = session.bufferIndex[tier] + 1;
    const imgTotal = session.imageBuffer[tier].length;
    const remaining = regenLimit - session.regensUsed[tier];
    const buf = Buffer.from(base64, 'base64');

    const browseRow = [];
    if (imgTotal > 1) {
      browseRow.push({ text: '⬅️ Prev', callback_data: 'rwiz:prev' });
    }
    browseRow.push({ text: `${imgIdx}/${imgTotal}`, callback_data: 'rwiz:noop' });
    if (imgTotal > 1) {
      browseRow.push({ text: '➡️ Next', callback_data: 'rwiz:next' });
    }

    const photoOpts = {
      caption: `${info.emoji} <b>T${tier} ${info.name}</b> — Image ${imgIdx}/${imgTotal}\n` +
        `Regens remaining: ${remaining}/${regenLimit}`,
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          browseRow,
          [
            { text: '✅ Add to Pool', callback_data: 'rwiz:keep' },
            { text: '🔄 New', callback_data: 'rwiz:regen' },
          ],
          [{ text: '⏭ Skip Tier', callback_data: 'rwiz:skip' }],
        ],
      },
    };

    try {
      await bot.sendPhoto(chatId, buf, photoOpts);
    } catch (sendErr) {
      // Telegram 429 — wait and retry once
      const retryMatch = sendErr.message?.match(/retry after (\d+)/i);
      if (retryMatch) {
        const waitSec = parseInt(retryMatch[1], 10) || 10;
        console.warn(`[RAID-WIZ] Telegram 429 — waiting ${waitSec}s before retry`);
        await new Promise(r => setTimeout(r, waitSec * 1000));
        await bot.sendPhoto(chatId, buf, photoOpts);
      } else {
        throw sendErr;
      }
    }

    session.step = 'preview';
  } catch (e) {
    progress.stop('fail');
    console.error(`[RAID-WIZ] Gen failed T${tier}:`, e.message);
    await bot.sendMessage(chatId,
      `⚠️ Generation failed. ${e.message?.includes('safety') ? 'Content filter triggered.' : 'Try again.'}`,
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: '🔄 Retry', callback_data: 'rwiz:regen' }],
            [{ text: '⏭ Skip Tier', callback_data: 'rwiz:skip' }],
          ],
        },
      }
    );
  }
}

// ── Handle wizard callbacks ─────────────────────────────────────────────────
async function handleWizardCallback(bot, query) {
  const chatId = query.message.chat.id;
  const userId = String(query.from.id);
  const data = query.data;

  await bot.answerCallbackQuery(query.id);

  // Find session — try DM key first, then group key
  let session = null;
  let sessionKey = null;
  for (const [key, s] of wizardSessions) {
    if (s.userId === userId) {
      session = s;
      sessionKey = key;
      break;
    }
  }

  if (!session) {
    return bot.sendMessage(chatId, '⚠️ Wizard session expired. Run /raid setup in your group to start again.');
  }

  session.lastActivity = Date.now();

  // Location pick — group or DMs
  if (data === 'rwiz:location:group') {
    session.step = 'starting';
    return continueSetupInLocation(bot, session, session.groupChatId);
  }
  if (data === 'rwiz:location:dm') {
    session.step = 'starting';
    try {
      await bot.sendMessage(session.groupChatId, '📩 Check your DMs — the raid art wizard is ready!');
      return continueSetupInLocation(bot, session, userId);
    } catch (e) {
      return bot.sendMessage(session.groupChatId, '⚠️ I couldn\'t DM you. Start a chat with me first: @KatapultLaunchBot');
    }
  }

  // Existing art — keep current
  if (data === 'rwiz:keep_existing') {
    session.existingPoolId = null;
    await bot.sendMessage(chatId, `✅ T${session.currentTier} ${TIER_INFO[session.currentTier].name} — keeping existing art.`);
    return advanceToNextTier(bot, chatId, session);
  }

  // Existing art — replace with new generation
  if (data === 'rwiz:replace_existing') {
    // Deactivate old art so the new one replaces it
    if (session.existingPoolId) {
      await supabase
        .from('raid_art_pool')
        .update({ active: false })
        .eq('id', session.existingPoolId);
      session.existingPoolId = null;
    }
    return generateForCurrentTier(bot, chatId, session);
  }

  // Theme selection
  if (data.startsWith('rwiz:theme:')) {
    const theme = data.split(':')[2];
    if (!canUseRaidTheme(session.groupTier, theme)) {
      return bot.sendMessage(chatId, '⚠️ This theme requires a higher tier. /upgrade');
    }
    session.theme = theme;
    session.step = 'generating';
    await bot.sendMessage(chatId,
      `🎨 Theme set: <b>${theme.replace(/_/g, ' ')}</b>\n\nStarting T1 ASSEMBLING...`,
      { parse_mode: 'HTML' }
    );
    return checkExistingArt(bot, chatId, session);
  }

  // Keep current art
  if (data === 'rwiz:keep') {
    if (!session.pendingBase64) {
      return bot.sendMessage(chatId, '⚠️ Nothing to save.');
    }

    // Save to pool
    await supabase
      .from('raid_art_pool')
      .insert({
        group_id: session.groupChatId,
        listing_id: session.listingId,
        tier: session.currentTier,
        theme: session.theme,
        media_type: 'image',
        image_base64: session.pendingBase64,
        source: 'wizard',
        prompt_used: session.pendingPrompt,
        active: true,
      });

    const tier = session.currentTier;
    const info = TIER_INFO[tier];
    const limits = session.limits;
    const counts = await getRaidPoolCountsForSession(session);
    const currentCount = counts[tier] || 0;
    const maxPerTier = limits.art_per_tier;
    const regenLimit = limits.regens_per_tier || 3;
    const remaining = regenLimit - session.regensUsed[tier];
    const bufferCount = session.imageBuffer[tier]?.length || 0;
    const poolFull = currentCount >= maxPerTier;

    await bot.sendMessage(chatId,
      `✅ Saved to T${tier} pool! (${currentCount}/${maxPerTier})`,
    );

    // Stay on tier — let them browse remaining images or generate more
    const buttons = [];

    // Video still prompt for Standard+ users
    const maxVideo = limits.video_per_tier || 0;
    if (maxVideo > 0) {
      // Count existing videos for this tier
      const { count: videoCount } = await supabase
        .from('raid_art_pool')
        .select('id', { count: 'exact', head: true })
        .eq('group_id', session.groupChatId)
        .eq('theme', session.theme || 'war_room')
        .eq('tier', tier)
        .eq('media_type', 'video')
        .eq('active', true);

      if ((videoCount || 0) < maxVideo) {
        buttons.push([
          { text: `🎬 Generate Video Still (${videoCount || 0}/${maxVideo})`, callback_data: `rwiz:video_still:${tier}` },
        ]);
      }
    }

    if (bufferCount > 1) {
      buttons.push([
        { text: '⬅️ Browse Other Images', callback_data: 'rwiz:prev' },
      ]);
    }

    if (!poolFull && remaining > 0) {
      buttons.push([
        { text: '🔄 Generate Another', callback_data: 'rwiz:regen' },
      ]);
    }

    if (poolFull) {
      buttons.push([
        { text: `✅ Pool Full (${currentCount}/${maxPerTier}) — Next Tier`, callback_data: 'rwiz:skip' },
      ]);
    } else {
      buttons.push([
        { text: '⏭ Next Tier', callback_data: 'rwiz:skip' },
      ]);
    }

    return bot.sendMessage(chatId,
      `${info.emoji} <b>T${tier} ${info.name}</b> — ${currentCount}/${maxPerTier} in pool\n` +
      `Regens remaining: ${remaining}/${regenLimit}`,
      {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: buttons },
      }
    );
  }

  // Browse previous images
  if (data === 'rwiz:prev' || data === 'rwiz:next') {
    const tier = session.currentTier;
    const buffer = session.imageBuffer[tier] || [];
    if (buffer.length <= 1) return bot.answerCallbackQuery(query.id, { text: 'No other images.' });

    let idx = session.bufferIndex[tier] || 0;
    idx = data === 'rwiz:prev' ? (idx - 1 + buffer.length) % buffer.length : (idx + 1) % buffer.length;
    session.bufferIndex[tier] = idx;

    const img = buffer[idx];
    session.pendingBase64 = img.base64;
    session.pendingPrompt = img.prompt;

    const info = TIER_INFO[tier];
    const regenLimit = session.limits.regens_per_tier || 3;
    const remaining = regenLimit - session.regensUsed[tier];

    const browseRow = [
      { text: '⬅️ Prev', callback_data: 'rwiz:prev' },
      { text: `${idx + 1}/${buffer.length}`, callback_data: 'rwiz:noop' },
      { text: '➡️ Next', callback_data: 'rwiz:next' },
    ];

    const buf = Buffer.from(img.base64, 'base64');
    await bot.sendPhoto(chatId, buf, {
      caption: `${info.emoji} <b>T${tier} ${info.name}</b> — Image ${idx + 1}/${buffer.length}\n` +
        `Regens remaining: ${remaining}/${regenLimit}`,
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          browseRow,
          [
            { text: '✅ Add to Pool', callback_data: 'rwiz:keep' },
            { text: '🔄 New', callback_data: 'rwiz:regen' },
          ],
          [{ text: '⏭ Skip Tier', callback_data: 'rwiz:skip' }],
        ],
      },
    });
    return;
  }

  if (data === 'rwiz:noop') return bot.answerCallbackQuery(query.id);

  // Video still generation for Standard+ users
  if (data.startsWith('rwiz:video_still:')) {
    const tier = parseInt(data.split(':')[2], 10);
    const info = TIER_INFO[tier];
    session.lastActivity = Date.now();

    const statusMsg = await bot.sendMessage(chatId,
      `🎬 Generating video still for T${tier} ${info.name}...`
    );
    const progress = startProgressBar(bot, { chatId, messageId: statusMsg.message_id }, {
      title: `🎬 T${tier} ${info.name} Video Still`,
      expectedSeconds: 25,
      stages: pickImageStages(),
    });

    try {
      const { generateArt } = require('../commands/buybot-art');
      const { STYLE_ANCHOR, buildNegativeRules } = require('../services/batch-generator');
      const { buildLogoReference } = require('../lib/logo-reference');

      // Video-ready prompt
      const promptResult = assembleRaidPrompt({
        theme: session.theme,
        tier,
        ticker: session.ticker,
        mascotDescription: session.mascotDescription,
        mascotType: session.mascotType,
        mascotConfidence: session.mascotConfidence,
        videoOnly: true,
      });

      if (!promptResult) {
        progress.stop('fail');
        return bot.sendMessage(chatId, '⚠️ No video-ready prompts for this theme/tier.');
      }

      let finalPrompt = '';
      if (session.logoBase64) {
        finalPrompt += buildLogoReference({
          mascotType: session.mascotType,
          mascotDescription: session.mascotDescription,
          confidence: session.mascotConfidence,
          hasLogo: true,
        }) + '\n\n';
      }
      finalPrompt += promptResult.prompt;
      finalPrompt += `\n\n${STYLE_ANCHOR}`;
      finalPrompt += `\n\n${buildNegativeRules(promptResult.env_type || 'indoor')}`;
      finalPrompt += '\n\nOutput: square 1:1 composition, cinematic, suitable for animation.';

      const base64 = await generateArt(finalPrompt, session.logoBase64);

      if (!base64) {
        progress.stop('fail');
        return bot.sendMessage(chatId, '⚠️ Video still generation failed. Try again.', {
          reply_markup: {
            inline_keyboard: [
              [{ text: '🔄 Retry', callback_data: `rwiz:video_still:${tier}` }],
              [{ text: '⏭ Skip', callback_data: 'rwiz:skip' }],
            ],
          },
        });
      }

      progress.stop('success');

      // Save to pool as video type
      await supabase
        .from('raid_art_pool')
        .insert({
          group_id: session.groupChatId,
          listing_id: session.listingId,
          tier,
          theme: session.theme,
          media_type: 'video',
          image_base64: base64,
          source: 'wizard',
          prompt_used: promptResult.prompt,
          active: true,
        });

      const buf = Buffer.from(base64, 'base64');
      await bot.sendPhoto(chatId, buf, {
        caption: `🎬 <b>T${tier} ${info.name} — Video Still Saved!</b>`,
        parse_mode: 'HTML',
      });

      // Show next tier or continue options
      return bot.sendMessage(chatId, `✅ Video still added to T${tier} pool.`, {
        reply_markup: {
          inline_keyboard: [
            [{ text: '🔄 Generate Another Image', callback_data: 'rwiz:regen' }],
            [{ text: '⏭ Next Tier', callback_data: 'rwiz:skip' }],
          ],
        },
      });
    } catch (e) {
      progress.stop('fail');
      console.error(`[RAID-WIZ] Video still failed T${tier}:`, e.message);
      return bot.sendMessage(chatId, `⚠️ Video still failed: ${e.message}`, {
        reply_markup: {
          inline_keyboard: [
            [{ text: '🔄 Retry', callback_data: `rwiz:video_still:${tier}` }],
            [{ text: '⏭ Skip', callback_data: 'rwiz:skip' }],
          ],
        },
      });
    }
  }

  // Regen — generate a new image (adds to buffer)
  if (data === 'rwiz:regen') {
    return generateForCurrentTier(bot, chatId, session);
  }

  // Skip tier
  if (data === 'rwiz:skip') {
    return advanceToNextTier(bot, chatId, session);
  }

  // Settings — timer picker
  if (data === 'rwiz:timer_pick') {
    const current = session.raidTimer || 60;
    const timerOptions = [
      { min: 5, label: '5 min' },
      { min: 10, label: '10 min' },
      { min: 15, label: '15 min' },
      { min: 30, label: '30 min' },
      { min: 60, label: '1 hour' },
      { min: 120, label: '2 hours' },
      { min: 240, label: '4 hours' },
      { min: 480, label: '8 hours' },
    ];
    const buttons = [];
    for (let i = 0; i < timerOptions.length; i += 2) {
      const row = [];
      const a = timerOptions[i];
      row.push({ text: `${a.min === current ? '✅ ' : ''}${a.label}`, callback_data: `rwiz:set_timer:${a.min}` });
      const b = timerOptions[i + 1];
      if (b) {
        row.push({ text: `${b.min === current ? '✅ ' : ''}${b.label}`, callback_data: `rwiz:set_timer:${b.min}` });
      }
      buttons.push(row);
    }
    return bot.sendMessage(chatId, '⏱ How long should raids last?', {
      reply_markup: { inline_keyboard: buttons },
    });
  }

  if (data.startsWith('rwiz:set_timer:')) {
    session.raidTimer = parseInt(data.split(':')[2], 10);
    return showSettingsStep(bot, chatId, session);
  }

  // Settings — refire interval picker
  if (data === 'rwiz:refire_pick') {
    const current = session.refireInterval || 15;
    const options = [
      { min: 0, label: 'Off (no repost)' },
      { min: 5, label: '5 min' },
      { min: 10, label: '10 min' },
      { min: 15, label: '15 min' },
      { min: 30, label: '30 min' },
      { min: 60, label: '1 hour' },
    ];
    const buttons = options.map(o => [
      { text: `${o.min === current ? '✅ ' : ''}${o.label}`, callback_data: `rwiz:set_refire:${o.min}` },
    ]);
    return bot.sendMessage(chatId, '🔄 How often should the raid card repost in chat?', {
      reply_markup: { inline_keyboard: buttons },
    });
  }

  if (data.startsWith('rwiz:set_refire:')) {
    session.refireInterval = parseInt(data.split(':')[2], 10);
    return showSettingsStep(bot, chatId, session);
  }

  // Settings — engagement targets
  if (data === 'rwiz:targets_pick') {
    const presets = [
      { label: 'None', likes: 0, reposts: 0, replies: 0 },
      { label: 'Light (10/5/3)', likes: 10, reposts: 5, replies: 3 },
      { label: 'Medium (25/15/10)', likes: 25, reposts: 15, replies: 10 },
      { label: 'Heavy (50/30/20)', likes: 50, reposts: 30, replies: 20 },
      { label: 'Massive (100/50/30)', likes: 100, reposts: 50, replies: 30 },
    ];
    const buttons = presets.map(p => [
      { text: p.label, callback_data: `rwiz:set_targets:${p.likes}:${p.reposts}:${p.replies}` },
    ]);
    return bot.sendMessage(chatId, '🎯 Set engagement targets for raids:\n\n<i>Format: Likes / Reposts / Comments</i>', {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: buttons },
    });
  }

  if (data.startsWith('rwiz:set_targets:')) {
    const parts = data.split(':');
    session.engagementTargets = {
      likes: parseInt(parts[2], 10) || 0,
      reposts: parseInt(parts[3], 10) || 0,
      replies: parseInt(parts[4], 10) || 0,
    };
    return showSettingsStep(bot, chatId, session);
  }

  // Settings — toggle auto-pin
  if (data === 'rwiz:toggle_pin') {
    session.autoPin = session.autoPin === false ? true : false;
    return showSettingsStep(bot, chatId, session);
  }

  // Settings — finish setup
  if (data === 'rwiz:finish') {
    return finishWizard(bot, chatId, session, sessionKey);
  }

  // Done (finish early)
  if (data === 'rwiz:done') {
    return finishWizard(bot, chatId, session, sessionKey);
  }
}

// ── Advance to next tier ────────────────────────────────────────────────────
async function advanceToNextTier(bot, chatId, session) {
  session.currentTier++;

  if (session.currentTier > 5) {
    return showSettingsStep(bot, chatId, session);
  }

  const info = TIER_INFO[session.currentTier];

  // Only show "Moving to..." and cooldown if we just generated art
  // Skip the delay when keeping existing art for a snappy experience
  if (session.initialGenDone[session.currentTier - 1]) {
    await bot.sendMessage(chatId,
      `\n${info.emoji} Moving to <b>T${session.currentTier} ${info.name}</b>...`,
      { parse_mode: 'HTML' }
    );
    // Cool down to avoid Telegram 429 rate limits between tiers
    await new Promise(r => setTimeout(r, 3000));
  }

  return checkExistingArt(bot, chatId, session);
}

// ── Settings step — configure raid defaults before finishing ────────────────
function formatDuration(minutes) {
  if (minutes >= 60) return `${minutes / 60}h`;
  return `${minutes}m`;
}

async function showSettingsStep(bot, chatId, session) {
  session.step = 'settings';
  session.lastActivity = Date.now();

  const timer = session.raidTimer || 60;
  const autoPin = session.autoPin !== false;
  const refire = session.refireInterval || 15;
  const refireLabel = refire === 0 ? 'Off' : formatDuration(refire);
  const targets = session.engagementTargets || { likes: 0, reposts: 0, replies: 0 };
  const hasTargets = targets.likes || targets.reposts || targets.replies;
  const targetLabel = hasTargets
    ? `❤️${targets.likes} 🔄${targets.reposts} 💬${targets.replies}`
    : 'None';

  let text = `⚙️ <b>Raid Settings</b>\n\n`;
  text += `Configure your raid defaults:\n\n`;
  text += `⏱ <b>Raid timer:</b> ${formatDuration(timer)}\n`;
  text += `🔄 <b>Repost card every:</b> ${refireLabel}\n`;
  text += `🎯 <b>Engagement targets:</b> ${targetLabel}\n`;
  text += `📌 <b>Auto-pin raid card:</b> ${autoPin ? 'Yes' : 'No'}\n`;

  const buttons = [
    [
      { text: `⏱ Timer: ${formatDuration(timer)}`, callback_data: 'rwiz:timer_pick' },
      { text: `🔄 Repost: ${refireLabel}`, callback_data: 'rwiz:refire_pick' },
    ],
    [
      { text: `🎯 Targets: ${hasTargets ? 'Set' : 'None'}`, callback_data: 'rwiz:targets_pick' },
    ],
    [
      { text: `📌 Pin: ${autoPin ? 'ON' : 'OFF'}`, callback_data: 'rwiz:toggle_pin' },
    ],
    [{ text: '✅ Looks good — finish setup', callback_data: 'rwiz:finish' }],
  ];

  await bot.sendMessage(chatId, text, {
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: buttons },
  });
}

// ── Finish wizard ───────────────────────────────────────────────────────────
async function finishWizard(bot, chatId, session, sessionKey) {
  if (sessionKey) wizardSessions.delete(sessionKey);

  // Count what we generated
  const counts = await getRaidPoolCountsForSession(session);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);

  // Mark setup as complete — update existing or insert new raid_config row
  const { data: existing } = await supabase
    .from('raid_config')
    .select('id')
    .eq('group_id', session.groupChatId)
    .single();

  const refireMinutes = session.refireInterval ?? 15;
  const targets = session.engagementTargets || {};
  const configData = {
    theme: session.theme || 'war_room',
    default_timer: session.raidTimer || 60,
    refire_interval_seconds: refireMinutes > 0 ? refireMinutes * 60 : 0,
    default_target_likes: targets.likes || null,
    default_target_rts: targets.reposts || null,
    default_target_replies: targets.replies || null,
    auto_pin: session.autoPin !== false,
    setup_complete: true,
  };

  if (existing) {
    const { error: updateErr } = await supabase
      .from('raid_config')
      .update(configData)
      .eq('group_id', session.groupChatId);
    if (updateErr) console.error('[RAID-WIZ] Failed to update raid_config:', updateErr.message);
  } else {
    const { error: insertErr } = await supabase
      .from('raid_config')
      .insert({ group_id: session.groupChatId, ...configData });
    if (insertErr) console.error('[RAID-WIZ] Failed to insert raid_config:', insertErr.message);
  }

  console.log(`[RAID-WIZ] Setup complete for group ${session.groupChatId}`);

  let text = `✅ <b>Raid Art Wizard Complete!</b>\n\n`;
  text += `Theme: ${session.theme?.replace(/_/g, ' ') || 'war_room'}\n`;
  text += `Total art: ${total} images\n\n`;

  for (let tier = 1; tier <= 5; tier++) {
    const info = TIER_INFO[tier];
    text += `${info.emoji} T${tier} ${info.name}: ${counts[tier] || 0} images\n`;
  }

  text += `\nManage your pool anytime with /raidart manage`;

  await bot.sendMessage(chatId, text, { parse_mode: 'HTML' });

  // If wizard ran in DMs, also notify the group
  if (String(chatId) !== session.groupChatId) {
    await bot.sendMessage(session.groupChatId,
      `⚔️ <b>Raids are ready!</b>\n\n` +
      `${total} art cards loaded across 5 tiers.\n` +
      `Start a raid with <code>/raid &lt;tweet-url&gt;</code>`,
      { parse_mode: 'HTML' }
    ).catch(() => {});
  }
}

// ── Helper: pool counts for current session ─────────────────────────────────
async function getRaidPoolCountsForSession(session) {
  const counts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  const { data } = await supabase
    .from('raid_art_pool')
    .select('tier')
    .eq('group_id', session.groupChatId)
    .eq('theme', session.theme)
    .eq('active', true);

  if (data) {
    for (const row of data) {
      counts[row.tier] = (counts[row.tier] || 0) + 1;
    }
  }
  return counts;
}

// ── Check if a user has an active wizard session ────────────────────────────
function hasActiveWizard(userId) {
  for (const [, s] of wizardSessions) {
    if (s.userId === String(userId)) return true;
  }
  return false;
}

module.exports = {
  startRaidWizard,
  handleWizardCallback,
  hasActiveWizard,
  wizardSessions,
};
