const { checkOperationLimit } = require('../lib/operation-limits');
const { sanitizeTicker, sanitizeAddress } = require('../lib/sanitize');
const { submitToken, getListingByContract, getListingById } = require('../services/listings');
const { getOrCreateUser } = require('../services/users');
const { scoreToken } = require('../services/scoring');
const { fetchGoPlus, fetchDexScreener } = require('../services/scoring');
const { getAdapter: getChainAdapter } = require('../lib/chains');
const { cacheTokenLogo } = require('../services/art-engine');
const { startWelcomePack, checkLogoQuality } = require('../services/welcome-pack');
const { scanTokenLogo, scanTokenLogoBase64, checkLogoSafety } = require('../lib/dna-scan');
const { isAdmin } = require('../lib/admin-check');
const sharp = require('sharp');
const { supabase } = require('../lib/supabase');
const { safeFetch } = require('../lib/safeFetch');
const { saveDraft, loadDraft, deleteDraft, describeStep } = require('../services/submit-drafts');
const { getAdapter } = require('../adapters/telegram/singleton');
const { chan, asInteraction, compatActionsFromInlineKeyboard, guildFromChat, userFromId } = require('../adapters/telegram/compat');

// track active submission sessions (in-memory mirror of submit_drafts DB rows)
const sessions = new Map();

// Fire-and-forget helpers keep the DB draft in sync with the in-memory session
// so users can resume after a timeout, bot restart, or Railway redeploy.
function persistSession(userId, session) {
  sessions.set(userId, session);
  saveDraft(userId, session).catch(e => console.warn('[SUBMIT] persist failed:', e.message));
}
function clearSession(userId) {
  sessions.delete(userId);
  caRetryState.delete(userId);
  deleteDraft(userId).catch(e => console.warn('[SUBMIT] clear failed:', e.message));
}
function saveCurrentSession(userId) {
  const s = sessions.get(userId);
  if (s) saveDraft(userId, s).catch(e => console.warn('[SUBMIT] save failed:', e.message));
}

const RESET_HINT = '\n\n_Run /submit again to resume where you left off._';

// ============================================
// UNSUPPORTED CHAIN DETECTION
// ============================================
// When a user pastes a CA that doesn't match Solana or EVM, check if it's a
// known-but-unsupported chain so we can give a helpful rejection instead of
// a generic "invalid address" message.

function detectUnsupportedChain(input) {
  if (!input || typeof input !== 'string') return null;
  const s = input.trim();

  if (/^0x[a-fA-F0-9]{40}$/.test(s)) return null; // EVM — handled upstream
  if (/^r[1-9A-HJ-NP-Za-km-z]{25,34}$/.test(s)) return 'an XRPL';
  // Note: bare 0x+64hex used to return 'a Sui' → now handled as a help
  // case (sui_package_id) because SUI is supported but needs the full
  // `package::module::type` coin type, not just the package ID.
  if (/^[EU]Q[A-Za-z0-9_\-]{46}$/.test(s)) return 'a TON';
  if (/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(s)) return 'a Tron';
  if (/^addr1[a-z0-9]+$/.test(s)) return 'a Cardano';

  return null;
}

// A bare SUI package ID (0x + 64 hex, no `::`) is not a token identifier —
// help the user out with a clear explanation of the correct format.
function isSuiPackageIdOnly(input) {
  if (!input || typeof input !== 'string') return false;
  return /^0x[a-fA-F0-9]{64}$/.test(input.trim());
}

// Per-session state for the CA retry guard
const caRetryState = new Map(); // userId -> { lastInput, lastTime, attempts }

// fetchTokenMetadata removed — now uses chain adapter's fetchTokenMetadata()

// ============================================
// TIER 1: PRE-LISTING SECURITY GATE
// ============================================

async function preListingSecurityCheck(contractAddress, chain = 'solana') {
  try {
    // Use the chain adapter's GoPlus integration for security data.
    // All supported chains (Solana + 5 EVM) have fetchSecurityData().
    const adapter = getChainAdapter(chain);
    const goplus = await adapter.fetchSecurityData(contractAddress);

    if (!goplus) {
      const dex = await fetchDexScreener(contractAddress);
      if (!dex) {
        return { passed: false, reason: '❌ Token not found on-chain. Real-time on-chain data sources don\'t recognize this address.\n\nVerify the address and try again. If the token just launched, wait a few minutes for indexers to pick it up.' };
      }
      return { passed: true, warning: '⚠️ Limited security data available. Score may be incomplete.' };
    }

    if (goplus.is_honeypot) {
      return { passed: false, reason: '🚨 Honeypot detected. This token cannot be sold. Katapult does not list honeypot tokens.' };
    }

    if (!goplus.is_mint_renounced) {
      return { passed: false, reason: '❌ Mint authority is NOT renounced. The creator can mint unlimited tokens. Renounce mint authority first, then try again.' };
    }

    if (!goplus.is_freeze_renounced) {
      return { passed: false, reason: '❌ Freeze authority is NOT renounced. The creator can freeze any wallet. Renounce freeze authority first, then try again.' };
    }

    if (goplus.creator_pct > 50) {
      return { passed: false, reason: `❌ Creator holds ${goplus.creator_pct.toFixed(1)}% of supply. Maximum allowed is 50%. Distribute tokens first.` };
    }

    if (goplus.transfer_fee && goplus.transfer_fee_rate > 10) {
      return { passed: false, reason: `❌ Transfer fee of ${(goplus.transfer_fee_rate * 100).toFixed(1)}% detected. Maximum allowed is 10%.` };
    }

    let warning = null;
    // fetchGoPlus returns the derived pct fields. Scoring.js gives partial
    // credit at 20%+ burn / 50%+ locked, so we use the same thresholds here.
    // BUT — Solana tokens with Orca CLMM pools report null burn_percent for
    // those pools (concentrated liquidity doesn't mint burnable LP tokens),
    // so GoPlus's burn_pct often under-reports reality for Solana. When we
    // see a non-zero burn OR any locks, we surface the actual numbers
    // instead of a binary "not locked or burned" claim.
    const lpLockedPct = goplus.lp_locked_pct || 0;
    const lpBurnPct = goplus.lp_burn_pct || 0;
    const meaningfullyProtected = lpLockedPct >= 50 || lpBurnPct >= 20;
    const isPumpFun = contractAddress.toLowerCase().endsWith('pump');

    if (!meaningfullyProtected && !isPumpFun) {
      const dex = await fetchDexScreener(contractAddress);
      if (!dex || dex.liquidity_usd < 1000) {
        return { passed: false, reason: '❌ LP not locked/burned and liquidity under $1,000. Lock your LP or add liquidity before listing.' };
      }
      // Informational warning — say WHAT we detected rather than asserting absolutes.
      // For Solana CLMM tokens, GoPlus commonly under-reports so we note the caveat.
      const bits = [];
      if (lpBurnPct > 0) bits.push(`🔥 ${lpBurnPct.toFixed(1)}% burned`);
      if (lpLockedPct > 0) bits.push(`🔒 ${lpLockedPct.toFixed(1)}% locked`);
      const status = bits.length > 0 ? bits.join(' · ') : '🔥 0% burned · 🔒 0% locked';
      warning = `⚠️ LP protection looks low per GoPlus (${status}). Your score will reflect this. ` +
        `Note: GoPlus can't read Orca CLMM pool burns — if your LP is locked elsewhere, this may under-report.`;
    }

    return { passed: true, warning };

  } catch (err) {
    console.error('[SUBMIT] Security check error:', err.message);
    return { passed: true, warning: 'Security check encountered an error. Score may be inaccurate.' };
  }
}

