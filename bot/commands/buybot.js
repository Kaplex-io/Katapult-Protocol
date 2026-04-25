// bot/commands/buybot.js
// /buybot on|off|status|threshold|wizard — group admin buy alert configuration
// S89: Full wizard redesign — onboarding flow with per-tier art previews

const { sanitizeThreshold } = require('../lib/sanitize');
const { supabase } = require('../lib/supabase');
const { getAdapter: getChainAdapter, isSupported: isChainSupported, chainDisplayName } = require('../lib/chains');
const { buildArtPrompt, buildVideoStillPrompt, generateArt, TIERS } = require('./buybot-art');
const { renderPreviewCard } = require('../services/buy-card');
const { buildVideoPrompt, scanImageIntelligent, getSceneButtons, getCameraButtons, getDefaultCamera } = require('../services/video-engine-v2');
const { generateVideo, storeVideo, setCooldown, VIDEO_CONFIG } = require('../services/video-generator');
const { renderBuyCardOverlay, compositeVideoOverlay } = require('../services/video-overlay');
const { isWhitelisted } = require('../lib/whitelist');
const { startProgressBar, pickImageStages, pickVideoStages } = require('../lib/progress-bar');
const { getGroupTier, checkLimit, incrementUsage, canUseScene, getPoolLimit } = require('../lib/subscription');
const { verifySolanaTransaction } = require('../services/boosts');

// ── Adapter bridge (Phase 1) ────────────────────────────────────
const { getAdapter } = require('../adapters/telegram/singleton');
const { chan, asInteraction, compatActionsFromInlineKeyboard, guildFromChat, userFromId } = require('../adapters/telegram/compat');

// Pending tx hash input: Map<chatId_userId, { wizKey, returnStep, returnData }>
const pendingTxVerify = new Map();

// Chain-aware webhook creation — routes to the correct adapter
const WEBHOOK_BASE_URL = process.env.WEBHOOK_BASE_URL || (() => {
  console.warn('[BUYBOT] WEBHOOK_BASE_URL not set — falling back to https://usekaplex.com');
  return 'https://usekaplex.com';
})();

function getWebhookUrl(chain) {
  return `${WEBHOOK_BASE_URL}/api/webhooks/buy?chain=${chain}`;
}

async function createChainWebhook(listing) {
  const chain = listing.chain || 'solana';
  const webhookUrl = getWebhookUrl(chain);
  console.log('[multichain-phase1]', { op: 'buybot.createWebhook', chain, token: listing.token_ticker, address: listing.contract_address, webhookUrl });
  const adapter = getChainAdapter(chain);
  const id = await adapter.createBuyWebhook({ tokenAddress: listing.contract_address, webhookUrl });
  console.log('[multichain-phase1]', { op: 'buybot.createWebhook', chain, token: listing.token_ticker, webhookId: id, success: true });
  return id;
}

async function deleteChainWebhook(listing, webhookId) {
  const chain = listing.chain || 'solana';
  console.log('[multichain-phase1]', { op: 'buybot.deleteWebhook', chain, webhookId });
  const adapter = getChainAdapter(chain);
  await adapter.deleteBuyWebhook(webhookId);
  console.log('[multichain-phase1]', { op: 'buybot.deleteWebhook', chain, webhookId, success: true });
}

// ================================================================
// STATE MAPS
// ================================================================

const pendingCustomThresholds = new Map();
const pendingUploads = new Map();
const wizardSessions = new Map();

const WIZARD_SESSION_TIMEOUT_MS = 30 * 60 * 1000; // 30 min

// Auto-cleanup stale sessions every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [key, session] of wizardSessions.entries()) {
    const lastActive = session._lastActivity || session._createdAt;
    if (lastActive && now - lastActive > WIZARD_SESSION_TIMEOUT_MS) {
      clearTimeout(session.videoTimeout);
      wizardSessions.delete(key);
      console.log(`[CLEANUP] Expired wizard session ${key}`);
    }
  }
  for (const [key, item] of pendingCustomThresholds.entries()) {
    if (item.expiresAt && now > item.expiresAt) {
      pendingCustomThresholds.delete(key);
    }
  }
  for (const [key, item] of pendingUploads.entries()) {
    if (item.expiresAt && now > item.expiresAt) {
      pendingUploads.delete(key);
    }
  }
  for (const [key, item] of pendingTxVerify.entries()) {
    if (item.expiresAt && now > item.expiresAt) {
      pendingTxVerify.delete(key);
    }
  }
}, 5 * 60 * 1000);

// Regen limits — pulls from central subscription module
const { getDailyLimits } = require('../lib/subscription');

// Still regen cooldown — prevents rapid-fire spam (per group)
const STILL_COOLDOWN_MS = 5_000; // 5 seconds between still gens
const stillCooldowns = new Map(); // groupId → timestamp

function isStillOnCooldown(groupId) {
  const last = stillCooldowns.get(String(groupId));
  if (!last) return false;
  return (Date.now() - last) < STILL_COOLDOWN_MS;
}

function getStillCooldownRemaining(groupId) {
  const last = stillCooldowns.get(String(groupId));
  if (!last) return 0;
  return Math.max(0, Math.ceil((STILL_COOLDOWN_MS - (Date.now() - last)) / 1000));
}

function setStillCooldown(groupId) {
  stillCooldowns.set(String(groupId), Date.now());
}

function getRegenLimits(subscriptionTier, userId) {
  if (userId && isWhitelisted(userId)) return { artPerTier: 999, videoStills: 999, videoRegens: 999 };
  const limits = getDailyLimits(subscriptionTier || 'free', 'group');
  return {
    artPerTier: limits.artGens,
    videoStills: limits.videoStillRegens,
    videoRegens: limits.videoRegens,
  };
}
// Still frame regens (per tier, Gemini — cheap)
const REGEN_LIMIT_FREE = 5;
const REGEN_LIMIT_STANDARD = 10;
const REGEN_LIMIT_PREMIUM = 20;

// Video regens (per tier, Grok — $0.30/clip)
const VIDEO_REGEN_LIMIT_FREE = 1;
const VIDEO_REGEN_LIMIT_STANDARD = 5;
const VIDEO_REGEN_LIMIT_PREMIUM = 10;

// Regen packs (future, define constants now)
const VIDEO_REGEN_PACK_PRICE_SOL = 0.10;
const VIDEO_REGEN_PACK_SIZE = 5;

const RECEIVING_WALLET = process.env.RECEIVING_WALLET;

function formatMC(n) {
  if (!n) return '0';
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return Math.round(n).toString();
}

async function getListingMcap(listingId) {
  if (!listingId) return 0;
  try {
    const { data: listing } = await supabase.from('token_listings').select('contract_address').eq('id', listingId).single();
    if (!listing?.contract_address) return 0;
    const { data: dex } = await supabase.from('dex_cache').select('response_data').eq('contract_address', listing.contract_address).single();
    return dex?.response_data?.market_cap || dex?.response_data?.fdv || 0;
  } catch (_) { return 0; }
}

// ================================================================
// SMART THRESHOLD PRESETS — scale with market cap to prevent spam
// ================================================================

async function getSmartPresets(listingId) {
  let mcap = 0;
  try {
    // Get contract address from listing, then check dex_cache for market cap
    const { data: listing } = await supabase
      .from('token_listings')
      .select('contract_address')
      .eq('id', listingId)
      .single();
    if (listing?.contract_address) {
      const { data: dex } = await supabase
        .from('dex_cache')
        .select('response_data')
        .eq('contract_address', listing.contract_address)
        .single();
      mcap = dex?.response_data?.market_cap || dex?.response_data?.fdv || 0;
    }
  } catch (_) {}

  // Scale thresholds based on market cap
  // Tiny (<$1M): micro buys matter
  // Small ($1M-$10M): normal presets
  // Mid ($10M-$100M): raise minimums
  // Large ($100M+): significant minimums
  // Mega ($1B+): whale-only tiers
  if (mcap >= 1_000_000_000) {
    return {
      '10':      [200, 2000, 10000, 50000],
      '25':      [500, 5000, 25000, 100000],
      '50':      [1000, 10000, 50000, 250000],
      'default': [200, 2000, 25000, 100000],
      minThreshold: 200,
    };
  }
  if (mcap >= 500_000_000) {
    return {
      '10':      [150, 1500, 7500, 25000],
      '25':      [250, 2500, 10000, 50000],
      '50':      [500, 5000, 25000, 100000],
      'default': [150, 1500, 10000, 50000],
      minThreshold: 150,
    };
  }
  if (mcap >= 100_000_000) {
    return {
      '10':      [100, 1000, 5000, 25000],
      '25':      [250, 2500, 10000, 50000],
      '50':      [500, 5000, 25000, 100000],
      'default': [100, 1000, 10000, 50000],
      minThreshold: 100,
    };
  }
  if (mcap >= 10_000_000) {
    return {
      '10':      [25, 250, 1000, 5000],
      '25':      [50, 500, 2000, 10000],
      '50':      [100, 1000, 5000, 25000],
      'default': [25, 250, 2000, 10000],
      minThreshold: 10,
    };
  }
  // Small/micro cap — original presets
  return {
    '10':      [10, 100, 500, 1000],
    '25':      [25, 250, 1000, 5000],
    '50':      [50, 500, 2000, 10000],
    'default': [5, 100, 1000, 5000],
    minThreshold: 1,
  };
}

// Universal buybot_config fetcher — handles multiple rows safely
async function getBuybotConfig(groupId, tokenAddress, selectFields = '*') {
  // Try with token_address first (most specific)
  if (tokenAddress) {
    try {
      const { data } = await supabase
        .from('buybot_config')
        .select(selectFields)
        .eq('group_id', String(groupId))
        .eq('token_address', tokenAddress)
        .limit(1);
      if (data?.[0]) return data[0];
    } catch (_) {}
  }
  // Fallback: group_id only
  try {
    const { data } = await supabase
      .from('buybot_config')
      .select(selectFields)
      .eq('group_id', String(groupId))
      .limit(1);
    return data?.[0] || null;
  } catch (_) { return null; }
}

function getTierBadge(subTier) {
  if (subTier === 'premium') return '👑 Premium';
  if (subTier === 'standard') return '⭐ Standard';
  return '🆓 Free';
}

async function getCurrentTier(groupId) {
  const config = await getBuybotConfig(groupId, null, 'subscription_tier');
  return config?.subscription_tier || 'free';
}

async function refreshSessionTier(session, userId) {
  if (userId && isWhitelisted(userId)) {
    session.subscriptionTier = 'premium';
    session._lastTierCheck = Date.now();
    return;
  }
  const now = Date.now();
  if (session._lastTierCheck && now - session._lastTierCheck < 30000) return;
  const tier = await getCurrentTier(session.groupChatId);
  session.subscriptionTier = tier;
  session._lastTierCheck = now;
}

function getStillRegenLimit(groupTier) {
  if (groupTier === 'premium') return REGEN_LIMIT_PREMIUM;
  if (groupTier === 'standard') return REGEN_LIMIT_STANDARD;
  return REGEN_LIMIT_FREE;
}

function getVideoRegenLimit(groupTier) {
  if (groupTier === 'premium') return VIDEO_REGEN_LIMIT_PREMIUM;
  if (groupTier === 'standard') return VIDEO_REGEN_LIMIT_STANDARD;
  return VIDEO_REGEN_LIMIT_FREE;
}

async function sendPaymentInstructions(bot, chatId, { productName, amount, description, wizKey, returnStep, returnData }) {
  if (!RECEIVING_WALLET) {
    await getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ Payment not configured. Contact admin.' });
    return;
  }

  const userId = returnData?.userId;
  if (userId) {
    pendingTxVerify.set(`${chatId}_${userId}`, { wizKey, returnStep, returnData, amount, productName, expiresAt: Date.now() + 5 * 60 * 1000 });
  }

  await getAdapter().sendAnnouncement(chan(chatId), {
    text: `💎 <b>${productName}</b>\n\n` +
      `${description}\n\n` +
      `<b>To activate:</b>\n` +
      `1️⃣ Send <b>${amount} SOL</b> or more to:\n` +
      `<code>${RECEIVING_WALLET}</code>\n\n` +
      `2️⃣ Copy the transaction signature\n\n` +
      `3️⃣ Paste it here and I'll verify instantly`,
    raw: true,
    actions: compatActionsFromInlineKeyboard([
      [{ text: '❌ Cancel — stay on current plan', callback_data: 'bbwiz_cancel_payment' }],
    ]),
  });
}

// ================================================================
// HELPERS
// ================================================================

async function isGroupAdmin(bot, chatId, userId) {
  try {
    const isAdm = await getAdapter().isAdmin({ platform: 'telegram', id: String(chatId) }, { platform: 'telegram', id: String(userId) });
    return isAdm;
  } catch (e) {
    return false;
  }
}

function getWizardKey(chatId, userId) {
  return `${chatId}_${userId}`;
}

function getTierEmoji(tier) {
  const map = { 1: '🟢', 2: '💰', 3: '🐋', 4: '🔥' };
  return map[tier] || '🟢';
}

function getTierLabel(tier) {
  const map = { 1: 'Nibble', 2: 'Bag', 3: 'Whale', 4: 'Mega Whale' };
  return map[tier] || 'Nibble';
}

// Tier mapping for 2/3/4 tier configurations
// 4 tiers → [1, 2, 3, 4], 3 tiers → [2, 3, 4], 2 tiers → [2, 3]
// Sequential tier mapping: Free=2 tiers [1,2], Standard=3 [1,2,3], Premium=4 [1,2,3,4]
function getActiveTierList(tiersActive) {
  return Array.from({ length: tiersActive }, (_, i) => i + 1);
}

function getNextTier(currentTier, tiersActive) {
  return currentTier < tiersActive ? currentTier + 1 : null;
}

function getFirstTier(tiersActive) {
  return 1;
}

function getLastTier(tiersActive) {
  return tiersActive;
}

/**
 * Composite buy card HUD overlay onto a video buffer.
 * Falls back to raw video if ffmpeg fails.
 */
async function applyVideoHud(videoBuffer, session, tier) {
  try {
    const solAmount = tier === 4 ? 35 : tier === 3 ? 12 : tier === 2 ? 5 : 2;
    const overlayPng = await renderBuyCardOverlay({
      ticker: session.ticker,
      solAmount,
      usdAmount: Math.round(solAmount * 150),
      buyerWallet: 'Demo...Wallet',
      tier,
      logoBuffer: session.logoBase64 ? Buffer.from(session.logoBase64, 'base64') : null,
      velocityLabel: tier >= 3 ? 'BUYING SPREE' : null,
      holderCount: 250,
    });
    return await compositeVideoOverlay(videoBuffer, overlayPng);
  } catch (e) {
    console.warn('[WIZARD-VIDEO] HUD overlay failed, using raw video:', e.message);
    return videoBuffer;
  }
}

function buildTierCountButtons(ticker, groupTier) {
  const buttons = [{ text: '2️⃣ Two Tiers', callback_data: `bbwiz_tiers_2_${ticker}` }];
  if (groupTier === 'free') {
    buttons.push({ text: '🔒 Three ⭐', callback_data: 'bbwiz_tierlock' });
    buttons.push({ text: '🔒 Four 👑', callback_data: 'bbwiz_tierlock' });
  } else if (groupTier === 'standard') {
    buttons.push({ text: '3️⃣ Three Tiers', callback_data: `bbwiz_tiers_3_${ticker}` });
    buttons.push({ text: '🔒 Four 👑', callback_data: 'bbwiz_tierlock' });
  } else {
    buttons.push({ text: '3️⃣ Three Tiers', callback_data: `bbwiz_tiers_3_${ticker}` });
    buttons.push({ text: '4️⃣ Four Tiers', callback_data: `bbwiz_tiers_4_${ticker}` });
  }
  return [buttons];
}

function formatThresholds(t) {
  const lines = [`🟢 Tier 1: $${t.min_alert_usd}+`];
  if (t.tier2_threshold) lines.push(`💰 Tier 2: $${t.tier2_threshold}+`);
  if (t.tier3_threshold) lines.push(`🐋 Tier 3: $${t.tier3_threshold}+`);
  if (t.tier4_threshold) lines.push(`🔥 Tier 4: $${t.tier4_threshold}+`);
  return lines.join('\n');
}

// ================================================================
// MAIN COMMAND HANDLER — /buybot <subcommand>
// ================================================================

