// bot/commands/gate.js
// Token Gating System for Katapult Protocol
// Features: gate setup wizard, verify, reverify, grace period,
// anti-snipe, welcome DM, holder stats, milestone announcements

const { supabase } = require('../lib/supabase');
const { acquireLock, releaseLock, withExpiry, isExpired } = require('../lib/session-lock');
const { safeFetch } = require('../lib/safeFetch');

const TIER_EMOJI = { 1: '🥉', 2: '🥈', 3: '🥇', 4: '💎' };
const DEFAULT_TIERS = {
  1: { name: 'Member', threshold: 1000 },
  2: { name: 'VIP', threshold: 50000 },
  3: { name: 'Diamond', threshold: 250000 },
  4: { name: 'Whale', threshold: 1000000 },
};
const MILESTONES = [10, 25, 50, 100, 250, 500, 1000];
const VERIFY_BASE_URL = process.env.VERIFY_BASE_URL || 'https://katapult-verify.vercel.app';

// DM input sessions: userId → { configId, awaiting: 'threshold_1'|'welcome'|'rename_1'|'custom_threshold_1' }
const dmSessions = new Map();

// ================================================================
// HELPERS
// ================================================================

function buildTierSummary(config) {
  const lines = [];
  for (let t = 1; t <= config.tiers_active; t++) {
    const name = config[`tier${t}_name`] || DEFAULT_TIERS[t]?.name || `Tier ${t}`;
    const threshold = config[`tier${t}_threshold`] || 0;
    lines.push(`${TIER_EMOJI[t]} ${name}: ${Number(threshold).toLocaleString()} tokens`);
  }
  return lines.join('\n');
}

// Show tier thresholds with edit buttons (reusable)
async function showTierView(bot, chatId, supabase, configId) {
  const { data: config } = await supabase.from('gate_config').select('*').eq('id', configId).single();
  if (!config) return;

  let text = `📊 <b>Tier Thresholds</b>\n\n`;
  const buttons = [];
  for (let t = 1; t <= config.tiers_active; t++) {
    const name = config[`tier${t}_name`] || DEFAULT_TIERS[t]?.name || `Tier ${t}`;
    const threshold = config[`tier${t}_threshold`] || 0;
    text += `${TIER_EMOJI[t]} ${name}: <b>${Number(threshold).toLocaleString()}</b> tokens\n`;
    buttons.push([{ text: `Edit ${TIER_EMOJI[t]} ${name}`, callback_data: `gate:editthreshold:${configId}:${t}` }]);
  }
  text += `\nTap a tier to change its threshold:`;
  buttons.push([
    { text: '1 Tier', callback_data: `gate:settiers:${configId}:1` },
    { text: '2 Tiers', callback_data: `gate:settiers:${configId}:2` },
    { text: '3 Tiers', callback_data: `gate:settiers:${configId}:3` },
    { text: '4 Tiers', callback_data: `gate:settiers:${configId}:4` },
  ]);
  buttons.push([{ text: '◀️ Back', callback_data: `gate:back:${configId}` }]);
  await bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } });
}

// Validate threshold against adjacent tiers (ascending order)
function validateThresholdOrder(config, tier, value) {
  const below = tier > 1 ? (config[`tier${tier - 1}_threshold`] || 0) : 0;
  const above = tier < config.tiers_active ? (config[`tier${tier + 1}_threshold`] || Infinity) : Infinity;
  if (value <= below) {
    const belowName = config[`tier${tier - 1}_name`] || `T${tier - 1}`;
    return `⚠️ Must be higher than ${belowName} (${Number(below).toLocaleString()}). Enter a higher number.`;
  }
  if (value >= above && above !== Infinity) {
    const aboveName = config[`tier${tier + 1}_name`] || `T${tier + 1}`;
    return `⚠️ Must be lower than ${aboveName} (${Number(above).toLocaleString()}). Enter a lower number.`;
  }
  return null;
}

function buildWizardKeyboard(config) {
  return {
    inline_keyboard: [
      [
        { text: config.enabled ? '🔴 Disable' : '🟢 Enable', callback_data: `gate:toggle:${config.id}` },
        { text: '📊 Set Tiers', callback_data: `gate:tiers:${config.id}` },
      ],
      [
        { text: '✏️ Rename Tiers', callback_data: `gate:rename:${config.id}` },
        { text: '⏱ Re-verify', callback_data: `gate:interval:${config.id}` },
      ],
      [
        { text: '🛡 Grace Period', callback_data: `gate:grace:${config.id}` },
        { text: '⏳ Anti-Snipe', callback_data: `gate:antsnipe:${config.id}` },
      ],
      [
        { text: '💬 Join Message', callback_data: `gate:welcome:${config.id}` },
        { text: '📩 Welcome DM', callback_data: `gate:welcomedm:${config.id}` },
      ],
      [
        { text: '📋 Verified Users', callback_data: `gate:users:${config.id}` },
        { text: '📊 Stats', callback_data: `gate:stats:${config.id}` },
      ],
      [
        { text: config.milestones_enabled !== false ? '🔔 Milestones: ON' : '🔕 Milestones: OFF', callback_data: `gate:milestones:${config.id}` },
      ],
    ],
  };
}

// ================================================================
// AUTO-RESTRICT ON JOIN
// ================================================================