// ============================================
// SUBMIT FLOW (streamlined)
// ============================================

async function handleSubmit(bot, msg, groupChatId = null) {
  const user = await getOrCreateUser(msg.from);
  if (!user) return getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), { text: '⚠️ Please /start first.' });

  const isGroup = msg.chat.type === 'group' || msg.chat.type === 'supergroup';

  if (isGroup) {
    // ── Group context: auto-detect groupId, verify bot + user admin ──
    groupChatId = msg.chat.id;

    // Check bot is admin
    try {
      // TODO Phase 2: adapter.getMe() needed
      const botInfo = await getAdapter()._bot.getMe();
      const botIsAdmin = await getAdapter().isAdmin(guildFromChat(groupChatId), userFromId(botInfo.id));
      if (!botIsAdmin) {
        return getAdapter().sendAnnouncement(chan(msg.chat.id), {
          text: '⚠️ Please make @KatapultLaunchBot an *admin* in this group first, then try again.',
          raw: true,
        });
      }
    } catch (e) {
      return getAdapter().sendAnnouncement(chan(msg.chat.id), { text: '⚠️ Couldn\'t verify bot admin status. Make sure the bot is an admin and try again.' });
    }

    // Check user is admin
    const userIsAdmin = await isAdmin(bot, groupChatId, msg.from.id);
    if (!userIsAdmin) {
      return getAdapter().sendAnnouncement(chan(msg.chat.id), {
        text: '⚠️ Only group admins can list tokens on Katapult. Ask an admin to run /submit.',
        raw: true,
      });
    }
  } else if (!groupChatId) {
    // ── DM context with no group ID: ask for group ID ──
    sessions.set(msg.from.id, {
      step: 'group_id',
      data: { submittedFrom: 'dm' },
      startedAt: Date.now(),
    });

    return getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), {
      text: '📝 *Submit a Token*\n\n' +
        'Which group is this token for?\n\n' +
        'Send the group *@username* or *numeric group ID*.\n\n' +
        '_The bot must already be an admin in the group._',
      raw: true,
    });
  }

  // Group context passes — go straight to contract step
  sessions.set(msg.from.id, {
    step: 'contract',
    data: { groupChatId },
    startedAt: Date.now(),
  });

  // Confirm WHICH group we're setting up for — important when user landed here
  // via a "Setup in DM" deep link from another chat. Falls back gracefully if
  // we can't resolve the group title (private chat, bot lacks access, etc.).
  let groupLabel = `group ${groupChatId}`;
  try {
    // TODO Phase 2: adapter.getChat() needed
    const chat = await getAdapter()._bot.getChat(groupChatId);
    if (chat.title) groupLabel = `*${chat.title}*`;
  } catch (_) {}

  await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), {
    text: `📝 *Submit a Token* — for ${groupLabel}\n\n` +
      'Send the contract address (Solana + Base):\n\n' +
      '_All tokens undergo a security scan before listing._\n' +
      '_This token will be linked to this group._',
    raw: true,
  });
}