async function handleBuybot(bot, msg, args) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const isGroup = msg.chat.type === 'group' || msg.chat.type === 'supergroup';

  if (!isGroup) {
    return getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ /buybot only works in group chats.' });
  }

  const subcommand = (args[0] || '').toLowerCase();

  if (!subcommand || subcommand === 'help') {
    return getAdapter().sendAnnouncement(chan(chatId), { text: '📡 *Buybot Commands*\n\n' +
        '*Setup:*\n' +
        '`/buybot on` — Enable buy alerts + setup wizard\n' +
        '`/buybot off` — Disable buy alerts\n' +
        '`/buybot wizard` — Re-run setup wizard\n' +
        '`/buybot status` — Show current config\n' +
        '`/buybot threshold <tier> <amount>` — Set tier threshold\n' +
        '`/buybot reset` — Reset to defaults (clears art)\n' +
        '`/buybot video` — Add video alert to a tier\n' +
        '`/buybot upgrade [TX_HASH]` — Upgrade to Standard/Premium\n\n' +
        '*Art:*\n' +
        '`/buybot art` — AI art wizard\n' +
        '`/buybot pool` — Manage art pool\n' +
        '`/buybot upload [tier]` — Upload custom art\n' +
        '`/buybot artevent [min]` — Community art event\n\n' +
        '_Admin only_', raw: true }) // TODO: verify Markdown→HTML rendering;
  }

  // All mutating subcommands require admin
  if (['on', 'off', 'threshold', 'wizard', 'reset', 'video', 'upgrade'].includes(subcommand)) {
    const admin = await isGroupAdmin(bot, chatId, userId);
    if (!admin) {
      return getAdapter().sendAnnouncement(chan(chatId), { text: '⛔ Only group admins can configure the buybot.' });
    }
  }

  // ── /buybot on ───────────────────────────────────────────────
  if (subcommand === 'on') {
    console.log('[BUYBOT-DEBUG] chatId:', chatId, 'type:', typeof chatId, 'stringified:', String(chatId));
    const { data: listing } = await supabase
      .from('token_listings')
      .select('id, token_name, token_ticker, contract_address, chain, mascot_description, mascot_type')
      .eq('group_chat_id', String(chatId))
      .in('status', ['active', 'low_score'])
      .single();

    if (!listing) {
      return getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ No token listed for this group.\n\nUse /submit to list your token first.', raw: true }) // TODO: verify Markdown→HTML rendering;
    }

    // Guard: community-only chains don't have buybot support yet
    if (!isChainSupported(listing.chain)) {
      const name = chainDisplayName(listing.chain) || listing.chain;
      return getAdapter().sendAnnouncement(chan(chatId), {
        text: `⏳ Buy alerts for ${name} are coming soon.\n\nVoting, art, and raids work right now — buybot support is on the roadmap.`,
        raw: true,
      });
    }

    const existing = await getBuybotConfig(chatId, listing.contract_address, 'id, enabled, webhook_id, wizard_completed');
    console.log(`[BUYBOT] /buybot on — existing config: ${existing ? `id=${existing.id}, enabled=${existing.enabled}, webhook=${existing.webhook_id || 'null'}` : 'none'}`);

    // If already enabled but webhook is missing, try to create it
    if (existing?.enabled && !existing.webhook_id) {
      try {
        const webhookId = await createChainWebhook(listing);
        await supabase.from('buybot_config').update({ webhook_id: webhookId }).eq('id', existing.id);
        console.log(`[BUYBOT] Fixed missing webhook for ${listing.token_ticker}: ${webhookId}`);
        return getAdapter().sendAnnouncement(chan(chatId), { text: `✅ Buy alerts active for *$${listing.token_ticker}*! Webhook reconnected.`, raw: true }) // TODO: verify Markdown→HTML rendering;
      } catch (e) {
        console.error(`[BUYBOT] Webhook fix failed for ${listing.token_ticker}:`, e.message);
        return getAdapter().sendAnnouncement(chan(chatId), { text: `⚠️ Buy alerts are configured but the webhook failed to connect.\n\nError: ${e.message}\n\nTry again in a few minutes.`, raw: true }) // TODO: verify Markdown→HTML rendering;
      }
    }

    if (existing?.enabled) {
      return getAdapter().sendAnnouncement(chan(chatId), { text: `✅ Buy alerts already active for *$${listing.token_ticker}*!\n\nRun /buybot wizard to customize.`, raw: true }) // TODO: verify Markdown→HTML rendering;
    }

    await getAdapter().sendAnnouncement(chan(chatId), { text: `⏳ Enabling buy alerts for *$${listing.token_ticker}*...`, raw: true }) // TODO: verify Markdown→HTML rendering;

    let webhookId = null;
    let webhookFailed = false;

    // Reuse existing webhook if we still have the ID
    if (existing?.webhook_id) {
      webhookId = existing.webhook_id;
      console.log(`[BUYBOT] Reusing existing webhook ${webhookId} for ${listing.token_ticker}`);
    } else {
      // Clean up any stale webhooks for this token before creating a new one
      const { data: staleConfigs } = await supabase
        .from('buybot_config')
        .select('id, webhook_id')
        .eq('token_address', listing.contract_address)
        .not('webhook_id', 'is', null);

      for (const stale of (staleConfigs || [])) {
        try {
          await deleteChainWebhook(listing, stale.webhook_id);
          console.log(`[BUYBOT] Cleaned up stale webhook ${stale.webhook_id}`);
        } catch (e) {
          console.warn(`[BUYBOT] Stale webhook cleanup failed ${stale.webhook_id}:`, e.message);
        }
        await supabase.from('buybot_config').update({ webhook_id: null }).eq('id', stale.id);
      }

      try {
        webhookId = await createChainWebhook(listing);
        console.log(`[BUYBOT] Created new webhook ${webhookId} for ${listing.token_ticker} (${listing.chain || 'solana'})`);
      } catch (e) {
        console.error(`[BUYBOT] Webhook creation failed for ${listing.token_ticker}:`, e.message);
        webhookFailed = true;
      }
    }

    // Always save config — even if webhook failed, so wizard can proceed
    try {
      // Enrichment data for Ghost Operations alerts
      const enrichment = {
        added_by_username: msg.from.username || null,
        added_by_user_id: msg.from.id,
        group_name: msg.chat.title || null,
        token_name: listing.token_name || null,
        token_ticker: listing.token_ticker || null,
      };

      if (existing) {
        // Don't reset wizard_completed if already configured — preserve existing setup
        const updates = { enabled: true, webhook_id: webhookId, updated_at: new Date().toISOString(), ...enrichment };
        if (!existing.wizard_completed) updates.wizard_completed = false;
        await supabase
          .from('buybot_config')
          .update(updates)
          .eq('id', existing.id);
      } else {
        await supabase.from('buybot_config').insert({
          group_id: String(chatId),
          token_address: listing.contract_address,
          enabled: true,
          wizard_completed: false,
          webhook_id: webhookId,
          ...enrichment,
        });
      }

      const webhookNote = webhookFailed
        ? `\n\n⚠️ Webhook registration failed — we'll retry automatically. Art setup can proceed now.`
        : `\n\n🔍 Webhook active — tracking all on-chain buys`;

      // Ask where to set up
      return getAdapter().sendAnnouncement(chan(chatId), { text: `✅ <b>Buy alerts registered for $${listing.token_ticker}!</b>${webhookNote}\n\n` +
          `⚠️ Alerts won't fire until you complete the art setup wizard.\n\n` +
          `Where would you like to set up your buy bot art?`, raw: true, actions: compatActionsFromInlineKeyboard([
              [{ text: '🎨 Set up here', callback_data: `bbwiz_start_${listing.token_ticker}` }],
              [{ text: '💬 Set up in DM', callback_data: `bbwiz_dm:${listing.id}` }],
            ]) });
    } catch (e) {
      console.error('[BUYBOT] Enable failed:', e.message);
      return getAdapter().sendAnnouncement(chan(chatId), { text: '❌ Failed to enable buy alerts. Please try again.' }).catch(err => console.error('[TG-SEND]', err.message));
    }
  }

  // ── /buybot wizard ───────────────────────────────────────────
  if (subcommand === 'wizard') {
    const { data: listing } = await supabase
      .from('token_listings')
      .select('id, token_name, token_ticker, contract_address, mascot_description, mascot_type')
      .eq('group_chat_id', String(chatId))
      .in('status', ['active', 'low_score'])
      .single();

    if (!listing) {
      return getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ No token listed for this group.\nUse /submit first.', raw: true }) // TODO: verify Markdown→HTML rendering;
    }

    const { data: config } = await supabase
      .from('buybot_config')
      .select('id, enabled')
      .eq('group_id', String(chatId))
      .eq('token_address', listing.contract_address)
      .single();

    if (!config?.enabled) {
      return getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ Buy alerts not active. Run `/buybot on` first.', raw: true }) // TODO: verify Markdown→HTML rendering;
    }

    // Don't reset wizard_completed here — only reset on explicit "Start Fresh"
    // This preserves the "already configured" detection if the admin doesn't finish

    return getAdapter().sendAnnouncement(chan(chatId), { text: `⚡ <b>Buy Card Setup Wizard</b> — $${listing.token_ticker}\n\n` +
        `Let's customize your buy alerts. You'll set thresholds and preview art for each tier.`, raw: true, actions: compatActionsFromInlineKeyboard([
            [{ text: '🎨 Set up here', callback_data: `bbwiz_start_${listing.token_ticker}` }],
            [{ text: '💬 Set up in DM', callback_data: `bbwiz_dm:${listing.id}` }],
          ]) });
  }

  // ── /buybot off ──────────────────────────────────────────────
  if (subcommand === 'off') {
    const { data: config } = await supabase
      .from('buybot_config')
      .select('id, webhook_id, token_address')
      .eq('group_id', String(chatId))
      .eq('enabled', true)
      .single();

    if (!config) {
      return getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ Buy alerts are not currently enabled for this group.' });
    }

    // Look up chain for this token so we delete the right webhook type
    let offChain = 'solana';
    if (config.token_address) {
      const { data: offListing } = await supabase.from('token_listings').select('chain').eq('contract_address', config.token_address).limit(1).single();
      offChain = offListing?.chain || 'solana';
    }

    let webhookDeleted = false;
    if (config.webhook_id) {
      try {
        const offAdapter = getChainAdapter(offChain);
        await offAdapter.deleteBuyWebhook(config.webhook_id);
        webhookDeleted = true;
        console.log(`[BUYBOT] Deleted webhook ${config.webhook_id}`);
      } catch (e) {
        console.error(`[BUYBOT] Delete webhook ${config.webhook_id} failed:`, e.message);
        // If it's a 404, the webhook is already gone — treat as success
        if (e.message.includes('404')) webhookDeleted = true;
      }
    } else {
      webhookDeleted = true; // no webhook to delete
    }

    await supabase
      .from('buybot_config')
      .update({
        enabled: false,
        webhook_id: webhookDeleted ? null : config.webhook_id,
        updated_at: new Date().toISOString(),
      })
      .eq('id', config.id);

    if (!webhookDeleted) {
      return getAdapter().sendAnnouncement(chan(chatId), { text: '🔕 Buy alerts disabled.\n\n⚠️ Warning: webhook cleanup failed. Run `/buybot off` again to retry.', raw: true }) // TODO: verify Markdown→HTML rendering;
    }

    return getAdapter().sendAnnouncement(chan(chatId), { text: '🔕 Buy alerts disabled.' });
  }

  // ── /buybot status ───────────────────────────────────────────
  if (subcommand === 'status') {
    const config = await getBuybotConfig(chatId, null, '*');

    if (!config) {
      return getAdapter().sendAnnouncement(chan(chatId), { text: '📡 Buy alerts are *not configured* for this group.\n\nRun `/buybot on` to enable.', raw: true }) // TODO: verify Markdown→HTML rendering;
    }

    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { count } = await supabase
      .from('buy_events')
      .select('*', { count: 'exact', head: true })
      .eq('token_address', config.token_address)
      .eq('group_id', String(chatId))
      .gte('created_at', since);

    const statusIcon = config.enabled ? '✅ Active' : '🔕 Disabled';
    const active = config.tiers_active || 4;
    const tierLabels = ['🟢 Nibble', '💰 Bag', '🐋 Whale', '🔥 Mega'];
    const tierVals = [config.min_alert_usd, config.tier2_threshold, config.tier3_threshold, config.tier4_threshold];
    let thresholdLines = '';
    for (let i = 0; i < active; i++) {
      thresholdLines += `${tierLabels[i]}: $${tierVals[i]}+\n`;
    }

    const videoStatus = config.video_enabled && config.video_tiers?.length > 0
      ? `\n🎬 *Video:* Tiers ${config.video_tiers.join(', ')}`
      : '';

    return getAdapter().sendAnnouncement(chan(chatId), { text: `📡 *Buybot Status*\n\n` +
        `Status: ${statusIcon}\n\n` +
        `*Thresholds (${active} tiers):*\n` +
        thresholdLines + videoStatus + '\n' +
        `*24h Alerts:* ${count || 0}\n\n` +
        `_Run /buybot wizard to customize_`, raw: true }) // TODO: verify Markdown→HTML rendering;
  }

  // ── /buybot threshold <tier> <amount> ────────────────────────
  if (subcommand === 'threshold') {
    const tierName = (args[1] || '').toLowerCase();
    const amount = parseFloat(args[2]);

    if (!tierName || isNaN(amount) || amount <= 0) {
      return getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ Usage: `/buybot threshold <tier> <amount>`\n\n' +
          'Tiers: `nibble` `bag` `whale` `mega`\n\n' +
          'Example: `/buybot threshold whale 1000`', raw: true }) // TODO: verify Markdown→HTML rendering;
    }

    const tierMap = {
      nibble: 'min_alert_usd',
      bag: 'tier2_threshold',
      whale: 'tier3_threshold',
      mega: 'tier4_threshold',
    };

    const field = tierMap[tierName];
    if (!field) {
      return getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ Unknown tier. Use: `nibble`, `bag`, `whale`, or `mega`', raw: true }) // TODO: verify Markdown→HTML rendering;
    }

    const { data: config } = await supabase
      .from('buybot_config')
      .select('id')
      .eq('group_id', String(chatId))
      .single();

    if (!config) {
      return getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ Buybot not configured. Run `/buybot on` first.', raw: true }) // TODO: verify Markdown→HTML rendering;
    }

    await supabase
      .from('buybot_config')
      .update({ [field]: amount, updated_at: new Date().toISOString() })
      .eq('id', config.id);

    const label = tierName.charAt(0).toUpperCase() + tierName.slice(1);
    return getAdapter().sendAnnouncement(chan(chatId), { text: `✅ *${label}* threshold set to *$${amount}*`, raw: true }) // TODO: verify Markdown→HTML rendering;
  }

  // ── /buybot reset ─────────────────────────────────────────────
  if (subcommand === 'reset') {
    // Debounce — prevent double-fire during deploy overlap
    const resetKey = `reset_${chatId}`;
    if (global._resetDebounce?.has(resetKey)) return;
    if (!global._resetDebounce) global._resetDebounce = new Set();
    global._resetDebounce.add(resetKey);
    setTimeout(() => global._resetDebounce?.delete(resetKey), 5000);
    const { data: listing } = await supabase
      .from('token_listings')
      .select('id, token_ticker, contract_address')
      .eq('group_chat_id', String(chatId))
      .in('status', ['active', 'low_score'])
      .single();

    if (!listing) {
      return getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ No token listed for this group.' });
    }

    const { data: config } = await supabase
      .from('buybot_config')
      .select('id')
      .eq('group_id', String(chatId))
      .eq('token_address', listing.contract_address)
      .single();

    if (!config) {
      return getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ Buybot not configured. Run `/buybot on` first.', raw: true }) // TODO: verify Markdown→HTML rendering;
    }

    return getAdapter().sendAnnouncement(chan(chatId), { text: `⚠️ <b>Reset buybot for $${listing.token_ticker}?</b>\n\n` +
        `This will:\n` +
        `• Clear all art from the buy card pool\n` +
        `• Reset thresholds to defaults ($5/$100/$1K/$5K)\n` +
        `• Keep the webhook active\n\n` +
        `Are you sure?`, raw: true, actions: compatActionsFromInlineKeyboard([
            [
              { text: '✅ Yes, reset', callback_data: `bbwiz_reset_confirm_${listing.id}` },
              { text: '❌ Cancel', callback_data: 'bbwiz_reset_cancel' },
            ],
          ]) });
  }

  // ── /buybot upgrade [TX_HASH] ─────────────────────────────────
  if (subcommand === 'upgrade') {
    const txHash = args[1]?.trim();
    const { data: listing } = await supabase
      .from('token_listings')
      .select('id, token_ticker, contract_address')
      .eq('group_chat_id', String(chatId))
      .in('status', ['active', 'low_score'])
      .single();

    if (!listing) return getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ No token listed for this group.' });

    if (!txHash) {
      // Show payment instructions
      return sendPaymentInstructions(bot, chatId, {
        productName: 'Buybot Premium Upgrade',
        amount: 1.0,
        description: '⭐ <b>Standard (1.0 SOL):</b> 4 camera directions, 3 video regens/tier, any tier\n👑 <b>Premium (2.0 SOL):</b> All 5 directions, 5 regens/tier, priority',
        wizKey: getWizardKey(chatId, userId),
        returnStep: 'video_tiers',
        returnData: { userId },
      });
    }

    // Verify the tx hash directly
    try {
      const verification = await verifySolanaTransaction(txHash);
      if (!verification?.valid) {
        return getAdapter().sendAnnouncement(chan(chatId), { text: '❌ Transaction not found or not confirmed.' });
      }
      let newTier = 'standard';
      if ((verification.amount || 0) >= 1.95) newTier = 'premium';

      await supabase.from('buybot_config')
        .update({ subscription_tier: newTier, updated_at: new Date().toISOString() })
        .eq('group_id', String(chatId));

      try {
        await supabase.from('payments').insert({
          telegram_user_id: userId, amount_sol: verification.amount, tx_hash: txHash,
          type: 'buybot_upgrade', service_type: 'buybot_upgrade', tier: newTier,
        });
      } catch (e) { console.warn('[BUYBOT] payment log failed:', e.message); }

      return getAdapter().sendAnnouncement(chan(chatId), { text: `✅ <b>${getTierBadge(newTier)} activated for $${listing.token_ticker}!</b>\n\nRun /buybot video or /buybot wizard to use premium features.`, raw: true });
    } catch (e) {
      console.error('[BBUPGRADE] Direct verify failed:', e.message);
      return getAdapter().sendAnnouncement(chan(chatId), { text: '❌ Verification failed. Please check the transaction hash and try again.' }).catch(err => console.error('[TG-SEND]', err.message));
    }
  }

  // ── /buybot video ─────────────────────────────────────────────
  if (subcommand === 'video') {
    const { data: listing } = await supabase
      .from('token_listings')
      .select('id, token_ticker, contract_address, mascot_description, mascot_type, logo_cached_base64, logo_url')
      .eq('group_chat_id', String(chatId))
      .in('status', ['active', 'low_score'])
      .single();

    if (!listing) return getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ No token listed for this group.', raw: true }) // TODO: verify Markdown→HTML rendering;

    // Ensure logo is cached for mascot appearance
    let vidLogoBase64 = listing.logo_cached_base64 || null;
    if (!vidLogoBase64 && listing.logo_url) {
      try {
        const { cacheTokenLogo } = require('../services/art-engine');
        vidLogoBase64 = await cacheTokenLogo(listing.id, listing.logo_url);
      } catch (e) {
        console.warn(`[BUYBOT] Video logo cache failed:`, e.message);
      }
    }

    const config = await getBuybotConfig(chatId, listing.contract_address, 'id, enabled, video_tiers, tiers_active');

    if (!config?.enabled) return getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ Buybot not active. Run `/buybot on` first.', raw: true }) // TODO: verify Markdown→HTML rendering;

    const subTier = await getGroupTier(chatId);
    const videoTiers = config.video_tiers || [];
    const tiersActive = config.tiers_active || 4;
    const tierButtons = [];

    if (subTier === 'free') {
      // Free: only highest active tier
      const t = getLastTier(tiersActive);
      const hasVideo = videoTiers.includes(t);
      tierButtons.push([{
        text: `${getTierEmoji(t)} ${getTierLabel(t)}${hasVideo ? ' ✅ Has Video' : ''}`,
        callback_data: `vidoffer_yes_${t}`,
      }]);
      tierButtons.push([{ text: '💎 Unlock all tiers → /upgrade', callback_data: 'sub_menu' }]);
    } else {
      // Standard/Premium: all active tiers
      for (const t of getActiveTierList(tiersActive)) {
        const hasVideo = videoTiers.includes(t);
        tierButtons.push([{
          text: `${getTierEmoji(t)} ${getTierLabel(t)}${hasVideo ? ' ✅ Has Video' : ''}`,
          callback_data: `vidoffer_yes_${t}`,
        }]);
      }
    }

    // Initialize a minimal wizard session for video-only flow
    const wizKey = getWizardKey(chatId, userId);
    wizardSessions.set(wizKey, {
      _createdAt: Date.now(),
      step: 'video_only',
      ticker: listing.token_ticker,
      listingId: listing.id,
      groupChatId: String(chatId),
      mascotDescription: listing.mascot_description,
      mascotType: listing.mascot_type,
      logoBase64: vidLogoBase64,
      subscriptionTier: subTier,
      currentTier: 1,
      tiersActive,
      formatChosenForTier: {},
      videoStillRegens: 0,
      videoGenRegens: 0,
      textEnabled: {},
      textMode: {},
      customText: {},
      textStep: 0,
    });

    return getAdapter().sendAnnouncement(chan(chatId), { text: `🎬 <b>Add Video Alert — $${listing.token_ticker}</b>\n\n` +
        `Pick a tier to add or replace a video alert:`, raw: true, actions: compatActionsFromInlineKeyboard(tierButtons) });
  }

  return getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ Unknown subcommand. Use `/buybot help` for options.', raw: true }) // TODO: verify Markdown→HTML rendering;
}