async function handleNewMember(bot, msg, supabase) {
  const chatId = msg.chat.id.toString();
  const { data: config } = await supabase
    .from('gate_config')
    .select('id, enabled, welcome_message, listing_id')
    .eq('chat_id', chatId)
    .eq('enabled', true)
    .single();
  if (!config) return;

  for (const member of (msg.new_chat_members || [])) {
    if (member.is_bot) continue;
    const userId = member.id;

    const { data: existing } = await supabase
      .from('gate_verifications')
      .select('verified')
      .eq('chat_id', chatId)
      .eq('telegram_user_id', userId.toString())
      .eq('verified', true)
      .eq('revoked', false)
      .single();
    if (existing) continue;

    try {
      await bot.restrictChatMember(msg.chat.id, userId, {
        permissions: { can_send_messages: false, can_send_media_messages: false, can_send_polls: false, can_send_other_messages: false, can_add_web_page_previews: false, can_change_info: false, can_invite_users: false, can_pin_messages: false },
      });
    } catch (err) {
      console.error(`[GATE] Failed to restrict ${userId}:`, err.message);
      continue;
    }

    const verifyUrl = `${VERIFY_BASE_URL}/verify/${config.listing_id}?uid=${userId}&chat=${chatId}`;
    const username = member.username ? `@${member.username}` : member.first_name;
    await bot.sendMessage(msg.chat.id,
      `👋 Welcome ${username}!\n\n${config.welcome_message || 'Verify your holdings to unlock access.'}\n\nTap below to verify:`,
      { parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '🔐 Verify Holdings', url: verifyUrl }]] } }
    );
  }
}

// ================================================================
// /verify
// ================================================================

async function handleVerify(bot, msg, supabase) {
  const chatId = msg.chat.id.toString();
  const userId = msg.from.id.toString();

  const { data: config } = await supabase
    .from('gate_config').select('id, enabled, listing_id')
    .eq('chat_id', chatId).eq('enabled', true).single();
  if (!config) return bot.sendMessage(msg.chat.id, 'Token gating is not enabled in this group.');

  const { data: existing } = await supabase
    .from('gate_verifications').select('current_tier, tier_name')
    .eq('chat_id', chatId).eq('telegram_user_id', userId)
    .eq('verified', true).eq('revoked', false).single();

  if (existing) {
    return bot.sendMessage(msg.chat.id,
      `✅ Already verified as ${TIER_EMOJI[existing.current_tier] || ''} ${existing.tier_name || 'Member'}. Use /reverify to re-check.`);
  }

  const verifyUrl = `${VERIFY_BASE_URL}/verify/${config.listing_id}?uid=${userId}&chat=${chatId}`;
  try {
    await bot.sendMessage(userId,
      `🔐 <b>Token Verification</b>\n\nConnect your Solana wallet to verify holdings.\n\n<b>Signature only</b> — no tokens moved, no approvals granted.`,
      { parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '🔐 Connect Wallet & Verify', url: verifyUrl }]] } }
    );
    await bot.sendMessage(msg.chat.id, `📩 Verification link sent to your DMs, ${msg.from.username ? '@' + msg.from.username : msg.from.first_name}.`);
  } catch (err) {
    await bot.sendMessage(msg.chat.id, '🔐 Verify your holdings:',
      { reply_markup: { inline_keyboard: [[{ text: '🔐 Connect Wallet & Verify', url: verifyUrl }]] } }).catch(err => console.error('[TG-SEND]', err.message));
  }
}

// ================================================================
// /reverify
// ================================================================

async function handleReverify(bot, msg, supabase) {
  const chatId = msg.chat.id.toString();
  const userId = msg.from.id.toString();
  const { data: v } = await supabase
    .from('gate_verifications').select('id, wallet_address')
    .eq('chat_id', chatId).eq('telegram_user_id', userId).single();
  if (!v || !v.wallet_address) return bot.sendMessage(msg.chat.id, 'Use /verify first.');

  await bot.sendMessage(msg.chat.id, '🔄 Re-checking...');
  const result = await recheckSingleVerification(supabase, bot, v.id);
  if (result.success) {
    await bot.sendMessage(msg.chat.id, `✅ ${TIER_EMOJI[result.tier] || ''} ${result.tierName} — ${result.balance.toLocaleString()} tokens`);
  } else {
    await bot.sendMessage(msg.chat.id, `⚠️ ${result.message}`);
  }
}

// ================================================================
// /gate setup — Admin DM wizard
// ================================================================

async function handleGateSetup(bot, msg, supabase) {
  const chatId = msg.chat.id;
  const userId = msg.from.id.toString();
  const admins = await bot.getChatAdministrators(chatId);
  if (!admins.some(a => a.user.id.toString() === userId)) return bot.sendMessage(chatId, '⛔ Admin only.');

  const lock = acquireLock(chatId, 'gate_setup', userId);
  if (!lock.ok) return bot.sendMessage(chatId, lock.message);

  const { data: listing } = await supabase
    .from('token_listings').select('id, token_ticker, contract_address')
    .eq('group_chat_id', chatId.toString()).in('status', ['active', 'low_score']).single();
  if (!listing) return bot.sendMessage(chatId, '❌ No token listed. Run /submit first.');

  let { data: config } = await supabase.from('gate_config').select('*').eq('listing_id', listing.id).single();

  try {
    if (!config) {
      const { data: nc } = await supabase.from('gate_config').insert({
        listing_id: listing.id, chat_id: chatId.toString(), token_address: listing.contract_address,
        enabled: false, tiers_active: 1, tier1_threshold: 1000,
      }).select().single();
      config = nc;
    }

    await bot.sendMessage(userId,
      `🔐 <b>Token Gate Setup</b> — $${listing.token_ticker}\n\n` +
      `Status: ${config.enabled ? '✅ Active' : '❌ Off'}\n` +
      `Re-verify: every ${config.reverify_interval_hours || 24}h\n` +
      `Grace period: ${config.grace_period_hours || 24}h\n` +
      `Anti-snipe: ${config.min_hold_minutes || 60} min\n\n` +
      buildTierSummary(config),
      { parse_mode: 'HTML', reply_markup: buildWizardKeyboard(config) }
    );
    await bot.sendMessage(chatId, `🔐 Gate setup sent to your DMs @${msg.from.username || 'admin'}.`);
  } catch (err) {
    await bot.sendMessage(chatId, '❌ Can\'t DM you. Start a chat with @KatapultLaunchBot first.').catch(err => console.error('[TG-SEND]', err.message));
  }
}