async function handleSubmitStep(bot, msg) {
  const session = sessions.get(msg.from.id);
  if (!session) return false;

  if (Date.now() - session.startedAt > 10 * 60 * 1000) {
    sessions.delete(msg.from.id);
    await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), { text: '⏰ Submission timed out. Run /submit to start again.' + RESET_HINT, raw: true });
    return true;
  }

  const text = msg.text?.trim();

  if (text?.toLowerCase() === '/cancel') {
    sessions.delete(msg.from.id);
    await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), { text: '❌ Submission cancelled.' });
    return true;
  }

  if ((session.step === 'logo' || session.step === 'logo_choice') && msg.photo) {
    return handleLogoUpload(bot, msg, session);
  }

  if (!text) return false;

  switch (session.step) {
    case 'group_id': {
      // DM flow: user provides group identifier
      let groupChatId = text;

      // Resolve @username to numeric ID
      try {
        // TODO Phase 2: adapter.getChat() needed
        const chat = await getAdapter()._bot.getChat(groupChatId);
        groupChatId = chat.id;
      } catch (e) {
        await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), {
          text: '⚠️ Couldn\'t find that group. Make sure:\n' +
            '• @KatapultLaunchBot is added to the group\n' +
            '• You sent the correct @username or numeric ID\n\n' +
            'Try again or /cancel',
          raw: true,
        });
        return true;
      }

      // Check bot is admin in that group
      try {
        // TODO Phase 2: adapter.getMe() needed
        const botInfo = await getAdapter()._bot.getMe();
        const botIsAdmin = await getAdapter().isAdmin(guildFromChat(groupChatId), userFromId(botInfo.id));
        if (!botIsAdmin) {
          await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), {
            text: '⚠️ The bot is in that group but is *not an admin*.\n\nPlease make @KatapultLaunchBot an admin in the group, then try again.',
            raw: true,
          });
          return true;
        }
      } catch (e) {
        await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), {
          text: '⚠️ Please add @KatapultLaunchBot to your group first, then try again.',
        });
        return true;
      }

      // Check user is admin in that group
      const userIsAdmin = await isAdmin(bot, groupChatId, msg.from.id);
      if (!userIsAdmin) {
        await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), {
          text: '⚠️ You need to be an *admin* of that group to list a token on Katapult.',
          raw: true,
        });
        return true;
      }

      // All checks passed — store numeric group ID and proceed to contract step
      session.data.groupChatId = groupChatId;
      session.step = 'contract';

      await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), {
        text: '✅ Group verified!\n\nNow send the *contract address* (Solana or Base):\n\n_All tokens undergo a security scan before listing._',
        raw: true,
      });
      return true;
    }

    case 'contract': {
      const { EVM_ADDRESS_RE, SOLANA_ADDRESS_RE, SUI_COIN_TYPE_RE } = require('../lib/chains/detect');
      const trimmed = text.trim();

      // -- Help case: bare SUI package ID (no ::) --
      // SUI IS supported, but it needs the full coin type, not just a package ID.
      // This is a help message, NOT a rejection — don't count against retry cap.
      if (isSuiPackageIdOnly(trimmed)) {
        await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), {
          text: '🔍 That looks like a Sui package ID, but we need the full coin type.\n\n' +
            'A Sui token address looks like:\n`0x<package>::<module>::<TYPE>`\n\n' +
            'Example: `0x2::sui::SUI`\n\n' +
            'Paste the full coin type, or /cancel to exit.',
          raw: true,
        });
        return true;
      }

      // -- Check for recognized-but-unsupported chains --
      // XRP addresses (r + 25-34 base58) overlap with the Solana regex (32-44 base58),
      // so we must detect them before the Solana format check, otherwise they'd fall
      // through to DexScreener which can't find them and gives a confusing result.
      const detectedChainName = detectUnsupportedChain(trimmed);

      // Completely unrecognized format — not EVM, not Solana, not SUI, not any known chain
      if (!detectedChainName && !EVM_ADDRESS_RE.test(trimmed) && !SOLANA_ADDRESS_RE.test(trimmed) && !SUI_COIN_TYPE_RE.test(trimmed)) {
        const retry = caRetryState.get(msg.from.id) || { lastInput: null, lastTime: 0, attempts: 0 };
        const now = Date.now();
        if (retry.lastInput === trimmed && now - retry.lastTime < 3000) return true;
        const attempts = (retry.lastInput === trimmed) ? retry.attempts : retry.attempts + 1;
        caRetryState.set(msg.from.id, { lastInput: trimmed, lastTime: now, attempts });
        if (attempts >= 3) {
          caRetryState.delete(msg.from.id);
          clearSession(msg.from.id);
          await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), {
            text: 'We couldn\'t validate that address after a few tries. Run /submit again when you\'re ready to try again.',
          });
          return true;
        }
        await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), {
          text: '⚠️ That doesn\'t look like a valid contract address.\n\nPaste a Solana (base58) or EVM (0x…) address, or /cancel to exit.',
        });
        return true;
      }

      // Recognized chain without a full adapter — route to community-only listing.
      // Skips security check + auto-metadata. Voting, art gen, raids all work.
      // Health scoring + buybot show "coming soon" until the adapter lands.
      if (detectedChainName) {
        const chainBare = detectedChainName.replace(/^an? /, '');
        const chainSlug = chainBare.toLowerCase(); // e.g. 'xrpl', 'ton', 'tron', 'cardano'
        console.log('[chain_request]', { chain: chainBare, address: trimmed, userId: msg.from.id, groupId: session.data?.groupChatId || null });

        // Debounce + retry cap still apply
        const retry = caRetryState.get(msg.from.id) || { lastInput: null, lastTime: 0, attempts: 0 };
        const now = Date.now();
        if (retry.lastInput === trimmed && now - retry.lastTime < 3000) return true;

        caRetryState.delete(msg.from.id);

        // Check for duplicate listing
        const existing = await getListingByContract(trimmed);
        if (existing) {
          sessions.delete(msg.from.id);
          await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), { text: `⚠️ This token is already listed as $${existing.token_ticker}` + RESET_HINT, raw: true });
          return true;
        }

        session.data.contractAddress = sanitizeAddress(trimmed);
        session.data.chain = chainSlug;
        session.data.communityOnly = true;
        session.data.securityWarning = null;
        session.step = 'name';

        await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), {
          text: `🔍 That looks like ${detectedChainName} address.\n\n` +
            `✅ *Community listing* — voting, art, and raids work right away.\n` +
            `⏳ Health scoring and buy alerts for ${chainBare} are coming soon.\n\n` +
            `What's your token name? (e.g. "Gus Token")`,
          raw: true,
        });
        return true;
      }

      // Valid CA — clear retry state
      caRetryState.delete(msg.from.id);

      const existing = await getListingByContract(text);
      if (existing) {
        sessions.delete(msg.from.id);
        await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), { text: `⚠️ This token is already listed as $${existing.token_ticker}` + RESET_HINT, raw: true });

        return true;
      }

      // Auto-detect which chain this CA lives on BEFORE the security check,
      // since the security check branches by chain.
      let detectedChain = 'solana';
      try {
        const { detectChain } = require('../lib/chains/detect');
        const detected = await detectChain(trimmed);
        detectedChain = detected?.chain || 'solana';
        console.log(`[SUBMIT] Chain detected for ${trimmed}: ${detectedChain} (confidence: ${detected?.confidence || 'fallback'})`);
      } catch (e) {
        console.warn('[SUBMIT] chain detection failed, defaulting to solana:', e.message);
      }

      await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), { text: '🔍 _Running security scan..._', raw: true });

      const secCheck = await preListingSecurityCheck(text, detectedChain);

      if (!secCheck.passed) {
        sessions.delete(msg.from.id);
        await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), {
          text: `🛡️ *Security Check Failed*\n\n${secCheck.reason}\n\n_Katapult protects communities by only listing safe tokens._`,
          raw: true,
        });
        return true;
      }

      session.data.contractAddress = sanitizeAddress(text);
      session.data.securityWarning = secCheck.warning || null;
      session.data.chain = detectedChain;

      // Auto-pull metadata via chain adapter (filters to correct chain's pools)
      await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), { text: '📡 _Fetching token data..._', raw: true });
      let meta = null;
      try {
        const chainAdapter = getChainAdapter(detectedChain);
        const adapterMeta = await chainAdapter.fetchTokenMetadata(text);
        if (adapterMeta) {
          meta = {
            name: adapterMeta.name || null,
            ticker: adapterMeta.ticker || null,
            logoUrl: null, // adapter doesn't return logo — fetched separately
            website: null,
            twitter: null,
            telegram: null,
          };
          // Enrich with socials from DexScreener (adapter only returns price/liquidity)
          try {
            const dexRes = await safeFetch(`https://api.dexscreener.com/latest/dex/tokens/${text}`);
            const dexJson = await dexRes.json();
            const pair = (dexJson.pairs || []).filter(p => p.chainId === detectedChain).sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];
            if (pair) {
              const socials = pair.info?.socials || [];
              const websites = pair.info?.websites || [];
              meta.logoUrl = pair.info?.imageUrl || null;
              meta.website = websites[0]?.url || null;
              meta.twitter = socials.find(s => s.type === 'twitter')?.url || null;
              meta.telegram = socials.find(s => s.type === 'telegram')?.url || null;
            }
          } catch (e) { console.warn('[SUBMIT] DexScreener socials fetch failed:', e.message); }
        }
      } catch (e) {
        console.warn('[SUBMIT] Adapter metadata fetch failed:', e.message);
      }

      if (meta && meta.name && meta.ticker) {
        // Found metadata — show confirmation with auto-filled data
        session.data.tokenName = meta.name;
        session.data.tokenTicker = meta.ticker.toUpperCase();
        session.data.telegramUrl = meta.telegram || null;
        session.data.twitterUrl = meta.twitter || null;
        session.data.websiteUrl = meta.website || null;
        session.data.autoLogoUrl = meta.logoUrl || null;

        let preview = '✅ Security check passed.';
        if (secCheck.warning) preview += `\n\n${secCheck.warning}`;

        preview += `\n\n📋 *Token Data Found:*\n`;
        const esc = (s) => s ? s.replace(/[_*[\]()~`>#+\-=|{}.!]/g, '\\$&') : null;
        preview += `*Name:* ${esc(meta.name)}\n`;
        preview += `*Ticker:* $${meta.ticker.toUpperCase()}\n`;
        preview += `*Telegram:* ${esc(meta.telegram) || 'Not found'}\n`;
        preview += `*Twitter:* ${esc(meta.twitter) || 'Not found'}\n`;
        preview += `*Website:* ${esc(meta.website) || 'Not found'}\n`;
        preview += `*Logo:* ${meta.logoUrl ? '✅ Found' : '❌ Not found'}\n`;

        session.step = 'confirm_meta';

        const kb = [
          [
            { text: '✅ Looks Good', callback_data: 'submit_meta_confirm' },
            { text: '✏️ Edit', callback_data: 'submit_meta_edit' },
          ],
          [
            { text: '❌ Cancel', callback_data: 'submit_cancel' },
          ],
        ];

        await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), {
          text: preview,
          raw: true,
          actions: compatActionsFromInlineKeyboard(kb),
        });
      } else {
        // No metadata found — fall back to manual entry
        session.step = 'ticker';
        let response = '✅ Security check passed.';
        if (secCheck.warning) response += `\n\n${secCheck.warning}`;
        response += `\n\n✨ Token detected on ${detectedChain}.\n`;
        response += 'We couldn\'t auto-fetch metadata for this chain yet — quick help:\n\n';
        response += 'What\'s your token symbol? (e.g. $GUS)';
        await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), { text: response, raw: true });
      }

      return true;
    }

    case 'name': {
      if (text.length > 50) {
        await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), { text: '⚠️ Token name too long (max 50 chars). Try again.' });
        return true;
      }
      session.data.tokenName = text;
      session.step = 'ticker';
      await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), { text: `✅ Name: *${text}*\n\nWhat\'s the ticker? (e.g. "KTPLT")`, raw: true });
      return true;
    }

    case 'ticker': {
      const ticker = text.replace(/^\$/, '').toUpperCase();
      if (ticker.length > 10) {
        await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), { text: '⚠️ Ticker too long (max 10 chars). Try again.' });
        return true;
      }
      session.data.tokenTicker = ticker;
      session.step = 'socials';
      await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), {
        text: `✅ Ticker: *$${ticker}*\n\nSend your Telegram group link (or "skip"):`,
        raw: true,
      });
      return true;
    }

    case 'socials': {
      if (text.toLowerCase() !== 'skip') {
        session.data.telegramUrl = text;
      }
      session.step = 'twitter';
      await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), { text: 'Twitter/X link (or "skip"):' });
      return true;
    }

    case 'twitter': {
      if (text.toLowerCase() !== 'skip') {
        session.data.twitterUrl = text;
      }
      session.step = 'website';
      await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), { text: 'Website URL (or "skip"):' });
      return true;
    }

    case 'website': {
      if (text.toLowerCase() !== 'skip') {
        session.data.websiteUrl = text;
      }
      session.step = 'logo';
      const logoPrompt = session.data.communityOnly
        ? '🖼️ *Token Logo*\n\n' +
          'Send your logo as an image (PNG or JPG, min 200x200).\n\n' +
          '⚠️ Logo is required for community listings — we can\'t auto-fetch it for this chain yet.'
        : '🖼️ *Token Logo*\n\n' +
          'Send your logo as an image (PNG or JPG, min 200x200).\n\n' +
          'Or send "skip" — we\'ll try to pull it from DexScreener automatically.';
      await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), {
        text: logoPrompt,
        raw: true,
      });
      return true;
    }

    case 'logo_choice': {
      if (text.toLowerCase() === 'auto') {
        session.data.logoSource = 'dexscreener';
        session.step = 'logo_type';
        const kb = [
          [
            { text: '🐸 Mascot/Character', callback_data: 'logotype_mascot' },
            { text: '🔤 Text/Icon', callback_data: 'logotype_icon' },
          ],
        ];
        await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), {
          text: 'What type of logo does your token have?',
          actions: compatActionsFromInlineKeyboard(kb),
        });
        return true;
      }
      session.step = 'logo';
      await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), { text: '📷 Send an image file, or type "auto" to use the DexScreener logo.' });
      return true;
    }

    case 'logo': {
      if (text.toLowerCase() === 'skip') {
        session.data.logoSource = 'dexscreener';
        session.step = 'logo_type';
        const kb = [
          [
            { text: '🐸 Mascot/Character', callback_data: 'logotype_mascot' },
            { text: '🔤 Text/Icon', callback_data: 'logotype_icon' },
          ],
        ];
        await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), {
          text: 'What type of logo does your token have?',
          actions: compatActionsFromInlineKeyboard(kb),
        });
        return true;
      }
      await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), { text: '📷 Send an image file, or type "skip" to use DexScreener.' });
      return true;
    }

    // Manual edit flow after auto-pull
    case 'edit_name': {
      if (text.length > 50) {
        await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), { text: '⚠️ Token name too long (max 50 chars). Try again.' });
        return true;
      }
      session.data.tokenName = text;
      session.step = 'edit_ticker';
      await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), { text: `✅ Name: *${text}*\n\nTicker? (current: $${session.data.tokenTicker || 'none'})`, raw: true });
      return true;
    }

    case 'edit_ticker': {
      const ticker = text.replace(/^\$/, '').toUpperCase();
      if (ticker.length > 10) {
        await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), { text: '⚠️ Ticker too long (max 10 chars). Try again.' });
        return true;
      }
      session.data.tokenTicker = ticker;
      session.step = 'edit_socials';
      await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), { text: `✅ Ticker: *$${ticker}*\n\nTelegram link? (current: ${session.data.telegramUrl || 'none'}) — send new or "keep"`, raw: true });
      return true;
    }

    case 'edit_socials': {
      if (text.toLowerCase() !== 'keep' && text.toLowerCase() !== 'skip') {
        session.data.telegramUrl = text;
      }
      session.step = 'edit_twitter';
      await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), { text: `Twitter? (current: ${session.data.twitterUrl || 'none'}) — send new or "keep"` });
      return true;
    }

    case 'edit_twitter': {
      if (text.toLowerCase() !== 'keep' && text.toLowerCase() !== 'skip') {
        session.data.twitterUrl = text;
      }
      session.step = 'edit_website';
      await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), { text: `Website? (current: ${session.data.websiteUrl || 'none'}) — send new or "keep"` });
      return true;
    }

    case 'edit_website': {
      if (text.toLowerCase() !== 'keep' && text.toLowerCase() !== 'skip') {
        session.data.websiteUrl = text;
      }
      session.step = 'logo';
      await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), {
        text: '🖼️ *Token Logo*\n\nSend your logo as an image (PNG or JPG, min 200x200).\n\nOr send "skip" to use the auto-detected logo.',
        raw: true,
      });
      return true;
    }

    default:
      return false;
  }
}