// ================================================================
// WIZARD CALLBACK HANDLER
// All wizard callbacks use prefix bbwiz_
// ================================================================

async function handleBuybotWizardCallback(bot, query) {
  const data = query.data;
  const chatId = query.message.chat.id;
  const userId = query.from.id;
  const wizKey = getWizardKey(chatId, userId);

  // Refresh session activity timestamp on every interaction
  const activeSession = wizardSessions.get(wizKey);
  if (activeSession) activeSession._lastActivity = Date.now();

  // Security: for payment/approval actions, verify clicker has an active session
  const sensitiveActions = ['vidconf_approve', 'bbwiz_good_', 'vidregen_buy', 'bbwiz_thresh_', 'bbwiz_tiers_'];
  if (sensitiveActions.some(a => data.startsWith(a))) {
    const session = wizardSessions.get(wizKey);
    if (!session) {
      return getAdapter().replyEphemeral(asInteraction(query), { text: '⚠️ No active session. Run /buybot wizard to start.', raw: true });
    }
  }

  // ── Set up later ──
  if (data.startsWith('bbwiz_later_')) {
    const ticker = data.replace('bbwiz_later_', '');
    await getAdapter().editMessage(chan(chatId), String(query.message.message_id), { text: `✅ <b>Buy alerts active with defaults for $${ticker}!</b>\n\n` +
        `<b>Default tiers:</b>\n` +
        `🟢 Nibble: $5+\n` +
        `💰 Bag: $100+\n` +
        `🐋 Whale: $1,000+\n` +
        `🔥 Mega Whale: $5,000+\n\n` +
        `Run <b>/buybot wizard</b> anytime to customize thresholds and preview your buy cards.`, raw: true });
    return getAdapter().dismissInteraction(asInteraction(query));
  }

  // ── Send wizard to DM ──
  if (data.startsWith('bbwiz_dm:')) {
    const listingId = data.replace('bbwiz_dm:', '');

    const { data: dmListing } = await supabase
      .from('token_listings')
      .select('contract_address, group_chat_id')
      .eq('id', listingId)
      .single();

    if (!dmListing) {
      return getAdapter().replyEphemeral(asInteraction(query), { text: 'Token not found.', raw: true });
    }

    await getAdapter().replyEphemeral(asInteraction(query), { text: '📬 Check your DMs!', raw: true });

    try {
      const fakeMsg = { from: { id: userId }, chat: { id: userId } };
      await handleWizardDeepLink(bot, fakeMsg, String(dmListing.group_chat_id), dmListing.contract_address);
    } catch (err) {
      console.error('[BBWIZ-DM] Failed to send wizard to DM:', err.message);
      await getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ I couldn\'t DM you. Please tap @KatapultLaunchBot first to start a chat, then try again.' }).catch(err => console.error('[TG-SEND]', err.message));
    }
    return;
  }

  // ── Step 1: Start wizard → threshold picker ──
  if (data === 'bbwiz_tierlock') {
    return getAdapter().replyEphemeral(asInteraction(query), { text: '🔒 Upgrade to unlock more tiers. /upgrade', raw: true });
  }

  if (data.startsWith('bbwiz_start_')) {
    const ticker = data.replace('bbwiz_start_', '');

    // If session already exists (from DM deep-link), skip listing lookup
    const existingSession = wizardSessions.get(wizKey);
    if (existingSession && existingSession.listingId) {
      // Check for existing thresholds in DM context too
      const groupId = existingSession.groupChatId || String(chatId);
      const { data: dmConfigs } = await supabase
        .from('buybot_config')
        .select('min_alert_usd, tier2_threshold, tier3_threshold, tier4_threshold, wizard_completed')
        .eq('group_id', groupId)
        .order('updated_at', { ascending: false })
        .limit(1);
      const dmExistingConfig = dmConfigs?.[0] || null;

      if (dmExistingConfig && dmExistingConfig.wizard_completed) {
        existingSession.thresholds = {
          min_alert_usd: dmExistingConfig.min_alert_usd,
          tier2_threshold: dmExistingConfig.tier2_threshold,
          tier3_threshold: dmExistingConfig.tier3_threshold,
          tier4_threshold: dmExistingConfig.tier4_threshold,
        };
        const dmStatus = dmExistingConfig.enabled !== false ? '✅ Enabled' : '❌ Disabled';
        await getAdapter().editMessage(chan(chatId), String(query.message.message_id), { text: `⚡ <b>Buybot already configured for $${ticker}</b>\n\n` +
            `• Tiers: $${dmExistingConfig.min_alert_usd} / $${dmExistingConfig.tier2_threshold} / $${dmExistingConfig.tier3_threshold} / $${dmExistingConfig.tier4_threshold}\n` +
            `• Status: ${dmStatus}\n\n` +
            `What would you like to do?`, raw: true, actions: compatActionsFromInlineKeyboard([
                [
                  { text: '🔧 Edit Settings', callback_data: `bbwiz_editthresh_${ticker}` },
                  { text: '🎨 Change Art', callback_data: `bbwiz_keepthresh_${ticker}` },
                ],
                [{ text: '🔄 Start Fresh', callback_data: `bbwiz_fresh_${ticker}` }],
              ]) });
        return getAdapter().dismissInteraction(asInteraction(query));
      }

      // No existing config — show tier count picker first
      await getAdapter().editMessage(chan(chatId), String(query.message.message_id), { text: `⚡ <b>Step 1 of 2 — How Many Tiers?</b>\n\n` +
          `Tiers let you set different alert levels for different buy sizes.\n` +
          `Pick how many tiers you want:`, raw: true, actions: compatActionsFromInlineKeyboard([
              ...buildTierCountButtons(ticker, await getGroupTier(chatId)),
            ]) });
      return getAdapter().dismissInteraction(asInteraction(query));
    }

    // Fetch listing info for the session (group context)
    const { data: listing } = await supabase
      .from('token_listings')
      .select('id, token_ticker, contract_address, mascot_description, mascot_type, logo_cached_base64, logo_url')
      .eq('group_chat_id', String(chatId))
      .in('status', ['active', 'low_score'])
      .single();

    if (!listing) {
      await getAdapter().replyEphemeral(asInteraction(query), { text: 'Token not found.', raw: true });
      return;
    }

    // Ensure logo is cached (critical for mascot appearance in art)
    let wizLogoBase64 = listing.logo_cached_base64 || null;
    if (!wizLogoBase64 && listing.logo_url) {
      try {
        const { cacheTokenLogo } = require('../services/art-engine');
        wizLogoBase64 = await cacheTokenLogo(listing.id, listing.logo_url);
        console.log(`[BUYBOT] Logo cached for $${ticker}: ${!!wizLogoBase64}`);
      } catch (e) {
        console.warn(`[BUYBOT] Logo cache failed for $${ticker}:`, e.message);
      }
    }

    // Check subscription tier
    const subTierForWiz = await getGroupTier(chatId);

    // Initialize wizard session
    wizardSessions.set(wizKey, {
      _createdAt: Date.now(),
      step: 'thresholds',
      ticker,
      listingId: listing.id,
      contractAddress: listing.contract_address,
      groupChatId: String(chatId),
      mascotDescription: listing.mascot_description,
      mascotType: listing.mascot_type,
      logoBase64: wizLogoBase64,
      subscriptionTier: subTierForWiz,
      thresholds: null,
      currentTier: 1, // updated to first active tier when tier count is chosen
      tiersActive: 4,
      tierImages: { 1: [], 2: [], 3: [], 4: [] },
      tierSelected: { 1: 0, 2: 0, 3: 0, 4: 0 },
      regensUsed: { 1: 0, 2: 0, 3: 0, 4: 0 },
      formatChosenForTier: {},
      textEnabled: {},
      textMode: {},
      customText: {},
      textStep: 0,
    });

    // Check for existing config — offer quick actions if already configured
    const { data: existingConfigs } = await supabase
      .from('buybot_config')
      .select('min_alert_usd, tier2_threshold, tier3_threshold, tier4_threshold, wizard_completed, enabled, tiers_active')
      .eq('group_id', String(chatId))
      .order('updated_at', { ascending: false })
      .limit(1);
    const existingConfig = existingConfigs?.[0] || null;

    if (existingConfig && existingConfig.wizard_completed) {
      const session = wizardSessions.get(wizKey);
      session.thresholds = {
        min_alert_usd: existingConfig.min_alert_usd,
        tier2_threshold: existingConfig.tier2_threshold,
        tier3_threshold: existingConfig.tier3_threshold,
        tier4_threshold: existingConfig.tier4_threshold,
      };
      const grpTierForWiz = await getGroupTier(chatId);
      const maxAllowed = grpTierForWiz === 'free' ? 2 : (grpTierForWiz === 'standard' ? 3 : 4);
      // Use saved tiers_active, fallback to deriving from thresholds
      const configuredTiers = existingConfig.tiers_active || (existingConfig.tier4_threshold ? 4 : existingConfig.tier3_threshold ? 3 : 2);
      session.tiersActive = Math.min(configuredTiers, maxAllowed);

      const tierCount = session.tiersActive;
      const statusLabel = existingConfig.enabled ? '✅ Enabled' : '❌ Disabled';
      const tierWarning = tierCount > maxAllowed
        ? `\n\n⚠️ Your current plan supports ${maxAllowed} tiers but you have ${tierCount} configured. Edit settings to adjust, or /upgrade.`
        : '';

      await getAdapter().editMessage(chan(chatId), String(query.message.message_id), { text: `⚡ <b>Buybot already configured for $${ticker}</b>\n\n` +
          `• Tiers: ${tierCount} (at $${existingConfig.min_alert_usd} / $${existingConfig.tier2_threshold} / $${existingConfig.tier3_threshold} / $${existingConfig.tier4_threshold})\n` +
          `• Status: ${statusLabel}${tierWarning}\n\n` +
          `What would you like to do?`, raw: true, actions: compatActionsFromInlineKeyboard([
              [
                { text: '🔧 Edit Settings', callback_data: `bbwiz_editthresh_${ticker}` },
                { text: '🎨 Change Art', callback_data: `bbwiz_keepthresh_${ticker}` },
              ],
              [{ text: '🔄 Start Fresh', callback_data: `bbwiz_fresh_${ticker}` }],
            ]) });
      return getAdapter().dismissInteraction(asInteraction(query));
    }

    await getAdapter().editMessage(chan(chatId), String(query.message.message_id), { text: `⚡ <b>Here's how buybot setup works:</b>\n\n` +
        `1️⃣ Choose how many alert tiers\n` +
        `2️⃣ Set $ thresholds for each tier\n` +
        `3️⃣ Preview AI art for each buy card\n` +
        `4️⃣ Approve and go live!\n\n` +
        `<b>How many alert tiers do you want?</b>`, raw: true, actions: compatActionsFromInlineKeyboard([
            ...buildTierCountButtons(ticker, await getGroupTier(chatId)),
          ]) });
    return getAdapter().dismissInteraction(asInteraction(query));
  }

  // ── Static art chosen for video-eligible tier ──
  if (data.startsWith('bbwiz_staticart_')) {
    const tier = parseInt(data.replace('bbwiz_staticart_', ''));
    const session = wizardSessions.get(wizKey);
    if (!session) return getAdapter().replyEphemeral(asInteraction(query), { text: 'Session expired.', raw: true });

    // Mark format chosen so showTierPreview proceeds to art
    session.formatChosenForTier = session.formatChosenForTier || {};
    session.formatChosenForTier[tier] = 'static';
    await getAdapter().dismissInteraction(asInteraction(query));
    await showTierPreview(bot, chatId, userId, session);
    return;
  }

  // ── Keep existing thresholds → skip to art preview ──
  // ── Tier count selected → show threshold picker ──
  if (data.startsWith('bbwiz_tiers_')) {
    const parts = data.replace('bbwiz_tiers_', '').split('_');
    const tierCount = parseInt(parts[0]);
    const ticker = parts.slice(1).join('_');
    const session = wizardSessions.get(wizKey);
    if (!session) return getAdapter().replyEphemeral(asInteraction(query), { text: 'Session expired.', raw: true });

    // Gate tier count by subscription
    const grpTier = await getGroupTier(chatId);
    if (tierCount >= 3 && grpTier === 'free') {
      return getAdapter().replyEphemeral(asInteraction(query), { text: '🔒 3+ tiers require Standard tier. Use /upgrade!', raw: true });
    }
    if (tierCount >= 4 && grpTier !== 'premium' && grpTier !== 'standard') {
      return getAdapter().replyEphemeral(asInteraction(query), { text: '🔒 4 tiers require Standard+. Use /upgrade!', raw: true });
    }

    session.tiersActive = tierCount;
    session.currentTier = getFirstTier(tierCount);

    await getAdapter().dismissInteraction(asInteraction(query));

    // Build threshold presets adapted to tier count + market cap
    const n = tierCount;
    const presets = await getSmartPresets(session?.listingId);
    const fmt = vals => vals.slice(0, n).map(v => v >= 1000 ? `$${v/1000}K` : `$${v}`).join(' / ');
    if (session) session.minThreshold = presets.minThreshold || 1;
    const threshButtons = [
      [{ text: `🔥 Micro — ${fmt(presets['10'])}`, callback_data: `bbwiz_thresh_10_${ticker}` }],
      [{ text: `💎 Mid — ${fmt(presets['25'])}`, callback_data: `bbwiz_thresh_25_${ticker}` }],
      [{ text: `🐋 Large — ${fmt(presets['50'])}`, callback_data: `bbwiz_thresh_50_${ticker}` }],
      [{ text: `⏭ Defaults (${fmt(presets['default'])})`, callback_data: `bbwiz_thresh_default_${ticker}` }],
      [{ text: '✏️ Custom amounts', callback_data: `bbwiz_custom_${ticker}` }],
    ];

    const grpTierLabel = { free: 'Free — max 2', standard: '⭐ Standard', premium: '👑 Premium' }[await getGroupTier(chatId)] || 'Free';
    const minNote = presets.minThreshold > 10
      ? `\n\n💡 <i>Presets are adjusted for this token's market cap ($${formatMC(await getListingMcap(session?.listingId))}). Minimum alert: $${presets.minThreshold}.</i>`
      : '';
    await getAdapter().editMessage(chan(chatId), String(query.message.message_id), { text: `✅ <b>${tierCount} tiers selected!</b> (${grpTierLabel})\n\n` +
        `Now set your $ thresholds. These control which buys trigger alerts:${minNote}\n\n` +
        `<b>Pick a preset or set custom amounts:</b>`, raw: true, actions: compatActionsFromInlineKeyboard(threshButtons) });
    return;
  }

  if (data.startsWith('bbwiz_keepthresh_')) {
    const ticker = data.replace('bbwiz_keepthresh_', '');
    const session = wizardSessions.get(wizKey);
    if (!session) return getAdapter().replyEphemeral(asInteraction(query), { text: 'Session expired.', raw: true });

    // Clamp tiers to what the current plan allows
    const grpTierForClamp = await getGroupTier(chatId);
    const maxAllowed = grpTierForClamp === 'free' ? 2 : (grpTierForClamp === 'standard' ? 3 : 4);
    if (session.tiersActive > maxAllowed) {
      session.tiersActive = maxAllowed;
    }

    session.step = 'art_preview';
    session.currentTier = getFirstTier(session.tiersActive || 4);
    await getAdapter().dismissInteraction(asInteraction(query));

    await getAdapter().editMessage(chan(chatId), String(query.message.message_id), { text: `✅ <b>Thresholds kept!</b>\n\n` +
        `${formatThresholds(session.thresholds)}\n\n` +
        `<b>Step 2 of 2 — Preview Your Buy Cards</b>\n\n` +
        `⏳ Generating Tier ${session.currentTier} — this takes about 15-30 seconds...\n<i>AI art may vary — regen for a different result.</i>`, raw: true });

    await showTierPreview(bot, chatId, userId, session);
    return;
  }

  // ── Edit thresholds → show threshold picker ──
  if (data.startsWith('bbwiz_editthresh_')) {
    const ticker = data.replace('bbwiz_editthresh_', '');
    await getAdapter().editMessage(chan(chatId), String(query.message.message_id), { text: `⚡ <b>Here's how buybot setup works:</b>\n\n` +
        `1️⃣ Choose how many alert tiers\n` +
        `2️⃣ Set $ thresholds for each tier\n` +
        `3️⃣ Preview AI art for each buy card\n` +
        `4️⃣ Approve and go live!\n\n` +
        `<b>How many alert tiers do you want?</b>`, raw: true, actions: compatActionsFromInlineKeyboard([
            ...buildTierCountButtons(ticker, await getGroupTier(chatId)),
          ]) });
    return getAdapter().dismissInteraction(asInteraction(query));
  }

  // ── Start fresh — wipe session and restart from tier count ──
  if (data.startsWith('bbwiz_fresh_')) {
    const ticker = data.replace('bbwiz_fresh_', '');
    const session = wizardSessions.get(wizKey);
    if (session) {
      session.thresholds = null;
      session.currentTier = 1;
      session.tiersActive = 4;
      session.tierImages = { 1: [], 2: [], 3: [], 4: [] };
      session.tierSelected = { 1: 0, 2: 0, 3: 0, 4: 0 };
      session.regensUsed = { 1: 0, 2: 0, 3: 0, 4: 0 };
      // Reset wizard_completed — only on explicit Start Fresh
      await supabase
        .from('buybot_config')
        .update({ wizard_completed: false, updated_at: new Date().toISOString() })
        .eq('group_id', String(chatId));
    }
    await getAdapter().editMessage(chan(chatId), String(query.message.message_id), { text: `🔄 <b>Starting fresh for $${ticker}</b>\n\n` +
        `<b>How many alert tiers do you want?</b>`, raw: true, actions: compatActionsFromInlineKeyboard([
            ...buildTierCountButtons(ticker, await getGroupTier(chatId)),
          ]) });
    return getAdapter().dismissInteraction(asInteraction(query));
  }

  // ── Threshold preset selected → save + start art previews ──
  if (data.startsWith('bbwiz_thresh_')) {
    const parts = data.replace('bbwiz_thresh_', '').split('_');
    const preset = parts[0];
    const ticker = parts.slice(1).join('_');
    const session = wizardSessions.get(wizKey);

    const presetArrays = await getSmartPresets(session?.listingId);
    const vals = presetArrays[preset] || presetArrays['default'];
    const n = session?.tiersActive || 4;
    const thresholds = {
      min_alert_usd: vals[0],
      tier2_threshold: n >= 2 ? vals[1] : 0,
      tier3_threshold: n >= 3 ? vals[2] : 0,
      tier4_threshold: n >= 4 ? vals[3] : 0,
    };

    // Save thresholds + tier count to DB
    await supabase
      .from('buybot_config')
      .update({ ...thresholds, tiers_active: n, updated_at: new Date().toISOString() })
      .eq('group_id', String(chatId));

    if (session) {
      session.thresholds = thresholds;
      session.currentTier = getFirstTier(session.tiersActive || 4);
    }

    await getAdapter().dismissInteraction(asInteraction(query));

    // Check if text config step is needed
    const subTier = session?.subscriptionTier || 'free';
    if (subTier !== 'free' && session) {
      // Standard/Premium: show text config step
      session.step = 'text_config';
      session.textStep = getFirstTier(session.tiersActive || 4);
      await getAdapter().editMessage(chan(chatId), String(query.message.message_id), { text: `✅ <b>Thresholds saved!</b>\n\n${formatThresholds(thresholds)}\n\n📝 <b>Step 2 — Text Configuration</b>\n\nConfigure what text appears on your buy card art.`, raw: true });
      await showTextConfigStep(bot, chatId, userId, session);
    } else {
      // Free: skip text config — hardcoded defaults
      if (session) {
        session.step = 'art_preview';
        for (const t of getActiveTierList(session.tiersActive || 4)) {
          session.textEnabled[t] = true;
          session.textMode[t] = 'pool';
        }
      }
      const firstTier = session ? session.currentTier : 1;
      await getAdapter().editMessage(chan(chatId), String(query.message.message_id), { text: `✅ <b>Thresholds saved!</b>\n\n${formatThresholds(thresholds)}\n\n` +
          `<b>Step 2 of 2 — Preview Your Buy Cards</b>\n\n` +
          `⏳ Generating Tier ${firstTier} — this takes about 15-30 seconds...\n<i>AI art may vary — regen for a different result.</i>`, raw: true });
      await showTierPreview(bot, chatId, userId, session || { ticker, currentTier: firstTier, tiersActive: 4 });
    }
    return;
  }

  // ── Custom thresholds: prompt for text input ──
  if (data.startsWith('bbwiz_custom_')) {
    const ticker = data.replace('bbwiz_custom_', '');
    pendingCustomThresholds.set(`${chatId}_${userId}`, { ticker, wizKey, expiresAt: Date.now() + 10 * 60 * 1000 });

    const session = wizardSessions.get(wizKey);
    const tierCount = session?.tiersActive || 4;
    const minT = session?.minThreshold || 1;
    const exampleMap = {
      2: `${Math.max(minT, 50)} ${Math.max(minT * 10, 500)}`,
      3: `${Math.max(minT, 25)} ${Math.max(minT * 10, 250)} ${Math.max(minT * 40, 1000)}`,
      4: `${Math.max(minT, 15)} ${Math.max(minT * 13, 200)} ${Math.max(minT * 53, 800)} ${Math.max(minT * 200, 3000)}`,
    };
    const labelMap = { 2: 'Low / High', 3: 'Low / Mid / High', 4: 'Nibble / Bag / Whale / Mega' };
    const minNote = minT > 10 ? `\n\n💡 <i>Minimum for this token: $${minT} (based on market cap)</i>` : '';
    await getAdapter().editMessage(chan(chatId), String(query.message.message_id), { text: `✏️ <b>Custom Thresholds</b>\n\n` +
        `Send your ${tierCount} tier amounts in USD, separated by spaces.\n\n` +
        `Example: <code>${exampleMap[tierCount] || exampleMap[4]}</code>\n\n` +
        `Order: ${labelMap[tierCount] || labelMap[4]} (must be ascending)${minNote}`, raw: true });
    return getAdapter().dismissInteraction(asInteraction(query));
  }

  // ── Text config callbacks ──
  if (data.startsWith('bbwiz_texton_')) {
    const tier = parseInt(data.replace('bbwiz_texton_', ''));
    const session = wizardSessions.get(wizKey);
    if (!session) return getAdapter().replyEphemeral(asInteraction(query), { text: 'Session expired.', raw: true });

    session.textEnabled[tier] = true;
    await getAdapter().dismissInteraction(asInteraction(query));

    const subTier = session.subscriptionTier || 'free';
    if (subTier === 'premium') {
      // Premium: ask pool or custom
      await getAdapter().sendAnnouncement(chan(chatId), { text: `✅ Text ON for Tier ${tier}!\n\nUse our curated text pool, or type your own?`, raw: true, actions: compatActionsFromInlineKeyboard([
              [
                { text: '🎨 Our Text Pool', callback_data: `bbwiz_textpool_${tier}` },
                { text: '✏️ Custom Text', callback_data: `bbwiz_textcustom_${tier}` },
              ],
            ]) });
    } else {
      // Standard: pool only, advance to next tier
      session.textMode[tier] = 'pool';
      session.textStep = getNextActiveTier(tier, session.tiersActive || 4);
      await showTextConfigStep(bot, chatId, userId, session);
    }
    return;
  }

  if (data.startsWith('bbwiz_textoff_')) {
    const tier = parseInt(data.replace('bbwiz_textoff_', ''));
    const session = wizardSessions.get(wizKey);
    if (!session) return getAdapter().replyEphemeral(asInteraction(query), { text: 'Session expired.', raw: true });

    session.textEnabled[tier] = false;
    session.textMode[tier] = 'pool';
    session.textStep = getNextActiveTier(tier, session.tiersActive || 4);
    await getAdapter().dismissInteraction(asInteraction(query));
    await showTextConfigStep(bot, chatId, userId, session);
    return;
  }

  if (data.startsWith('bbwiz_textpool_')) {
    const tier = parseInt(data.replace('bbwiz_textpool_', ''));
    const session = wizardSessions.get(wizKey);
    if (!session) return getAdapter().replyEphemeral(asInteraction(query), { text: 'Session expired.', raw: true });

    session.textMode[tier] = 'pool';
    session.textStep = getNextActiveTier(tier, session.tiersActive || 4);
    await getAdapter().dismissInteraction(asInteraction(query));
    await showTextConfigStep(bot, chatId, userId, session);
    return;
  }

  if (data.startsWith('bbwiz_textcustom_')) {
    const tier = parseInt(data.replace('bbwiz_textcustom_', ''));
    const session = wizardSessions.get(wizKey);
    if (!session) return getAdapter().replyEphemeral(asInteraction(query), { text: 'Session expired.', raw: true });

    session.textMode[tier] = 'custom';
    session.waitingForCustomText = tier;
    await getAdapter().dismissInteraction(asInteraction(query));
    await getAdapter().sendAnnouncement(chan(chatId), { text: `✏️ Type your custom text for Tier ${tier} (max 20 characters):\n\nExamples: DEGEN ENTRY, BAGS PACKED, LFG` });
    return;
  }

  // ── Art preview: Generate / Regenerate current tier ──
  if (data.startsWith('bbwiz_regen_')) {
    const tier = parseInt(data.replace('bbwiz_regen_', ''));
    const session = wizardSessions.get(wizKey);
    if (!session) return getAdapter().replyEphemeral(asInteraction(query), { text: 'Session expired. Run /buybot wizard again.', raw: true });

    session.currentTier = tier;
    await getAdapter().replyEphemeral(asInteraction(query), { text: '🔄 Generating...', raw: true });
    await generateAndShowTier(bot, chatId, userId, session);
    return;
  }

  // ── Art preview: Looks good → save to pool, next tier or finish ──
  if (data.startsWith('bbwiz_good_')) {
    const tier = parseInt(data.replace('bbwiz_good_', ''));
    const session = wizardSessions.get(wizKey);
    if (!session) return getAdapter().replyEphemeral(asInteraction(query), { text: 'Session expired.', raw: true });

    // Save the selected image to buy_card_pool
    const selectedIdx = session.tierSelected[tier] || 0;
    const selected = (session.tierImages[tier] || [])[selectedIdx];
    if (selected && !selected.poolEntryId) {
      try {
        const { data: poolEntry } = await supabase.from('buy_card_pool').insert({
          listing_id: session.listingId,
          tier,
          media_type: 'image',
          image_base64: selected.base64,
          source: selected.source || 'wizard',
          prompt_used: selected.prompt || null,
          active: true,
          admin_approved: true,
          created_by_user_id: selected.userId || String(userId),
        }).select('id').single();
        selected.poolEntryId = poolEntry?.id || null;
        console.log(`[WIZARD] Saved approved T${tier} art to pool: ${selected.poolEntryId}`);
      } catch (e) {
        console.error(`[WIZARD] Pool save failed T${tier}:`, e.message);
      }
    }

    await getAdapter().dismissInteraction(asInteraction(query));
    try {
      await advanceOrFinish(bot, chatId, userId, session, tier);
    } catch (e) {
      console.error(`[WIZARD] advanceOrFinish failed after bbwiz_good T${tier}:`, e.message, e.stack);
      await getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ Something went wrong advancing to the next tier. Try /buybot wizard again.' }).catch(() => {});
    }
    return;
  }

  // ── Art preview: Skip this tier → next or finish ──
  if (data.startsWith('bbwiz_skip_')) {
    const tier = parseInt(data.replace('bbwiz_skip_', ''));
    const session = wizardSessions.get(wizKey);
    if (!session) return getAdapter().replyEphemeral(asInteraction(query), { text: 'Session expired.', raw: true });

    await getAdapter().dismissInteraction(asInteraction(query));
    try {
      // Skip bypasses pool-fill — go directly to next tier
      const nextT = getNextTier(tier, session.tiersActive);
      if (nextT) {
        session.currentTier = nextT;
        await showTierPreview(bot, chatId, userId, session);
      } else {
        await finishWizard(bot, chatId, userId, session);
      }
    } catch (e) {
      console.error(`[WIZARD] skip failed T${tier}:`, e.message, e.stack);
      await getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ Something went wrong advancing to the next tier. Try /buybot wizard again.' }).catch(() => {});
    }
    return;
  }

  // ── Gallery: navigate between generated images ──
  if (data.startsWith('bbwiz_nav_')) {
    const parts = data.replace('bbwiz_nav_', '').split('_');
    const tier = parseInt(parts[0]);
    const idx = parseInt(parts[1]);
    const session = wizardSessions.get(wizKey);
    if (!session) return getAdapter().replyEphemeral(asInteraction(query), { text: 'Session expired.', raw: true });

    const images = session.tierImages[tier] || [];
    if (idx < 0 || idx >= images.length) return getAdapter().dismissInteraction(asInteraction(query));

    session.tierSelected[tier] = idx;
    await getAdapter().dismissInteraction(asInteraction(query));
    await showGalleryImage(bot, chatId, session, tier, idx);
    return;
  }

  // ── Upload: prompt for photo ──
  if (data.startsWith('bbwiz_upload_')) {
    const tier = parseInt(data.replace('bbwiz_upload_', ''));
    const session = wizardSessions.get(wizKey);
    if (!session) return getAdapter().replyEphemeral(asInteraction(query), { text: 'Session expired.', raw: true });

    pendingUploads.set(`${chatId}_${userId}`, { ticker: session.ticker, tier, wizKey, expiresAt: Date.now() + 10 * 60 * 1000 });
    await getAdapter().dismissInteraction(asInteraction(query));
    await getAdapter().sendAnnouncement(chan(chatId), { text: `📤 Send your Tier ${tier} art as a photo. It will be composited with the buy card overlay.` });
    return;
  }

  // ── Video upload ──
  if (data.startsWith('bbwiz_uploadvid_')) {
    const tier = parseInt(data.replace('bbwiz_uploadvid_', ''));
    const session = wizardSessions.get(wizKey);
    if (!session) return getAdapter().replyEphemeral(asInteraction(query), { text: 'Session expired.', raw: true });

    pendingUploads.set(`${chatId}_${userId}`, { ticker: session.ticker, tier, wizKey, type: 'video', expiresAt: Date.now() + 10 * 60 * 1000 });
    await getAdapter().dismissInteraction(asInteraction(query));
    await getAdapter().sendAnnouncement(chan(chatId), { text: `📤 <b>Upload Video for Tier ${tier}</b>\n\n` +
      `Send your video as a file (MP4, max 20MB, under 10 seconds).\n` +
      `It will be used as the buy alert video for this tier.`, raw: true });
    return;
  }

  // ── Video offer: yes or skip ──
  if (data.startsWith('vidoffer_')) {
    const parts = data.split('_');
    const choice = parts[1]; // yes or skip
    const tier = parseInt(parts[2]);
    const session = wizardSessions.get(wizKey);
    if (!session) return getAdapter().replyEphemeral(asInteraction(query), { text: 'Session expired.', raw: true });

    await getAdapter().dismissInteraction(asInteraction(query));

    if (choice === 'skip') {
      // Clean up video state + timeout
      clearTimeout(session.videoTimeout);
      delete session.videoStillBase64;
      delete session.videoBuffer;
      session.videoStillRegens = 0;
      // Continue wizard past this tier
      const nextTier = getNextTier(tier, session.tiersActive);
      if (nextTier) {
        session.currentTier = nextTier;
        await showTierPreview(bot, chatId, userId, session);
      } else {
        await finishWizard(bot, chatId, userId, session);
      }
      return;
    }

    if (choice === 'yes') {
      // Mark format chosen
      session.formatChosenForTier = session.formatChosenForTier || {};
      session.formatChosenForTier[tier] = 'video';
      session.videoStillRegens = (session.videoStillRegens || 0);

      // Scene picker — free users auto-assign button_slam
      const subTier = session.subscriptionTier || 'free';
      const sceneButtons = getSceneButtons(session.ticker, tier, subTier);

      if (!sceneButtons) {
        // Free: auto-assign button_slam, skip picker
        session.videoSceneId = 'button_slam';
        session.videoCurrentTier = tier;
        // Jump straight to generating (same as vscene: handler)
        const stillStatus = await getAdapter().sendAnnouncement(chan(chatId), { text: '🎨 Generating video first frame...', raw: true }).catch(e => { console.error('[TG-SEND]', e.message); return null; });
        const stillProgress = stillStatus ? startProgressBar(bot, { chatId, messageId: stillStatus.message_id }, {
          title: '🎨 Generating video first frame',
          expectedSeconds: 20,
          stages: pickImageStages(),
        }) : null;
        try {
          const prompt = await buildVideoStillPrompt(session.mascotDescription, session.mascotType, tier, session.ticker, null, session.tiersActive);
          console.log(`[VIDEO-STILL] Free auto-scene: T${tier} — logo: ${!!session.logoBase64}, mascot: ${session.mascotType || 'none'}`);
          const artPromise = generateArt(prompt, session.logoBase64, {
            call_site: 'buybot_video',
            caller_id: String(userId),
            caller_type: 'internal',
            endpoint: 'buybot:free_auto_video_still',
            params: { listing_id: session.listingId, tier },
          });
          const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('Still frame timed out after 60s')), 60000));
          const imageBase64 = await Promise.race([artPromise, timeoutPromise]);
          session.videoStills = session.videoStills || [];
          session.videoStills.push(imageBase64);
          session.videoStillBase64 = imageBase64;
          session.videoStillViewIndex = session.videoStills.length - 1;
          session.videoStillRegens++;
          clearTimeout(session.videoTimeout);
          session.videoTimeout = setTimeout(async () => {
            delete session.videoStillBase64; delete session.videoBuffer;
            await getAdapter().sendAnnouncement(chan(chatId), { text: '⏱ Video setup timed out. Continuing with static art.' }).catch(e => console.warn('[BUYBOT] video timeout msg failed:', e.message));
            const nt = getNextTier(tier, session.tiersActive); if (nt) { session.formatChosenForTier[tier] = 'static'; session.currentTier = nt; await showTierPreview(bot, chatId, userId, session); }
          }, 15 * 60 * 1000);
          if (stillProgress) await stillProgress.stop('success');
          if (stillStatus) { try { await getAdapter().deleteMessage(chan(chatId), String(stillStatus.message_id)); } catch (_) {} }
          await sendStillPreview(bot, chatId, session, tier);
        } catch (err) {
          console.error('[WIZARD-VIDEO] Free auto-gen failed:', err.message);
          if (stillProgress) await stillProgress.stop('fail');
          if (stillStatus) { try { await getAdapter().deleteMessage(chan(chatId), String(stillStatus.message_id)); } catch (_) {} }
          await getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ Video generation failed. Skipping.' }).catch(e => console.error('[TG-SEND]', e.message));
          const nt2 = getNextTier(tier, session.tiersActive); if (nt2) { session.currentTier = nt2; await showTierPreview(bot, chatId, userId, session); }
          else await finishWizard(bot, chatId, userId, session);
        }
        return;
      }

      await getAdapter().sendAnnouncement(chan(chatId), { text: `🎬 <b>Pick a scene style for Tier ${tier}:</b>`, raw: true, actions: compatActionsFromInlineKeyboard(sceneButtons) });
      return;
    }
    return;
  }

  // ── Video scene picked → generate still frame ──
  if (data.startsWith('vscene:')) {
    const parts = data.split(':');
    let sceneId = parts[1];
    const tier = parseInt(parts[2]);
    const session = wizardSessions.get(wizKey);
    if (!session) return getAdapter().replyEphemeral(asInteraction(query), { text: 'Session expired.', raw: true });

    await getAdapter().dismissInteraction(asInteraction(query));

    if (sceneId === 'random') {
      // Pick random from available scenes (respects tier gating)
      const { getAvailableScenes: getSubScenes } = require('../lib/subscription');
      const subTier = session.subscriptionTier || 'free';
      const available = getSubScenes(subTier);
      sceneId = available[Math.floor(Math.random() * available.length)] || 'button_slam';
    }

    session.videoSceneId = sceneId;
    session.videoCurrentTier = tier;

    const sceneStatus = await getAdapter().sendAnnouncement(chan(chatId), { text: '🎨 Generating video first frame...', raw: true }).catch(e => { console.error('[TG-SEND]', e.message); return null; });
    const sceneProgress = sceneStatus ? startProgressBar(bot, { chatId, messageId: sceneStatus.message_id }, {
      title: '🎨 Generating video first frame',
      expectedSeconds: 20,
      stages: pickImageStages(),
    }) : null;

    try {
      const prompt = await buildVideoStillPrompt(session.mascotDescription, session.mascotType, tier, session.ticker, null, session.tiersActive);
      console.log(`[VIDEO-STILL] scene picker T${tier} — logo: ${!!session.logoBase64}, mascot: ${session.mascotType || 'none'}`);
      console.log(`[VIDEO-STILL] Prompt preview: ${prompt.substring(0, 200)}...`);
      const artPromise = generateArt(prompt, session.logoBase64, {
        call_site: 'buybot_video',
        caller_id: String(userId),
        caller_type: 'internal',
        endpoint: 'buybot:scene_picker_video_still',
        params: { listing_id: session.listingId, tier, scene_id: sceneId },
      });
        const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('Still frame timed out after 60s')), 60000));
        const imageBase64 = await Promise.race([artPromise, timeoutPromise]);

        session.videoStills = session.videoStills || [];
        session.videoStills.push(imageBase64);
        session.videoStillBase64 = imageBase64;
        session.videoStillViewIndex = session.videoStills.length - 1;
        session.videoCurrentTier = tier;
        session.videoStillRegens++;

        clearTimeout(session.videoTimeout);
        session.videoTimeout = setTimeout(async () => {
          console.log(`[WIZARD-VIDEO] 5min timeout for ${session.ticker} T${tier}`);
          delete session.videoStillBase64; delete session.videoBuffer;
          await getAdapter().sendAnnouncement(chan(chatId), { text: '⏱ Video setup timed out. Continuing with static art.' }).catch(e => console.warn('[BUYBOT] video timeout msg failed:', e.message));
          const nt = getNextTier(tier, session.tiersActive); if (nt) { session.formatChosenForTier[tier] = 'static'; session.currentTier = nt; await showTierPreview(bot, chatId, userId, session); }
        }, 5 * 60 * 1000);

        if (sceneProgress) await sceneProgress.stop('success');
        if (sceneStatus) { try { await getAdapter().deleteMessage(chan(chatId), String(sceneStatus.message_id)); } catch (_) {} }
        await sendStillPreview(bot, chatId, session, tier);
      } catch (err) {
        console.error('[WIZARD-VIDEO] Still frame generation failed:', err.message);
        if (sceneProgress) await sceneProgress.stop('fail');
        if (sceneStatus) { try { await getAdapter().deleteMessage(chan(chatId), String(sceneStatus.message_id)); } catch (_) {} }
        await getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ Image generation failed. Skipping video for this tier.' }).catch(err => console.error('[TG-SEND]', err.message));
        const nextT = getNextTier(tier, session.tiersActive);
        if (nextT) {
          session.currentTier = nextT;
          await showTierPreview(bot, chatId, userId, session);
        } else {
          await finishWizard(bot, chatId, userId, session);
        }
      }
      return;
    }

  // ── Video still frame: approve or regen ──
  if (data.startsWith('vidstill_')) {
    const parts = data.split('_');
    const choice = parts[1];
    const tier = parseInt(parts[2]);
    console.log(`[WIZARD-VIDEO] vidstill_ handler hit, choice=${choice}, tier=${tier}, data=${data}`);

    const session = wizardSessions.get(wizKey);
    if (!session) {
      console.log('[WIZARD-VIDEO] No session found for wizKey:', wizKey);
      return getAdapter().replyEphemeral(asInteraction(query), { text: 'Session expired.', raw: true });
    }

    await getAdapter().dismissInteraction(asInteraction(query));

    try {

    if (choice === 'regen') {
      // Cooldown check
      if (isStillOnCooldown(chatId)) {
        const secs = getStillCooldownRemaining(chatId);
        await getAdapter().sendAnnouncement(chan(chatId), { text: `⏳ Please wait ${secs}s before regenerating.` }).catch(() => {});
        return;
      }

      // Subscription-based limit check
      if (!isWhitelisted(userId)) {
        const subTier = await getGroupTier(chatId);
        const { allowed: subAllowed } = await checkLimit('group', chatId, subTier, 'videoStillRegens');
        if (!subAllowed) {
          await getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ Daily video still limit reached. Resets at midnight UTC.\n💎 Upgrade: /upgrade' });
          return;
        }
      }

      const regensUsed = session.videoStillRegens || 0;
      const limits = getRegenLimits(session.subscriptionTier || 'free');
      const videoRegenLimit = limits.videoStills; // 5/10/20, NOT the Grok video limit
      if (regensUsed >= videoRegenLimit) {
        await getAdapter().sendAnnouncement(chan(chatId), { text: `⚠️ No video regens remaining (${videoRegenLimit}/${videoRegenLimit} used). Resets tomorrow or upgrade for more.\n\nUse current frame or skip.` });
        return;
      }

      const regenStatus = await getAdapter().sendAnnouncement(chan(chatId), { text: '🎨 Regenerating...', raw: true }).catch(e => { console.error('[TG-SEND]', e.message); return null; });
      const regenProgress = regenStatus ? startProgressBar(bot, { chatId, messageId: regenStatus.message_id }, {
        title: '🎨 Regenerating still',
        expectedSeconds: 20,
        stages: pickImageStages(),
      }) : null;
      try {
        const prompt = await buildVideoStillPrompt(session.mascotDescription, session.mascotType, tier, session.ticker, null, session.tiersActive);
        console.log(`[VIDEO-STILL] Regen T${tier} — logo: ${!!session.logoBase64}, mascot: ${session.mascotType || 'none'}`);
        const artPromise = generateArt(prompt, session.logoBase64, {
          call_site: 'buybot_video',
          caller_id: String(userId),
          caller_type: 'internal',
          endpoint: 'buybot:video_still_regen',
          params: { listing_id: session.listingId, tier, regens_used: regensUsed },
        });
        const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('Regen timed out after 60s')), 60000));
        const imageBase64 = await Promise.race([artPromise, timeoutPromise]);
        setStillCooldown(chatId);
        session.videoStills = session.videoStills || [];
        session.videoStills.push(imageBase64);
        session.videoStillBase64 = imageBase64;
        session.videoStillViewIndex = session.videoStills.length - 1;
        session.videoStillRegens = regensUsed + 1;
        await incrementUsage('group', chatId, 'video_still_regens');

        if (regenProgress) await regenProgress.stop('success');
        if (regenStatus) { try { await getAdapter().deleteMessage(chan(chatId), String(regenStatus.message_id)); } catch (_) {} }
        await sendStillPreview(bot, chatId, session, tier);
      } catch (err) {
        console.error('[WIZARD-VIDEO] Still regen failed:', err.message);
        if (regenProgress) await regenProgress.stop('fail');
        if (regenStatus) { try { await getAdapter().deleteMessage(chan(chatId), String(regenStatus.message_id)); } catch (_) {} }
        // Don't count failed gens against regens
        session.videoStillRegens = Math.max(0, (session.videoStillRegens || 1) - 1);
        const limits = getRegenLimits(session.subscriptionTier || 'free');
        const regensLeft = Math.max(0, limits.videoStills - (session.videoStillRegens || 0));
        await getAdapter().sendAnnouncement(chan(chatId), { text: `⚠️ Generation failed — this doesn't count against your regens.\n🔄 ${regensLeft} regens remaining`, actions: compatActionsFromInlineKeyboard([
                [{ text: '🔄 Try Again', callback_data: `vidstill_regen_${tier}` }],
                [{ text: '📤 Upload Instead', callback_data: `bbwiz_upload_${tier}` }],
                [{ text: '⏭ Skip Video', callback_data: `vidoffer_skip_${tier}` }],
              ]) }).catch(e => console.error('[TG-SEND]', e.message));
      }
      return;
    }

    if (choice === 'approve') {
      console.log(`[WIZARD-VIDEO] Looks good tapped for T${tier}, moving to direction picker`);
      console.log(`[WIZARD-VIDEO] Session state: sceneId=${session.videoSceneId}, hasStill=${!!session.videoStillBase64}`);

      // Scan image for intelligent camera recommendations (skip if no API key)
      let recommendedCams = [];
      if (process.env.ANTHROPIC_API_KEY && session.videoStillBase64) {
        try {
          const scanPromise = scanImageIntelligent(session.videoStillBase64);
          const scanTimeout = new Promise((resolve) => setTimeout(() => resolve(null), 15000));
          const scanResult = await Promise.race([scanPromise, scanTimeout]);
          recommendedCams = scanResult?.recommendedCameras || [];
          console.log(`[WIZARD-VIDEO] Scan found ${recommendedCams.length} recommended cameras`);
        } catch (e) {
          console.error('[WIZARD-VIDEO] Scan failed:', e.message);
        }
      }

      const sceneId = session.videoSceneId || 'random';
      const subTier = session.subscriptionTier || 'free';
      let buttons;
      try {
        buttons = getCameraButtons(sceneId, tier, subTier, recommendedCams);
      } catch (e) {
        console.error('[WIZARD-VIDEO] getCameraButtons failed:', e.message);
        buttons = null;
      }

      // Free or fallback: auto-assign optimal camera, skip picker
      if (!buttons) {
        const defaultCam = getDefaultCamera(sceneId) || 'natural';
        console.log(`[WIZARD-VIDEO] Auto-assigning camera: ${defaultCam} for ${subTier} user`);
        const autoStatus = await getAdapter().sendAnnouncement(chan(chatId), { text: `🎬 Auto-assigned camera: ${defaultCam.replace(/_/g, ' ')}. Generating video...`, raw: true }).catch(e => { console.error('[TG-SEND]', e.message); return null; });
        const autoProgress = autoStatus ? startProgressBar(bot, { chatId, messageId: autoStatus.message_id }, {
          title: `🎬 Generating video (${defaultCam.replace(/_/g, ' ')})`,
          expectedSeconds: 150,
          stages: pickVideoStages(),
        }) : null;
        // Simulate vcam callback — call video generation directly
        session.videoAutoCamera = defaultCam;
        // Check video gen limit before calling Grok ($0.30/clip)
        const autoVidLimits = getRegenLimits(session.subscriptionTier || 'free', userId);
        const autoVidUsed = session.videoGenRegens || 0;
        if (autoVidUsed >= autoVidLimits.videoRegens) {
          if (autoProgress) await autoProgress.stop('fail');
          if (autoStatus) { try { await getAdapter().deleteMessage(chan(chatId), String(autoStatus.message_id)); } catch (_) {} }
          await getAdapter().sendAnnouncement(chan(chatId), { text: `⚠️ Video generation limit reached (${autoVidLimits.videoRegens}/${autoVidLimits.videoRegens}). Upgrade for more!\n💎 /upgrade` }).catch(e => console.warn('[BUYBOT] video limit msg failed:', e.message));
          const nt4 = getNextTier(tier, session.tiersActive); if (nt4) { session.currentTier = nt4; await showTierPreview(bot, chatId, userId, session); }
          else await finishWizard(bot, chatId, userId, session);
          return;
        }

        try {
          let scanData = null;
          try { scanData = await scanImageIntelligent(session.videoStillBase64); } catch (e) { console.warn('[BUYBOT] video still scan failed:', e.message); }
          const tokenData = { mascotDescription: session.mascotDescription, mascotType: session.mascotType, ticker: session.ticker };
          const prompt = buildVideoPrompt(sceneId, tier, defaultCam, scanData || { description: 'cinematic scene', animation_focus: 'energy and motion' }, tokenData);
          const result = await generateVideo({ imageBase64: session.videoStillBase64, prompt, duration: 6 });
          const hudVideo = await applyVideoHud(result.buffer, session, tier);
          session.generatedVideos = session.generatedVideos || [];
          session.generatedVideos.push({ buffer: hudVideo, sceneId, cameraId: defaultCam });
          session.videoBuffer = hudVideo;
          session.videoPresetId = defaultCam;
          session.videoViewIndex = session.generatedVideos.length - 1;
          session.videoGenRegens = (session.videoGenRegens || 0) + 1;
          await incrementUsage('group', chatId, 'video_regens');
          if (autoProgress) await autoProgress.stop('success');
          if (autoStatus) { try { await getAdapter().deleteMessage(chan(chatId), String(autoStatus.message_id)); } catch (_) {} }
          await sendVideoPreview(bot, chatId, session, tier);
        } catch (err) {
          console.error('[WIZARD-VIDEO] Free auto-video failed:', err.message);
          if (autoProgress) await autoProgress.stop('fail');
          if (autoStatus) { try { await getAdapter().deleteMessage(chan(chatId), String(autoStatus.message_id)); } catch (_) {} }
          await getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ Video generation failed. Skipping.' }).catch(e => console.error('[TG-SEND]', e.message));
          const nt3 = getNextTier(tier, session.tiersActive); if (nt3) { session.currentTier = nt3; await showTierPreview(bot, chatId, userId, session); }
          else await finishWizard(bot, chatId, userId, session);
        }
        return;
      }
      console.log(`[WIZARD-VIDEO] Camera buttons: ${buttons.length} rows`);

      await getAdapter().sendAnnouncement(chan(chatId), { text: '🎬 <b>Pick a camera direction:</b>\n\n' +
          'This controls how the image animates into a video clip.\n' +
          '⭐ = optimal for this scene | 🎯 = recommended for your image', raw: true, actions: compatActionsFromInlineKeyboard(buttons) });
      return;
    }

    } catch (err) {
      console.error('[WIZARD-VIDEO] vidstill_ handler CRASHED:', err.message, err.stack);
      await getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ Video approval failed. Continuing with static art.' }).catch(e => console.warn('[BUYBOT] video error msg failed:', e.message));
    }
    return;
  }

  // ── Locked camera direction ──
  // ── Premium custom camera text input ──
  if (data.startsWith('vcam_custom:')) {
    const parts = data.split(':');
    const sceneId = parts[1];
    const tier = parseInt(parts[2]);
    const session = wizardSessions.get(wizKey);
    if (!session) return getAdapter().replyEphemeral(asInteraction(query), { text: 'Session expired.', raw: true });

    await getAdapter().dismissInteraction(asInteraction(query));
    session.waitingForCustomCamera = { sceneId, tier };
    await getAdapter().sendAnnouncement(chan(chatId), { text: '✍️ Type your custom camera direction (e.g. "slow zoom into the mascot\'s face with lens flare"):' });
    return;
  }

  // ── Still frame gallery navigation ──
  if (data.startsWith('stillnav_')) {
    const parts = data.split('_');
    const dir = parts[1];
    const tier = parseInt(parts[2]);
    const session = wizardSessions.get(wizKey);
    if (!session) return getAdapter().replyEphemeral(asInteraction(query), { text: 'Session expired.', raw: true });

    const stills = session.videoStills || [];
    let idx = session.videoStillViewIndex || 0;
    if (dir === 'prev' && idx > 0) idx--;
    if (dir === 'next' && idx < stills.length - 1) idx++;
    session.videoStillViewIndex = idx;
    session.videoStillBase64 = stills[idx];

    await getAdapter().dismissInteraction(asInteraction(query));
    await sendStillPreview(bot, chatId, session, tier);
    return;
  }

  // ── Video gallery navigation ──
  if (data.startsWith('vidnav_')) {
    const parts = data.split('_');
    const dir = parts[1]; // prev or next
    const tier = parseInt(parts[2]);
    const session = wizardSessions.get(wizKey);
    if (!session) return getAdapter().replyEphemeral(asInteraction(query), { text: 'Session expired.', raw: true });

    const videos = session.generatedVideos || [];
    let idx = session.videoViewIndex || 0;
    if (dir === 'prev' && idx > 0) idx--;
    if (dir === 'next' && idx < videos.length - 1) idx++;
    session.videoViewIndex = idx;
    session.videoBuffer = videos[idx]?.buffer;
    session.videoPresetId = videos[idx]?.cameraId;

    await getAdapter().dismissInteraction(asInteraction(query));
    await sendVideoPreview(bot, chatId, session, tier);
    return;
  }

  // ── Buy video regen pack ──
  if (data.startsWith('vidregen_buy_')) {
    const tier = parseInt(data.replace('vidregen_buy_', ''));
    const session = wizardSessions.get(wizKey);
    await getAdapter().dismissInteraction(asInteraction(query));

    await sendPaymentInstructions(bot, chatId, {
      productName: 'Video Regen Pack (3 regens)',
      amount: 0.1,
      description: '3 extra video regens. Use them anytime — they never expire.',
      wizKey,
      returnStep: 'video_preview',
      returnData: { userId, tier },
    });
    return;
  }

  if (data.startsWith('vlock:')) {
    const reason = data.replace('vlock:', '');

    if (reason === 'regens') {
      return getAdapter().replyEphemeral(asInteraction(query), { text: '🔒 Out of regens! Use /upgrade to get more.', raw: true });
    }

    await getAdapter().dismissInteraction(asInteraction(query));
    await getAdapter().sendAnnouncement(chan(chatId), { text: `🔒 This feature requires ${reason} tier.\n\n💎 Use /upgrade to unlock!` });
    return;
  }

  // ── Camera direction chosen → generate video ──
  if (data.startsWith('vcam:')) {
    const parts = data.split(':');
    const cameraId = parts[1];
    const sceneId = parts[2];
    const tier = parseInt(parts[3]);
    const session = wizardSessions.get(wizKey);
    if (!session) return getAdapter().replyEphemeral(asInteraction(query), { text: 'Session expired.', raw: true });

    // Dedup: ignore double-clicks while a gen is already in flight
    if (session.videoGenerating) {
      return getAdapter().replyEphemeral(asInteraction(query), { text: '⏳ Already generating — hang tight...', raw: true });
    }

    await getAdapter().dismissInteraction(asInteraction(query));

    // Check video gen limit — persisted daily limit (survives wizard restarts)
    if (!isWhitelisted(userId)) {
      const vidCheck = await checkLimit('group', chatId, session.subscriptionTier || 'free', 'videoRegens');
      if (!vidCheck.allowed) {
        await getAdapter().sendAnnouncement(chan(chatId), { text: `⚠️ Daily video limit reached (${vidCheck.current}/${vidCheck.limit}).\n` +
          `Resets at midnight UTC.\n\n💎 Upgrade for more: /upgrade` }).catch(e => console.warn('[BUYBOT] video limit msg failed:', e.message));
        return;
      }
    }

    session.videoGenerating = true;
    const statusMsg = await getAdapter().sendAnnouncement(chan(chatId), { text: '🎬 Generating your video alert...', raw: true }) // TODO: verify Markdown→HTML rendering;
    const progress = startProgressBar(bot, { chatId, messageId: statusMsg.message_id }, {
      title: '🎬 Generating your video alert',
      expectedSeconds: 150,
      stages: pickVideoStages(),
    });

    try {
      // Scan image for context
      let scanData = null;
      try {
        scanData = await scanImageIntelligent(session.videoStillBase64);
      } catch (e) {
        console.error('[WIZARD-VIDEO] Scan for video prompt failed:', e.message);
      }

      const tokenData = { mascotDescription: session.mascotDescription, mascotType: session.mascotType, ticker: session.ticker };
      const prompt = buildVideoPrompt(sceneId, tier, cameraId, scanData, tokenData);

      const result = await generateVideo({
        imageBase64: session.videoStillBase64,
        prompt,
        duration: 6,
      });

      const hudVideo2 = await applyVideoHud(result.buffer, session, tier);
      session.generatedVideos = session.generatedVideos || [];
      session.generatedVideos.push({ buffer: hudVideo2, sceneId, cameraId });
      session.videoBuffer = hudVideo2;
      session.videoPresetId = cameraId;
      session.videoViewIndex = session.generatedVideos.length - 1;
      session.videoGenRegens = (session.videoGenRegens || 0) + 1;
      await incrementUsage('group', chatId, 'video_regens');
      await progress.stop('success');
      getAdapter().deleteMessage(chan(chatId), String(statusMsg.message_id)).catch(() => {});
      await sendVideoPreview(bot, chatId, session, tier);
    } catch (err) {
      console.error('[WIZARD-VIDEO] Video generation failed:', err.message);
      await progress.stop('fail');
      try { await getAdapter().deleteMessage(chan(chatId), String(statusMsg.message_id)); } catch (_) {}
      await getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ Video generation temporarily unavailable. Please try again in a moment.', actions: compatActionsFromInlineKeyboard([[
              { text: '🔄 Try Again', callback_data: `vcam:${cameraId}:${sceneId}:${tier}` },
              { text: '⏭ Skip Video', callback_data: `vidoffer_skip_${tier}` },
            ]]) }).catch(err => console.error('[TG-SEND]', err.message));
    } finally {
      session.videoGenerating = false;
    }
    return;
  }

  // ── Video confirm: approve → store and continue ──
  if (data.startsWith('vidconf_')) {
    const parts = data.split('_');
    const action = parts[1]; // approve, newdir, startover
    const tier = parseInt(parts[2]);
    const session = wizardSessions.get(wizKey);
    if (!session) return getAdapter().replyEphemeral(asInteraction(query), { text: 'Session expired.', raw: true });

    await getAdapter().dismissInteraction(asInteraction(query));

    // New Direction — go back to camera picker with same still frame
    if (action === 'newdir') {
      const subTier = session.subscriptionTier || 'free';
      const sceneId = session.videoSceneId || 'button_slam';
      const buttons = getCameraButtons(sceneId, tier, subTier, []);
      if (!buttons) {
        await getAdapter().sendAnnouncement(chan(chatId), { text: '🆓 Free tier has one camera direction. Upgrade for more options!' }).catch(e => console.error('[TG-SEND]', e.message));
      } else {
        await getAdapter().sendAnnouncement(chan(chatId), { text: '🎬 <b>Pick a different camera direction:</b>', raw: true, actions: compatActionsFromInlineKeyboard(buttons) });
      }
      return;
    }

    // Start Over — go back to scene picker (costs 1 still regen)
    if (action === 'startover') {
      const startLimits = getRegenLimits(session.subscriptionTier || 'free');
      const regensUsed = session.videoStillRegens || 0;
      if (regensUsed >= startLimits.videoStills) {
        await getAdapter().sendAnnouncement(chan(chatId), { text: `⚠️ No still regens remaining (${startLimits.videoStills}/${startLimits.videoStills} used). Approve your current video or skip.` }).catch(e => console.error('[TG-SEND]', e.message));
        return;
      }
      // Reset video state and re-enter video flow
      delete session.videoStillBase64;
      delete session.videoBuffer;
      session.formatChosenForTier[tier] = undefined; // re-trigger format choice
      session.currentTier = tier;
      await showTierPreview(bot, chatId, userId, session);
      return;
    }

    // Approve — store the video
    try {
      await storeVideo({
        groupId: session.groupChatId || String(chatId),
        tokenAddress: session.contractAddress || session.ticker,
        tier,
        directionPreset: session.videoPresetId,
        videoBuffer: session.videoBuffer,
        duration: 6,
      });

      // Update buybot_config video_tiers
      const groupId = session.groupChatId || String(chatId);
      const { data: config } = await supabase.from('buybot_config')
        .select('video_tiers')
        .eq('group_id', groupId)
        .single();
      const tiers = config?.video_tiers || [];
      if (!tiers.includes(tier)) tiers.push(tier);
      await supabase.from('buybot_config')
        .update({ video_enabled: true, video_tiers: tiers })
        .eq('group_id', groupId);

      const subTier = session.subscriptionTier || 'free';
      const sceneLabel = session.videoSceneId ? session.videoSceneId.replace(/_/g, ' ') : 'auto';
      const camLabel = session.videoPresetId ? session.videoPresetId.replace(/_/g, ' ') : 'auto';

      let upsellBlock = '';
      if (subTier === 'free') {
        upsellBlock = '\n\n🔒 <b>Want more?</b>\n⭐ Standard: 6 scenes, choose your camera\n👑 Premium: All 9 scenes, custom cameras, Director mode\n→ /upgrade';
      } else if (subTier === 'standard') {
        upsellBlock = '\n\n👑 <b>Go Premium:</b> Custom camera directions, 5 regens/day\n→ /buybot upgrade';
      }

      const keyboard = [
        [{ text: '📺 Add video to more tiers', callback_data: `vidoffer_yes_${tier < 4 ? tier + 1 : 3}` }],
      ];
      if (subTier !== 'premium') {
        keyboard.push([{ text: '💎 Explore Premium', callback_data: 'sub_menu' }]);
      }

      await getAdapter().sendAnnouncement(chan(chatId), { text: `✅ <b>Video alert saved for Tier ${tier}!</b> 🎬\n` +
          `🎬 Scene: ${sceneLabel} | 📐 Camera: ${camLabel}` +
          upsellBlock, raw: true, actions: compatActionsFromInlineKeyboard(keyboard) });
    } catch (err) {
      console.error('[WIZARD-VIDEO] Store failed:', err.message);
      await getAdapter().sendAnnouncement(chan(chatId), { text: '⚠️ Failed to save video. Continuing setup.' }).catch(err => console.error('[TG-SEND]', err.message));
    }

    // Clean up video state + timeout
    clearTimeout(session.videoTimeout);
    delete session.videoStillBase64;
    delete session.videoBuffer;
    delete session.videoPresetId;
    session.videoStillRegens = 0;

    // Continue to next tier or finish
    const nextT = getNextTier(tier, session.tiersActive);
    if (nextT) {
      session.currentTier = nextT;
      await showTierPreview(bot, chatId, userId, session);
    } else {
      await finishWizard(bot, chatId, userId, session);
    }
    return;
  }

  // ── Skip all remaining previews → finish ──
  // ── Cancel payment — return to wizard ──
  if (data === 'bbwiz_cancel_payment') {
    pendingTxVerify.delete(`${chatId}_${userId}`);
    await getAdapter().editMessage(chan(chatId), String(query.message.message_id), { text: '↩️ Payment cancelled. Continuing on current plan.', raw: true });
    return getAdapter().dismissInteraction(asInteraction(query));
  }

  if (data === 'bbwiz_done') {
    const session = wizardSessions.get(wizKey);
    await getAdapter().dismissInteraction(asInteraction(query));
    await finishWizard(bot, chatId, userId, session);
    return;
  }

  // ── Reset confirm ──
  if (data.startsWith('bbwiz_reset_confirm_')) {
    const listingId = data.replace('bbwiz_reset_confirm_', '');
    await getAdapter().replyEphemeral(asInteraction(query), { text: '🔄 Resetting...', raw: true });

    // Clear art pool
    await supabase.from('buy_card_pool').delete().eq('listing_id', listingId);

    // Reset thresholds to defaults
    await supabase
      .from('buybot_config')
      .update({
        min_alert_usd: 5,
        tier2_threshold: 100,
        tier3_threshold: 1000,
        tier4_threshold: 5000,
        updated_at: new Date().toISOString(),
      })
      .eq('group_id', String(chatId));

    await getAdapter().editMessage(chan(chatId), String(query.message.message_id), { text: `✅ <b>Buybot reset complete!</b>\n\n` +
        `• Art pool cleared\n` +
        `• Thresholds reset to $5 / $100 / $1K / $5K\n` +
        `• Webhook still active\n\n` +
        `Run /buybot wizard to set up fresh.`, raw: true });
    return;
  }

  // ── Reset cancel ──
  if (data === 'bbwiz_reset_cancel') {
    await getAdapter().editMessage(chan(chatId), String(query.message.message_id), { text: '❌ Reset cancelled.', raw: true });
    return getAdapter().dismissInteraction(asInteraction(query));
  }
}

