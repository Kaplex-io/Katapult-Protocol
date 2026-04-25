// bot/services/welcome-pack.js
// Katapult Welcome Pack Generator — Buffered Edition
//
// After a token is submitted + scored + logo cached, generates 3 vote
// cards for the user to confirm. Cards are pre-generated in parallel into
// a session buffer so that tapping "Looks Good" pulls the next card
// instantly instead of waiting on a fresh Gemini call. Regen swaps the
// current card out of the buffer and fires one new generation in the
// background to refill. Regens feel instant whenever the buffer has
// something waiting.

const { supabase } = require('../lib/supabase');
const { compositeCard, checkDailyCap, logGeneration } = require('./art-engine');
const { generateWithQA, buildVariation, STYLE_ANCHOR, VARIATION_FRAMING, buildNegativeRules, buildTextInstruction } = require('./batch-generator');
const { WELCOME_SCENES } = require('../config/scenes');
const { startProgressBar, pickImageStages } = require('../lib/progress-bar');
const sharp = require('sharp');
const { getAdapter } = require('../adapters/telegram/singleton');
const { chan, asInteraction, compatActionsFromInlineKeyboard, guildFromChat, userFromId } = require('../adapters/telegram/compat');

// Themes bucketed so each pack naturally covers one hype + one trust + one
// community card when the user just taps "Looks Good" three times. Regens
// and buffer refills still try to pull from an unused category first.
const WELCOME_THEMES_BY_CATEGORY = {
  hype:      ['to_the_moon', 'whale_alert', 'ath', 'when_lambo', 'lfg', 'bull_run', 'ape_in'],
  trust:     ['dev_based', 'katapult_verified', 'diamond_hands', 'hodl'],
  community: ['gigachad', 'community_strong'],
};
const WELCOME_THEMES = Object.values(WELCOME_THEMES_BY_CATEGORY).flat();
const INITIAL_CATEGORIES = ['hype', 'trust', 'community']; // order the initial 3 fire in
const TOTAL_SLOTS = 3;
const STAGGER_MS = 500;              // 500ms between parallel kickoffs
const BUFFER_WAIT_TIMEOUT_MS = 30000; // fall back to live gen if backup doesn't land
const SESSION_TTL_MS = 10 * 60 * 1000; // 10 min inactivity → cleanup
const MIN_LOGO_SIZE = 200;
const WATCHDOG_INTERVAL_MS = 45000;  // check progress every 45s
const WATCHDOG_STALL_MS = 120000;    // 120s with no progress = stalled

// Active welcome pack sessions, keyed by userId
const welcomeSessions = new Map();

// ============================================
// LOGO QUALITY CHECK
// ============================================

async function checkLogoQuality(buffer) {
  try {
    const metadata = await sharp(buffer).metadata();
    if (metadata.width < MIN_LOGO_SIZE || metadata.height < MIN_LOGO_SIZE) {
      return { ok: false, reason: `Logo is ${metadata.width}x${metadata.height} — minimum ${MIN_LOGO_SIZE}x${MIN_LOGO_SIZE} required.` };
    }
    return { ok: true, width: metadata.width, height: metadata.height };
  } catch (e) {
    return { ok: false, reason: 'Could not read image. Send a PNG or JPG file.' };
  }
}

async function getLogoDominantColor(base64) {
  try {
    const buffer = Buffer.from(base64, 'base64');
    const { dominant } = await sharp(buffer).resize(50, 50, { fit: 'cover' }).stats();
    const hex = '#' + [dominant.r, dominant.g, dominant.b]
      .map(c => Math.round(c).toString(16).padStart(2, '0'))
      .join('');
    return hex;
  } catch (e) { return null; }
}

// ============================================
// TEMPLATE SELECTION
// ============================================

// Pick a template that hasn't been used in this session. Prefers the given
// category first; if that bucket is exhausted, falls through to any bucket.
function pickTemplate(usedTemplates, preferredCategory) {
  const order = preferredCategory
    ? [preferredCategory, ...INITIAL_CATEGORIES.filter(c => c !== preferredCategory)]
    : INITIAL_CATEGORIES;
  for (const cat of order) {
    const bucket = WELCOME_THEMES_BY_CATEGORY[cat] || [];
    const available = bucket.filter(t => !usedTemplates.has(t));
    if (available.length > 0) {
      return {
        templateKey: available[Math.floor(Math.random() * available.length)],
        category: cat,
      };
    }
  }
  return null; // every theme across every bucket has been shown
}