// ================================================================
// /gate on | /gate off
// ================================================================

async function handleGateToggle(bot, msg, supabase, enable) {
  const chatId = msg.chat.id;
  const userId = msg.from.id.toString();
  const admins = await bot.getChatAdministrators(chatId);
  if (!admins.some(a => a.user.id.toString() === userId)) return;

  const { data: config } = await supabase.from('gate_config').select('id').eq('chat_id', chatId.toString()).single();
  if (!config) return bot.sendMessage(chatId, '❌ Run /gate setup first.');

  await supabase.from('gate_config').update({ enabled: enable }).eq('id', config.id);
  await bot.sendMessage(chatId,
    enable ? '🔐 Token gating is now <b>active</b>.' : '🔓 Token gating disabled.',
    { parse_mode: 'HTML' }
  );
}

// ================================================================
// /gate stats
// ================================================================

async function handleGateStats(bot, msg, supabase) {
  const chatId = msg.chat.id;
  const userId = msg.from.id.toString();
  const admins = await bot.getChatAdministrators(chatId);
  if (!admins.some(a => a.user.id.toString() === userId)) return bot.sendMessage(chatId, '⛔ Admin only.');

  const { data: config } = await supabase.from('gate_config').select('chat_id, listing_id')
    .eq('chat_id', chatId.toString()).single();
  if (!config) return bot.sendMessage(chatId, '❌ Run /gate setup first.');

  const { data: listing } = await supabase.from('token_listings').select('token_ticker').eq('id', config.listing_id).single();
  const ticker = listing?.token_ticker || '???';

  // Total verified
  const { count: total } = await supabase.from('gate_verifications').select('*', { count: 'exact', head: true })
    .eq('chat_id', config.chat_id).eq('verified', true).eq('revoked', false);

  // This week
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const { count: thisWeek } = await supabase.from('gate_verifications').select('*', { count: 'exact', head: true })
    .eq('chat_id', config.chat_id).eq('verified', true).gte('verified_at', weekAgo);

  // Tier distribution
  const { data: tierDist } = await supabase.from('gate_verifications')
    .select('current_tier, tier_name').eq('chat_id', config.chat_id).eq('verified', true).eq('revoked', false);
  const tiers = {};
  let totalBalance = 0;
  const { data: balances } = await supabase.from('gate_verifications')
    .select('current_tier, token_balance').eq('chat_id', config.chat_id).eq('verified', true).eq('revoked', false);
  for (const v of (balances || [])) {
    tiers[v.current_tier] = (tiers[v.current_tier] || 0) + 1;
    totalBalance += Number(v.token_balance || 0);
  }

  // Top 5 holders
  const { data: topHolders } = await supabase.from('gate_verifications')
    .select('telegram_username, current_tier, token_balance')
    .eq('chat_id', config.chat_id).eq('verified', true).eq('revoked', false)
    .order('token_balance', { ascending: false }).limit(5);

  // Recent verifications
  const { data: recentVerified } = await supabase.from('gate_verification_logs')
    .select('telegram_user_id, action, created_at')
    .eq('chat_id', config.chat_id).eq('action', 'verified')
    .order('created_at', { ascending: false }).limit(5);

  // Recent revocations
  const { data: recentRevoked } = await supabase.from('gate_verification_logs')
    .select('telegram_user_id, action, created_at')
    .eq('chat_id', config.chat_id).eq('action', 'revoked')
    .order('created_at', { ascending: false }).limit(5);

  let msg2 = `📊 <b>Gate Stats — $${ticker}</b>\n\n`;
  msg2 += `Total verified: <b>${total || 0}</b>\n`;
  msg2 += `This week: <b>${thisWeek || 0}</b>\n`;
  msg2 += `Avg balance: <b>${total ? Math.floor(totalBalance / total).toLocaleString() : 0}</b> tokens\n\n`;

  msg2 += `<b>Tier distribution:</b>\n`;
  for (const [t, count] of Object.entries(tiers).sort((a, b) => b[0] - a[0])) {
    msg2 += `${TIER_EMOJI[t] || ''} Tier ${t}: ${count}\n`;
  }

  if (topHolders?.length) {
    msg2 += `\n<b>Top holders:</b>\n`;
    for (const h of topHolders) {
      msg2 += `${TIER_EMOJI[h.current_tier] || ''} @${h.telegram_username || '?'} — ${Math.floor(h.token_balance).toLocaleString()}\n`;
    }
  }

  try {
    await bot.sendMessage(userId, msg2, { parse_mode: 'HTML' });
    await bot.sendMessage(chatId, `📊 Stats sent to your DMs.`);
  } catch (e) {
    await bot.sendMessage(chatId, msg2, { parse_mode: 'HTML' }).catch(err => console.error('[TG-SEND]', err.message));
  }
}

// ================================================================
// CALLBACK HANDLER
// ================================================================