// ================================================================
// TIER ART PREVIEW — V2 with gallery, regen counter, upload, overlay
// ================================================================

function getRegenLimit(session) {
  return getStillRegenLimit(session.subscriptionTier || 'free');
}

// Send video preview with gallery navigation
// Send still frame preview with gallery navigation
async function sendStillPreview(bot, chatId, session, tier) {
  const stills = session.videoStills || [];
  const idx = session.videoStillViewIndex || 0;
  const current = stills[idx];
  if (!current) return;

  const limits = getRegenLimits(session.subscriptionTier || 'free');
  const regensLeft = Math.max(0, limits.videoStills - (session.videoStillRegens || 0));
  const subTier = session.subscriptionTier || 'free';

  const navRow = [];
  if (stills.length > 1) {
    if (idx > 0) navRow.push({ text: `◀️ ${idx}/${stills.length}`, callback_data: `stillnav_prev_${tier}` });
    if (idx < stills.length - 1) navRow.push({ text: `${idx + 2}/${stills.length} ▶️`, callback_data: `stillnav_next_${tier}` });
  }

  const regenBtn = regensLeft > 0
    ? [{ text: `🔄 Regenerate (${regensLeft} left)`, callback_data: `vidstill_regen_${tier}` }]
    : [];

  // Free: auto-assign camera, show "Generate Video" directly
  const approveText = subTier === 'free' ? '✅ Generate Video' : '✅ Use this frame → Pick camera';
  const approveCallback = subTier === 'free'
    ? `vcam:${getDefaultCamera(session.videoSceneId || 'button_slam')}:${session.videoSceneId || 'button_slam'}:${tier}`
    : `vidstill_approve_${tier}`;

  const keyboard = [];
  if (navRow.length) keyboard.push(navRow);
  keyboard.push([{ text: approveText, callback_data: approveCallback }]);
  if (regenBtn.length) keyboard.push(regenBtn);
  keyboard.push([{ text: '⏭ Skip video', callback_data: `vidoffer_skip_${tier}` }]);

  const countLabel = stills.length > 1 ? `🖼️ Still frame ${idx + 1} of ${stills.length}` : '🖼️ Video first frame';

  await getAdapter().sendAlertCard(chan(chatId), { image: { buffer: Buffer.from(current, 'base64'), filename: 'card.png', mimeType: 'image/png' }, caption: `${countLabel}\n🔄 ${regensLeft} still regens remaining`, actions: compatActionsFromInlineKeyboard(keyboard) });
}