// ============================================
// LOGO UPLOAD HANDLER
// ============================================

async function handleLogoUpload(bot, msg, session) {
  try {
    const photo = msg.photo[msg.photo.length - 1];
    // TODO Phase 2: adapter.downloadAttachment() needed
    const file = await getAdapter()._bot.getFile(photo.file_id);
    const fileUrl = `https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`;

    const response = await safeFetch(fileUrl);
    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    const quality = await checkLogoQuality(buffer);
    if (!quality.ok) {
      await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), {
        text: `⚠️ ${quality.reason}\n\nSend a higher quality image or type "skip" to use DexScreener.`,
      });
      return true;
    }

    // Safety check — reject NSFW before saving
    if (process.env.ANTHROPIC_API_KEY && process.env.ANTHROPIC_API_ENABLED === 'true') {
      // Detect actual mime type from the original buffer (before sharp converts to PNG)
      const contentType = response.headers.get('content-type') || 'image/png';
      const detectedMime = contentType.startsWith('image/') ? contentType : 'image/jpeg';
      const logoB64 = buffer.toString('base64');
      const isSafe = await checkLogoSafety(logoB64, detectedMime);
      if (!isSafe) {
        await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), {
          text: '⛔ Logo rejected — inappropriate content detected.\n\nPlease upload a different image or type "skip".',
        });
        return true;
      }
    }

    const resized = await sharp(buffer)
      .resize(200, 200, { fit: 'cover' })
      .png()
      .toBuffer();

    session.data.logoBase64 = resized.toString('base64');
    session.data.logoSource = 'upload';
    session.step = 'logo_type';

    const kb = [
      [
        { text: '🐸 Mascot/Character', callback_data: 'logotype_mascot' },
        { text: '🔤 Text/Icon', callback_data: 'logotype_icon' },
      ],
    ];

    await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), {
      text: `✅ Logo uploaded (${quality.width}x${quality.height})\n\nWhat type of logo is this?`,
      raw: true,
      actions: compatActionsFromInlineKeyboard(kb),
    });
    return true;

  } catch (e) {
    console.error('[SUBMIT] Logo upload failed:', e.message);
    await getAdapter().sendAnnouncement(chan(msg.chat.id, 'dm'), { text: '⚠️ Failed to process image. Try again or type "skip".' });
    return true;
  }
}