// ============================================
// GENERATE A SINGLE CARD (silent — does NOT send to Telegram)
// ============================================

async function generateWelcomeCard(templateKey, listing, dominantColor, welcomeCategory) {
  const { getTemplate } = require('../config/templates');
  const tmpl = getTemplate(templateKey);
  if (!tmpl) throw new Error(`Template ${templateKey} not found`);

  const categoryScenes = WELCOME_SCENES[welcomeCategory];
  const scene = categoryScenes
    ? categoryScenes[Math.floor(Math.random() * categoryScenes.length)]
    : tmpl.ai.prompt;

  const colorHint = dominantColor
    ? `COLOR DIRECTION: Incorporate subtle ${dominantColor} accent tones to complement the token's brand identity.`
    : '';

  const textInstruction = buildTextInstruction(tmpl.name, tmpl.textDefault === 'on', scene, tmpl.textPool);

  const welcomePrompt = [
    `PREMIUM SHOWCASE IMAGE — This is the first art this token community will ever see.`,
    scene,
    STYLE_ANCHOR,
    colorHint,
    VARIATION_FRAMING,
    textInstruction,
    buildNegativeRules(null),
    `OUTPUT: 1200x630 banner format. Vibrant colors, cinematic lighting, high quality digital art.`,
  ].filter(Boolean).join('\n\n');

  const enhancedTemplate = {
    ...tmpl,
    scenePool: null,
    ai: { ...tmpl.ai, prompt: welcomePrompt },
  };

  const variation = buildVariation();
  const result = await generateWithQA(enhancedTemplate, variation, listing.logo_cached_base64, 1, listing.id);
  if (!result || !result.imageBase64) throw new Error('Generation failed');

  const artBuffer = Buffer.from(result.imageBase64, 'base64');

  let badge = null;
  let score = null;
  try {
    const { data: health } = await supabase
      .from('token_health')
      .select('katapult_score, badge')
      .eq('listing_id', listing.id)
      .single();
    badge = health?.badge || null;
    score = health?.katapult_score || null;
  } catch (e) { console.warn('[WELCOME] health data fetch:', e.message); }

  const cardData = {
    ticker: listing.token_ticker,
    tokenName: listing.token_name,
    votes: listing.votes_today || 0,
    rank: null,
    score,
    badge,
    logoBase64: listing.logo_cached_base64 || null,
  };

  const imageBuffer = await compositeCard(tmpl, cardData, artBuffer, null);

  await logGeneration({
    type: 'welcome_pack',
    templateKey,
    listingId: listing.id,
    telegramUserId: listing.telegram_user_id,
    success: true,
    qaPassed: result.qaPassed,
  });

  return {
    imageBuffer,
    artBase64: result.imageBase64,
    templateKey,
    templateName: tmpl.name,
    category: welcomeCategory,
    variation,
    qaPassed: result.qaPassed,
  };
}

// ============================================
// SESSION LIFECYCLE
// ============================================

function touchSession(session) {
  // Reset the inactivity TTL
  if (session.ttlTimer) clearTimeout(session.ttlTimer);
  session.ttlTimer = setTimeout(() => {
    console.log(`[WELCOME] Session ${session.userId} expired after ${SESSION_TTL_MS / 1000}s inactivity`);
    welcomeSessions.delete(session.userId);
  }, SESSION_TTL_MS);
}

// Fire a generation in the background and push the result into session.buffer
// on success. Never throws — silently drops failures so the pack stays alive.
function fireBackgroundGeneration(session, preferredCategory) {
  const pick = pickTemplate(session.usedTemplates, preferredCategory);
  if (!pick) return Promise.resolve(null); // every theme exhausted
  session.usedTemplates.add(pick.templateKey);
  session.generating++;
  const t0 = Date.now();
  console.log(`[WELCOME] gen START — user=${session.userId} tmpl=${pick.templateKey} cat=${pick.category} inflight=${session.generating}`);
  return generateWelcomeCard(pick.templateKey, session.listing, session.dominantColor, pick.category)
    .then(card => {
      const ms = Date.now() - t0;
      console.log(`[WELCOME] gen DONE  — user=${session.userId} tmpl=${pick.templateKey} took=${ms}ms buffer=${session.buffer.length + 1}`);
      session.buffer.push(card);
      return card;
    })
    .catch(err => {
      const ms = Date.now() - t0;
      console.warn(`[WELCOME] gen FAIL  — user=${session.userId} tmpl=${pick.templateKey} took=${ms}ms msg=${err.message}`);
      return null;
    })
    .finally(() => {
      session.generating--;
    });
}