async function sendVideoPreview(bot, chatId, session, tier) {
  const videos = session.generatedVideos || [];
  const idx = session.videoViewIndex || 0;
  const current = videos[idx];
  if (!current) return;

  const limits = getRegenLimits(session.subscriptionTier || 'free');
  const stillRegensLeft = Math.max(0, limits.videoStills - (session.videoStillRegens || 0));
  const videoRegensLeft = Math.max(0, limits.videoRegens - (session.videoGenRegens || 0));

  const navRow = [];
  if (videos.length > 1) {
    if (idx > 0) navRow.push({ text: `◀️ ${idx}/${videos.length}`, callback_data: `vidnav_prev_${tier}` });
    if (idx < videos.length - 1) navRow.push({ text: `${idx + 2}/${videos.length} ▶️`, callback_data: `vidnav_next_${tier}` });
  }

  const newDirBtn = videoRegensLeft > 0
    ? { text: `🔄 New Direction (${videoRegensLeft} left)`, callback_data: `vidconf_newdir_${tier}` }
    : { text: '🔄 New Direction — 🔒', callback_data: 'vlock:regens' };
  const startOverBtn = stillRegensLeft > 0
    ? { text: `🎬 Start Over (${stillRegensLeft} left)`, callback_data: `vidconf_startover_${tier}` }
    : { text: '🎬 Start Over — 🔒', callback_data: 'vlock:regens' };

  const keyboard = [];
  if (navRow.length) keyboard.push(navRow);
  keyboard.push([{ text: '✅ Use this one', callback_data: `vidconf_approve_${tier}` }]);
  keyboard.push([newDirBtn]);
  keyboard.push([startOverBtn]);
  keyboard.push([{ text: '🛒 Buy 3 more regens (0.1 SOL)', callback_data: `vidregen_buy_${tier}` }]);
  keyboard.push([{ text: '❌ Skip Video', callback_data: `vidoffer_skip_${tier}` }]);

  const countLabel = videos.length > 1 ? `🎬 Video ${idx + 1} of ${videos.length}` : '🎬 Video preview';

  await getAdapter().sendAlertCard(chan(chatId), { image: { buffer: current.buffer, filename: 'video.mp4', mimeType: 'video/mp4' }, caption: `${countLabel}\n🔄 Regens: ${videoRegensLeft} video | ${stillRegensLeft} still remaining`, actions: compatActionsFromInlineKeyboard(keyboard), extraOpts: { supports_streaming: true } });
}