// ============================================
// META CONFIRM/EDIT CALLBACKS
// ============================================

async function handleMetaConfirm(bot, query) {
  const session = sessions.get(query.from.id);
  if (!session || session.step !== 'confirm_meta') {
    return getAdapter().replyEphemeral(asInteraction(query), { text: 'No active submission.', raw: true });
  }

  // Auto logo from DexScreener if available
  if (session.data.autoLogoUrl) {
    session.data.logoSource = 'dexscreener';
    session.data.logoUrl = session.data.autoLogoUrl;
  }

  session.step = 'logo';

  // TODO Phase 2: adapter.editMessageReplyMarkup() needed
  await getAdapter()._bot.editMessageReplyMarkup(
    { inline_keyboard: [] },
    { chat_id: query.message.chat.id, message_id: query.message.message_id }
  );

  // If we already have an auto logo, show it with buttons
  if (session.data.autoLogoUrl) {
    session.step = 'logo_choice';
    try {
      // Fetch and show the DexScreener logo so they can preview it
      const logoRes = await safeFetch(session.data.autoLogoUrl);
      if (logoRes.ok) {
        const logoBuf = Buffer.from(await logoRes.arrayBuffer());
        const kb = [
          [
            { text: '✅ Use This Logo', callback_data: 'logo_use_auto' },
            { text: '📤 Upload My Own', callback_data: 'logo_upload_own' },
          ],
        ];
        await getAdapter().sendAlertCard(chan(query.message.chat.id, 'dm'), {
          image: { buffer: logoBuf, filename: 'card.png', mimeType: 'image/png' },
          caption: '🖼️ *Token Logo*\n\nWe found this logo on DexScreener. Use it or upload your own?',
          actions: compatActionsFromInlineKeyboard(kb),
        });
      } else {
        throw new Error('fetch failed');
      }
    } catch (e) {
      // Logo fetch failed — fall back to text prompt
      await getAdapter().sendAnnouncement(chan(query.message.chat.id, 'dm'), {
        text: '🖼️ *Token Logo*\n\nWe found a logo on DexScreener but couldn\'t load the preview.\n\nType "auto" to use it, or send your own image.',
        raw: true,
      });
    }
  } else {
    await getAdapter().sendAnnouncement(chan(query.message.chat.id, 'dm'), {
      text: '🖼️ *Token Logo*\n\n' +
        'Send your logo as an image (PNG or JPG, min 200x200).\n\n' +
        'Or send "skip" — no logo will be used.',
      raw: true,
    });
  }
}

