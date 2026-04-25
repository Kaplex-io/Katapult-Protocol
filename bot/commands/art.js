// bot/commands/art.js
// Katapult /art command — AI hype card generation
//
// /art TICKER → category picker (Hype, Trust, Community, Events, Milestones, Random)
// User picks category → template picker (only templates in that category)
// User picks template → Gemini generates → composite → send
// Free: 3/day per user (watermarked)
// Standard/Premium: enhanced limits via subscription tier

const { checkOperationLimit } = require('../lib/operation-limits');
const { getUserTier, getGroupTier, getCombinedArtLimit, getDailyUsage, incrementUsage, canUseTheme, THEME_TIER_MAP } = require('../lib/subscription');
const { isWhitelisted } = require('../lib/whitelist');
const { getListingByTicker } = require('../services/listings');
const { getOrCreateUser } = require('../services/users');
const { compositeCard, getActiveAd, checkDailyCap, logGeneration, cacheTokenLogo } = require('../services/art-engine');
const { generateWithQA, buildVariation } = require('../services/batch-generator');
const { getTemplate, getTemplatesByCategory, getRandomTemplate, getTextFromPool } = require('../config/templates');
const { getCategories, getThemesForCategory, getDisplayName, CATEGORY_INFO } = require('../lib/art-engine/theme-loader');
const { getFeaturedTheme, isFeaturedTheme } = require('../lib/art-engine/featured-theme');
const { supabase } = require('../lib/supabase');
const { startProgressBar, pickImageStages } = require('../lib/progress-bar');
const { getAdapter } = require('../adapters/telegram/singleton');
const { chan, asInteraction, compatActionsFromInlineKeyboard, guildFromChat, userFromId } = require('../adapters/telegram/compat');

// Legacy FREE_DAILY_LIMIT removed — all limits via getCombinedArtLimit()

// Pending partner logo uploads for Cat 4 themes (partnership, exchange_listing)
const pendingPartnerUploads = new Map(); // key: `${chatId}_${userId}` → { ticker, themeSlug, ... }

// Legacy category display config (fallback if DB is empty)
const CATEGORIES_LEGACY = [
  { key: 'core',      label: '🔥 Core',        desc: 'Diamond Hands, LFG, Pump It...' },
  { key: 'hype',      label: '🚀 Hype',        desc: 'To The Moon, ATH, When Lambo...' },
  { key: 'trust',     label: '🛡️ Trust',      desc: 'Rug-Proof, DYOR, Dev Based...' },
  { key: 'vibes',     label: '🎭 Vibes',       desc: 'GM, GN, Faded, Raid Mode...' },
  { key: 'community', label: '🤝 Community',   desc: 'WAGMI, Gigachad, Vote Now...' },
  { key: 'event',     label: '🎯 Events',      desc: 'AMA, Partnership, Airdrop...' },
  { key: 'milestone', label: '🏆 Milestones',  desc: 'Top 3, Top 10, 1K Holders...' },
];

// ============================================
// /art TICKER — SHOW CATEGORY PICKER
// ============================================

async function handleArt(bot, msg, ticker) {
  if (ticker && typeof ticker !== 'string') ticker = String(ticker);
  if (!ticker) {
    return getAdapter().sendAnnouncement(chan(msg.chat.id), {
      text: '🎨 *Katapult Art Engine*\n\n' +
      'Generate AI hype cards for any listed token.\n\n' +
      'Usage: `/art TICKER`\n' +
      'Example: `/art BONK`\n\n' +
      'Free: 3/day (watermarked). /upgrade for more!\n' +
      'Premium users get up to 33/day + no watermark!',
      raw: true,
    });
  }

  const user = await getOrCreateUser(msg.from);
  if (!user) return getAdapter().sendAnnouncement(chan(msg.chat.id), { text: '⚠️ Please /start first.' });

  const listing = await getListingByTicker(ticker);
  if (!listing) {
    return getAdapter().sendAnnouncement(chan(msg.chat.id), { text: `⚠️ No active listing found for $${ticker.toUpperCase()}` });
  }

  // Check daily cap (global)
  const capOk = await checkDailyCap();
  if (!capOk) {
    return getAdapter().sendAnnouncement(chan(msg.chat.id), { text: '⚡ Art engine is recharging. Try again tomorrow!' });
  }

  // Check combined daily limit — use the HIGHER of group tier and user tier
  const isGroup = msg.chat.id < 0;
  const groupTier = isGroup ? await getGroupTier(msg.chat.id) : 'free';
  const userTier = await getUserTier(msg.from.id);
  const tierRankMap = { free: 0, standard: 1, premium: 2 };
  const effectiveTier = (tierRankMap[userTier] || 0) >= (tierRankMap[groupTier] || 0) ? userTier : groupTier;
  console.log(`[ART] Tier check: chat=${msg.chat.id} user=${msg.from.id} group=${groupTier} user=${userTier} effective=${effectiveTier} whitelisted=${isWhitelisted(msg.from.id)}`);

  if (effectiveTier === 'free' && !isWhitelisted(msg.from.id)) {
    const totalLimit = await getCombinedArtLimit(msg.chat.id, msg.from.id);
    const usage = await getDailyUsage('user', msg.from.id);
    if (usage.artGens >= totalLimit) {
      const kb = [
        [{ text: '⭐ Upgrade to Standard', callback_data: 'sub_menu' }],
        [{ text: '👑 Go Premium', callback_data: 'sub_menu' }],
      ];
      return getAdapter().sendAnnouncement(chan(msg.chat.id), {
        text: `🎨 *Daily art limit reached* (${usage.artGens}/${totalLimit})\n\n` +
        `Resets at midnight UTC.\n\n` +
        `💎 *Upgrade for more:*\n` +
        `⭐ Standard — 20/day, no watermark\n` +
        `👑 Premium — 40/day, custom themes`,
        raw: true,
        actions: compatActionsFromInlineKeyboard(kb),
      });
    }
  }

  await sendCategoryPicker(bot, msg.chat.id, listing, effectiveTier, msg.from.id);
}