function getThresholdVal(session, tier) {
  return session.thresholds
    ? [session.thresholds.min_alert_usd, session.thresholds.tier2_threshold, session.thresholds.tier3_threshold, session.thresholds.tier4_threshold][tier - 1]
    : [5, 100, 1000, 5000][tier - 1];
}

async function compositePreview(base64, ticker, tier, listingId, thresholds) {
  try {
    const result = await renderPreviewCard({ artBase64: base64, ticker, tier, listingId, thresholds });
    return result.image; // Buffer
  } catch (e) {
    console.error('[WIZARD] Preview composite failed:', e.message);
    return Buffer.from(base64, 'base64'); // fallback to raw
  }
}

// ================================================================
// TEXT CONFIG STEP — shown between thresholds and art preview
// ================================================================

async function showTextConfigStep(bot, chatId, userId, session) {
  const tier = session.textStep;
  const activeTiers = getActiveTierList(session.tiersActive || 4);

  if (!tier || !activeTiers.includes(tier)) {
    // All tiers configured — save to DB and move to art preview
    session.step = 'art_preview';
    session.currentTier = getFirstTier(session.tiersActive || 4);

    const groupId = session.groupChatId || String(chatId);
    await supabase.from('buybot_config').update({
      text_enabled_t1: session.textEnabled[1] ?? true,
      text_enabled_t2: session.textEnabled[2] ?? true,
      text_enabled_t3: session.textEnabled[3] ?? true,
      text_enabled_t4: session.textEnabled[4] ?? true,
      text_mode_t1: session.textMode[1] || 'pool',
      text_mode_t2: session.textMode[2] || 'pool',
      text_mode_t3: session.textMode[3] || 'pool',
      text_mode_t4: session.textMode[4] || 'pool',
      custom_text_t1: session.customText[1] || null,
      custom_text_t2: session.customText[2] || null,
      custom_text_t3: session.customText[3] || null,
      custom_text_t4: session.customText[4] || null,
      updated_at: new Date().toISOString(),
    }).eq('group_id', groupId);

    await getAdapter().sendAnnouncement(chan(chatId), { text: `✅ <b>Text config saved!</b>\n\n⏳ Generating Tier ${session.currentTier} preview — 15-30 seconds...\n<i>AI art may vary — regen for a different result.</i>`, raw: true });
    await showTierPreview(bot, chatId, userId, session);
    return;
  }

  const tierEmoji = getTierEmoji(tier);
  const tierLabel = getTierLabel(tier);
  const subTier = session.subscriptionTier || 'free';

  const buttons = [
    [
      { text: '✅ Text ON', callback_data: `bbwiz_texton_${tier}` },
      { text: '❌ Text OFF', callback_data: `bbwiz_textoff_${tier}` },
    ],
  ];

  await getAdapter().sendAnnouncement(chan(chatId), { text: `📝 <b>Text Config — ${tierEmoji} Tier ${tier} (${tierLabel})</b>\n\n` +
      `When text is ON, your buy cards will show text like "NEW BUY" or "WHALE ALERT" baked into the art.\n\n` +
      `Show text on Tier ${tier} buy cards?`, raw: true, actions: compatActionsFromInlineKeyboard(buttons) });
}

async function handleCustomTextInput(bot, msg) {
  const key = getWizardKey(msg.chat.id, msg.from.id);
  const session = wizardSessions.get(key);
  if (!session || !session.waitingForCustomText) return false;

  const tier = session.waitingForCustomText;
  const text = (msg.text || '').trim().toUpperCase();

  if (text.length === 0 || text.length > 20) {
    await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: '⚠️ Text must be 1-20 characters. Try again:' });
    return true;
  }

  session.customText[tier] = text;
  delete session.waitingForCustomText;
  session.textStep = getNextActiveTier(tier, session.tiersActive || 4);

  await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: `✅ Custom text set: "${text}" for Tier ${tier}` });
  await showTextConfigStep(bot, msg.chat.id, msg.from.id, session);
  return true;
}

function getNextActiveTier(currentTier, tiersActive) {
  const tiers = getActiveTierList(tiersActive);
  const idx = tiers.indexOf(currentTier);
  return idx >= 0 && idx < tiers.length - 1 ? tiers[idx + 1] : null;
}