async function handleGateCallback(bot, callbackQuery, supabase) {
  const data = callbackQuery.data;
  const userId = callbackQuery.from.id.toString();
  const dmChatId = callbackQuery.message.chat.id;
  const parts = data.split(':');
  const action = parts[1];
  const configId = parts[2];

  // SECURITY: every gate-config mutation requires the clicker to be an admin
  // in the group the config applies to. Without this, anyone in the DM with
  // the bot who could craft (or reuse) a callback referencing a configId
  // could modify another group's gate thresholds.
  if (configId) {
    try {
      const { data: cfg } = await supabase
        .from('gate_config')
        .select('chat_id')
        .eq('id', configId)
        .single();
      if (!cfg) {
        return bot.answerCallbackQuery(callbackQuery.id, { text: 'Gate config not found.' });
      }
      const admins = await bot.getChatAdministrators(cfg.chat_id);
      const isAdmin = admins.some((a) => a.user.id.toString() === userId);
      if (!isAdmin) {
        return bot.answerCallbackQuery(callbackQuery.id, {
          text: '🔒 Only group admins can modify this gate.',
          show_alert: true,
        });
      }
    } catch (e) {
      console.warn('[GATE] admin check failed:', e.message);
      return bot.answerCallbackQuery(callbackQuery.id, { text: 'Could not verify admin status.' });
    }
  }

  // --- Toggle ---
  if (action === 'toggle') {
    const { data: config } = await supabase.from('gate_config').select('enabled, chat_id').eq('id', configId).single();
    if (!config) return bot.answerCallbackQuery(callbackQuery.id, { text: 'Not found.' });
    const newState = !config.enabled;
    await supabase.from('gate_config').update({ enabled: newState }).eq('id', configId);
    await bot.answerCallbackQuery(callbackQuery.id, { text: newState ? '🟢 Enabled!' : '🔴 Disabled.' });
    try {
      await bot.sendMessage(config.chat_id, newState ? '🔐 Token gating <b>active</b>.' : '🔓 Gating disabled.', { parse_mode: 'HTML' });
    } catch (e) { console.warn('[GATE] toggle notification:', e.message); }
    return;
  }

  // --- Tiers: show current thresholds with edit buttons ---
  if (action === 'tiers') {
    dmSessions.delete(userId); // cancel any pending input
    await bot.answerCallbackQuery(callbackQuery.id);
    await showTierView(bot, dmChatId, supabase, configId);
    return;
  }

  // --- Edit threshold for a specific tier (preset buttons) ---
  if (action === 'editthreshold') {
    const tier = parseInt(parts[3]);
    const { data: config } = await supabase.from('gate_config').select('*').eq('id', configId).single();
    const name = config?.[`tier${tier}_name`] || DEFAULT_TIERS[tier]?.name || `Tier ${tier}`;
    const current = config?.[`tier${tier}_threshold`] || 0;

    await bot.answerCallbackQuery(callbackQuery.id);
    await bot.sendMessage(dmChatId,
      `${TIER_EMOJI[tier]} <b>Set ${name} threshold</b>\nCurrent: <b>${Number(current).toLocaleString()}</b> tokens\n\nPick a preset or enter custom:`,
      {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [
              { text: '1,000', callback_data: `gate:setthreshold:${configId}:${tier}:1000` },
              { text: '5,000', callback_data: `gate:setthreshold:${configId}:${tier}:5000` },
              { text: '10,000', callback_data: `gate:setthreshold:${configId}:${tier}:10000` },
            ],
            [
              { text: '50,000', callback_data: `gate:setthreshold:${configId}:${tier}:50000` },
              { text: '100,000', callback_data: `gate:setthreshold:${configId}:${tier}:100000` },
              { text: '500,000', callback_data: `gate:setthreshold:${configId}:${tier}:500000` },
            ],
            [
              { text: '1,000,000', callback_data: `gate:setthreshold:${configId}:${tier}:1000000` },
              { text: '✏️ Custom', callback_data: `gate:customthreshold:${configId}:${tier}` },
            ],
            [{ text: '◀️ Back', callback_data: `gate:tiers:${configId}` }],
          ],
        },
      }
    );
    return;
  }

  // --- Set threshold from preset ---
  if (action === 'setthreshold') {
    const tier = parseInt(parts[3]);
    const value = parseInt(parts[4]);
    dmSessions.delete(userId); // cancel any pending input

    const { data: config } = await supabase.from('gate_config').select('*').eq('id', configId).single();
    const err = config ? validateThresholdOrder(config, tier, value) : null;
    if (err) {
      await bot.answerCallbackQuery(callbackQuery.id, { text: err, show_alert: true });
      return;
    }

    await supabase.from('gate_config').update({ [`tier${tier}_threshold`]: value }).eq('id', configId);
    await bot.answerCallbackQuery(callbackQuery.id, { text: `✅ Set to ${value.toLocaleString()}` });
    await showTierView(bot, dmChatId, supabase, configId);
    return;
  }

  // --- Custom threshold: wait for DM input ---
  if (action === 'customthreshold') {
    const tier = parseInt(parts[3]);
    dmSessions.delete(userId); // cancel any prior pending input
    dmSessions.set(userId, withExpiry({ configId, awaiting: `custom_threshold_${tier}` }));
    await bot.answerCallbackQuery(callbackQuery.id);
    await bot.sendMessage(dmChatId, `Type the threshold number for Tier ${tier}:`);
    return;
  }

  // --- Set tier count ---
  if (action === 'settiers') {
    const count = parseInt(parts[3]);
    await supabase.from('gate_config').update({ tiers_active: count }).eq('id', configId);
    await bot.answerCallbackQuery(callbackQuery.id, { text: `✅ ${count} tier(s)` });
    return;
  }

  // --- Rename tiers ---
  if (action === 'rename') {
    const { data: config } = await supabase.from('gate_config').select('*').eq('id', configId).single();
    if (!config) return;
    await bot.answerCallbackQuery(callbackQuery.id);

    const buttons = [];
    for (let t = 1; t <= config.tiers_active; t++) {
      const name = config[`tier${t}_name`] || DEFAULT_TIERS[t]?.name || `Tier ${t}`;
      buttons.push([{ text: `✏️ ${TIER_EMOJI[t]} ${name}`, callback_data: `gate:renamepick:${configId}:${t}` }]);
    }
    buttons.push([{ text: '◀️ Back', callback_data: `gate:back:${configId}` }]);

    await bot.sendMessage(dmChatId, '✏️ <b>Rename Tiers</b>\n\nTap a tier to rename:', { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } });
    return;
  }

  if (action === 'renamepick') {
    const tier = parseInt(parts[3]);
    dmSessions.set(userId, withExpiry({ configId, awaiting: `rename_${tier}` }));
    await bot.answerCallbackQuery(callbackQuery.id);
    await bot.sendMessage(dmChatId, `Type the new name for Tier ${tier}:`);
    return;
  }

  // --- Re-verify interval ---
  if (action === 'interval') {
    await bot.answerCallbackQuery(callbackQuery.id);
    await bot.sendMessage(dmChatId, '⏱ <b>Re-verify Interval</b>', {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [
        [{ text: '6h', callback_data: `gate:setinterval:${configId}:6` }, { text: '12h', callback_data: `gate:setinterval:${configId}:12` }],
        [{ text: '24h', callback_data: `gate:setinterval:${configId}:24` }, { text: '48h', callback_data: `gate:setinterval:${configId}:48` }],
        [{ text: '◀️ Back', callback_data: `gate:back:${configId}` }],
      ]},
    });
    return;
  }
  if (action === 'setinterval') {
    await supabase.from('gate_config').update({ reverify_interval_hours: parseInt(parts[3]) }).eq('id', configId);
    await bot.answerCallbackQuery(callbackQuery.id, { text: `✅ Every ${parts[3]}h` });
    return;
  }

  // --- Grace period ---
  if (action === 'grace') {
    await bot.answerCallbackQuery(callbackQuery.id);
    await bot.sendMessage(dmChatId, '🛡 <b>Grace Period</b>\n\nHow long before restricting users who drop below threshold?', {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [
        [{ text: '0h (instant)', callback_data: `gate:setgrace:${configId}:0` }, { text: '6h', callback_data: `gate:setgrace:${configId}:6` }],
        [{ text: '12h', callback_data: `gate:setgrace:${configId}:12` }, { text: '24h', callback_data: `gate:setgrace:${configId}:24` }],
        [{ text: '48h', callback_data: `gate:setgrace:${configId}:48` }, { text: '72h', callback_data: `gate:setgrace:${configId}:72` }],
        [{ text: '◀️ Back', callback_data: `gate:back:${configId}` }],
      ]},
    });
    return;
  }
  if (action === 'setgrace') {
    await supabase.from('gate_config').update({ grace_period_hours: parseInt(parts[3]) }).eq('id', configId);
    await bot.answerCallbackQuery(callbackQuery.id, { text: `✅ Grace: ${parts[3]}h` });
    return;
  }

  // --- Anti-snipe ---
  if (action === 'antsnipe') {
    await bot.answerCallbackQuery(callbackQuery.id);
    await bot.sendMessage(dmChatId, '⏳ <b>Anti-Snipe Timer</b>\n\nMinimum hold time before verification is accepted:', {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [
        [{ text: '0 (off)', callback_data: `gate:setsnipe:${configId}:0` }, { text: '30 min', callback_data: `gate:setsnipe:${configId}:30` }],
        [{ text: '1 hour', callback_data: `gate:setsnipe:${configId}:60` }, { text: '6 hours', callback_data: `gate:setsnipe:${configId}:360` }],
        [{ text: '24 hours', callback_data: `gate:setsnipe:${configId}:1440` }],
        [{ text: '◀️ Back', callback_data: `gate:back:${configId}` }],
      ]},
    });
    return;
  }
  if (action === 'setsnipe') {
    await supabase.from('gate_config').update({ min_hold_minutes: parseInt(parts[3]) }).eq('id', configId);
    const label = parts[3] === '0' ? 'disabled' : `${parts[3]} min`;
    await bot.answerCallbackQuery(callbackQuery.id, { text: `✅ Anti-snipe: ${label}` });
    return;
  }

  // --- Welcome message (join group) ---
  if (action === 'welcome') {
    dmSessions.set(userId, withExpiry({ configId, awaiting: 'welcome' }));
    await bot.answerCallbackQuery(callbackQuery.id);
    await bot.sendMessage(dmChatId, '💬 Type the message new members see when they join (before verifying):');
    return;
  }

  // --- Welcome DM (after verify) ---
  if (action === 'welcomedm') {
    dmSessions.set(userId, withExpiry({ configId, awaiting: 'welcomedm' }));
    await bot.answerCallbackQuery(callbackQuery.id);
    await bot.sendMessage(dmChatId, '📩 Type the welcome DM sent to users after they verify.\nInclude any links, rules, or info.');
    return;
  }

  // --- Milestones toggle ---
  if (action === 'milestones') {
    const { data: config } = await supabase.from('gate_config').select('milestones_enabled').eq('id', configId).single();
    const newState = !(config?.milestones_enabled !== false);
    await supabase.from('gate_config').update({ milestones_enabled: newState }).eq('id', configId);
    await bot.answerCallbackQuery(callbackQuery.id, { text: newState ? '🔔 Milestones ON' : '🔕 Milestones OFF' });
    return;
  }

  // --- Stats (from wizard) ---
  if (action === 'stats') {
    const { data: config } = await supabase.from('gate_config').select('chat_id, listing_id').eq('id', configId).single();
    if (!config) return;
    // Reuse handleGateStats logic inline
    const { data: listing } = await supabase.from('token_listings').select('token_ticker').eq('id', config.listing_id).single();
    const { count: total } = await supabase.from('gate_verifications').select('*', { count: 'exact', head: true })
      .eq('chat_id', config.chat_id).eq('verified', true).eq('revoked', false);
    const { data: top } = await supabase.from('gate_verifications').select('telegram_username, current_tier, token_balance')
      .eq('chat_id', config.chat_id).eq('verified', true).eq('revoked', false)
      .order('token_balance', { ascending: false }).limit(5);

    let msg2 = `📊 <b>Stats — $${listing?.token_ticker || '?'}</b>\n\nVerified: <b>${total || 0}</b>\n`;
    if (top?.length) {
      msg2 += `\n<b>Top holders:</b>\n`;
      for (const h of top) msg2 += `${TIER_EMOJI[h.current_tier] || ''} @${h.telegram_username || '?'} — ${Math.floor(h.token_balance).toLocaleString()}\n`;
    }
    await bot.answerCallbackQuery(callbackQuery.id);
    await bot.sendMessage(dmChatId, msg2, { parse_mode: 'HTML' });
    return;
  }

  // --- View verified users ---
  if (action === 'users') {
    const { data: config } = await supabase.from('gate_config').select('chat_id').eq('id', configId).single();
    if (!config) return;
    const { data: users } = await supabase.from('gate_verifications')
      .select('telegram_username, current_tier, tier_name, token_balance')
      .eq('chat_id', config.chat_id).eq('verified', true).eq('revoked', false)
      .order('current_tier', { ascending: false }).limit(25);
    await bot.answerCallbackQuery(callbackQuery.id);
    if (!users?.length) return bot.sendMessage(dmChatId, 'No verified users yet.');
    let list = '📋 <b>Verified Users</b>\n\n';
    for (const u of users) list += `${TIER_EMOJI[u.current_tier] || ''} @${u.telegram_username || '?'} — ${u.tier_name} (${Math.floor(u.token_balance).toLocaleString()})\n`;
    await bot.sendMessage(dmChatId, list, { parse_mode: 'HTML' });
    return;
  }

  // --- Back to wizard main ---
  if (action === 'back') {
    const { data: config } = await supabase.from('gate_config').select('*').eq('id', configId).single();
    if (!config) return;
    await bot.answerCallbackQuery(callbackQuery.id);
    await bot.sendMessage(dmChatId,
      `🔐 <b>Gate Setup</b>\n\n${buildTierSummary(config)}`,
      { parse_mode: 'HTML', reply_markup: buildWizardKeyboard(config) }
    );
    return;
  }
}