// Wait for the buffer to have at least one card, up to timeoutMs. Returns
// true if a card became available, false if we timed out.
function waitForBuffer(session, timeoutMs) {
  return new Promise(resolve => {
    if (session.buffer.length > 0) return resolve(true);
    const start = Date.now();
    const check = setInterval(() => {
      if (session.buffer.length > 0) {
        clearInterval(check);
        resolve(true);
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(check);
        resolve(false);
      }
    }, 250);
  });
}

// ============================================
// WATCHDOG — detects stuck sessions
// ============================================

function startWatchdog(bot, session) {
  let lastBufferSize = session.buffer.length;
  let lastConfirmedSize = session.confirmed.length;
  let stalledSince = null;

  session.watchdogTimer = setInterval(() => {
    // Session already cleaned up
    if (!welcomeSessions.has(session.userId)) {
      clearInterval(session.watchdogTimer);
      return;
    }

    const bufferGrew = session.buffer.length > lastBufferSize;
    const confirmedGrew = session.confirmed.length > lastConfirmedSize;
    const stillGenerating = session.generating > 0;

    if (bufferGrew || confirmedGrew || stillGenerating) {
      // Progress is happening — reset stall tracker
      lastBufferSize = session.buffer.length;
      lastConfirmedSize = session.confirmed.length;
      stalledSince = null;
      return;
    }

    // No progress — start or continue stall timer
    if (!stalledSince) {
      stalledSince = Date.now();
      return;
    }

    if (Date.now() - stalledSince >= WATCHDOG_STALL_MS) {
      // Stalled for too long — notify user and clean up
      clearInterval(session.watchdogTimer);
      if (session.ttlTimer) clearTimeout(session.ttlTimer);
      welcomeSessions.delete(session.userId);

      const ticker = (session.listing.token_ticker || '').replace(/^\$/, '');
      console.warn(`[WELCOME] Watchdog: session stalled for user=${session.userId} ticker=${ticker}`);

      getAdapter().sendAnnouncement(chan(session.chatId), {
        text: '⚠️ Welcome pack generation stalled.\n\n' +
        'Your token is still live — nothing was lost.\n' +
        'Run /welcomepack to restart your welcome art.',
        raw: true,
      }).catch(() => {});
    }
  }, WATCHDOG_INTERVAL_MS);
}

// ============================================
// START WELCOME PACK FLOW
// ============================================

async function startWelcomePack(bot, chatId, listing, operatorUserId) {
  const capOk = await checkDailyCap();
  if (!capOk) {
    await getAdapter().sendAnnouncement(chan(chatId), {
      text: '⚡ Art engine is at capacity today. Your welcome pack will generate tomorrow.\n' +
      'Your token is still live — people can vote now!',
    });
    return;
  }

  // Session is keyed by whoever will be clicking the buttons — defaults to the
  // token submitter (fresh /submit flow) but /welcomepack restart passes the
  // command invoker (admin or owner) so button clicks resolve correctly.
  const userId = operatorUserId || listing.telegram_user_id;
  // Cancel any previous session for this user — only one active at a time
  if (welcomeSessions.has(userId)) {
    const prev = welcomeSessions.get(userId);
    if (prev.ttlTimer) clearTimeout(prev.ttlTimer);
    welcomeSessions.delete(userId);
  }

  const dominantColor = listing.logo_cached_base64
    ? await getLogoDominantColor(listing.logo_cached_base64)
    : null;

  const session = {
    userId,
    chatId,
    listingId: listing.id,
    listing,
    dominantColor,
    step: 0,                // 0, 1, 2 — which of 3 slots we're on
    confirmed: [],          // saved cards
    buffer: [],             // pre-generated cards waiting to be shown
    currentCard: null,      // card currently displayed to the user
    usedTemplates: new Set(),
    generating: 0,          // in-flight Gemini calls
    createdAt: Date.now(),
    ttlTimer: null,
  };
  welcomeSessions.set(userId, session);
  touchSession(session);
  startWatchdog(bot, session);

  const burstStatusMsg = await getAdapter().sendAnnouncement(chan(chatId), {
    text: `🎨 Generating your welcome pack...`,
    raw: true,
  });
  const burstProgress = startProgressBar(bot, { chatId, messageId: burstStatusMsg.messageId }, {
    title: `🎨 Generating your welcome pack`,
    expectedSeconds: 30,
    stages: pickImageStages(),
  });

  // Fire all 3 initial generations in parallel, staggered 500ms apart to avoid
  // slamming Gemini at once. Each picks from a different category bucket so
  // the default pack covers hype + trust + community naturally.
  const burstStart = Date.now();
  console.log(`[WELCOME] Initial parallel burst START — user=${userId} categories=${INITIAL_CATEGORIES.join(',')}`);
  const initialPromises = INITIAL_CATEGORIES.map((category, i) =>
    new Promise(resolve => setTimeout(resolve, i * STAGGER_MS))
      .then(() => fireBackgroundGeneration(session, category))
  );

  // Wait for ALL 3 to settle, then show the first from the buffer. This means
  // initial latency = slowest-of-3 (not 3x serial), and the user sees the
  // first card with 2 more already waiting.
  await Promise.allSettled(initialPromises);
  const burstMs = Date.now() - burstStart;
  console.log(`[WELCOME] Initial parallel burst DONE  — user=${userId} total=${burstMs}ms buffer=${session.buffer.length}`);

  if (session.buffer.length === 0) {
    await burstProgress.stop('fail');
    try { await getAdapter().deleteMessage(chan(chatId), String(burstStatusMsg.messageId)); } catch (_) {}
    welcomeSessions.delete(userId);
    await getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ All 3 generations failed. Run /start or /art to try again.' });
    return;
  }

  // Keep the bar ticking (capped at 95%) until the photo is actually on screen.
  const showStart = Date.now();
  await showNextCard(bot, session);
  console.log(`[WELCOME] showNextCard total — user=${userId} took=${Date.now() - showStart}ms`);
  await burstProgress.stop('success');
  await new Promise(r => setTimeout(r, 3000));
  try { await getAdapter().deleteMessage(chan(chatId), String(burstStatusMsg.messageId)); } catch (_) {}
  console.log(`[WELCOME] bar deleted — user=${userId}`);
}