// ============================================
// CATEGORY PICKER
// ============================================

async function sendCategoryPicker(bot, chatId, listing, effectiveTier, userId, messageId = null) {
  const tier = await getUserTier(userId);
  const tierRank = { free: 0, standard: 1, premium: 2 };
  const userRank = tierRank[tier] || 0;

  // Try DB categories first, fall back to legacy
  let dbCategories;
  try { dbCategories = await getCategories(); } catch (e) { console.warn('[ART] category fetch failed:', e.message); }

  const buttons = [];

  if (dbCategories && dbCategories.length > 0) {
    // DB-driven categories
    for (const cat of dbCategories) {
      const gateRank = tierRank[cat.gate] || 0;
      if (userRank >= gateRank) {
        buttons.push([{ text: `${cat.label} (${cat.themeCount})`, callback_data: `artdbcat:${listing.token_ticker}:${cat.category}` }]);
      } else {
        const lockIcon = cat.gate === 'premium' ? '👑' : '⭐';
        buttons.push([{ text: `${cat.label} ${lockIcon}`, callback_data: `art_locked:${cat.gate}` }]);
      }
    }
  } else {
    // Legacy fallback
    const CATEGORY_GATE = { core: 'free', hype: 'free', trust: 'free', vibes: 'free', community: 'standard', event: 'standard', milestone: 'standard' };
    for (const cat of CATEGORIES_LEGACY) {
      const gate = CATEGORY_GATE[cat.key] || 'free';
      const gateRank = tierRank[gate] || 0;
      if (userRank >= gateRank) {
        buttons.push([{ text: cat.label, callback_data: `artcat_${listing.token_ticker}_${cat.key}` }]);
      } else {
        const lockIcon = gate === 'premium' ? '👑' : '⭐';
        buttons.push([{ text: `${cat.label} ${lockIcon}`, callback_data: `art_locked:${gate}` }]);
      }
    }
  }

  // Random button
  buttons.push([{
    text: '🎲 Surprise Me',
    callback_data: `artrand_${listing.token_ticker}`,
  }]);

  let statusLine;
  if (effectiveTier === 'premium') {
    statusLine = '💎 Premium — unlimited, no watermark';
  } else if (effectiveTier === 'standard') {
    statusLine = '⭐ Standard — enhanced limits';
  } else {
    const artLimit = await getCombinedArtLimit(chatId, userId);
    const artUsage = (await getDailyUsage('user', userId)).artGens;
    const remaining = Math.max(0, artLimit - artUsage);
    statusLine = `🆓 Free — ${remaining} remaining today`;
  }

  const text = `🎨 *Choose a category for $${listing.token_ticker}*\n\n${statusLine}`;

  if (messageId) {
    await getAdapter().editMessage(chan(chatId), String(messageId), {
      text,
      raw: true,
      actions: compatActionsFromInlineKeyboard(buttons),
    });
  } else {
    await getAdapter().sendAnnouncement(chan(chatId), {
      text,
      raw: true,
      actions: compatActionsFromInlineKeyboard(buttons),
    });
  }
}

// ============================================
// HANDLE CATEGORY SELECTION → SHOW TEMPLATES
// ============================================