// ================================================================
// DM INPUT HANDLER
// ================================================================

async function handleGateDMInput(bot, msg, supabase) {
  const userId = msg.from.id.toString();
  const text = (msg.text || '').trim();
  if (!text) return false;

  const session = dmSessions.get(userId);
  if (!session) return false;
  if (isExpired(session)) {
    dmSessions.delete(userId);
    await bot.sendMessage(msg.chat.id, '⏰ Session expired. Run the command again.');
    return true;
  }

  const { configId, awaiting } = session;
  dmSessions.delete(userId);

  // Custom threshold
  if (awaiting.startsWith('custom_threshold_')) {
    const tier = parseInt(awaiting.split('_')[2]);
    const value = parseInt(text.replace(/[,\s]/g, ''));
    if (isNaN(value) || value <= 0) {
      dmSessions.set(userId, session); // keep session for retry
      await bot.sendMessage(msg.chat.id, '❌ Enter a positive number.');
      return true;
    }

    // Validate ascending order
    const { data: config } = await supabase.from('gate_config').select('*').eq('id', configId).single();
    if (config) {
      const err = validateThresholdOrder(config, tier, value);
      if (err) {
        dmSessions.set(userId, session); // keep session for retry
        await bot.sendMessage(msg.chat.id, err);
        return true;
      }
    }

    // Session already deleted above — don't re-set
    await supabase.from('gate_config').update({ [`tier${tier}_threshold`]: value }).eq('id', configId);
    await bot.sendMessage(msg.chat.id, `✅ Tier ${tier} threshold set to <b>${value.toLocaleString()}</b>`, { parse_mode: 'HTML' });
    await showTierView(bot, msg.chat.id, supabase, configId);
    return true;
  }

  // Rename tier
  if (awaiting.startsWith('rename_')) {
    const tier = parseInt(awaiting.split('_')[1]);
    const name = text.slice(0, 20);
    await supabase.from('gate_config').update({ [`tier${tier}_name`]: name }).eq('id', configId);
    await bot.sendMessage(msg.chat.id, `✅ Tier ${tier} renamed to <b>${name}</b>`, { parse_mode: 'HTML' });
    return true;
  }

  // Welcome message (join)
  if (awaiting === 'welcome') {
    await supabase.from('gate_config').update({ welcome_message: text }).eq('id', configId);
    await bot.sendMessage(msg.chat.id, '✅ Join message updated.');
    return true;
  }

  // Welcome DM (post-verify)
  if (awaiting === 'welcomedm') {
    await supabase.from('gate_config').update({ welcome_dm_message: text }).eq('id', configId);
    await bot.sendMessage(msg.chat.id, '✅ Welcome DM updated.');
    return true;
  }

  return false;
}