// Show the initial tier step (pull from pool or prompt to generate)
async function showTierPreview(bot, chatId, userId, session) {
  const tier = session.currentTier;
  const ticker = session.ticker;
  const tierEmoji = getTierEmoji(tier);
  const tierLabel = getTierLabel(tier);
  const thresholdVal = getThresholdVal(session, tier);
  const regenLimit = getRegenLimit(session);
  const regensUsed = session.regensUsed[tier] || 0;
  const regensLeft = regenLimit - regensUsed;
  const tierProgress = `(Tier ${tier} of ${session.tiersActive})`;

  // On video-eligible tiers, offer format choice with video guide
  const subTier = session.subscriptionTier || 'free';
  // Video gating: free=highest tier only, standard/premium=any tier
  const grpTierForVideo = await getGroupTier(chatId);
  const videoEligible = isVideoEligibleTier(tier, session.tiersActive, grpTierForVideo);
  console.log(`[WIZARD] showTierPreview T${tier} | tiersActive=${session.tiersActive} | grpTier=${grpTierForVideo} | videoEligible=${videoEligible} | formatChosen=${session.formatChosenForTier?.[tier]}`);

  if (videoEligible && !session.formatChosenForTier?.[tier]) {
    // Check if video already exists for this tier
    let hasExistingVideo = false;
    try {
      const { data: vidCheck } = await supabase
        .from('buybot_videos')
        .select('id')
        .eq('group_id', session.groupChatId || String(chatId))
        .eq('token_address', session.contractAddress || session.ticker)
        .eq('tier', tier)
        .limit(1);
      hasExistingVideo = !!(vidCheck && vidCheck.length > 0);
    } catch (_) {}

    if (hasExistingVideo) {
      // Video already set — offer to keep or replace
      const nextT = getNextTier(tier, session.tiersActive);
      const nextLabel = nextT ? `Continue to Tier ${nextT}` : 'Finish Setup';
      await getAdapter().sendAnnouncement(chan(chatId), { text: `${tierEmoji} <b>Tier ${tier} — ${tierLabel}</b> ${tierProgress}\n` +
          `Triggers on buys of <b>$${thresholdVal}+</b>\n\n` +
          `🎬 <b>Video: ✅ Already set!</b>\n` +
          `Your video alert is ready for this tier.\n\n` +
          `Keep it or make a new one?`, raw: true, actions: compatActionsFromInlineKeyboard([
              [{ text: `✅ Keep Video — ${nextLabel}`, callback_data: nextT ? `bbwiz_skip_${tier}` : 'bbwiz_done' }],
              [{ text: '🎬 Generate New', callback_data: `vidoffer_yes_${tier}` }, { text: '📤 Upload Video', callback_data: `bbwiz_uploadvid_${tier}` }],
              [{ text: '🖼️ Switch to Static Image', callback_data: `bbwiz_staticart_${tier}` }],
            ]) });
      return;
    }

    const videoNote = grpTierForVideo === 'free'
      ? `\n\n<i>Free plan: video on highest tier only. /upgrade for all tiers.</i>`
      : '';
    await getAdapter().sendAnnouncement(chan(chatId), { text: `${tierEmoji} <b>Tier ${tier} — ${tierLabel}</b> ${tierProgress}\n` +
        `Triggers on buys of <b>$${thresholdVal}+</b>\n\n` +
        `🎬 <b>Video Buy Alerts</b>\n\n` +
        `This tier can play a 6-second cinematic video clip instead of a static image when a big buy hits.${videoNote}\n\n` +
        `🆓 <b>Free tier includes:</b>\n` +
        `- 💰 Button Slam scene (auto-assigned)\n` +
        `- 📐 Best camera angle (auto-assigned)\n` +
        `- 5 still frame regens to nail the opening shot\n` +
        `- 1 video generation\n\n` +
        (subTier === 'free' ?
          `⭐ <b>Standard unlocks:</b> 6 scenes, 3 cameras, scene picker\n` +
          `👑 <b>Premium unlocks:</b> All 9 scenes, custom cameras, Director mode` :
          subTier === 'standard' ?
            `⭐ <b>You have Standard:</b> 6 scenes, 3 cameras, scene picker\n` +
            `👑 <b>Premium unlocks:</b> All 9 scenes, custom cameras, Director mode` :
            `👑 <b>You have Premium:</b> All 9 scenes, custom cameras, Director mode`
        ), raw: true, actions: compatActionsFromInlineKeyboard([
            [{ text: '🎬 Try Video Alert' + (subTier === 'free' ? ' (free)' : ''), callback_data: `vidoffer_yes_${tier}` }],
            [{ text: '📤 Upload Video', callback_data: `bbwiz_uploadvid_${tier}` }],
            [{ text: '🖼️ Static Image', callback_data: `bbwiz_staticart_${tier}` }],
            [{ text: '⏭ Skip this tier', callback_data: `bbwiz_skip_${tier}` }],
          ]) });
    return;
  }

  // Try to pull existing card from pool
  let existing = null;
  try {
    const { data } = await supabase
      .from('buy_card_pool')
      .select('id, image_base64')
      .eq('listing_id', session.listingId)
      .eq('tier', tier)
      .eq('active', true)
      .limit(1);
    existing = data?.[0] || null;
  } catch (e) { console.warn('[BUYBOT] pool entry fetch:', e.message); }

  if (existing?.image_base64) {
    // Store it in tier images
    session.tierImages[tier] = [{ base64: existing.image_base64, prompt: null, poolEntryId: existing.id }];
    session.tierSelected[tier] = 0;

    const imgBuffer = await compositePreview(existing.image_base64, ticker, tier, session.listingId, session.thresholds);

    // Pool capacity
    const { getPoolCounts } = require('./buybot-art');
    const poolCounts = await getPoolCounts(supabase, session.listingId);
    const poolCount = poolCounts[tier] || 0;
    const poolMax = getPoolLimit(session.subscriptionTier || 'free', 'image');

    // Check for existing video on this tier
    let videoStatus = '';
    try {
      const { data: vidCheck } = await supabase
        .from('buybot_videos')
        .select('id')
        .eq('group_id', session.groupChatId || String(chatId))
        .eq('token_address', session.contractAddress || session.ticker)
        .eq('tier', tier)
        .limit(1)
        .single();
      if (vidCheck) videoStatus = '\n🎬 Video: ✅ Set';
    } catch (_) {}

    const caption =
      `${tierEmoji} <b>Tier ${tier} — ${tierLabel}</b> ${tierProgress}\n` +
      `Triggers on buys of <b>$${thresholdVal}+</b>\n\n` +
      `📦 From your existing art pool\n` +
      `🎨 Pool: ${poolCount}/${poolMax} slots filled${videoStatus}\n` +
      `🔄 ${regensLeft}/${regenLimit} regens remaining`;

    const uploadAllowed = true;
    const actionRow = [
      { text: '🔥 Looks good!', callback_data: `bbwiz_good_${tier}` },
      { text: '🔄 Regenerate', callback_data: `bbwiz_regen_${tier}` },
    ];
    const navRow = [
      ...(uploadAllowed ? [{ text: '📤 Upload', callback_data: `bbwiz_upload_${tier}` }] : []),
      { text: '⏭ Skip', callback_data: `bbwiz_skip_${tier}` },
      { text: '✅ Finish', callback_data: 'bbwiz_done' },
    ];

    // If pool is already full, skip straight to next tier
    if (poolCount >= poolMax) {
      await getAdapter().sendAnnouncement(chan(chatId), { text: `${tierEmoji} <b>Tier ${tier} — ${tierLabel}</b> ${tierProgress}\n` +
        `🎨 Pool: ${poolCount}/${poolMax} — full!${videoStatus}\n\n` +
        `Use <code>/buybot art</code> to generate more or <code>/buybot manage</code> to swap/remove cards.`, raw: true });
      await advanceOrFinish(bot, chatId, userId, session, tier);
      return;
    }

    await getAdapter().sendAlertCard(chan(chatId), { image: { buffer: imgBuffer, filename: 'card.png', mimeType: 'image/png' }, caption, actions: compatActionsFromInlineKeyboard([actionRow, navRow]) });
    return;
  }

  // No existing card — auto-generate first one
  console.log(`[WIZARD] showTierPreview T${tier} — empty pool, auto-generating first card`);
  await getAdapter().sendAnnouncement(chan(chatId), { text: `${tierEmoji} <b>Tier ${tier} — ${tierLabel}</b> ${tierProgress}\n` +
      `Triggers on buys of <b>$${thresholdVal}+</b>\n\n` +
      `🎨 Generating your first buy card...\n` +
      `<i>This takes 20-30 seconds.</i>`, raw: true });
  await generateAndShowTier(bot, chatId, userId, session, { skipCooldown: true });
}

// Generate a new image and show it with regen counter
async function generateAndShowTier(bot, chatId, userId, session, { skipCooldown = false } = {}) {
  const tier = session.currentTier;
  const ticker = session.ticker;
  const tierEmoji = getTierEmoji(tier);
  const tierLabel = getTierLabel(tier);
  const thresholdVal = getThresholdVal(session, tier);
  const regenLimit = getRegenLimit(session);
  const tierProgress = `(Tier ${tier} of ${session.tiersActive})`;

  // Cooldown check — prevent rapid-fire spam (skip for auto-fill)
  if (!skipCooldown && isStillOnCooldown(chatId)) {
    const secs = getStillCooldownRemaining(chatId);
    await getAdapter().sendAnnouncement(chan(chatId), { text: `⏳ Please wait ${secs}s before regenerating.` }).catch(() => {});
    return;
  }

  // Check regen limit
  const regensUsed = session.regensUsed[tier] || 0;
  if (regensUsed >= regenLimit) {
    // Out of regens — show gallery if they have multiple images
    const images = session.tierImages[tier] || [];
    if (images.length > 1) {
      await showGalleryImage(bot, chatId, session, tier, 0);
    } else {
      await getAdapter().sendAnnouncement(chan(chatId), { text: `⚠️ No regens remaining for Tier ${tier}. Use the current card or upload your own.` });
    }
    return;
  }

  const statusMsg = await getAdapter().sendAnnouncement(chan(chatId), { text: `🎨 Generating ${tierEmoji} Tier ${tier} preview for $${ticker}...`, raw: true }) // TODO: verify Markdown→HTML rendering;
  const tierProgressBar = startProgressBar(bot, { chatId, messageId: statusMsg.message_id }, {
    title: `🎨 Generating ${tierEmoji} Tier ${tier} preview for $${ticker}`,
    expectedSeconds: 20,
    stages: pickImageStages(),
  });

  try {
    const textConfig = {
      subscriptionTier: session.subscriptionTier || 'free',
      text_enabled_t1: session.textEnabled?.[1] ?? true,
      text_enabled_t2: session.textEnabled?.[2] ?? true,
      text_enabled_t3: session.textEnabled?.[3] ?? true,
      text_enabled_t4: session.textEnabled?.[4] ?? true,
      text_mode_t1: session.textMode?.[1] || 'pool',
      text_mode_t2: session.textMode?.[2] || 'pool',
      text_mode_t3: session.textMode?.[3] || 'pool',
      text_mode_t4: session.textMode?.[4] || 'pool',
      custom_text_t1: session.customText?.[1] || null,
      custom_text_t2: session.customText?.[2] || null,
      custom_text_t3: session.customText?.[3] || null,
      custom_text_t4: session.customText?.[4] || null,
    };
    const prompt = await buildArtPrompt(session.mascotDescription, session.mascotType, tier, ticker, textConfig);
    console.log(`[BUYBOT-ART] Static T${tier} $${ticker} — logo: ${!!session.logoBase64}, mascot: ${session.mascotType || 'none'}`);
    const artPromise = generateArt(prompt, session.logoBase64, {
      call_site: 'buybot_art',
      caller_id: String(userId),
      caller_type: 'internal',
      endpoint: 'buybot:static_tier_preview',
      params: { listing_id: session.listingId, tier },
    });
    const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('Generation timed out after 60 seconds')), 60000));
    const base64 = await Promise.race([artPromise, timeoutPromise]);
    setStillCooldown(chatId);

    // Hold in session only — saved to pool on explicit approval
    session.tierImages[tier].push({ base64, prompt, poolEntryId: null, source: 'wizard', userId: String(userId) });
    session.tierSelected[tier] = session.tierImages[tier].length - 1;
    session.regensUsed[tier] = regensUsed + 1;

    await tierProgressBar.stop('success');
    try { await getAdapter().deleteMessage(chan(chatId), String(statusMsg.message_id)); } catch (e) { console.warn('[BUYBOT] delete status msg failed:', e.message); }

    const regensLeft = regenLimit - session.regensUsed[tier];
    const imgBuffer = await compositePreview(base64, ticker, tier, session.listingId, session.thresholds);
    const imageCount = session.tierImages[tier].length;

    // If out of regens, show gallery mode
    if (regensLeft === 0 && imageCount > 1) {
      await showGalleryImage(bot, chatId, session, tier, imageCount - 1);
      return;
    }

    // Pool capacity
    const { getPoolCounts } = require('./buybot-art');
    const poolCounts = await getPoolCounts(supabase, session.listingId);
    const poolCount = poolCounts[tier] || 0;
    const poolMax = getPoolLimit(session.subscriptionTier || 'free', 'image');

    const caption =
      `${tierEmoji} <b>Tier ${tier} — ${tierLabel}</b> ${tierProgress}\n` +
      `Triggers on buys of <b>$${thresholdVal}+</b>\n\n` +
      `✨ Freshly generated (${imageCount} total)\n` +
      `🎨 Pool: ${poolCount}/${poolMax} slots filled\n` +
      `🔄 ${regensLeft}/${regenLimit} regens remaining`;

    const uploadAllowed = true;
    const actionRow = [
      { text: '🔥 Looks good!', callback_data: `bbwiz_good_${tier}` },
      ...(regensLeft > 0 ? [{ text: '🔄 Regen', callback_data: `bbwiz_regen_${tier}` }] : []),
    ];
    const navRow = [
      ...(uploadAllowed ? [{ text: '📤 Upload', callback_data: `bbwiz_upload_${tier}` }] : []),
      { text: '⏭ Skip', callback_data: `bbwiz_skip_${tier}` },
      { text: '✅ Finish', callback_data: 'bbwiz_done' },
    ];

    await getAdapter().sendAlertCard(chan(chatId), { image: { buffer: imgBuffer, filename: 'card.png', mimeType: 'image/png' }, caption, actions: compatActionsFromInlineKeyboard([actionRow, navRow]) });
  } catch (err) {
    console.error(`[WIZARD] Art gen failed T${tier}:`, err.message);
    await tierProgressBar.stop('fail');
    try { await getAdapter().deleteMessage(chan(chatId), String(statusMsg.message_id)); } catch (e) { console.warn('[BUYBOT] delete status msg after error failed:', e.message); }

    // Don't count failed gens against regens
    const regensLeft = regenLimit - regensUsed;

    await getAdapter().sendAnnouncement(chan(chatId), { text: `❌ Generation failed — this doesn't count against your regens.\n🔄 ${regensLeft}/${regenLimit} regens remaining`, raw: true, // TODO: verify Markdown→HTML rendering
      actions: compatActionsFromInlineKeyboard([
        [
          ...(regensLeft > 0 ? [{ text: '🔄 Retry', callback_data: `bbwiz_regen_${tier}` }] : []),
          { text: '📤 Upload', callback_data: `bbwiz_upload_${tier}` },
        ],
        [
          { text: '⏭ Skip', callback_data: `bbwiz_skip_${tier}` },
          { text: '✅ Finish setup', callback_data: 'bbwiz_done' },
        ],
      ]),
    });
  }
}

// Show gallery view — navigate between generated images for a tier
async function showGalleryImage(bot, chatId, session, tier, idx) {
  const images = session.tierImages[tier] || [];
  if (!images.length) return;

  const ticker = session.ticker;
  const tierEmoji = getTierEmoji(tier);
  const tierLabel = getTierLabel(tier);
  const thresholdVal = getThresholdVal(session, tier);
  const tierProgress = `(Tier ${tier} of ${session.tiersActive})`;
  const regenLimit = getRegenLimit(session);
  const regensLeft = regenLimit - (session.regensUsed[tier] || 0);

  const current = images[idx];
  const imgBuffer = await compositePreview(current.base64, ticker, tier, session.listingId, session.thresholds);

  const caption =
    `${tierEmoji} <b>Tier ${tier} — ${tierLabel}</b> ${tierProgress}\n` +
    `Triggers on buys of <b>$${thresholdVal}+</b>\n\n` +
    `🖼 Image ${idx + 1} of ${images.length}\n` +
    `🔄 ${regensLeft}/${regenLimit} regens remaining`;

  const navButtons = [];
  if (idx > 0) navButtons.push({ text: `◀️ ${idx}/${images.length}`, callback_data: `bbwiz_nav_${tier}_${idx - 1}` });
  if (idx < images.length - 1) navButtons.push({ text: `${idx + 2}/${images.length} ▶️`, callback_data: `bbwiz_nav_${tier}_${idx + 1}` });

  const uploadAllowed = true;
  const keyboard = [];
  if (navButtons.length) keyboard.push(navButtons);
  keyboard.push([
    { text: '✅ Use this one', callback_data: `bbwiz_good_${tier}` },
    ...(regensLeft > 0 ? [{ text: '🔄 Regen', callback_data: `bbwiz_regen_${tier}` }] : []),
  ]);
  keyboard.push([
    ...(uploadAllowed ? [{ text: '📤 Upload', callback_data: `bbwiz_upload_${tier}` }] : []),
    { text: '⏭ Skip', callback_data: `bbwiz_skip_${tier}` },
  ]);

  await getAdapter().sendAlertCard(chan(chatId), { image: { buffer: imgBuffer, filename: 'card.png', mimeType: 'image/png' }, caption, actions: compatActionsFromInlineKeyboard(keyboard) });
}

// Advance to next tier or finish
// Video-eligible tiers: top 2 tiers (e.g. tiers 3 & 4 of 4)
function isVideoEligibleTier(tier, tiersActive, subscriptionTier = 'free') {
  if (subscriptionTier === 'premium') return true; // all tiers
  if (subscriptionTier === 'standard') return tier >= 3 || tier === tiersActive; // tier 3+ or highest
  // Free: highest tier only
  return tier === tiersActive;
}

async function advanceOrFinish(bot, chatId, userId, session, tier) {
  const { getPoolCounts } = require('./buybot-art');
  const poolCounts = await getPoolCounts(supabase, session.listingId);
  const poolCount = poolCounts[tier] || 0;
  const poolMax = getPoolLimit(session.subscriptionTier || 'free', 'image');
  const basePool = 4; // base pool size for all tiers
  const tierEmoji = getTierEmoji(tier);
  const nextT = getNextTier(tier, session.tiersActive);
  const nextLabel = nextT ? `Continue to Tier ${nextT}` : 'Finish Setup';

  if (poolCount < basePool) {
    // Under base pool — auto-generate next card
    await getAdapter().sendAnnouncement(chan(chatId), { text: `${tierEmoji} Card ${poolCount}/${basePool} saved! Generating next card...\n` +
      `<i>20-30 seconds.</i>`, raw: true });
    await generateAndShowTier(bot, chatId, userId, session, { skipCooldown: true });
    return;
  }

  if (poolCount === basePool && poolMax > basePool) {
    // Hit base pool on a paid tier — ask if they want more
    await getAdapter().sendAnnouncement(chan(chatId), { text: `${tierEmoji} <b>Base pool filled!</b> (${poolCount}/${poolMax})\n\n` +
      `Your plan allows up to ${poolMax} cards per tier for more variety.\n` +
      `You can add more now or come back anytime with <code>/buybot art</code>.`, raw: true, actions: compatActionsFromInlineKeyboard([
            [{ text: '🎨 Generate More', callback_data: `bbwiz_regen_${tier}` }],
            [{ text: `⏭ ${nextLabel}`, callback_data: nextT ? `bbwiz_skip_${tier}` : 'bbwiz_done' }],
          ]) });
    return;
  }

  if (poolCount < poolMax) {
    // Between base pool and max — keep generating but show progress
    await getAdapter().sendAnnouncement(chan(chatId), { text: `${tierEmoji} Card ${poolCount}/${poolMax} saved! Generating next card...\n` +
      `<i>20-30 seconds.</i>`, raw: true });
    await generateAndShowTier(bot, chatId, userId, session, { skipCooldown: true });
    return;
  }

  // Pool full — move to next tier
  if (nextT) {
    session.currentTier = nextT;
    await showTierPreview(bot, chatId, userId, session);
  } else {
    await finishWizard(bot, chatId, userId, session);
  }
}

// ================================================================
// FINISH WIZARD — Summary
// ================================================================