async function handleArtCategoryCallback(bot, query, ticker, category) {
  const listing = await getListingByTicker(ticker);
  if (!listing) {
    return getAdapter().replyEphemeral(asInteraction(query), { text: 'Token not found', raw: true });
  }

  await getAdapter().dismissInteraction(asInteraction(query));

  const templates = getTemplatesByCategory(category);
  if (!templates || templates.length === 0) {
    return getAdapter().replyEphemeral(asInteraction(query), { text: 'No templates in this category', raw: true });
  }

  const buttons = [];
  for (let i = 0; i < templates.length; i += 2) {
    const row = [{
      text: `${templates[i].dataMap.title}`,
      callback_data: `art_${ticker}_${templates[i].key}`,
    }];
    if (templates[i + 1]) {
      row.push({
        text: `${templates[i + 1].dataMap.title}`,
        callback_data: `art_${ticker}_${templates[i + 1].key}`,
      });
    }
    buttons.push(row);
  }

  // Back button
  buttons.push([{
    text: '⬅️ Back to Categories',
    callback_data: `artmenu_${ticker}`,
  }]);

  const catLabel = CATEGORIES_LEGACY.find(c => c.key === category)?.label || category;

  await getAdapter().editMessage(chan(query.message.chat.id), String(query.message.message_id), {
    text: `🎨 *${catLabel} — $${listing.token_ticker}*\n\nPick a template:`,
    raw: true,
    actions: compatActionsFromInlineKeyboard(buttons),
  });
}

// ============================================
// DB CATEGORY → SHOW DB THEMES
// ============================================

async function handleDbCategoryCallback(bot, query, ticker, category) {
  const listing = await getListingByTicker(ticker);
  if (!listing) return getAdapter().replyEphemeral(asInteraction(query), { text: 'Token not found', raw: true });

  await getAdapter().dismissInteraction(asInteraction(query));

  const themes = await getThemesForCategory(category);
  if (!themes || themes.length === 0) {
    return getAdapter().editMessage(chan(query.message.chat.id), String(query.message.message_id), {
      text: '⚠️ No themes available in this category.',
    });
  }

  // Show themes — free first, featured pinned next to its_cooking, locked after
  const userTier = await getUserTier(query.from.id);
  const featuredSlugInGrid = getFeaturedTheme();

  // Separate themes into: free (accessible), featured, and locked
  const freeThemes = [];
  const lockedThemes = [];
  let featuredThemeObj = null;

  for (const t of themes) {
    if (canUseTheme(userTier, t.slug)) {
      freeThemes.push(t);
    } else if (t.slug === featuredSlugInGrid) {
      featuredThemeObj = t;
    } else {
      lockedThemes.push(t);
    }
  }

  // Build button for a theme
  function themeButton(t, featured = false) {
    if (featured) return { text: `✨ ${t.displayName} — Try It!`, callback_data: `artdbtheme:${ticker}:${t.slug}` };
    return { text: `${t.emoji} ${t.displayName}`, callback_data: `artdbtheme:${ticker}:${t.slug}` };
  }
  function lockedButton(t) {
    const lock = (THEME_TIER_MAP[t.slug] === 'premium') ? '👑' : '⭐';
    return { text: `🔒 ${t.displayName} ${lock}`, callback_data: `art_theme_locked:${THEME_TIER_MAP[t.slug] || 'standard'}` };
  }

  const buttons = [];

  // Free themes in pairs (no featured injection here)
  for (let i = 0; i < freeThemes.length; i += 2) {
    const row = [themeButton(freeThemes[i])];
    if (i + 1 < freeThemes.length) row.push(themeButton(freeThemes[i + 1]));
    buttons.push(row);
  }

  // Featured theme sits between free and locked — the bridge row
  if (featuredThemeObj) {
    buttons.push([themeButton(featuredThemeObj, true)]);
  }

  // Locked themes in pairs
  for (let i = 0; i < lockedThemes.length; i += 2) {
    const row = [lockedButton(lockedThemes[i])];
    if (i + 1 < lockedThemes.length) row.push(lockedButton(lockedThemes[i + 1]));
    buttons.push(row);
  }

  buttons.push([{ text: '⬅️ Back', callback_data: `artmenu_${ticker}` }]);

  const catInfo = CATEGORY_INFO[category];
  const freeCount = themes.filter(t => canUseTheme(userTier, t.slug) || isFeaturedTheme(t.slug)).length;
  const lockedCount = themes.length - freeCount;
  const lockNote = lockedCount > 0 ? `\n${lockedCount} locked — /upgrade to unlock` : '';
  const featuredSlug = getFeaturedTheme();
  const featuredInCat = themes.find(t => t.slug === featuredSlug);
  const featuredNote = featuredInCat && !canUseTheme(userTier, featuredSlug)
    ? `\n✨ *${getDisplayName(featuredSlug)}* — featured free for a limited time!`
    : '';
  await getAdapter().editMessage(chan(query.message.chat.id), String(query.message.message_id), {
    text: `🎨 *${catInfo?.label || 'Category'} — $${listing.token_ticker}*\n\nPick a theme:${lockNote}${featuredNote}`,
    raw: true,
    actions: compatActionsFromInlineKeyboard(buttons),
  });
}