// ================================================================
// RE-VERIFICATION CRON
// ================================================================

async function runReverification(supabase, bot) {
  const { data: configs } = await supabase.from('gate_config').select('*').eq('enabled', true);
  if (!configs?.length) return;

  for (const config of configs) {
    const cutoff = new Date(Date.now() - (config.reverify_interval_hours || 24) * 3600000).toISOString();
    const { data: verifications } = await supabase.from('gate_verifications')
      .select('*').eq('chat_id', config.chat_id).eq('verified', true).eq('revoked', false)
      .lt('last_checked_at', cutoff);
    if (!verifications?.length) continue;

    for (const v of verifications) {
      await recheckSingleVerification(supabase, bot, v.id);
      await new Promise(r => setTimeout(r, 500));
    }
    try { await supabase.from('gate_config').update({ last_reverify_at: new Date().toISOString() }).eq('id', config.id); } catch (e) { console.warn('[GATE] reverify timestamp update:', e.message); }
  }
}

// ================================================================
// RE-CHECK — with grace period
// ================================================================

async function recheckSingleVerification(supabase, bot, verificationId) {
  const { data: v } = await supabase.from('gate_verifications').select('*').eq('id', verificationId).single();
  if (!v) return { success: false, message: 'Not found.' };

  const { data: config } = await supabase.from('gate_config').select('*').eq('id', v.gate_config_id).single();
  if (!config) return { success: false, message: 'Config not found.' };

  let balance;
  try { balance = await getTokenBalance(v.wallet_address, config.token_address); }
  catch (err) { return { success: false, message: 'Balance check failed.' }; }

  let newTier = 0, newTierName = 'Below threshold';
  for (let t = config.tiers_active; t >= 1; t--) {
    if (balance >= (config[`tier${t}_threshold`] || 0)) {
      newTier = t; newTierName = config[`tier${t}_name`] || `Tier ${t}`; break;
    }
  }

  const oldTier = v.current_tier;
  const gracePeriodMs = (config.grace_period_hours || 24) * 3600000;

  // Holdings dropped to 0
  if (newTier === 0 && oldTier > 0) {
    // Grace period: warn first, restrict later
    if (gracePeriodMs > 0 && !v.grace_until) {
      const graceUntil = new Date(Date.now() + gracePeriodMs);
      await supabase.from('gate_verifications').update({
        token_balance: balance, grace_until: graceUntil.toISOString(), grace_warned: true,
        last_checked_at: new Date().toISOString(), check_count: (v.check_count || 0) + 1,
      }).eq('id', verificationId);

      // DM the user
      try {
        const { data: listing } = await supabase.from('token_listings').select('token_ticker').eq('id', v.listing_id).single();
        await bot.sendMessage(v.telegram_user_id,
          `⚠️ Your holdings in $${listing?.token_ticker || '???'} dropped below ${Number(config.tier1_threshold).toLocaleString()} tokens.\n\n` +
          `You have ${config.grace_period_hours}h to restore your balance or access will be restricted.`,
        );
      } catch (e) { console.warn('[GATE] grace period DM to user:', e.message); }

      // DM admin
      try {
        const admins = await bot.getChatAdministrators(config.chat_id);
        const creator = admins.find(a => a.status === 'creator');
        if (creator) {
          await bot.sendMessage(creator.user.id,
            `⚠️ @${v.telegram_username || 'User'} holdings dropped below threshold. Grace period: ${config.grace_period_hours}h.`);
        }
      } catch (e) { console.warn('[GATE] grace period DM to admin:', e.message); }

      return { success: true, tier: oldTier, tierName: 'Grace period', balance };
    }

    // Grace expired or no grace period — restrict
    if (v.grace_until && new Date(v.grace_until) > new Date()) {
      // Still in grace period
      await supabase.from('gate_verifications').update({
        token_balance: balance, last_checked_at: new Date().toISOString(), check_count: (v.check_count || 0) + 1,
      }).eq('id', verificationId);
      return { success: true, tier: oldTier, tierName: 'Grace period', balance };
    }

    // Restrict
    await supabase.from('gate_verifications').update({
      token_balance: balance, current_tier: 0, tier_name: 'Below threshold',
      last_checked_at: new Date().toISOString(), check_count: (v.check_count || 0) + 1,
      revoked: true, revoked_at: new Date().toISOString(), revoked_reason: 'sold',
      grace_until: null, grace_warned: false,
    }).eq('id', verificationId);

    try {
      await bot.restrictChatMember(v.chat_id, parseInt(v.telegram_user_id), {
        permissions: { can_send_messages: false, can_send_media_messages: false, can_send_polls: false, can_send_other_messages: false, can_add_web_page_previews: false },
      });
      await bot.sendMessage(v.chat_id,
        `🔒 @${v.telegram_username || 'User'} restricted — holdings below minimum.\nUse /verify to re-verify.`,
        { parse_mode: 'HTML' });
    } catch (err) { console.error(`[GATE] Restrict failed:`, err.message); }

    // DM admin about restriction
    try {
      const admins = await bot.getChatAdministrators(config.chat_id);
      const creator = admins.find(a => a.status === 'creator');
      if (creator) {
        const { data: listing } = await supabase.from('token_listings').select('token_ticker').eq('id', v.listing_id).single();
        await bot.sendMessage(creator.user.id,
          `🔒 @${v.telegram_username || 'User'} was restricted in $${listing?.token_ticker || '?'} group — holdings below ${Number(config.tier1_threshold).toLocaleString()}.`);
      }
    } catch (e) { console.warn('[GATE] restriction notification to admin:', e.message); }

    await supabase.from('gate_verification_logs').insert({
      verification_id: v.id, chat_id: v.chat_id, telegram_user_id: v.telegram_user_id,
      wallet_address: v.wallet_address, action: 'revoked', old_tier: oldTier, new_tier: 0,
      token_balance: balance, reason: 'Holdings below threshold',
    });

    return { success: true, tier: 0, tierName: 'Revoked', balance };

  } else if (newTier > 0 && v.grace_until) {
    // They re-bought during grace — clear grace
    await supabase.from('gate_verifications').update({
      token_balance: balance, current_tier: newTier, tier_name: newTierName,
      last_checked_at: new Date().toISOString(), check_count: (v.check_count || 0) + 1,
      grace_until: null, grace_warned: false,
    }).eq('id', verificationId);
    return { success: true, tier: newTier, tierName: newTierName, balance };

  } else {
    // Normal update (tier change or no change)
    await supabase.from('gate_verifications').update({
      token_balance: balance, current_tier: newTier, tier_name: newTierName,
      last_checked_at: new Date().toISOString(), check_count: (v.check_count || 0) + 1,
    }).eq('id', verificationId);

    if (newTier !== oldTier && newTier > 0 && oldTier > 0) {
      const logAction = newTier > oldTier ? 'upgraded' : 'downgraded';
      await supabase.from('gate_verification_logs').insert({
        verification_id: v.id, chat_id: v.chat_id, telegram_user_id: v.telegram_user_id,
        wallet_address: v.wallet_address, action: logAction, old_tier: oldTier, new_tier: newTier, token_balance: balance,
      });
      if (newTier > oldTier) {
        try { await bot.sendMessage(v.chat_id, `${TIER_EMOJI[newTier]} @${v.telegram_username || 'User'} upgraded to <b>${newTierName}</b>! 🎉`, { parse_mode: 'HTML' }); } catch (e) { console.warn('[GATE] tier upgrade notification:', e.message); }
      }
    }

    return { success: true, tier: newTier, tierName: newTierName, balance };
  }
}