async function handleMetaEdit(bot, query) {
  const session = sessions.get(query.from.id);
  if (!session || session.step !== 'confirm_meta') {
    return getAdapter().replyEphemeral(asInteraction(query), { text: 'No active submission.', raw: true });
  }

  session.step = 'edit_name';

  // TODO Phase 2: adapter.editMessageReplyMarkup() needed
  await getAdapter()._bot.editMessageReplyMarkup(
    { inline_keyboard: [] },
    { chat_id: query.message.chat.id, message_id: query.message.message_id }
  );

  await getAdapter().sendAnnouncement(chan(query.message.chat.id, 'dm'), {
    text: `✏️ *Edit Mode*\n\nToken name? (current: ${session.data.tokenName})\n\nSend new name or "keep" to keep it.`,
    raw: true,
  });
}

// ============================================
// CONFIRMATION
// ============================================

async function showConfirmation(bot, chatId, session) {
  const d = session.data;
  const logoStatus = d.logoSource === 'upload' ? '✅ Uploaded' :
    d.logoSource === 'dexscreener' ? '🔄 Auto (DexScreener)' : '❌ None';

  let preview =
    `📋 *Confirm Listing*\n\n` +
    `*Name:* ${d.tokenName}\n` +
    `*Ticker:* $${d.tokenTicker}\n` +
    `*Contract:* \`${d.contractAddress}\`\n` +
    `*Telegram:* ${d.telegramUrl ? d.telegramUrl.replace(/[_*[\]()~`>#+\-=|{}.!]/g, '\\$&') : 'None'}\n` +
    `*Twitter:* ${d.twitterUrl ? d.twitterUrl.replace(/[_*[\]()~`>#+\-=|{}.!]/g, '\\$&') : 'None'}\n` +
    `*Website:* ${d.websiteUrl ? d.websiteUrl.replace(/[_*[\]()~`>#+\-=|{}.!]/g, '\\$&') : 'None'}\n` +
    `*Logo:* ${logoStatus}\n` +
    `*Security:* ✅ Passed\n`;

  if (d.securityWarning) {
    preview += `\n${d.securityWarning}\n`;
  }

  session.step = 'confirm';

  const kb = [
    [
      { text: '✅ Confirm', callback_data: 'submit_confirm' },
      { text: '❌ Cancel', callback_data: 'submit_cancel' },
    ],
  ];

  await getAdapter().sendAnnouncement(chan(chatId, 'dm'), {
    text: preview,
    raw: true,
    actions: compatActionsFromInlineKeyboard(kb),
  });
  return true;
}