// ============================================
// DB THEME → GENERATE ART
// ============================================

async function handleDbThemeCallback(bot, query, ticker, themeSlug) {
  console.log(`[ART] handleDbThemeCallback: ticker=${ticker}, themeSlug=${themeSlug}`);

  // Generation guard — check theme access by user tier (featured + whitelisted bypass gate)
  const userTier = await getUserTier(query.from.id);
  if (!canUseTheme(userTier, themeSlug) && !isFeaturedTheme(themeSlug) && !isWhitelisted(query.from.id)) {
    const required = THEME_TIER_MAP[themeSlug] || 'standard';
    return getAdapter().replyEphemeral(asInteraction(query), {
      text: `🔒 This theme requires ${required} tier. /upgrade or /premium to unlock!`,
      raw: true,
    });
  }

  const displayName = getDisplayName(themeSlug);

  // Check if theme requires partner logo upload (Cat 4: partnership, exchange_listing)
  const { getThemeInfo } = require('../lib/art-engine/theme-loader');
  const themeInfo = await getThemeInfo(themeSlug);
  if (themeInfo?.requiresDualImage && themeInfo?.dualImageType === 'partner') {
    await getAdapter().dismissInteraction(asInteraction(query));
    // Store pending upload state
    pendingPartnerUploads.set(`${query.message.chat.id}_${query.from.id}`, {
      ticker, themeSlug, displayName, chatId: query.message.chat.id,
      expiresAt: Date.now() + 5 * 60 * 1000,
    });
    await getAdapter().editMessage(chan(query.message.chat.id), String(query.message.message_id), {
      text: `🎨 *${displayName}* — $${ticker}\n\n` +
      `🤝 This theme needs a partner/exchange logo.\n\n` +
      `📤 *Send the logo as a photo* in this chat now.\n` +
      `_(PNG or JPG, square recommended)_`,
      raw: true,
      actions: compatActionsFromInlineKeyboard([
        [{ text: '⬅️ Back to Categories', callback_data: `artmenu_${ticker}` }],
      ]),
    });
    return;
  }

  // Show text toggle before generating
  await getAdapter().dismissInteraction(asInteraction(query));
  await getAdapter().editMessage(chan(query.message.chat.id), String(query.message.message_id), {
    text: `🎨 *${displayName}* — $${ticker}\n\n📝 Include text in the art?`,
    raw: true,
    actions: compatActionsFromInlineKeyboard([
      [
        { text: '✅ Yes, add text', callback_data: `arttext:${ticker}:${themeSlug}:yes` },
        { text: '❌ No text', callback_data: `arttext:${ticker}:${themeSlug}:no` },
      ],
    ]),
  });
}

// ============================================
// TEXT TOGGLE → GENERATE ART
// ============================================

async function handleArtTextCallback(bot, query, ticker, themeSlug, textChoice, partnerCacheId) {
  const displayName = getDisplayName(themeSlug);
  const { getRandomText: getThemeText } = require('../lib/art-engine/theme-loader');
  const textEnabled = textChoice === 'yes';
  const textContent = textEnabled ? getThemeText(themeSlug) : null;

  // Fetch holder count for holder_milestone theme
  let holderCount = null;
  if (themeSlug === 'holder_milestone') {
    try {
      const listing = await getListingByTicker(ticker);
      if (listing) {
        const { data: health } = await supabase
          .from('token_health')
          .select('holder_count')
          .eq('listing_id', listing.id)
          .single();
        holderCount = health?.holder_count || null;
      }
    } catch (e) { console.warn('[ART] holder count fetch failed:', e.message); }
  }

  // Fetch partner logo if cacheId provided (Cat 4 themes)
  let partnerImage = null;
  if (partnerCacheId) {
    try {
      const { getPartnerLogo } = require('../lib/art-engine/partner-cache');
      partnerImage = await getPartnerLogo(partnerCacheId);
      console.log(`[ART] Partner logo loaded from cache: ${partnerCacheId}, size: ${partnerImage?.length}`);
    } catch (e) {
      console.warn(`[ART] Partner logo fetch failed: ${e.message}`);
    }
  }

  // Build template-like object for the pipeline
  const fakeTemplate = {
    key: themeSlug,
    name: displayName,
    scenePool: themeSlug,
    textDefault: textEnabled ? 'on' : 'off',
    textContent: textContent || '',
    referenceType: 'standard',
    _ticker: ticker,
    _holderCount: holderCount,
    _partnerImage: partnerImage,
    _partnerCacheId: partnerCacheId,
    ai: { prompt: '', qaEnabled: false },
    dataMap: { title: displayName },
    theme: { bg: '#0a0a1a', accent: '#00d4ff', accentAlt: '#b388ff', text: '#ffffff' },
  };

  return handleArtCallback(bot, query, ticker, themeSlug, fakeTemplate);
}