// ================================================================
// MILESTONE CHECK — call after every successful verification
// ================================================================

async function checkMilestone(supabase, bot, config) {
  if (config.milestones_enabled === false) return;

  const { count } = await supabase.from('gate_verifications').select('*', { count: 'exact', head: true })
    .eq('chat_id', config.chat_id).eq('verified', true).eq('revoked', false);

  const lastMilestone = config.last_milestone || 0;
  for (const m of MILESTONES) {
    if (count >= m && m > lastMilestone) {
      try { await supabase.from('gate_config').update({ last_milestone: m }).eq('id', config.id); } catch (e) { console.warn('[GATE] milestone update:', e.message); }
      const { data: listing } = await supabase.from('token_listings').select('token_ticker').eq('id', config.listing_id).single();
      try {
        await bot.sendMessage(config.chat_id,
          `🎉 <b>Milestone!</b> ${m} verified holders in $${listing?.token_ticker || '???'}! The community is growing 🚀`,
          { parse_mode: 'HTML' });
      } catch (e) { console.warn('[GATE] milestone announcement:', e.message); }
      break; // only announce one milestone at a time
    }
  }
}

// ================================================================
// SEND WELCOME DM — call after successful verification
// ================================================================

async function sendWelcomeDM(bot, supabase, config, userId, tierName, balance) {
  const { data: listing } = await supabase.from('token_listings').select('token_ticker, contract_address').eq('id', config.listing_id).single();
  const ticker = listing?.token_ticker || '???';
  const ca = listing?.contract_address || '';

  let dm = config.welcome_dm_message || `Welcome to $${ticker}! You're verified as ${tierName}.`;
  dm += `\n\nYour balance: ${Math.floor(balance).toLocaleString()} tokens`;

  if (ca) {
    dm += `\n\n<a href="https://dexscreener.com/solana/${ca}">Chart</a> | <a href="https://pump.fun/${ca}">Pump</a>`;
  }

  try {
    await bot.sendMessage(userId, dm, { parse_mode: 'HTML' });
  } catch (e) { console.warn('[GATE] welcome DM failed (user may not have started bot):', e.message); }
}