// ============================================
// SHOW THE NEXT CARD (pulls from buffer or falls back to live gen)
// ============================================

async function showNextCard(bot, session) {
  touchSession(session);

  // Prefer a card matching the current slot's ideal category, if available
  const preferredCategory = INITIAL_CATEGORIES[session.step];
  let cardIdx = session.buffer.findIndex(c => c.category === preferredCategory);
  if (cardIdx === -1) cardIdx = 0; // fall back to whatever's first

  if (session.buffer.length > 0) {
    session.currentCard = session.buffer.splice(cardIdx, 1)[0];
  } else {
    // Buffer empty — show progress bar while we wait/generate
    if (session.generating === 0) {
      fireBackgroundGeneration(session, preferredCategory);
    }

    const statusMsg = await getAdapter().sendAnnouncement(chan(session.chatId), { text: '🎨 Generating...' });
    const progress = startProgressBar(bot, { chatId: session.chatId, messageId: statusMsg.messageId }, {
      title: '🎨 Generating next card',
      expectedSeconds: 20,
      stages: pickImageStages(),
    });

    const ok = await waitForBuffer(session, BUFFER_WAIT_TIMEOUT_MS);
    await progress.stop(ok ? 'success' : 'fail');
    try { await getAdapter().deleteMessage(chan(session.chatId), String(statusMsg.messageId)); } catch (_) {}

    if (!ok || session.buffer.length === 0) {
      await getAdapter().sendAnnouncement(chan(session.chatId), { text: '⚠️ Generation failed — try /welcomepack to restart.' });
      welcomeSessions.delete(session.userId);
      return;
    }
    session.currentCard = session.buffer.shift();
  }

  const userId = session.userId;
  const card = session.currentCard;
  const stepNum = session.step + 1;

  const caption = `🎨 Card ${stepNum} of ${TOTAL_SLOTS} — ${card.templateName}\n\n` +
    `✅ ${session.confirmed.length} saved`;

  const buttons = [[
    { text: '✅ Looks Good', callback_data: `wp_keep_${userId}` },
    { text: '🔄 Regen', callback_data: `wp_regen_${userId}` },
  ]];

  const sendStart = Date.now();
  const photoBytes = card.imageBuffer?.length || 0;
  console.log(`[WELCOME] sendPhoto START — user=${userId} bytes=${photoBytes}`);
  await getAdapter().sendAlertCard(chan(session.chatId), {
    image: { buffer: card.imageBuffer, filename: 'card.png', mimeType: 'image/png' },
    caption,
    actions: compatActionsFromInlineKeyboard(buttons),
  });
  console.log(`[WELCOME] sendPhoto DONE  — user=${userId} apiTook=${Date.now() - sendStart}ms`);
}