// ============================================
// HANDLE RANDOM — PICK RANDOM TEMPLATE & GENERATE
// ============================================

async function handleArtRandomCallback(bot, query, ticker) {
  const listing = await getListingByTicker(ticker);
  if (!listing) {
    return getAdapter().replyEphemeral(asInteraction(query), { text: 'Token not found', raw: true });
  }

  // Try DB themes first (respect tier — free users only get Cat 1)
  try {
    const tier = await getUserTier(query.from.id);
    const tierRank = { free: 0, standard: 1, premium: 2 };
    const userRank = tierRank[tier] || 0;
    const cats = await getCategories();
    const availableCats = cats.filter(c => tierRank[c.gate] <= userRank && c.themeCount > 0);

    if (availableCats.length > 0) {
      const cat = availableCats[Math.floor(Math.random() * availableCats.length)];
      const themes = await getThemesForCategory(cat.category);
      // Filter to only themes the user can access
      const accessibleThemes = themes.filter(t => canUseTheme(tier, t.slug));
      if (accessibleThemes.length > 0) {
        const theme = accessibleThemes[Math.floor(Math.random() * accessibleThemes.length)];
        return handleDbThemeCallback(bot, query, ticker, theme.slug);
      }
    }
  } catch (e) {
    console.warn('[ART] Random DB pick failed, falling back to legacy:', e.message);
  }

  // Legacy fallback
  const RANDOM_CATEGORIES = ['core', 'hype', 'trust', 'community', 'vibes'];
  const cat = RANDOM_CATEGORIES[Math.floor(Math.random() * RANDOM_CATEGORIES.length)];
  const templates = getTemplatesByCategory(cat);
  const template = templates[Math.floor(Math.random() * templates.length)];
  await handleArtCallback(bot, query, ticker, template.key);
}

// ============================================
// HANDLE TEMPLATE SELECTION → GENERATE ART
// ============================================