// ================================================================
// TOKEN BALANCE + ANTI-SNIPE CHECK
// ================================================================

async function getTokenBalance(walletAddress, tokenMintAddress) {
  const HELIUS_API_KEY = process.env.HELIUS_API_KEY;
  const url = `https://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`;

  const response = await safeFetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTokenAccountsByOwner',
      params: [walletAddress, { mint: tokenMintAddress }, { encoding: 'jsonParsed' }] }),
  });
  const data = await response.json();
  if (data.error) throw new Error(data.error.message);

  const accounts = data.result?.value || [];
  let total = 0;
  for (const account of accounts) total += parseFloat(account.account.data.parsed.info.tokenAmount.uiAmount || 0);
  return total;
}

async function checkHoldDuration(walletAddress, tokenMintAddress, minMinutes) {
  if (!minMinutes || minMinutes <= 0) return { ok: true };
  const HELIUS_API_KEY = process.env.HELIUS_API_KEY;
  const url = `https://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`;

  try {
    // Get token accounts first
    const acctRes = await safeFetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTokenAccountsByOwner',
        params: [walletAddress, { mint: tokenMintAddress }, { encoding: 'jsonParsed' }] }),
    });
    const acctData = await acctRes.json();
    const accounts = acctData.result?.value || [];
    if (accounts.length === 0) return { ok: false, minutesLeft: minMinutes };

    const tokenAcctAddress = accounts[0].pubkey;

    // Get recent signatures for the token account
    const sigRes = await safeFetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'getSignaturesForAddress',
        params: [tokenAcctAddress, { limit: 1 }] }),
    });
    const sigData = await sigRes.json();
    const sigs = sigData.result || [];

    if (sigs.length === 0) return { ok: true }; // very old account, no recent activity

    const lastTxTime = sigs[0].blockTime * 1000;
    const holdMs = Date.now() - lastTxTime;
    const holdMin = holdMs / 60000;

    if (holdMin >= minMinutes) return { ok: true };
    return { ok: false, minutesLeft: Math.ceil(minMinutes - holdMin) };
  } catch (e) {
    console.error('[GATE] Anti-snipe check failed:', e.message);
    return { ok: true }; // fail open — don't block on RPC errors
  }
}

// Cleanup expired DM sessions every 10 minutes
setInterval(() => {
  const now = Date.now();
  for (const [key, session] of dmSessions.entries()) {
    if (session.expiresAt && now > session.expiresAt) dmSessions.delete(key);
  }
}, 10 * 60 * 1000);

// ================================================================
// EXPORTS
// ================================================================

module.exports = {
  handleNewMember,
  handleVerify,
  handleReverify,
  handleGateSetup,
  handleGateToggle,
  handleGateStats,
  handleGateCallback,
  handleGateDMInput,
  runReverification,
  recheckSingleVerification,
  checkMilestone,
  sendWelcomeDM,
  getTokenBalance,
  checkHoldDuration,
};