async function finishWizard(bot, chatId, userId, session) {
  const wizKey = getWizardKey(chatId, userId);
  wizardSessions.delete(wizKey);

  const ticker = session?.ticker || '???';
  const thresholds = session?.thresholds || { min_alert_usd: 5, tier2_threshold: 100, tier3_threshold: 1000, tier4_threshold: 5000 };

  // Activate buy alerts — wizard complete + save text config
  if (session?.listingId) {
    const groupId = session.groupChatId || chatId;
    await supabase
      .from('buybot_config')
      .update({
        wizard_completed: true,
        tiers_active: session.tiersActive || 4,
        text_enabled_t1: session.textEnabled?.[1] ?? true,
        text_enabled_t2: session.textEnabled?.[2] ?? true,
        text_enabled_t3: session.textEnabled?.[3] ?? true,
        text_enabled_t4: session.textEnabled?.[4] ?? true,
        text_mode_t1: session.textMode?.[1] || 'pool',
        text_mode_t2: session.textMode?.[2] || 'pool',
        text_mode_t3: session.textMode?.[3] || 'pool',
        text_mode_t4: session.textMode?.[4] || 'pool',
        custom_text_t1: session.customText?.[1] || null,
        custom_text_t2: session.customText?.[2] || null,
        custom_text_t3: session.customText?.[3] || null,
        custom_text_t4: session.customText?.[4] || null,
        updated_at: new Date().toISOString(),
      })
      .eq('group_id', String(groupId));
    console.log(`[WIZARD] wizard_completed = true for ${ticker} in group ${groupId}`);
  }

  await getAdapter().sendAnnouncement(chan(chatId), { text: `🚀 <b>Buy alerts are live for $${ticker}!</b>\n\n` +
      `<b>Your thresholds:</b>\n` +
      `${formatThresholds(thresholds)}\n\n` +
      `Every on-chain buy that hits a tier gets a cinematic AI art card posted right here.\n\n` +
      `<b>What's next:</b>\n` +
      `• <code>/buybot art</code> — Generate more art for your pool\n` +
      `• <code>/buybot threshold</code> — Fine-tune amounts\n` +
      `• <code>/raid setup</code> — Set up X raid campaigns\n` +
      `• <code>/buybot wizard</code> — Re-run this setup\n` +
      `• <code>/buybot status</code> — Check config anytime\n\n` +
      `💎 Want unlimited regens, priority queue, and exclusive themes? /upgrade to go Premium\n\n` +
      `Your community is about to see buys like never before 🔥`, raw: true, actions: compatActionsFromInlineKeyboard([
          [{ text: '💎 Explore Premium', callback_data: 'sub_menu' }],
        ]) });
}

// ================================================================
// CUSTOM THRESHOLD TEXT INPUT HANDLER
// ================================================================

async function handleCustomThresholdInput(bot, msg) {
  const key = `${msg.chat.id}_${msg.from.id}`;
  if (!pendingCustomThresholds.has(key)) return false;
  console.log(`[WIZARD] Custom threshold input received: key=${key} text="${msg.text}"`);

  const { ticker, wizKey } = pendingCustomThresholds.get(key);
  const session = wizardSessions.get(wizKey);
  const tiersActive = session?.tiersActive || 4;

  // Enforce tier count limit based on subscription
  const grpTier = await getGroupTier(msg.chat.id);
  const maxTiers = grpTier === 'free' ? 2 : (grpTier === 'standard' ? 3 : 4);
  const expectedCount = Math.min(tiersActive, maxTiers);

  const parts = msg.text.trim().split(/\s+/);

  if (parts.length !== expectedCount) {
    const example = expectedCount === 2 ? '`50 500`' : expectedCount === 3 ? '`25 250 1000`' : '`15 200 800 3000`';
    await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: `⚠️ Send exactly ${expectedCount} numbers separated by spaces.\nExample: ${example}`, raw: true }) // TODO: verify Markdown→HTML rendering;
    return true;
  }

  const nums = parts.map(n => sanitizeThreshold(n));
  if (nums.some(n => isNaN(n) || n <= 0)) {
    await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: '⚠️ All values must be positive numbers.', raw: true }) // TODO: verify Markdown→HTML rendering;
    return true;
  }

  // Enforce minimum threshold based on market cap
  const minThresh = session?.minThreshold || 1;
  if (nums[0] < minThresh) {
    await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: `⚠️ Minimum threshold for this token is <b>$${minThresh}</b>.\n\n` +
      `<i>Higher market cap tokens need higher minimums to prevent alert spam. ` +
      `This protects your group from being flooded with hundreds of small buy alerts per minute.</i>`, raw: true });
    return true;
  }

  for (let i = 0; i < nums.length - 1; i++) {
    if (nums[i] >= nums[i + 1]) {
      await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: '⚠️ Values must be ascending.', raw: true }) // TODO: verify Markdown→HTML rendering;
      return true;
    }
  }

  pendingCustomThresholds.delete(key);

  // Map values to threshold fields — only set tiers that are active
  const thresholds = {
    min_alert_usd: nums[0],
    tier2_threshold: nums[1] || 0,
    tier3_threshold: expectedCount >= 3 ? (nums[2] || 0) : 0,
    tier4_threshold: expectedCount >= 4 ? (nums[3] || 0) : 0,
  };

  // Save to DB
  await supabase
    .from('buybot_config')
    .update({ ...thresholds, tiers_active: expectedCount, updated_at: new Date().toISOString() })
    .eq('group_id', String(msg.chat.id));

  // Update wizard session
  if (session) {
    session.thresholds = thresholds;
    session.step = 'art_preview';
    session.currentTier = getFirstTier(session.tiersActive || 4);
  }

  // Transition to art preview
  await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: `✅ <b>Custom thresholds saved!</b>\n\n` +
      `${formatThresholds(thresholds)}\n\n` +
      `<b>Step 2 of 2 — Preview Your Buy Cards</b>\n\n` +
      `Let's see what each tier looks like...`, raw: true });

  if (session) {
    await showTierPreview(bot, msg.chat.id, msg.from.id, session);
  }

  return true;
}

// ================================================================
// UPLOAD PHOTO/VIDEO HANDLER
// ================================================================

async function handleWizardUpload(bot, msg) {
  const key = `${msg.chat.id}_${msg.from.id}`;
  if (!pendingUploads.has(key)) return false;

  const { ticker, tier, wizKey, type } = pendingUploads.get(key);

  // Video upload
  if (type === 'video') {
    pendingUploads.delete(key);
    const session = wizardSessions.get(wizKey);
    if (!session) {
      await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: '⚠️ Wizard session expired. Run /buybot wizard again.' });
      return true;
    }

    const video = msg.video || msg.document;
    if (!video) {
      await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: '⚠️ Please send a video file (MP4).' });
      pendingUploads.set(key, { ticker, tier, wizKey, type: 'video', expiresAt: Date.now() + 10 * 60 * 1000 });
      return true;
    }

    // Validate size (20MB max)
    if (video.file_size > 20 * 1024 * 1024) {
      await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: '⚠️ Video too large. Max 20MB.' });
      pendingUploads.set(key, { ticker, tier, wizKey, type: 'video', expiresAt: Date.now() + 10 * 60 * 1000 });
      return true;
    }

    try {
      const file = await getAdapter()._bot.getFile(video.file_id); // TODO Phase 2: adapter.downloadAttachment() needed
      const fileUrl = `https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`;
      const response = await fetch(fileUrl);
      const videoBuffer = Buffer.from(await response.arrayBuffer());

      // Store the video
      await storeVideo({
        groupId: session.groupChatId || String(msg.chat.id),
        tokenAddress: session.contractAddress || session.ticker,
        tier,
        directionPreset: 'uploaded',
        videoBuffer,
        duration: video.duration || 6,
      });

      // Update buybot_config video_tiers
      const groupId = session.groupChatId || String(msg.chat.id);
      const config = await getBuybotConfig(groupId, session.contractAddress, 'video_tiers');
      const tiers = config?.video_tiers || [];
      if (!tiers.includes(tier)) tiers.push(tier);
      await supabase.from('buybot_config')
        .update({ video_enabled: true, video_tiers: tiers })
        .eq('group_id', groupId);

      await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: `✅ <b>Video uploaded for Tier ${tier}!</b>\n\n🎬 Your video will play when a $${getThresholdVal(session, tier)}+ buy hits.`, raw: true });

      // Advance to next tier or finish
      const nextT = getNextTier(tier, session.tiersActive);
      if (nextT) {
        session.currentTier = nextT;
        await showTierPreview(bot, msg.chat.id, msg.from.id, session);
      } else {
        await finishWizard(bot, msg.chat.id, msg.from.id, session);
      }
    } catch (e) {
      console.error('[WIZARD] Video upload failed:', e.message);
      await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: '⚠️ Video upload failed. Try again or use AI generation.' });
    }
    return true;
  }
  pendingUploads.delete(key);

  const session = wizardSessions.get(wizKey);
  if (!session) {
    await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: '⚠️ Wizard session expired. Run /buybot wizard again.' });
    return true;
  }

  try {
    const photo = msg.photo[msg.photo.length - 1];
    const file = await getAdapter()._bot.getFile(photo.file_id); // TODO Phase 2: adapter.downloadAttachment() needed
    const fileUrl = `https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`;

    const response = await fetch(fileUrl);
    const arrayBuffer = await response.arrayBuffer();
    const base64 = Buffer.from(arrayBuffer).toString('base64');

    // Composite under buy card overlay via sharp
    const imgBuffer = await compositePreview(base64, ticker, tier, session.listingId, session.thresholds);
    const tierEmoji = getTierEmoji(tier);
    const tierLabel = getTierLabel(tier);

    // Show composited preview
    await getAdapter().sendAlertCard(chan(msg.chat.id), { image: { buffer: imgBuffer, filename: 'card.png', mimeType: 'image/png' }, caption: `${tierEmoji} <b>Tier ${tier} — ${tierLabel}</b>\n\n📤 Your uploaded art — here's how it'll look as a buy card.\n\n✅ Auto-accepted! Moving to next tier...` });

    // Auto-save to pool immediately (it's their image, they chose it)
    try {
      await supabase.from('buy_card_pool').insert({
        listing_id: session.listingId,
        tier,
        media_type: 'image',
        image_base64: base64,
        source: 'wizard_upload',
        active: true,
        admin_approved: true,
        created_by_user_id: String(msg.from.id),
      });
      console.log(`[WIZARD] Upload auto-saved to pool for T${tier}`);
    } catch (e) {
      console.error('[WIZARD] Upload pool save failed:', e.message);
    }

    // Auto-advance to next tier
    const nextT = getNextTier(tier, session.tiersActive);
    if (nextT) {
      session.currentTier = nextT;
      await showTierPreview(bot, msg.chat.id, msg.from.id, session);
    } else {
      await finishWizard(bot, msg.chat.id, msg.from.id, session);
    }
  } catch (e) {
    console.error('[WIZARD] Upload failed:', e.message);
    await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: '⚠️ Failed to process image. Try again or skip.' }).catch(err => console.error('[TG-SEND]', err.message));
  }

  return true;
}

// ================================================================
// DM DEEP-LINK WIZARD START
// Triggered by /start bbwiz_{groupId}_{tokenAddress}
// ================================================================

async function handleWizardDeepLink(bot, msg, groupId, tokenAddress) {
  const userId = msg.from.id;
  const dmChatId = msg.chat.id;

  console.log(`[WIZARD-DM] Deep link received: groupId=${groupId} tokenAddress=${tokenAddress} userId=${userId}`);

  // Verify user is admin of the group
  let admin = false;
  try {
    admin = await isGroupAdmin(bot, groupId, userId);
    console.log(`[WIZARD-DM] Admin check: ${admin}`);
  } catch (e) {
    console.error(`[WIZARD-DM] Admin check failed:`, e.message);
    // If admin check fails (bot not in group, etc), allow through — they clicked the button from the group
    admin = true;
  }
  if (!admin) {
    return getAdapter().sendAnnouncement(chan(dmChatId), { text: '⛔ Only group admins can run the buybot wizard.' });
  }

  // Find listing
  const { data: listing } = await supabase
    .from('token_listings')
    .select('id, token_ticker, mascot_description, mascot_type, logo_cached_base64')
    .eq('contract_address', tokenAddress)
    .in('status', ['active', 'low_score'])
    .single();

  console.log(`[WIZARD-DM] Listing lookup: ${listing ? listing.token_ticker : 'NOT FOUND'}`);

  if (!listing) {
    return getAdapter().sendAnnouncement(chan(dmChatId), { text: '⚠️ Token not found for this contract address.' });
  }

  const dmSubTier = await getGroupTier(groupId);

  const wizKey = getWizardKey(dmChatId, userId);
  wizardSessions.set(wizKey, {
    _createdAt: Date.now(),
    step: 'thresholds',
    ticker: listing.token_ticker,
    listingId: listing.id,
    groupChatId: String(groupId),
    mascotDescription: listing.mascot_description,
    mascotType: listing.mascot_type,
    logoBase64: listing.logo_cached_base64 || null,
    subscriptionTier: dmSubTier,
    thresholds: null,
    currentTier: 1,
    tiersActive: 4,
    tierImages: { 1: [], 2: [], 3: [], 4: [] },
    tierSelected: { 1: 0, 2: 0, 3: 0, 4: 0 },
    regensUsed: { 1: 0, 2: 0, 3: 0, 4: 0 },
    textEnabled: {},
    textMode: {},
    customText: {},
    textStep: 0,
  });

  return getAdapter().sendAnnouncement(chan(dmChatId), { text: `⚡ <b>Buy Card Setup Wizard</b> — $${listing.token_ticker}\n\n` +
      `Let's set thresholds and preview art for each tier.\n` +
      `⚠️ Buy alerts are paused until you finish.`, raw: true, actions: compatActionsFromInlineKeyboard([
          [{ text: '⚡ Let\'s go', callback_data: `bbwiz_start_${listing.token_ticker}` }],
        ]) });
}

// ================================================================
// EXPORTS
// ================================================================

// ================================================================
// TX HASH VERIFICATION HANDLER (mid-wizard payment)
// ================================================================

async function handleBuybotTxVerify(bot, msg) {
  const key = `${msg.chat.id}_${msg.from.id}`;
  if (!pendingTxVerify.has(key)) return false;

  const text = (msg.text || '').trim();
  // Solana tx hashes are base58, ~88 chars
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,100}$/.test(text)) return false;

  const pending = pendingTxVerify.get(key);
  console.log(`[BBUPGRADE] Verifying tx hash: ${text.slice(0, 12)}... for ${pending.productName}`);

  // Check expiry
  if (pending.expiresAt && Date.now() > pending.expiresAt) {
    pendingTxVerify.delete(key);
    await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: '⏱ Payment verification timed out. Try again from the wizard.' });
    return true;
  }

  try {
    const verification = await verifySolanaTransaction(text);
    if (!verification || !verification.valid) {
      await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: '❌ Transaction not found or not confirmed. Check the hash and try again.' });
      return true;
    }

    const amount = verification.amount || 0;
    if (amount < pending.amount * 0.95) { // 5% tolerance
      await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: `❌ Amount too low. Expected ${pending.amount} SOL, received ${amount.toFixed(3)} SOL.` });
      return true;
    }

    // Determine tier from amount
    let newTier = 'standard';
    if (amount >= 1.95) newTier = 'premium';

    // Update DB
    const session = wizardSessions.get(pending.wizKey);
    const groupId = session?.groupChatId || String(msg.chat.id);

    await supabase
      .from('buybot_config')
      .update({ subscription_tier: newTier, updated_at: new Date().toISOString() })
      .eq('group_id', groupId);

    // Log payment
    try {
      await supabase.from('payments').insert({
        telegram_user_id: msg.from.id,
        amount_sol: amount,
        tx_hash: text,
        type: 'buybot_upgrade',
        service_type: 'buybot_upgrade',
        tier: newTier,
        created_at: new Date().toISOString(),
      });
    } catch (e) { console.error('[BBUPGRADE] Payment log failed:', e.message); }

    pendingTxVerify.delete(key);

    // Update wizard session in-memory
    if (session) {
      session.subscriptionTier = newTier;
      session._lastTierCheck = Date.now();
    }

    const badge = getTierBadge(newTier);
    await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: `✅ <b>${badge} activated!</b> Continuing your setup...\n\n` +
        `Your video regens, camera directions, and tier access have been upgraded.`, raw: true });

    // Re-render current wizard step with premium features
    if (session && pending.returnStep) {
      if (pending.returnStep === 'camera_picker') {
        const sceneId = session.videoSceneId || 'random';
        const tier = pending.returnData?.tier || session.videoCurrentTier || 4;
        const buttons = getCameraButtons(sceneId, tier, newTier, []);
        await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: `${badge} · 🎬 <b>Pick a camera direction:</b>\n\n⭐ = optimal | New directions unlocked!`, raw: true, actions: compatActionsFromInlineKeyboard(buttons) });
      } else if (pending.returnStep === 'video_tiers') {
        const tierButtons = [];
        for (let t = 1; t <= (session.tiersActive || 4); t++) {
          tierButtons.push([{
            text: `${getTierEmoji(t)} ${getTierLabel(t)}`,
            callback_data: `vidoffer_yes_${t}`,
          }]);
        }
        await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: `${badge} · 🎬 <b>All tiers unlocked! Pick one:</b>`, raw: true, actions: compatActionsFromInlineKeyboard(tierButtons) });
      } else if (pending.returnStep === 'video_preview') {
        // Regen pack purchase — add 3 regens
        if (session) {
          session.videoStillRegens = Math.max(0, (session.videoStillRegens || 0) - 3);
        }
        // Also persist in DB
        try {
          await supabase.rpc('increment_video_regens', { p_user_id: msg.from.id, p_amount: 3 }).catch(() => {
            // If RPC doesn't exist, try direct upsert
            return supabase.from('user_credits').upsert({
              telegram_user_id: msg.from.id,
              video_regens_remaining: 3,
              updated_at: new Date().toISOString(),
            }, { onConflict: 'telegram_user_id' });
          });
        } catch (e) { console.warn('[BBUPGRADE] Regen credit save:', e.message); }

        try {
          await supabase.from('payments').insert({
            telegram_user_id: msg.from.id, amount_sol: amount, tx_hash: text,
            type: 'regen_pack', service_type: 'regen_pack',
          });
        } catch (e) { console.warn('[BBUPGRADE] Regen payment log:', e.message); }

        const packLimits = getRegenLimits(session?.subscriptionTier || 'free');
        const regensLeft = Math.max(0, packLimits.videoStills - (session?.videoStillRegens || 0));
        await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: `🔄 <b>3 regens added!</b> You now have ${regensLeft} remaining.\n\nContinue your video setup.`, raw: true });
      }
    }

    return true;
  } catch (err) {
    console.error('[BBUPGRADE] Verification crashed:', err.message, err.stack);
    await getAdapter().sendAnnouncement(chan(msg.chat.id), { text: '❌ Verification failed. Please try again or contact support.' }).catch(err => console.error('[TG-SEND]', err.message));
    return true;
  }
}

module.exports = {
  handleBuybot,
  handleBuybotWizardCallback,
  handleWizardDeepLink,
  handleCustomThresholdInput,
  handleCustomTextInput,
  handleWizardUpload,
  handleBuybotTxVerify,
};