async function handleArtCallback(bot, query, ticker, templateKey, templateOverride = null) {
  const user = await getOrCreateUser(query.from);
  if (!user) {
    return getAdapter().replyEphemeral(asInteraction(query), { text: 'Please /start first', raw: true });
  }

  const listing = await getListingByTicker(ticker);
  if (!listing) {
    return getAdapter().replyEphemeral(asInteraction(query), { text: 'Token not found', raw: true });
  }

  const template = templateOverride || getTemplate(templateKey);
  if (!template) {
    return getAdapter().replyEphemeral(asInteraction(query), { text: 'Template not found', raw: true });
  }

  // Check limits again (in case they spammed buttons)
  const genGroupTier = query.message.chat.id < 0 ? await getGroupTier(query.message.chat.id) : 'free';
  const genUserTier = await getUserTier(query.from.id);
  const genTierRank = { free: 0, standard: 1, premium: 2 };
  const genEffectiveTier = (genTierRank[genUserTier] || 0) >= (genTierRank[genGroupTier] || 0) ? genUserTier : genGroupTier;

  if (genEffectiveTier === 'free' && !isWhitelisted(query.from.id)) {
    const totalLimit = await getCombinedArtLimit(query.message.chat.id, query.from.id);
    const usage = await getDailyUsage('user', query.from.id);
    if (usage.artGens >= totalLimit) {
      return getAdapter().replyEphemeral(asInteraction(query), { text: `Daily limit reached (${usage.artGens}/${totalLimit}). /upgrade for more!`, raw: true });
    }
  }

  const capOk = await checkDailyCap();
  if (!capOk) {
    return getAdapter().replyEphemeral(asInteraction(query), { text: 'Art engine is recharging. Try again tomorrow!', raw: true });
  }

  await getAdapter().replyEphemeral(asInteraction(query), { text: '🎨 Generating your hype card...', raw: true });

  // Update message to show loading
  await getAdapter().editMessage(chan(query.message.chat.id), String(query.message.message_id), {
    text: `🎨 *Generating ${template.name} card for $${listing.token_ticker}...*`,
    raw: true,
  });
  const artProgress = startProgressBar(bot, { chatId: query.message.chat.id, messageId: query.message.message_id }, {
    title: `🎨 Generating ${template.name} card for $${listing.token_ticker}`,
    expectedSeconds: 35,
    stages: pickImageStages(),
  });

  try {
    const limit = checkOperationLimit(query.from.id, 'art_generate');
    if (!limit.allowed) {
      return getAdapter().editMessage(chan(query.message.chat.id), String(query.message.message_id), {
        text: `⚠️ Daily art generation limit reached. Try again in ${limit.retryAfterMinutes} minutes.`,
      });
    }

    // Ensure logo is cached BEFORE generation (needed for multimodal prompt)
    let logoBase64 = listing.logo_cached_base64;
    if (!logoBase64 && listing.logo_url) {
      logoBase64 = await cacheTokenLogo(listing.id, listing.logo_url);
    }

    // Generate AI art for the art window (sends logo to Gemini for strict mode)
        const variation = buildVariation();
    template.logoType = listing.logo_type || 'auto';
    const genResult = await generateWithQA(template, variation, logoBase64, 1, listing.id);


    if (!genResult || !genResult.imageBase64) {
      throw new Error('Generation failed');
    }

    const artBuffer = Buffer.from(genResult.imageBase64, 'base64');

    // Fetch ALL health data in one query
    let score = null;
    let badge = null;
    let holders = null;
    let liquidity = null;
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
        if (score >= 80) badge = 'gold';
        else if (score >= 60) badge = 'verified';
      }
    } catch (e) {
      console.warn('[ART] No health data for', listing.token_ticker);
    }

    // Fetch rank from leaderboard (by votes_today descending)
    let rank = null;
    try {
      const { data: rankings } = await supabase
        .from('token_listings')
        .select('id, votes_today')
        .eq('status', 'active')
        .order('votes_today', { ascending: false });
      if (rankings) {
        const idx = rankings.findIndex(r => r.id === listing.id);
        if (idx >= 0) rank = idx + 1;
      }
    } catch (e) {
      console.warn('[ART] Rank fetch failed:', e.message);
    }

    // Fetch 24h volume from DexScreener (quick, non-blocking)
    let volume24h = null;
    try {
      const dexRes = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${listing.contract_address}`);
      if (dexRes.ok) {
        const dexJson = await dexRes.json();
        volume24h = dexJson.pairs?.[0]?.volume?.h24 || null;
      }
    } catch (e) { console.warn('[ART] DexScreener volume fetch failed:', e.message); }

    // Build data for composite
    // Get user tier for tier badge
    const artUserTier = await getUserTier(query.from.id);

    const cardData = {
      ticker: listing.token_ticker,
      tokenName: listing.token_name,
      votes: listing.votes_today || 0,
      rank,
      score,
      badge,
      holders,
      liquidity,
      volume24h,
      logoBase64: logoBase64 || null,
      tierBadge: artUserTier,
      featured: isFeaturedTheme(template.scenePool || template.key || templateKey),
    };

    // Get active ad
    const ad = await getActiveAd('card_sponsor');

    // Composite the full card (premium tier = no ads)
    const imageBuffer = await compositeCard(template, cardData, artBuffer, genEffectiveTier === 'premium' ? null : ad);

    // Log usage
    await supabase.from('art_usage').insert({
      telegram_user_id: query.from.id,
      command: 'art',
      template_key: templateKey,
      listing_id: listing.id,
    });

    await logGeneration({
      type: 'art_command',
      templateKey,
      listingId: listing.id,
      telegramUserId: query.from.id,
      success: true,
      qaPassed: genResult.qaPassed,
    });

    // Track subscription usage — always increment user, also group if in group
    await incrementUsage('user', query.from.id, 'art_gens');
    if (query.message.chat.id < 0) {
      await incrementUsage('group', query.message.chat.id, 'art_gens');
    }

    // Save to promo_cards for heart system — enforce pool size limit
    const creatorUsername = query.from.username || query.from.first_name || null;
    let promoCardId = null;
    try {
      // Check pool size limit before inserting
      const artChatId = query.message.chat.id;
      const { getGroupTier: getGT, getArtPoolLimit: getArtPool, canUseFeature: canUseF } = require('../lib/subscription');
      const poolTier = artChatId < 0 ? await getGT(artChatId) : 'free';
      const maxPool = getArtPool(poolTier);

      if (maxPool > 0) {
        // Only count cards IN the vote pool against pool limit
        const { count: poolCount } = await supabase
          .from('promo_cards')
          .select('*', { count: 'exact', head: true })
          .eq('listing_id', listing.id)
          .eq('card_type', 'art_command')
          .eq('in_vote_pool', true);

        if ((poolCount || 0) >= maxPool) {
          if (canUseF(poolTier, 'rotating_pool')) {
            // Rotating pool: remove oldest to make room
            const { data: oldest } = await supabase
              .from('promo_cards')
              .select('id')
              .eq('listing_id', listing.id)
              .order('created_at', { ascending: true })
              .limit(1)
              .single();
            if (oldest) await supabase.from('promo_cards').delete().eq('id', oldest.id);
          }
          // If no rotating pool, still allow save — just don't block art generation
        }
      }

      const { data: promoCard, error: promoError } = await supabase.from('promo_cards').insert({
        listing_id: listing.id,
        card_type: 'art_command',
        template_key: templateKey,
        image_base64: genResult.imageBase64,
        variation,
        gen_params: { scene: template.scenePool },
        approved: true,
        in_vote_pool: false,
        created_by: query.from.id,
        creator_username: creatorUsername,
        hearts: 0,
      }).select('id').single();
      if (promoError) {
        console.error('[ART] Promo card save error:', promoError.message, promoError.details, promoError.hint);
      } else {
        promoCardId = promoCard?.id;
        console.log('[ART] Promo card saved:', promoCardId);
      }
    } catch (e) {
      console.error('[ART] Promo card save exception:', e.message);
    }

    // Build keyboard with heart button
    const heartBtn = promoCardId
      ? [{ text: '🔥 0 Fire', callback_data: `heart_${promoCardId}` }]
      : [];
    const downloadBtn = promoCardId
      ? [{ text: '📥 Download', callback_data: `dl_${promoCardId}` }]
      : [];
    const keyboard = [
      [{ text: '🗳 Vote', callback_data: `vote_${listing.id}` }, ...heartBtn],
      [...downloadBtn, { text: '🎨 More Art', callback_data: `artmenu_${ticker}` }],
      [{ text: '📋 Leaderboard', callback_data: 'leaderboard_today' }],
    ];

    // Prepare the card before killing the progress bar — bar stays at 95%
    // until we're ready to fire, then vanishes right as the photo lands.
    const artDisplayName = template.name || getDisplayName(template.key || templateKey);
    const themeKey = template.scenePool || template.key || templateKey;
    const featured = isFeaturedTheme(themeKey);
    let caption = genEffectiveTier === 'premium'
      ? `🎨 *${artDisplayName}* — $${listing.token_ticker}\n💎 Premium Art`
      : `🎨 *${artDisplayName}* — $${listing.token_ticker}\nPowered by Katapult`;
    if (featured) caption += '\n⭐ Featured Theme — available free for a limited time!';

    // Watermark free-tier art (buy alerts are never watermarked — only /art)
    const { applyWatermarkIfNeeded } = require('../lib/watermark');
    const finalImage = await applyWatermarkIfNeeded(imageBuffer, query.message.chat.id, query.from.id);

    // Everything is ready — now kill bar + delete + send in quick succession
    await artProgress.stop('success');
    getAdapter().deleteMessage(chan(query.message.chat.id), String(query.message.message_id)).catch(e => console.warn('[ART] delete loading msg failed:', e.message));

    await getAdapter().sendAlertCard(chan(query.message.chat.id), {
      image: { buffer: finalImage, filename: 'card.png', mimeType: 'image/png' },
      caption,
      actions: compatActionsFromInlineKeyboard(keyboard),
    });

  } catch (e) {
    console.error('[ART] Generation failed:', e.message);
    await artProgress.stop('fail');

    await logGeneration({
      type: 'art_command',
      templateKey,
      listingId: listing.id,
      telegramUserId: query.from.id,
      success: false,
      qaPassed: false,
    });

    const failText = '⚠️ Art generation failed. Try again or pick a different style.';
    const failKb = [
      [{ text: '🔄 Try Again', callback_data: `art_${ticker}_${templateKey}` }],
      [{ text: '⬅️ Back to Categories', callback_data: `artmenu_${ticker}` }],
    ];
    // Try edit first; if the status msg is gone or we're rate-limited, fall back
    // to sending a new message so the user never sees a silent failure.
    try {
      await getAdapter().editMessage(chan(query.message.chat.id), String(query.message.message_id), {
        text: failText,
        actions: compatActionsFromInlineKeyboard(failKb),
      });
    } catch (editErr) {
      console.warn('[ART] Failure edit missed, sending new msg:', editErr.message);
      await getAdapter().sendAnnouncement(chan(query.message.chat.id), { text: failText, actions: compatActionsFromInlineKeyboard(failKb) })
        .catch(sendErr => console.error('[ART] Failure send also failed:', sendErr.message));
    }
  }
}

// ============================================
// HANDLE ARTMENU — BACK TO CATEGORY PICKER
// ============================================

async function handleArtMenuCallback(bot, query, ticker) {
  const listing = await getListingByTicker(ticker);
  if (!listing) {
    return getAdapter().replyEphemeral(asInteraction(query), { text: 'Token not found', raw: true });
  }

  await getAdapter().dismissInteraction(asInteraction(query));

  const menuGroupTier = query.message.chat.id < 0 ? await getGroupTier(query.message.chat.id) : 'free';
  const menuUserTier = await getUserTier(query.from.id);
  const menuTierRank = { free: 0, standard: 1, premium: 2 };
  const menuEffectiveTier = (menuTierRank[menuUserTier] || 0) >= (menuTierRank[menuGroupTier] || 0) ? menuUserTier : menuGroupTier;

  // Try to edit existing message, fall back to new message if it's a photo
  try {
    await sendCategoryPicker(bot, query.message.chat.id, listing, menuEffectiveTier, query.from.id, query.message.message_id);
  } catch (e) {
    await sendCategoryPicker(bot, query.message.chat.id, listing, menuEffectiveTier, query.from.id);
  }
}

// ============================================
// HELPERS
// ============================================

async function getUserUsageToday(telegramUserId) {
  const today = new Date().toISOString().split('T')[0];
  const { count, error } = await supabase
    .from('art_usage')
    .select('*', { count: 'exact', head: true })
    .eq('telegram_user_id', telegramUserId)
    .gte('created_at', `${today}T00:00:00Z`);

  if (error) return 0;
  return count || 0;
}

/**
 * Handle partner logo upload for Cat 4 themes (partnership, exchange_listing).
 * Called from the message handler in index.js when a photo is received.
 * Returns true if the message was handled (consumed), false otherwise.
 */
async function handlePartnerUpload(bot, msg) {
  if (!msg.photo && !msg.document) return false;

  const key = `${msg.chat.id}_${msg.from.id}`;
  const pending = pendingPartnerUploads.get(key);
  if (!pending || Date.now() > pending.expiresAt) {
    pendingPartnerUploads.delete(key);
    return false;
  }

  pendingPartnerUploads.delete(key);

  try {
    // Get the largest photo size
    const fileId = msg.photo
      ? msg.photo[msg.photo.length - 1].file_id
      : msg.document?.file_id;

    if (!fileId) {
      await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: '⚠️ Could not read the image. Try sending as a photo (not file).' });
      return true;
    }

    // TODO Phase 2: adapter.downloadAttachment() needed
    const file = await getAdapter()._bot.getFile(fileId);
    const fileUrl = `https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`;
    const res = await fetch(fileUrl);
    if (!res.ok) throw new Error('Failed to download photo from Telegram');
    const partnerBuffer = Buffer.from(await res.arrayBuffer());

    // Cache it
    const { cachePartnerLogo } = require('../lib/art-engine/partner-cache');
    const listing = await getListingByTicker(pending.ticker);
    const cacheId = await cachePartnerLogo(
      String(msg.chat.id), listing?.id || 'unknown',
      msg.from.id, partnerBuffer, 'partner.png'
    );

    console.log(`[ART] Partner logo cached: ${cacheId} for ${pending.themeSlug}`);

    // Now show text toggle. The partner cacheId is a full UUID (36 chars),
    // which combined with ticker + slug + choice would blow past Telegram's
    // 64-byte callback_data limit and get silently truncated. Mint a short
    // 8-char token instead and resolve it at click time.
    const { mintToken } = require('../lib/short-token');
    const shortCacheToken = mintToken(cacheId);
    const kb = [
      [
        { text: '✅ Yes, add text', callback_data: `arttext:${pending.ticker}:${pending.themeSlug}:yes:${shortCacheToken}` },
        { text: '❌ No text', callback_data: `arttext:${pending.ticker}:${pending.themeSlug}:no:${shortCacheToken}` },
      ],
    ];
    await getAdapter().sendAnnouncement(chan(msg.chat.id), {
      text: `✅ Partner logo received!\n\n🎨 *${pending.displayName}* — $${pending.ticker}\n\n📝 Include text in the art?`,
      raw: true,
      actions: compatActionsFromInlineKeyboard(kb),
    });
    return true;
  } catch (e) {
    console.error('[ART] Partner upload failed:', e.message);
    await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: `⚠️ Failed to process logo: ${e.message}\n\nTry again or pick a different theme.` });
    return true;
  }
}

module.exports = {
  handleArt,
  handleArtCallback,
  handleArtCategoryCallback,
  handleArtRandomCallback,
  handleArtMenuCallback,
  handleDbCategoryCallback,
  handleDbThemeCallback,
  handleArtTextCallback,
  handlePartnerUpload,
};