// ============================================
// CALLBACK HANDLERS
// ============================================

async function handleWelcomeKeep(bot, query) {
  const userId = query.from.id;
  const session = welcomeSessions.get(userId);
  if (!session || !session.currentCard) {
    return getAdapter().replyEphemeral(asInteraction(query), { text: 'Session expired.', raw: true });
  }
  touchSession(session);

  // Prevent double-tap — clear currentCard immediately
  const card = session.currentCard;
  session.currentCard = null;

  await getAdapter().replyEphemeral(asInteraction(query), { text: '✅ Saved!', raw: true });

  const { error } = await supabase.from('promo_cards').insert({
    listing_id: session.listingId,
    card_type: 'welcome_pack',
    template_key: card.templateKey,
    image_base64: card.artBase64,
    variation: card.variation,
    gen_params: { dominantColor: session.dominantColor, category: card.category },
    approved: true,
    in_vote_pool: true,
    is_welcome_pack: true,
    created_by: userId,
    added_to_pool_at: new Date().toISOString(),
  });

  if (!error) {
    session.confirmed.push(card);
    console.log(`[WELCOME] Saved ${card.templateKey} (${card.category}) — ${session.confirmed.length}/${TOTAL_SLOTS}`);
  } else {
    console.error(`[WELCOME] Save failed for ${card.templateKey}:`, error.message);
  }

  session.step++;
  if (session.step >= TOTAL_SLOTS) {
    await finishWelcomePack(bot, session.chatId, userId);
    return;
  }

  await showNextCard(bot, session);
}

async function handleWelcomeRegen(bot, query) {
  const userId = query.from.id;
  const session = welcomeSessions.get(userId);
  if (!session || !session.currentCard) {
    return getAdapter().replyEphemeral(asInteraction(query), { text: 'Session expired.', raw: true });
  }
  touchSession(session);

  const discarded = session.currentCard;
  session.currentCard = null;
  console.log(`[WELCOME] Regen — discarding ${discarded.templateKey}, buffer=${session.buffer.length}, generating=${session.generating}`);

  // Fire a refill in the background to replace whatever we pull out of the buffer
  fireBackgroundGeneration(session, INITIAL_CATEGORIES[session.step]);

  if (session.buffer.length > 0) {
    // Instant swap from buffer
    await getAdapter().replyEphemeral(asInteraction(query), { text: '🔄 Swapped', raw: true });
    await showNextCard(bot, session);
    return;
  }

  // No backup ready — wait for an in-flight generation to land
  await getAdapter().replyEphemeral(asInteraction(query), { text: '🔄 Regenerating...', raw: true });
  await showNextCard(bot, session);
}

// Legacy skip handler — kept for backward-compat with any wp_skip_ callbacks
// still routed from bot/index.js. In the new buffered flow there's no skip,
// but we don't want a stale button click to crash the session.
async function handleWelcomeSkip(bot, query) {
  return getAdapter().replyEphemeral(asInteraction(query), {
    text: 'Skip is gone — just tap Looks Good or Regen.',
    raw: true,
  });
}

// ============================================
// FINISH WELCOME PACK
// ============================================

async function finishWelcomePack(bot, chatId, userId) {
  const session = welcomeSessions.get(userId);
  if (!session) return;

  const saved = session.confirmed.length;
  const ticker = (session.listing.token_ticker || '').replace(/^\$/, '');
  if (session.watchdogTimer) clearInterval(session.watchdogTimer);
  if (session.ttlTimer) clearTimeout(session.ttlTimer);
  welcomeSessions.delete(userId);

  if (saved === 0) {
    await getAdapter().sendAnnouncement(chan(chatId), {
      text: '🚀 *Setup Complete — $' + ticker + ' is live!*\n\n' +
      '⚠️ No vote cards saved — use /art ' + ticker + ' to generate vote cards anytime.',
      raw: true,
    });
    return;
  }

  await getAdapter().sendAnnouncement(chan(chatId), {
    text: '🚀 *Setup Complete — $' + ticker + ' is live!*\n\n' +
    '✅ ' + saved + ' vote card' + (saved > 1 ? 's' : '') + ' saved to your rotation.\n\n' +
    '*What\'s next:*\n' +
    '• /buybot on — enable real-time buy alerts\n' +
    '• /raid setup — set up X raid campaigns\n' +
    '• /upgrade — unlock 50+ themes & premium features (0.5 SOL/mo)\n' +
    '• /gate setup — token-gate your group\n' +
    '• /art ' + ticker + ' — generate more hype cards\n' +
    '• /boost ' + ticker + ' — get promoted on the leaderboard',
    raw: true,
    actions: compatActionsFromInlineKeyboard([
      [{ text: '🤖 Set Up Buy Bot', callback_data: `bbwiz_start_${ticker}` }],
      [{ text: '🗳 Vote for $' + ticker, callback_data: `vote_${session.listingId}` },
       { text: '🎨 More Art', callback_data: `artmenu_${ticker}` }],
      [{ text: '💎 Upgrade Group', callback_data: 'sub_menu' },
       { text: '📋 Leaderboard', callback_data: 'leaderboard_today' }],
    ]),
  });
}