// ============================================
// CONFIRM HANDLER
// ============================================

async function handleSubmitConfirm(bot, query) {
  const session = sessions.get(query.from.id);
  if (!session || session.step !== 'confirm') {
    return getAdapter().replyEphemeral(asInteraction(query), { text: 'No active submission.', raw: true });
  }

  const limit = checkOperationLimit(query.from.id, 'submit_token');
  if (!limit.allowed) {
    return getAdapter().replyEphemeral(asInteraction(query), { text: `⚠️ Submission limit reached. Try again in ${limit.retryAfterMinutes} minutes.`, raw: true });
  }

  const d = session.data;
  sessions.delete(query.from.id);

  const result = await submitToken({
    telegramUserId: query.from.id,
    tokenName: d.tokenName,
    tokenTicker: d.tokenTicker,
    contractAddress: d.contractAddress,
    chain: d.chain || 'solana',
    telegramUrl: d.telegramUrl,
    twitterUrl: d.twitterUrl,
    websiteUrl: d.websiteUrl,
    groupChatId: d.groupChatId,
    submittedFrom: d.submittedFrom || 'group',
  });

  if (result.error) {
    return getAdapter().editMessage(chan(query.message.chat.id), String(query.message.message_id), {
      text: `⚠️ ${result.error}`,
    });
  }

  await getAdapter().editMessage(chan(query.message.chat.id), String(query.message.message_id), {
    text: `🚀 *$${d.tokenTicker} is now live on Katapult!*\n\n⏳ Running full health check...`,
    raw: true,
  });

  // Auto-enable news for linked groups
  if (d.groupChatId) {
    await supabase
      .from('group_settings')
      .upsert({
        group_chat_id: d.groupChatId,
        news_enabled: true,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'group_chat_id' });
  }

  // Save logo type + DNA scan results
  if (d.logoType) {
    const updates = { logo_type: d.logoType };
    if (d.logoType === 'mascot') updates.logo_mode = 'mascot';
    else if (d.logoType === 'icon') updates.logo_mode = 'logo';
    if (d.mascotDescription) updates.mascot_description = d.mascotDescription;
    await supabase
      .from('token_listings')
      .update(updates)
      .eq('id', result.data.id);
  }

  // Cache logo
  if (d.logoBase64) {
    await supabase
      .from('token_listings')
      .update({ logo_cached_base64: d.logoBase64 })
      .eq('id', result.data.id);
  } else {
    await fetchAndCacheLogo(result.data.id, d.contractAddress, d.chain);
  }

  // DNA scan — analyze logo with Haiku vision
  // Use URL if available (DexScreener auto-fetch), otherwise use uploaded base64
  const scanLogoUrl = d.logoUrl || d.autoLogoUrl;
  let scan = null;
  try {
    if (scanLogoUrl) {
      scan = await scanTokenLogo(scanLogoUrl, d.tokenTicker);
    } else if (d.logoBase64) {
      // User uploaded logo directly — scan from base64 (PNG from sharp resize)
      scan = await scanTokenLogoBase64(d.logoBase64, 'image/png', d.tokenTicker);
    }

    if (scan?.success) {
      await supabase.from('token_listings').update({
        mascot_description: scan.mascot_description,
        mascot_type: scan.mascot_type,
        mascot_confidence: scan.mascot_confidence || 5,
        dna_scan_status: 'completed'
      }).eq('id', result.data.id);
      console.log(`[DNA-SCAN] Saved mascot for ${d.tokenTicker} (${scan.mascot_type}, confidence=${scan.mascot_confidence}): ${scan.mascot_description}`);
    } else if (scan?.rejected) {
      await supabase.from('token_listings').update({
        dna_scan_status: 'rejected'
      }).eq('id', result.data.id);
    } else if (scan) {
      await supabase.from('token_listings').update({
        dna_scan_status: 'failed'
      }).eq('id', result.data.id);
    }
  } catch (err) {
    console.error('[DNA-SCAN] Failed to scan logo:', err.message);
  }

  // Community-only listings skip bonding detection + scoring entirely
  let bondingStatus = 'unknown';
  let scoreText = '';
  let scoreResult = null;

  if (d.communityOnly) {
    scoreText = `\n⏳ *Community Listing* — voting, art, and raids are live.\nHealth scoring and buy alerts for ${(d.chain || 'this chain').toUpperCase()} coming soon.\n`;
  } else {
    // Detect bonding status before scoring
    try {
      const dexRes = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${d.contractAddress}`);
      const dexJson = await dexRes.json();
      const pair = dexJson.pairs?.[0];
      if (pair?.dexId === 'pumpfun' && (!pair.liquidity?.usd || pair.liquidity.usd === 0)) {
        bondingStatus = 'prebond';
      } else if (pair) {
        bondingStatus = 'graduated';
      }
      await supabase.from('token_listings').update({ bonding_status: bondingStatus }).eq('id', result.data.id);
    } catch (e) { console.warn('[SUBMIT] bonding status check:', e.message); }

    if (bondingStatus === 'prebond') {
      scoreText = '\n⏳ *Bonding Phase* — on PumpFun\'s bonding curve.\nHealth scoring begins after graduation to Raydium.\n🔔 We\'ll notify this group when it graduates.\n';
    }
  }
  try {
    if (!d.communityOnly && bondingStatus !== 'prebond') scoreResult = await scoreToken(d.contractAddress, result.data.id, d.chain);
    if (!scoreResult) { /* pre-bond or score failed — scoreText already set or empty */ }
    else if (scoreResult.score === null) {
      scoreText = `\n${scoreResult.message}\n`;
    } else {
    const s = scoreResult.score;
    let emoji = '🔴';
    if (s >= 80) emoji = '🟢';
    else if (s >= 60) emoji = '🟡';
    else if (s >= 40) emoji = '🟠';
    const bar = '█'.repeat(Math.round(s / 10)) + '░'.repeat(10 - Math.round(s / 10));
    scoreText = `\n${emoji} *Katapult Score: ${s}/100*\n${bar}\n`;

    if (s < 20) {
      scoreText += `\n⚠️ _Score below 20 — token hidden from public leaderboard._\n`;
      await supabase.from('token_listings').update({ status: 'low_score' }).eq('id', result.data.id);
    } else if (s < 30) {
      scoreText += `\n⚠️ _Low score — token will show with a warning badge._\n`;
    }
    } // close else block
  } catch (e) {
    scoreText = '\n_Health check pending — run /score later._\n';
  }

  const finalKb = [
    [{ text: '📊 View Score', callback_data: `score_${d.tokenTicker}` }],
    [{ text: '🗳 Vote', callback_data: `vote_${result.data.id}` },
     { text: '📋 Leaderboard', callback_data: 'leaderboard_today' }],
    [{ text: '💎 Upgrade Group', callback_data: 'sub_menu' }],
  ];

  await getAdapter().editMessage(chan(query.message.chat.id), String(query.message.message_id), {
    text: `🚀 *$${d.tokenTicker} is now live on Katapult!*\n` +
      scoreText +
      `\n*Next steps:*\n` +
      `• /buybot on — enable buy alerts\n` +
      `• /raid setup — set up X raid campaigns\n` +
      `• /upgrade — unlock premium themes & features\n` +
      `• /gate setup — token-gate your group\n` +
      `\nShare it: "Vote for $${d.tokenTicker} on @KatapultLaunchBot"`,
    raw: true,
    actions: compatActionsFromInlineKeyboard(finalKb),
  });

  // Post to trending channel if score >= 60
  try {
    const channelId = process.env.LEADERBOARD_CHANNEL_ID;
    if (channelId && scoreResult && scoreResult.score >= 60) {
      const s = scoreResult.score;
      const badge = s >= 80 ? '🏆 GOLD' : '✅ VERIFIED';
      const channelKb = [[
        { text: '🗳 Vote', url: 'https://t.me/KatapultLaunchBot?start=vote' },
        { text: '📊 Score', url: 'https://t.me/KatapultLaunchBot' },
      ]];
      await getAdapter().sendAnnouncement(chan(channelId), {
        text: `🆕 *New Listing on Katapult!*\n\n` +
          `*$${d.tokenTicker}* — ${d.tokenName}\n` +
          `📊 Katapult Score: ${s}/100 ${badge}\n\n` +
          `Vote now: /vote ${d.tokenTicker}\n` +
          `@KatapultLaunchBot`,
        raw: true,
        actions: compatActionsFromInlineKeyboard(channelKb),
      });
    }
  } catch (e) {
    console.error('[SUBMIT] Channel post error:', e.message);
  }

    // Trigger welcome pack — re-fetch with health data attached
  const { data: freshListing } = await supabase
    .from('token_listings')
    .select('*, token_health(*)')
    .eq('id', result.data.id)
    .single();
  if (freshListing && freshListing.logo_cached_base64) {
    setTimeout(() => {
      startWelcomePack(bot, query.message.chat.id, freshListing);
    }, 3000);
  } else {
    await getAdapter().sendAnnouncement(chan(query.message.chat.id), {
      text: '🎨 _No logo found — vote cards will use generic backgrounds._\n' +
        '_To add a logo: /remove ' + d.tokenTicker + ' then /submit again with a logo._',
      raw: true,
    });
  }
}

async function fetchAndCacheLogo(listingId, contractAddress, chain) {
  try {
    const resp = await safeFetch(`https://api.dexscreener.com/latest/dex/tokens/${contractAddress}`);
    if (!resp.ok) return;
    const json = await resp.json();
    // Filter to the correct chain's pairs to avoid caching the wrong chain's logo
    let pairs = json.pairs || [];
    if (chain) {
      const chainPairs = pairs.filter(p => p.chainId === chain);
      if (chainPairs.length > 0) pairs = chainPairs;
    }
    const pair = pairs[0];
    const logoUrl = pair?.info?.imageUrl || pair?.baseToken?.logoURI;
    if (logoUrl) {
      await cacheTokenLogo(listingId, logoUrl);
      await supabase
        .from('token_listings')
        .update({ logo_url: logoUrl })
        .eq('id', listingId);
    }
  } catch (e) {
    console.error('[SUBMIT] DexScreener logo fetch error:', e.message);
  }
}

async function handleSubmitCancel(bot, query) {
  sessions.delete(query.from.id);
  await getAdapter().editMessage(chan(query.message.chat.id), String(query.message.message_id), {
    text: '❌ Submission cancelled.',
  });
}

function hasActiveSession(userId) {
  return sessions.has(userId);
}

module.exports = {
  handleSubmit,
  handleSubmitStep,
  handleSubmitConfirm,
  handleSubmitCancel,
  handleMetaConfirm,
  handleMetaEdit,
  hasActiveSession,
  getActiveSessions: () => sessions,
  clearSession: (userId) => sessions.delete(userId),
};