// ============================================
// UTIL
// ============================================

function hasWelcomeSession(userId) {
  return welcomeSessions.has(userId);
}

// ============================================
// /welcomepack COMMAND — restart a failed/stalled welcome pack
// ============================================

async function handleWelcomePackCommand(bot, msg) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const isGroup = msg.chat.type === 'group' || msg.chat.type === 'supergroup';

  if (!isGroup) {
    return getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ Run /welcomepack in your token\'s group chat.' });
  }

  // Check for active listing in this group
  const { data: listing } = await supabase
    .from('token_listings')
    .select('*, token_health(*)')
    .eq('group_chat_id', String(chatId))
    .in('status', ['active', 'low_score'])
    .limit(1)
    .single();

  if (!listing) {
    return getAdapter().sendAnnouncement(chan(chatId), {
      text: '⚠️ No active token found in this group. Submit a token with /submit first.',
    });
  }

  // Only the user who submitted the token or a group admin can re-trigger
  const { isAdmin } = require('../lib/admin-check');
  const admin = await isAdmin(bot, chatId, userId);
  const isOwner = String(listing.telegram_user_id) === String(userId);

  if (!admin && !isOwner) {
    return getAdapter().sendAnnouncement(chan(chatId), { text: '⛔ Only the token submitter or a group admin can restart the welcome pack.' });
  }

  // Check if welcome pack already completed (has 3 saved cards)
  const { count } = await supabase
    .from('promo_cards')
    .select('id', { count: 'exact', head: true })
    .eq('listing_id', listing.id)
    .eq('is_welcome_pack', true);

  if (count >= TOTAL_SLOTS) {
    return getAdapter().sendAnnouncement(chan(chatId), {
      text: '✅ Welcome pack already complete! You have ' + count + ' welcome cards saved.\n\n' +
      'Use /art to generate more vote cards.',
      raw: true,
    });
  }

  // Check if there's already an active session
  if (welcomeSessions.has(userId)) {
    return getAdapter().sendAnnouncement(chan(chatId), {
      text: '⏳ A welcome pack is already generating. Hang tight!',
    });
  }

  // Check logo
  if (!listing.logo_cached_base64) {
    return getAdapter().sendAnnouncement(chan(chatId), {
      text: '⚠️ No logo cached for this token. Run /submit again with a logo to get your welcome pack.',
    });
  }

  const remaining = TOTAL_SLOTS - (count || 0);
  await getAdapter().sendAnnouncement(chan(chatId), {
    text: '🔄 Restarting welcome pack — ' + remaining + ' card' + (remaining > 1 ? 's' : '') + ' to go.',
    raw: true,
  });

  startWelcomePack(bot, chatId, listing, userId);
}

async function isWelcomePackComplete(listingId) {
  const { data: listing } = await supabase
    .from('token_listings')
    .select('created_at')
    .eq('id', listingId)
    .single();
  if (listing?.created_at) {
    const ageMs = Date.now() - new Date(listing.created_at).getTime();
    if (ageMs > 60 * 60 * 1000) return true;
  }

  const { count } = await supabase
    .from('promo_cards')
    .select('id', { count: 'exact', head: true })
    .eq('listing_id', listingId)
    .eq('is_welcome_pack', true);
  return (count || 0) >= TOTAL_SLOTS;
}

module.exports = {
  startWelcomePack,
  handleWelcomeKeep,
  handleWelcomeRegen,
  handleWelcomeSkip,
  handleWelcomePackCommand,
  hasWelcomeSession,
  isWelcomePackComplete,
  checkLogoQuality,
  WELCOME_THEMES,
};
