require('dotenv').config();

const TelegramBot = require('node-telegram-bot-api');
const { handleStart } = require('./commands/start');
const { handleLeaderboard } = require('./commands/leaderboard');
const { handleSubmit, handleSubmitStep, handleSubmitConfirm, handleSubmitCancel, handleMetaConfirm, handleMetaEdit, hasActiveSession } = require('./commands/submit');
const { handleVote, handleVoteCallback, handleVotePickCallback } = require('./commands/vote');
const { handleMy } = require('./commands/my');
const { postDailyLeaderboard, scheduleDailyPost } = require('./services/daily');
const { postDailyTop3, scheduleTrendingPost } = require('./services/trending-channel');
const { handleBoost } = require('./commands/boost');
const { handleScore } = require('./commands/score');
const { handleArt, handleArtCallback, handleArtCategoryCallback, handleArtRandomCallback, handleArtMenuCallback } = require('./commands/art');
const { runBatch, cleanupOldBackgrounds } = require('./services/batch-generator');
const { handleWelcomeKeep, handleWelcomeRegen, handleWelcomeSkip, handleWelcomePackCommand } = require('./services/welcome-pack');
const { scheduleHealthCron } = require('./services/health-cron');
const { handleRemove, handleRemoveConfirm, handleRemoveCancel } = require('./commands/remove');
const { handleHeartCallback, handleThreshold } = require('./commands/hearts');
const { handleLogo, handleLogoPhoto, handleLogoCancel, hasPendingUpload } = require('./commands/logo');
const { supabase, isHealthy } = require('./lib/supabase');
const { handleBuybot, handleBuybotWizardCallback, handleCustomThresholdInput, handleCustomTextInput, handleWizardUpload, handleWizardDeepLink, handleBuybotTxVerify } = require('./commands/buybot');
const { handleBuybotArt, handleWizardCallback, handleWizardCancel } = require('./commands/buybot-art');
const { handleArtManage, handleArtManageCallback } = require('./commands/art-manage');
const { handleBuybotUpload, handlePendingUpload, handleUploadCallback } = require('./commands/buybot-upload');
const { handleArtEvent, handleArtEventEnd, handleBuyArt, handleArtDownloadCallback, handleArtVoteCallback, handleArtReviewCallback } = require('./commands/art-events');
const { handleRaid, handleRaidStop } = require('./commands/raid');
const { handleRaidArt, handleRaidArtCallback, handleRaidArtUpload } = require('./commands/raid-art');
const { startRaidWizard, handleWizardCallback: handleRaidWizardCallback } = require('./services/raid-wizard');
const { requireRaidSetup } = require('./lib/raid-setup-gate');
const { handleRaidJoin, handleRaidAction, getActiveRaid, restoreActiveRaids } = require('./services/raid-engine');
const { sendAdminControls, handleAdminDmCallback } = require('./services/raid-admin-dm');
const { handleAddLast } = require('./commands/addlast');
const { handleSpotlight } = require('./commands/spotlight');
const { handleSpotlightAlert, handleMilestoneAlert, handleSpotlightBatch } = require('./services/spotlight-alert');
const { handleNft, handleCollectionCallback, handleBrowseCallback, handleEventCallback, handleGalleryCallback, handleHeartCallback: handleNftHeartCallback, handleFinaleCallback, handleV3WizCallback, handleV3ReviewCallback, handleV3ResumeCallback, handleV3PhotoUpload, pendingV3Uploads, handleNftDemoUpload, handleNftDemoCallback, pendingDemoUploads } = require('./commands/nft');
const { resumeStaleJobs } = require('./services/nft-generation-worker');
const { restoreEventTimers } = require('./services/nft-event');
const { startBuyAlertPoller, startWebhookRetryPoller } = require('./services/buy-alerts');
const { handleHelp, handleKatapult, handleInfoCallback } = require('./commands/katapult-info');
const {
  handleNewMember, handleVerify, handleReverify,
  handleGateSetup, handleGateToggle, handleGateStats,
  handleGateCallback, handleGateDMInput, runReverification,
} = require('./commands/gate');
const {
  rateLimited,
  guardedCallback,
  isDuplicateCallback,
  enqueueArt,
  getArtQueueStatus,
  checkVoteCache,
  setVoteCache,
  checkRateLimit,
} = require('./lib/guard');

// Validate required environment variables at startup
const REQUIRED_ENV = ['BOT_TOKEN', 'SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'HELIUS_API_KEY', 'RECEIVING_WALLET'];
for (const env of REQUIRED_ENV) {
  if (!process.env[env]) {
    console.error(`FATAL: Missing required environment variable: ${env}`);
    process.exit(1);
  }
}

const bot = new TelegramBot(process.env.BOT_TOKEN, {
  polling: { params: { allowed_updates: ['message', 'callback_query', 'my_chat_member', 'chat_member'] } },
});
console.log(`[BOOT] Instance started at ${new Date().toISOString()}`);
console.log('🚀 KatapultLaunchBot is running...');

// Phase 1 refactor: adapter coexists with legacy bot reference.
// Task 2f completes the swap by removing the legacy bot initialization.
const { TelegramAdapter } = require('./adapters/telegram');
const adapter = new TelegramAdapter();
const { setAdapter } = require('./adapters/telegram/singleton');
setAdapter(adapter);
// Phase 1 bridge: adapter borrows the legacy bot's TelegramBot instance
// to avoid double-polling the same token (409 Conflict). Task 2f
// transitions to adapter-owned polling and removes legacy listeners.
adapter.init({ existingBot: bot }).catch(err => {
  console.error('[ADAPTER] init failed:', err.message);
  // Non-fatal: legacy bot keeps working even if adapter init fails.
});

// wrapCommandHandler removed — all commands use bot.onText() until Phase 2 migration

function wrapCallbackHandler(handler) {
  return async (interaction) => {
    const query = {
      id: interaction.id,
      from: { id: Number(interaction.user.id), username: interaction.user.username, first_name: interaction.user.displayName },
      message: {
        chat: { id: interaction.channel.id, type: interaction.channel.type === 'dm' ? 'private' : interaction.channel.type, title: interaction.channel.name },
        message_id: Number(interaction.messageId) || 0,
      },
      data: interaction.customData || '',
    };
    return handler(bot, query);
  };
}

function compatActionsFromInlineKeyboard(inline_keyboard) {
  if (!inline_keyboard) return undefined;
  return inline_keyboard.map(row =>
    row.map(btn => ({
      id: btn.callback_data || btn.url || '',
      label: btn.text,
      style: btn.url ? 'link' : 'primary',
      url: btn.url,
    }))
  );
}

// Register commands from registry (Phase 1 — coexists with legacy setMyCommands)
const { getCommandsForPlatform } = require('./commands/registry');
const tgCommands = getCommandsForPlatform('telegram');
tgCommands.forEach(cmd => adapter.registerCommand(cmd));
adapter.syncCommands().catch(e => console.warn('[ADAPTER] syncCommands failed:', e.message));

// @katapult_demo_bot — second TelegramBot instance for public demo art generation.
// No-ops if BOT_TOKEN_DEMO is unset, so prod stays unchanged until env is added.
const { startDemoBot } = require('./demo-bot');
const demoBot = startDemoBot();

// Scoped command menus.
// Default scope = what anti-spam bots (Safeguard/Rose/Combot) see when they
// probe getMyCommands on group-add. Keep it minimal + benign.
// Private + group scopes hold the real list users discover via the / popup.
const DEFAULT_COMMANDS = [
  { command: 'start', description: 'Get started' },
  { command: 'help', description: 'Commands' },
];

const PRIVATE_COMMANDS = [
  { command: 'start', description: 'Welcome + get started' },
  { command: 'help', description: 'Quick command list' },
  { command: 'katapult', description: 'Interactive feature explorer' },
  { command: 'leaderboard', description: 'Trending tokens' },
  { command: 'vote', description: 'Vote for a token' },
  { command: 'submit', description: 'List your token' },
  { command: 'my', description: 'Your dashboard' },
  { command: 'mystatus', description: 'Your subscription status' },
  { command: 'badges', description: 'Achievement badges' },
  { command: 'premium', description: 'Personal subscription' },
  { command: 'verify', description: 'Verify token holdings' },
  { command: 'score', description: 'Security score' },
  { command: 'stats', description: 'Token dashboard' },
];

const GROUP_COMMANDS = [
  { command: 'help', description: 'Commands' },
  { command: 'commands', description: 'Full admin command reference' },
  { command: 'leaderboard', description: 'Trending tokens' },
  { command: 'vote', description: 'Vote for a token' },
  { command: 'art', description: 'AI hype card' },
  { command: 'video', description: 'AI cinematic video clip' },
  { command: 'score', description: 'Security score' },
  { command: 'stats', description: 'Token dashboard' },
  { command: 'voters', description: 'Voter leaderboard' },
  { command: 'badges', description: 'Achievement badges' },
  { command: 'raffle', description: 'Create or view raffles' },
  { command: 'boost', description: 'Promote a token / boost group' },
  { command: 'news', description: 'Daily brief' },
  { command: 'add', description: 'Set up token for group (admin)' },
  { command: 'gate', description: 'Token gating setup (admin)' },
  { command: 'buybot', description: 'Buy bot setup & art (admin)' },
  { command: 'buyart', description: 'Submit art during events' },
  { command: 'logo', description: 'Manage token logo (admin)' },
  { command: 'threshold', description: 'Set buy alert thresholds (admin)' },
  { command: 'upgrade', description: 'Group subscription (admin)' },
  { command: 'groupstatus', description: 'Group subscription status (admin)' },
  { command: 'remove', description: 'Remove your listing (admin)' },
  { command: 'addlast', description: 'Add last art to pool (admin)' },
  { command: 'promote', description: 'Buy ad slots (admin)' },
];

Promise.all([
  bot.setMyCommands(DEFAULT_COMMANDS),
  bot.setMyCommands(PRIVATE_COMMANDS, { scope: { type: 'all_private_chats' } }),
  bot.setMyCommands(GROUP_COMMANDS, { scope: { type: 'all_group_chats' } }),
]).catch(e => console.warn('[BOOT] setMyCommands failed:', e.message));

// Subscription expiry cron
const { startSubscriptionCron } = require('./services/subscription-cron');
startSubscriptionCron(bot);

// Clean up expired partner logos on startup + every 6 hours
const { purgeExpiredPartnerLogos } = require('./lib/art-engine/partner-cache');
purgeExpiredPartnerLogos().catch(err => console.error('[PARTNER-CACHE] Startup cleanup failed:', err.message));
setInterval(() => {
  purgeExpiredPartnerLogos().catch(err => console.error('[PARTNER-CACHE] Scheduled cleanup failed:', err.message));
}, 6 * 60 * 60 * 1000);
startBuyAlertPoller(bot);
startWebhookRetryPoller();

// Pre-bond graduation poller — checks hourly for PumpFun → Raydium graduation
const { startGraduationPoller } = require('./services/graduation-notifier');
startGraduationPoller(bot);

// Restore active NFT event timers on startup
restoreEventTimers(bot);

// Resume stale NFT v3 generation jobs on startup
resumeStaleJobs(bot).catch(e => console.warn('[NFT-V3] resumeStaleJobs failed:', e.message));

// Restore active raids from DB (survives bot restarts)
restoreActiveRaids(bot);

// Supabase heartbeat now lives in bot/lib/supabase.js (auto-retry + health tracking)
// isHealthy() imported above — used by guard layer + callback handler

// Graceful shutdown on SIGTERM (Railway sends this on redeploy)
process.on('SIGTERM', () => {
  console.log('[SHUTDOWN] SIGTERM received, stopping polling...');
  bot.stopPolling();
  if (demoBot) demoBot.stopPolling();
  process.exit(0);
});

process.on('SIGINT', () => {
  console.log('[SHUTDOWN] SIGINT received, stopping polling...');
  bot.stopPolling();
  if (demoBot) demoBot.stopPolling();
  process.exit(0);
});

// ==========================================
// SHARED: GROUP WELCOME MESSAGE
// ==========================================

async function sendGroupWelcome(bot, chatId) {
  // Only called by checkFirstContact (someone typed a command but bot isn't admin yet).
  // Keep it short — this is a reply to a user action, not an unsolicited message.
  await bot.sendMessage(chatId,
    '👋 *I need admin permissions to work here.*\n\n' +
    'Promote me to admin with:\n' +
    '• Delete messages\n' +
    '• Restrict members\n' +
    '• Pin messages\n' +
    '• Invite users\n\n' +
    '_Once I\'m admin, I\'ll activate automatically._',
    {
      parse_mode: 'Markdown',
    }
  );
}

// ==========================================
// GUARDED COMMAND HANDLERS
// ==========================================

const guardedVote = rateLimited('vote', handleVote);
const guardedLeaderboard = rateLimited('leaderboard', handleLeaderboard);
const guardedSubmit = rateLimited('submit', handleSubmit);
const guardedScore = rateLimited('score', handleScore);
const guardedMy = rateLimited('default', handleMy);

// ==========================================
// FIRST-CONTACT FALLBACK
// If the bot receives any command in a group it hasn't seen before,
// check if it's admin. If not, show the setup prompt.
// This catches all the edge cases where Telegram doesn't fire
// new_chat_members or my_chat_member events.
// ==========================================

const seenGroups = new Set();

async function checkFirstContact(bot, msg) {
  if (!msg.chat || msg.chat.type === 'private') return;
  const chatId = msg.chat.id;
  if (seenGroups.has(chatId)) return;
  seenGroups.add(chatId);

  // Check if we're admin — if yes, everything is fine
  try {
    const me = await bot.getMe();
    const member = await bot.getChatMember(chatId, me.id);
    if (member.status === 'administrator') return; // already set up properly
  } catch (e) {
    // Can't check — might not be in the group properly
  }

  // Check if this group already has a token configured
  const { data: existing } = await supabase
    .from('token_listings')
    .select('id')
    .eq('group_chat_id', chatId.toString())
    .in('status', ['active', 'low_score'])
    .limit(1)
    .single();

  if (existing) return; // already set up

  // First contact — show welcome
  console.log(`[FIRST-CONTACT] New group detected: ${msg.chat.title} (${chatId})`);
  try {
    await sendGroupWelcome(bot, chatId
    );
  } catch (e) {
    console.warn('[FIRST-CONTACT] Welcome failed:', e.message);
  }
}

// Hook into all group commands
bot.on('message', (msg) => {
  if (msg.text?.startsWith('/') && msg.chat.type !== 'private') {
    checkFirstContact(bot, msg).catch(e => console.warn('[FIRST-CONTACT] Error:', e.message));
  }
});

// ==========================================
// COMMAND HANDLERS
// ==========================================

// /start with optional deep link param
bot.onText(/\/start(.*)/, async (msg, match) => {
  const param = match[1]?.trim();

  if (param?.startsWith('activate_')) {
    const groupId = param.replace('activate_', '');
    // Create/update user — this /start is what enables Telegram admin promotion
    const { getOrCreateUser } = require('./services/users');
    await getOrCreateUser(msg.from);

    // Build a link back to the group if possible
    let backButton = [];
    try {
      const chat = await bot.getChat(groupId);
      if (chat.username) {
        backButton = [[{ text: '↩️ Back to Group', url: `https://t.me/${chat.username}` }]];
      }
    } catch (e) {
      // Private group — can't generate link
    }

    return bot.sendMessage(msg.chat.id,
      '✅ *Step 1 done — you\'re connected!*\n\n' +
      'Here\'s what Katapult does for your community:\n\n' +
      '🎨 *AI Art Cards* — unique promo art across 30+ themes\n' +
      '🎬 *AI Video Clips* — cinematic videos across 9 scenes\n' +
      '📊 *Buy Alerts* — real-time buy notifications with video cards\n' +
      '🛡️ *Security Score* — on-chain health scoring for your holders\n' +
      '🗳 *Community Tools* — voting, achievements, leaderboards, raffles\n' +
      '💎 *Premium Tiers* — unlock scenes, themes & more with SOL\n\n' +
      '*Step 2:* Head back to your group → tap my name → *Promote to Admin*\n' +
      '_Once I\'m admin, I\'ll pop up with the setup wizard!_\n\n' +
      '⚠️ *Bot not appearing in your group?*\n' +
      '_Anti-spam bots may auto-ban new bots. Fix: pause anti-spam, add Katapult, re-enable. Or whitelist first:_\n' +
      `_Rose:_ \`/whitelist ${process.env.BOT_USERNAME || '@YourBotHandle'}\`\n` +
      `_Heimdall:_ \`/heimdall whitelist ${process.env.BOT_USERNAME || '@YourBotHandle'}\`\n` +
      `_Safeguard:_ \`/safeguard whitelist ${process.env.BOT_USERNAME || '@YourBotHandle'}\`\n` +
      '_Or: temporarily disable anti-spam → add bot → re-enable_',
      {
        parse_mode: 'Markdown',
        reply_markup: backButton.length > 0 ? { inline_keyboard: backButton } : undefined,
      }
    );
  }

  if (param === 'vote') {
    return guardedVote(bot, msg, '');
  }

  if (param?.startsWith('verify_')) {
    // Deep-link from vote verify button — welcome + tell them to go back
    handleStart(bot, msg);
    return bot.sendMessage(msg.chat.id,
      '✅ You\'re verified! Go back to the group and vote — it\'ll work now.',
    );
  }

  if (param?.startsWith('bbwiz_')) {
    const parts = param.replace('bbwiz_', '').split('_');
    const groupId = parts[0];
    const tokenAddress = parts.slice(1).join('_');
    console.log(`[START] bbwiz deep link: param="${param}" groupId="${groupId}" tokenAddress="${tokenAddress}"`);
    if (groupId && tokenAddress) {
      return handleWizardDeepLink(bot, msg, groupId, tokenAddress);
    }
    console.log('[START] bbwiz deep link missing groupId or tokenAddress');
  }

  if (param === 'submit') {
    return guardedSubmit(bot, msg);
  }

  // Deep link from group "Setup in DM" button — drags the user into the bot's DM
  // and starts the submit flow scoped to their group automatically.
  if (param?.startsWith('add_')) {
    const groupId = param.replace('add_', '');
    if (groupId) {
      const { handleSubmit } = require('./commands/submit');
      return handleSubmit(bot, msg, parseInt(groupId));
    }
  }

  if (param === 'boost') {
    return handleBoost(bot, msg, []);
  }

  handleStart(bot, msg);
});

// /leaderboard
bot.onText(/\/leaderboard/, (msg) => {
  guardedLeaderboard(bot, msg, 'today');
});

// /submit
bot.onText(/\/submit/, (msg) => {
  const isGroup = msg.chat.type === 'group' || msg.chat.type === 'supergroup';
  guardedSubmit(bot, msg, isGroup ? msg.chat.id : null);
});

// /upgrade (group admin subscription)
bot.onText(/\/upgrade/, (msg) => {
  const { handleUpgrade } = require('./commands/upgrade');
  handleUpgrade(bot, msg);
});

// /premium (user DM subscription)
bot.onText(/\/premium/, (msg) => {
  const { handlePremium } = require('./commands/premium');
  handlePremium(bot, msg);
});

// /boost is handled below — token leaderboard promotion (group sub upgrades live on /subscribe)

// /mystatus (DM only)
bot.onText(/\/mystatus/, (msg) => {
  const { handleMyStatus } = require('./commands/status');
  handleMyStatus(bot, msg);
});

// /groupstatus (group only, admin)
bot.onText(/\/groupstatus/, (msg) => {
  const { handleGroupStatus } = require('./commands/status');
  handleGroupStatus(bot, msg);
});

// Auto-prompt when bot is added to a group
// IMPORTANT: Do NOT message the group instantly on join — anti-spam bots
// (Combot, Rose, Heimdall, Safeguard) auto-ban bots that speak immediately.
// Instead: stay silent, DM the adder, and wait for admin promotion.
bot.on('new_chat_members', async (msg) => {
  if (!msg.new_chat_members) return;
  const botId = (await bot.getMe()).id;
  const isBotJoining = msg.new_chat_members?.some(m => m.id === botId);

  // Token gate: auto-restrict new non-bot members
  if (!isBotJoining) {
    await handleNewMember(bot, msg, supabase);
    return;
  }

  console.log(`[NEW-CHAT-MEMBERS] Bot added to ${msg.chat.title} (${msg.chat.id}) by ${msg.from?.username}`);
  // Stay completely silent — no group message, no DM.
  // Bot speaks only when promoted to admin (my_chat_member handler)
  // or when someone types a command (checkFirstContact fallback).
});

// Bot removed from group or demoted from admin — deactivate listings
bot.on('my_chat_member', async (update) => {
  try {
    const chatId = update.chat.id;
    const newStatus = update.new_chat_member?.status;
    const oldStatus = update.old_chat_member?.status;
    console.log(`[MY-CHAT-MEMBER] chat=${chatId} (${update.chat.title}) old=${oldStatus} new=${newStatus} by=${update.from?.username}`);

    // Bot was added to a group — log to group_events for internal monitoring
    // oldStatus can be 'left', 'kicked', or undefined/null on first-ever add
    const wasAbsent = !oldStatus || ['left', 'kicked', 'restricted'].includes(oldStatus);
    const isNowPresent = ['member', 'administrator'].includes(newStatus);
    if (wasAbsent && isNowPresent && (update.chat.type === 'group' || update.chat.type === 'supergroup')) {
      console.log('[GROUP-EVENT] Bot added to:', update.chat.title, 'by', update.from?.username);
      try {
        await supabase.from('group_events').insert({
          event_type: 'bot_added',
          group_id: update.chat.id,
          group_name: update.chat.title || null,
          group_username: update.chat.username || null,
          added_by_id: update.from?.id || null,
          added_by_username: update.from?.username || null
        });
      } catch (e) {
        console.log('[GROUP-EVENT] Insert failed:', e.message);
      }

      // Stay silent — don't message the group on join (anti-spam protection).
      // The adder gets a DM from new_chat_members handler instead.
      // Bot will speak once promoted to admin (handled below).
    }

    // Bot was promoted to admin — auto-trigger setup
    // Include 'left'/'kicked' so direct-as-admin adds also trigger (skips 'member' state)
    const wasNotAdmin = ['member', 'restricted', 'left', 'kicked'].includes(oldStatus) || !oldStatus;
    const isNowAdmin = newStatus === 'administrator';
    if (wasNotAdmin && isNowAdmin && (update.chat.type === 'group' || update.chat.type === 'supergroup')) {
      console.log(`[BOT-STATUS] Bot promoted to admin in ${update.chat.title} by ${update.from?.username}`);

      await bot.sendMessage(chatId,
        '🚀 *Katapult is live in this group!*\n\n' +
        'AI-powered tools for your token community:\n' +
        '🗳 /vote — vote for tokens & see trending\n' +
        '🎨 /art — AI-generated hype cards\n' +
        '🎬 /video — cinematic video clips\n' +
        '🛡 /score — on-chain security score\n' +
        '📊 /leaderboard — who\'s trending today\n' +
        '🎟 /raffle — community raffles\n\n' +
        `*Admin:* tap below to set up your token.`,
        {
          parse_mode: 'Markdown',
          reply_markup: {
            inline_keyboard: [
              [
                { text: '📢 Setup Here', callback_data: `add_public_${chatId}` },
                { text: '🔒 Setup in DM', url: `https://t.me/${(process.env.BOT_USERNAME || '@YourBotHandle').replace(/^@/, '')}?start=add_${chatId}` },
              ],
            ],
          },
        }
      );
      return;
    }

    // Only care about demotions/removals (admin→member, member→left, admin→left, etc.)
    const wasAdminOrCreator = ['administrator', 'creator'].includes(oldStatus);
    const isNowRemoved = ['left', 'kicked'].includes(newStatus);
    const isNowDemoted = newStatus === 'member' && wasAdminOrCreator;

    if (!isNowRemoved && !isNowDemoted) return;

    const action = isNowRemoved ? 'removed' : 'demoted';
    console.log(`[BOT-STATUS] Bot ${action} in chat ${chatId}`);

    // Find all active listings for this group
    const { data: listings } = await supabase
      .from('token_listings')
      .select('id, token_ticker, telegram_user_id')
      .eq('group_chat_id', String(chatId))
      .in('status', ['active', 'low_score']);

    if (!listings || listings.length === 0) return;

    // Deactivate all listings
    await supabase
      .from('token_listings')
      .update({ status: 'inactive', updated_at: new Date().toISOString() })
      .eq('group_chat_id', String(chatId))
      .in('status', ['active', 'low_score']);

    console.log(`[BOT-STATUS] Deactivated ${listings.length} listing(s) in chat ${chatId}`);

    // Notify original submitters
    const chatName = update.chat.title || `Group ${chatId}`;
    for (const listing of listings) {
      if (!listing.telegram_user_id) continue;
      try {
        await bot.sendMessage(listing.telegram_user_id,
          `⚠️ I was ${action} ${isNowRemoved ? 'from' : 'as admin in'} *${chatName}*.\n\n` +
          `Your listing for *$${listing.token_ticker}* has been paused.\n\n` +
          `${isNowRemoved ? 'Add me back to the group' : 'Make me admin again'} to resume.`,
          { parse_mode: 'Markdown' }
        );
      } catch (e) { console.warn('[BOT] DM notification failed (user may not have started bot):', e.message); }
    }
  } catch (e) {
    console.error('[BOT-STATUS] my_chat_member handler error:', e.message);
  }
});

// /add (group command — setup token for this group)
bot.onText(/\/add(?:\s|$|@)/, async (msg) => {
  // Only works in groups
  if (msg.chat.type === 'private') {
    return bot.sendMessage(msg.chat.id, '⚠️ /add is for group chats. Use /submit in DM to list a token.');
  }

  // Check if bot is admin
  try {
    const botMember = await bot.getChatMember(msg.chat.id, (await bot.getMe()).id);
    if (!['administrator', 'creator'].includes(botMember.status)) {
      return bot.sendMessage(msg.chat.id,
        '⚠️ *Make me an admin first!*\n\n' +
        'I need admin permissions to work in this group.\n' +
        'Add me as admin, then run /add again.',
        { parse_mode: 'Markdown' }
      );
    }
  } catch (e) {
    console.error('[ADD] Admin check error:', e.message);
  }

  // Ask: private or public setup
  await bot.sendMessage(msg.chat.id,
    '📝 *Set up a token for this group*\n\n' +
    'Where do you want to complete the setup?',
    {
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          [
            { text: '🔒 Private (DM)', url: `https://t.me/${(process.env.BOT_USERNAME || '@YourBotHandle').replace(/^@/, '')}?start=add_${msg.chat.id}` },
            { text: '📢 Public (here)', callback_data: `add_public_${msg.chat.id}` },
          ],
        ],
      },
    }
  );
});

// /vote TICKER
bot.onText(/\/vote(?!rs)\s*(.*)/, (msg, match) => {
  let ticker = match[1]?.trim() || '';
  ticker = ticker.replace(/@\S+/g, '').trim();
  guardedVote(bot, msg, ticker);
});

// /my
bot.onText(/\/my/, (msg) => {
  guardedMy(bot, msg);
});

// /help or /katapult — progressive info system
bot.onText(/\/help(?:@\w+)?$/, (msg) => handleHelp(bot, msg));

// /commands — full admin command reference
bot.onText(/\/commands(?:@\w+)?$/, (msg) => {
  const cmd =
    `⚙️ <b>All Katapult Commands</b>\n\n` +
    `<b>🤖 BUY BOT</b>\n` +
    `/buybot on|off — Enable/disable buy alerts\n` +
    `/buybot wizard — Setup wizard with art previews\n` +
    `/buybot reset — Reset config &amp; clear art pool\n` +
    `/buybot art — AI art wizard (DM)\n` +
    `/buybot upload [tier] — Upload custom art\n` +
    `/buybot manage — Browse &amp; manage art pool\n` +
    `/buybot threshold — Set tier amounts\n` +
    `/buybot artevent [mins] — Community art event\n` +
    `/buybot help — All buybot subcommands\n\n` +
    `<b>🎨 ART &amp; VOTING</b>\n` +
    `/art [ticker] — Generate AI hype card\n` +
    `/art manage — Browse/remove vote card art\n` +
    `/vote — Vote for a token\n` +
    `/buyart — Submit art during events\n\n` +
    `<b>🔒 TOKEN GATING</b>\n` +
    `/gate setup — Full gating wizard (DM)\n` +
    `/gate on|off — Quick toggle\n` +
    `/gate stats — Holder analytics\n` +
    `/verify — Wallet verification link\n` +
    `/reverify — Re-check holdings\n\n` +
    `<b>📊 DISCOVERY &amp; INFO</b>\n` +
    `/leaderboard — Trending tokens\n` +
    `/score [ticker] — Security score\n` +
    `/stats [ticker] — Token dashboard\n` +
    `/voters [ticker] — Voter leaderboard\n\n` +
    `<b>👤 ACCOUNT</b>\n` +
    `/my — Your dashboard\n` +
    `/boost [ticker] — Promote on leaderboard\n` +
    `/logo — Manage token logo\n\n` +
    `<b>⚙️ SETUP</b>\n` +
    `/submit — List your token\n` +
    `/add — Set up token for this group\n` +
    `/remove — Remove your listing\n` +
    `/threshold — Set fire threshold\n` +
    `/addlast — Add last art to vote pool\n\n` +
    `<b>📢 OTHER</b>\n` +
    `/promote — Buy ad slots\n` +
    `/news — Daily brief (groups)\n` +
    `/raffle — Create/view raffles\n` +
    `/katapult — Feature explorer\n` +
    `/help — Quick command reference`;
  bot.sendMessage(msg.chat.id, cmd, { parse_mode: 'HTML' });
});
bot.onText(/\/katapult(?:@\w+)?$/, (msg) => handleKatapult(bot, msg));

// /boost — token leaderboard promotion. Group subscription upgrades live on /subscribe.
bot.onText(/\/boost(.*)/, (msg, match) => {
  const text = (match[1] || '').trim();
  const cleaned = text.replace(/@\w+/g, '').trim();
  const args = cleaned ? cleaned.split(/\s+/) : [];
  handleBoost(bot, msg, args);
});

// /score
bot.onText(/\/score\s*(.*)/, (msg, match) => {
  let ticker = (match[1] || '').trim();
  ticker = ticker.replace(/@\w+/g, '').trim();
  guardedScore(bot, msg, ticker);
});

// /art — rate limited
bot.onText(/\/art(?:\s+(.+))?/, (msg, match) => {
  const raw = match[1]?.trim()?.replace(/@\w+/g, '') || '';
  if (raw.toLowerCase() === 'manage') return handleArtManage(bot, msg);
  const ticker = raw.replace(/^\$/, '').toUpperCase();
  const guarded = rateLimited('art', handleArt);
  guarded(bot, msg, ticker);
});

// /welcomepack — restart a stalled/failed welcome pack
bot.onText(/\/welcomepack/, (msg) => {
  handleWelcomePackCommand(bot, msg);
});

// /demo — sales/hackathon demo walkthrough (admin-only, pre-rendered assets)
bot.onText(/\/demo(?:@\w+)?(?:\s+(.+))?$/, (msg, match) => {
  const { handleDemo } = require('./demos/handlers');
  handleDemo(bot, msg, match);
});

// /remove TICKER
bot.onText(/\/remove(?:\s+(.+))?/, (msg, match) => {
  const ticker = match[1]?.trim()?.replace(/^\$/, '').replace(/@\w+/g, '').toUpperCase();
  handleRemove(bot, msg, ticker);
});

// /buybot (and sub-commands including art / artevent)
bot.onText(/\/buybot(?:\s+(.+))?/, async (msg, match) => {
  const args = match[1]?.trim()?.replace(/@\w+/g, '').split(/\s+/) || [];
  const sub = (args[0] || '').toLowerCase();
  if (sub === 'art') return handleBuybotArt(bot, msg, supabase);
  if (sub === 'manage' || sub === 'pool') {
    const { handleBuybotManage } = require('./commands/buybot-pool');
    return handleBuybotManage(bot, msg, supabase);
  }
  if (sub === 'upload') return handleBuybotUpload(bot, msg, supabase, args.slice(1));
  if (sub === 'artevent') {
    if ((args[1] || '').toLowerCase() === 'end') return handleArtEventEnd(bot, msg, supabase);
    return handleArtEvent(bot, msg, supabase, args.slice(1));
  }

  handleBuybot(bot, msg, args);
});

// /buyart — community art submission during active event
bot.onText(/\/buyart/, (msg) => {
  handleBuyArt(bot, msg, supabase);
});

// /gate setup|on|off
bot.onText(/\/gate(?:\s+(.+))?/, (msg, match) => {
  const sub = (match[1] || '').trim().replace(/@\w+/g, '').toLowerCase();
  if (sub === 'setup') return handleGateSetup(bot, msg, supabase);
  if (sub === 'on') return handleGateToggle(bot, msg, supabase, true);
  if (sub === 'off') return handleGateToggle(bot, msg, supabase, false);
  if (sub === 'stats') return handleGateStats(bot, msg, supabase);
  bot.sendMessage(msg.chat.id, '🔐 Usage: `/gate setup`, `/gate on`, `/gate off`, `/gate stats`', { parse_mode: 'Markdown' });
});

// /verify
bot.onText(/\/verify(?:@\w+)?$/, (msg) => {
  handleVerify(bot, msg, supabase);
});

// /reverify
bot.onText(/\/reverify(?:@\w+)?$/, (msg) => {
  handleReverify(bot, msg, supabase);
});

// /threshold TICKER NUMBER
bot.onText(/\/threshold(?:\s+(.+))?/, (msg, match) => {
  const args = match[1]?.trim()?.replace(/@\w+/g, '').split(/\s+/) || [];
  handleThreshold(bot, msg, args);
});



// /addlast — add most recent art card to vote pool (admin)
bot.onText(/\/addlast/, (msg) => {
  handleAddLast(bot, msg);
});

// /subscribe — legacy alias, redirect to /upgrade or /premium
bot.onText(/\/subscribe/, (msg) => {
  const isGroup = msg.chat.type === 'group' || msg.chat.type === 'supergroup';
  if (isGroup) {
    const { handleUpgrade } = require('./commands/upgrade');
    handleUpgrade(bot, msg);
  } else {
    const { handlePremium } = require('./commands/premium');
    handlePremium(bot, msg);
  }
});

// /stats TICKER
bot.onText(/\/stats(?:\s+(.+))?/, (msg, match) => {
  const ticker = match[1]?.trim()?.replace(/^\$/, '').replace(/@\w+/g, '').toUpperCase();
  const { handleStats } = require('./commands/stats');
  handleStats(bot, msg, ticker);
});

// /lb — voter leaderboard (auto-detects token in group)
bot.onText(/\/lb(?:\s+(.+))?/, async (msg, match) => {
  let ticker = match[1]?.trim()?.replace(/^\$/, '').replace(/@\w+/g, '').toUpperCase();

  // Auto-detect token from group if no ticker provided
  if (!ticker && (msg.chat.type === 'group' || msg.chat.type === 'supergroup')) {
    const { data: listing } = await supabase
      .from('token_listings')
      .select('token_ticker')
      .eq('group_chat_id', String(msg.chat.id))
      .in('status', ['active', 'low_score'])
      .limit(1)
      .single();
    if (listing) ticker = listing.token_ticker;
  }

  if (!ticker) {
    return bot.sendMessage(msg.chat.id, '🏆 Usage: `/lb TICKER` or run in a token group', { parse_mode: 'Markdown' });
  }

  const { getListingByTicker } = require('./services/listings');
  const { formatVoterLeaderboard } = require('./services/voter-leaderboard');
  getListingByTicker(ticker).then(listing => {
    if (!listing) return bot.sendMessage(msg.chat.id, `⚠️ No listing found for $${ticker}`);
    formatVoterLeaderboard(listing, '24h').then(text => {
      bot.sendMessage(msg.chat.id, text, {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [
              { text: '🕐 24h', callback_data: `voters_24h_${ticker}` },
              { text: '🏆 All-Time', callback_data: `voters_all_${ticker}` },
            ],
            [{ text: `🗳 Vote for $${ticker}`, callback_data: `vote_${listing.id}` }],
          ],
        },
      });
    });
  });
});

// /voters TICKER (legacy, still works)
bot.onText(/\/voters(?:\s+(.+))?/, (msg, match) => {
  const ticker = match[1]?.trim()?.replace(/^\$/, '').replace(/@\w+/g, '').toUpperCase();
  if (!ticker) {
    return bot.sendMessage(msg.chat.id, '🏆 Usage: `/voters TICKER`', { parse_mode: 'Markdown' });
  }
  const { getListingByTicker } = require('./services/listings');
  const { formatVoterLeaderboard } = require('./services/voter-leaderboard');
  getListingByTicker(ticker).then(listing => {
    if (!listing) return bot.sendMessage(msg.chat.id, `⚠️ No listing found for $${ticker}`);
    formatVoterLeaderboard(listing, '24h').then(text => {
      bot.sendMessage(msg.chat.id, text, {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [
              { text: '🕐 24h', callback_data: `voters_24h_${ticker}` },
              { text: '🏆 All-Time', callback_data: `voters_all_${ticker}` },
            ],
            [{ text: `🗳 Vote for $${ticker}`, callback_data: `vote_${listing.id}` }],
          ],
        },
      });
    });
  });
});




// /raffle TICKER [create HOURS PRIZE | draw]
bot.onText(/\/raffle(?:\s+(.+))?/, (msg, match) => {
  const args = match[1]?.trim()?.replace(/@\w+/g, '').split(/\s+/) || [];
  const { handleRaffle } = require('./commands/raffle');
  handleRaffle(bot, msg, args);
});

// /video [direct]
bot.onText(/\/video(?:\s+(.+))?/, (msg, match) => {
  const args = match[1]?.trim()?.replace(/@\w+/g, '').split(/\s+/) || [];
  const { handleVideo } = require('./commands/video');
  const guarded = rateLimited('video', handleVideo);
  guarded(bot, msg, args);
});

// /promote TICKER [confirm SLOT_TYPE TX_HASH]
bot.onText(/\/promote(?:\s+(.+))?/, (msg, match) => {
  const args = match[1]?.trim()?.replace(/@\w+/g, '').split(/\s+/) || [];
  const { handlePromote } = require('./commands/promote');
  handlePromote(bot, msg, args);
});
bot.onText(/\/logo(?:\s+(.+))?/, (msg, match) => {
  const args = match[1]?.trim()?.replace(/^\$/, '').replace(/@\w+/g, '').split(/\s+/) || [];
  handleLogo(bot, msg, args);
});

// /raid — raid system (start, end, settings, art, leaderboard, stats, streak)
bot.onText(/\/raid(?:\s+(.+))?/, async (msg, match) => {
  const text = (match[1] || '').trim().replace(/@\w+/g, '').trim();
  const args = text ? text.split(/\s+/) : [];

  // /raid setup — ungated, this IS the setup wizard
  if (args[0] === 'setup') {
    return startRaidWizard(bot, msg);
  }

  // Everything else requires setup to be complete
  const isGroup = msg.chat.type === 'group' || msg.chat.type === 'supergroup';
  if (isGroup && await requireRaidSetup(bot, msg.chat.id)) return;

  handleRaid(bot, msg, args);
});

// /raidart manage — art pool management (gated behind setup)
bot.onText(/\/raidart(?:\s+(.+))?/, async (msg) => {
  const isGroup = msg.chat.type === 'group' || msg.chat.type === 'supergroup';
  if (isGroup && await requireRaidSetup(bot, msg.chat.id)) return;

  handleRaidArt(bot, msg);
});

// /nft — NFT collection system (collection, event, create, browse, gallery, results)
bot.onText(/\/nft(?:\s+(.+))?/, (msg, match) => {
  const text = (match[1] || '').trim().replace(/@\w+/g, '').trim();
  const args = text ? text.split(/\s+/) : [];
  handleNft(bot, msg, args);
});

// /spotlight — X follower monitoring + dual-reference art alerts
bot.onText(/\/spotlight(?:\s+(.+))?/, (msg, match) => {
  const text = (match[1] || '').trim().replace(/@\w+/g, '').trim();
  const args = text ? text.split(/\s+/) : [];
  handleSpotlight(bot, msg, args);
});

// /admin_batch (admin only)
bot.onText(/\/admin_batch/, async (msg) => {
  if (msg.from.id !== parseInt(process.env.OWNER_USER_ID || '0', 10)) return;
  await bot.sendMessage(msg.chat.id, '⏳ Starting batch generation...');
  try {
    const result = await runBatch();
    await cleanupOldBackgrounds(3);
    await bot.sendMessage(msg.chat.id,
      `✅ Batch complete!\nGenerated: ${result.generated}\nFailed: ${result.failed}\nTime: ${result.elapsed}s`
    );
  } catch (e) {
    await bot.sendMessage(msg.chat.id, `❌ Batch failed: ${e.message}`).catch(err => console.error('[TG-SEND]', err.message));
  }
});

// /admin_rescan (admin only — force health rescan)
bot.onText(/\/admin_rescan/, async (msg) => {
  if (msg.from.id !== parseInt(process.env.OWNER_USER_ID || '0', 10)) return;
  const { runHealthRescan } = require('./services/health-cron');
  await bot.sendMessage(msg.chat.id, '🔍 Starting health rescan...');
  try {
    const result = await runHealthRescan();
    await bot.sendMessage(msg.chat.id,
      `✅ Rescan complete!\nScanned: ${result.scanned}\nSuspended: ${result.suspended}\nWarnings: ${result.warnings}\nErrors: ${result.errors}\nTime: ${result.elapsed}s`
    );
  } catch (e) {
    await bot.sendMessage(msg.chat.id, `❌ Rescan failed: ${e.message}`).catch(err => console.error('[TG-SEND]', err.message));
  }
});

// /admin_channelid (admin only — get channel chat ID)
bot.onText(/\/admin_channelid/, async (msg) => {
  if (msg.from.id !== parseInt(process.env.OWNER_USER_ID || '0', 10)) return;
  try {
    const chat = await bot.getChat('@KatapultTrending');
    await bot.sendMessage(msg.chat.id, `Channel ID: ${chat.id}`);
  } catch (e) {
    await bot.sendMessage(msg.chat.id, `Error: ${e.message}`).catch(err => console.error('[TG-SEND]', err.message));
  }
});

// /admin_milestones (admin only)
bot.onText(/\/admin_milestones/, async (msg) => {
  if (msg.from.id !== parseInt(process.env.OWNER_USER_ID || '0', 10)) return;
  const { checkMilestones } = require('./services/milestones');
  await bot.sendMessage(msg.chat.id, '🏆 Checking milestones...');
  const result = await checkMilestones(bot);
  bot.sendMessage(msg.chat.id, `✅ Checked ${result.checked} tokens, ${result.milestones} milestones hit`);
});

// /admin_cleanup (admin only — remove test/junk tokens)
bot.onText(/\/admin_cleanup/, async (msg) => {
  if (msg.from.id !== parseInt(process.env.OWNER_USER_ID || '0', 10)) return;
  const { removeListing } = require('./services/listings');
  const { data: junk } = await supabase
    .from('token_listings')
    .select('id, token_ticker, token_name')
    .or('token_ticker.ilike.%TEST%,token_ticker.ilike.%FAKE%,token_name.ilike.%test%');
  if (!junk || junk.length === 0) {
    return bot.sendMessage(msg.chat.id, '✅ No test tokens found.');
  }
  let removed = 0;
  for (const t of junk) {
    await removeListing(t.id);
    removed++;
  }
  bot.sendMessage(msg.chat.id, `🧹 Removed ${removed} test tokens: ${junk.map(t => '$' + t.token_ticker).join(', ')}`);
});

// /forcedaily (admin only)
bot.onText(/\/forcedaily/, async (msg) => {
  if (msg.from.id !== parseInt(process.env.OWNER_USER_ID || '0', 10)) return;
  await postDailyLeaderboard(bot);
  bot.sendMessage(msg.chat.id, '✅ Daily leaderboard posted');
});



// /news on|off|preview — toggle daily brief in group
bot.onText(/\/news(?:\s+(.+))?/, async (msg, match) => {
  const args = match[1]?.trim()?.split(/\s+/) || [];
  if (args[0]?.toLowerCase() === 'preview') {
    const { generateDailyBrief } = require('./services/daily-brief');
    await bot.sendMessage(msg.chat.id, '📰 Generating preview...');
    try {
      const text = await generateDailyBrief();
      return bot.sendMessage(msg.chat.id, text, { parse_mode: 'Markdown', disable_web_page_preview: true });
    } catch (e) {
      return bot.sendMessage(msg.chat.id, '⚠️ Failed to generate brief preview.').catch(err => console.error('[TG-SEND]', err.message));
    }
  }
  const { handleNewsToggle } = require('./services/daily-brief');
  handleNewsToggle(bot, msg, args);
});

// /admin_brief (admin only — force daily brief)
bot.onText(/\/admin_brief/, async (msg) => {
  if (msg.from.id !== parseInt(process.env.OWNER_USER_ID || '0', 10)) return;
  const { postDailyBrief, generateDailyBrief } = require('./services/daily-brief');
  await bot.sendMessage(msg.chat.id, '📰 Posting daily brief...');
  // Post to channel + groups
  const result = await postDailyBrief(bot);
  // Also post preview here
  const text = await generateDailyBrief();
  await bot.sendMessage(msg.chat.id, text, { parse_mode: 'Markdown', disable_web_page_preview: true });
  bot.sendMessage(msg.chat.id, result.success ? '✅ Daily brief posted to channel + groups' : `❌ Failed: ${result.error}`);
});
// /admin_pulse (admin only — force weekly pulse)
bot.onText(/\/admin_pulse/, async (msg) => {
  if (msg.from.id !== parseInt(process.env.OWNER_USER_ID || '0', 10)) return;
  const { postWeeklyPulse } = require('./services/weekly-pulse');
  await bot.sendMessage(msg.chat.id, '📊 Posting weekly pulses...');
  const result = await postWeeklyPulse(bot);
  bot.sendMessage(msg.chat.id, `✅ Posted ${result.posted} weekly pulses`);
});

// /admin_sub — Manage subscriptions (admin only)
// Usage: /admin_sub check user <OWNER_USER_ID>
//        /admin_sub check group -100123456
//        /admin_sub set user <OWNER_USER_ID> premium 30
//        /admin_sub set group -100123456 standard 30
//        /admin_sub remove user <OWNER_USER_ID>
//        /admin_sub remove group -100123456
bot.onText(/\/admin_sub(?:\s+(.+))?/, async (msg, match) => {
  if (msg.from.id !== parseInt(process.env.OWNER_USER_ID || '0', 10)) return;
  const args = match[1]?.trim()?.split(/\s+/) || [];
  const action = args[0]; // check | set | remove
  const entityType = args[1]; // user | group
  const entityId = args[2]; // telegram ID

  if (!action || !entityType || !entityId) {
    return bot.sendMessage(msg.chat.id,
      '📋 *Subscription Manager*\n\n' +
      '`/admin_sub check user USER_ID`\n' +
      '`/admin_sub check group CHAT_ID`\n' +
      '`/admin_sub set user USER_ID TIER [DAYS]`\n' +
      '`/admin_sub set group CHAT_ID TIER [DAYS]`\n' +
      '`/admin_sub remove user USER_ID`\n' +
      '`/admin_sub remove group CHAT_ID`\n\n' +
      'TIER: free | standard | premium\n' +
      'DAYS: optional, default 365',
      { parse_mode: 'Markdown' }
    );
  }

  if (!['user', 'group'].includes(entityType)) {
    return bot.sendMessage(msg.chat.id, '⚠️ Entity type must be `user` or `group`', { parse_mode: 'Markdown' });
  }

  const { clearCache } = require('./lib/subscription');

  if (action === 'check') {
    const { data, error } = await supabase
      .from('subscriptions')
      .select('*')
      .eq('entity_type', entityType)
      .eq('entity_id', entityId);

    if (error) return bot.sendMessage(msg.chat.id, `❌ Error: ${error.message}`);
    if (!data || data.length === 0) return bot.sendMessage(msg.chat.id, `✅ No subscription found for ${entityType} ${entityId} — defaults to free`);

    const lines = data.map(s => {
      const expired = s.expires_at && new Date(s.expires_at) < new Date();
      return `• tier: *${s.tier}* | expires: ${s.expires_at ? new Date(s.expires_at).toLocaleDateString() : 'never'} ${expired ? '⚠️ EXPIRED' : '✅'} | trial: ${s.is_trial || false}`;
    });
    return bot.sendMessage(msg.chat.id,
      `📋 *Subscriptions for ${entityType} ${entityId}*\n\n${lines.join('\n')}`,
      { parse_mode: 'Markdown' }
    );
  }

  if (action === 'set') {
    const tier = args[3];
    const days = parseInt(args[4]) || 365;

    if (!['standard', 'premium'].includes(tier)) {
      return bot.sendMessage(msg.chat.id, '⚠️ Tier must be `standard` or `premium`.\nTo set free, use `/admin_sub remove` instead.', { parse_mode: 'Markdown' });
    }

    const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();

    // Check if a row already exists (unique index was dropped for boost stacking)
    const { data: existing } = await supabase
      .from('subscriptions')
      .select('id')
      .eq('entity_type', entityType)
      .eq('entity_id', entityId)
      .limit(1)
      .single();

    let error;
    if (existing) {
      // Update existing row
      ({ error } = await supabase
        .from('subscriptions')
        .update({ tier, paid_by: msg.from.id, expires_at: expiresAt, updated_at: new Date().toISOString() })
        .eq('id', existing.id));
    } else {
      // Insert new row
      ({ error } = await supabase
        .from('subscriptions')
        .insert({ entity_type: entityType, entity_id: entityId, tier, paid_by: msg.from.id, started_at: new Date().toISOString(), expires_at: expiresAt }));
    }

    if (error) return bot.sendMessage(msg.chat.id, `❌ Error: ${error.message}`);

    clearCache(entityType, entityId);
    return bot.sendMessage(msg.chat.id,
      `✅ Set ${entityType} ${entityId} → *${tier}* for ${days} days\nExpires: ${new Date(expiresAt).toLocaleDateString()}`,
      { parse_mode: 'Markdown' }
    );
  }

  if (action === 'remove') {
    const { error } = await supabase
      .from('subscriptions')
      .delete()
      .eq('entity_type', entityType)
      .eq('entity_id', entityId);

    if (error) return bot.sendMessage(msg.chat.id, `❌ Error: ${error.message}`);

    clearCache(entityType, entityId);
    return bot.sendMessage(msg.chat.id, `✅ Removed subscription for ${entityType} ${entityId} — now free tier`);
  }

  return bot.sendMessage(msg.chat.id, '⚠️ Action must be `check`, `set`, or `remove`', { parse_mode: 'Markdown' });
});

// /badges — show your achievement badges
bot.onText(/\/badges/, async (msg) => {
  const { getUserBadges, formatBadgesList } = require('./services/achievements');
  const badges = await getUserBadges(msg.from.id);
  const text = `🏅 *Your Badges*\n\n${formatBadgesList(badges)}\n\n_Earn badges by voting, creating art, and referring friends!_`;
  bot.sendMessage(msg.chat.id, text, { parse_mode: 'Markdown' });
});

// /forcetrending (admin only)
bot.onText(/\/forcetrending/, async (msg) => {
  if (msg.from.id !== parseInt(process.env.OWNER_USER_ID || '0', 10)) return;
  await bot.sendMessage(msg.chat.id, '⏳ Posting daily top 3 to trending...');
  await postDailyTop3(bot);
  bot.sendMessage(msg.chat.id, '✅ Trending post sent');
});

// ==========================================
// ADAPTER COMMAND REGISTRATIONS (Phase 1)
// These coexist with bot.onText() above. Task 2f removes the legacy onText registrations.
// ==========================================

// NOTE: All command handlers are registered via bot.onText() above.
// adapter.onCommand() registrations were removed to prevent double-firing.
// When the full adapter migration (Phase 2) is complete, commands will
// move from bot.onText to adapter.onCommand exclusively.

// ==========================================
// ADAPTER ACTION REGISTRATIONS (Phase 1)
// These coexist with bot.on('callback_query') above. Task 2f removes the legacy router.
// ==========================================

// ── Raid callbacks ──
adapter.onAction('raid_join:', wrapCallbackHandler(handleRaidJoin));
adapter.onAction('raid_act:', wrapCallbackHandler(handleRaidAction));
adapter.onAction('raid_edit:', wrapCallbackHandler((bot, query) => {
  const raidId = query.data.split(':')[1];
  return sendAdminControls(bot, query, raidId);
}));
adapter.onAction('radm_', wrapCallbackHandler(handleAdminDmCallback));
adapter.onAction('raid_start_new', wrapCallbackHandler(async (bot, query) => {
  return bot.answerCallbackQuery(query.id, { text: 'Use /raid <tweet-url> to start a new raid', show_alert: false });
}));
adapter.onAction('rart:', wrapCallbackHandler(handleRaidArtCallback));
adapter.onAction('rwiz:', wrapCallbackHandler(handleRaidWizardCallback));

// ── NFT callbacks ──
adapter.onAction('nft_col:', wrapCallbackHandler(handleCollectionCallback));
adapter.onAction('nft_browse:', wrapCallbackHandler(handleBrowseCallback));
adapter.onAction('nft_evt:', wrapCallbackHandler(handleEventCallback));
adapter.onAction('nft_gal:', wrapCallbackHandler(handleGalleryCallback));
adapter.onAction('nft_heart:', wrapCallbackHandler(handleNftHeartCallback));
adapter.onAction('nft_finale:', wrapCallbackHandler(handleFinaleCallback));
adapter.onAction('nft_wiz:', wrapCallbackHandler(handleV3WizCallback));
adapter.onAction('nft_review:', wrapCallbackHandler(handleV3ReviewCallback));
adapter.onAction('nft_resume:', wrapCallbackHandler(handleV3ResumeCallback));
adapter.onAction('nft_demo:', wrapCallbackHandler(handleNftDemoCallback));

// ── Leaderboard toggles ──
adapter.onAction('leaderboard_today', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
  // TODO: Phase 2 extracts to handleLeaderboardToggle
}));
adapter.onAction('lb_today', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
  // TODO: Phase 2 extracts to handleLeaderboardToggle
}));
adapter.onAction('leaderboard_alltime', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
  // TODO: Phase 2 extracts to handleLeaderboardToggle
}));
adapter.onAction('lb_alltime', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
  // TODO: Phase 2 extracts to handleLeaderboardToggle
}));

// ── Vote callbacks ──
adapter.onAction('vote_pick', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
  // TODO: Phase 2 extracts vote_pick handler
}));
adapter.onAction('boost_pick', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
  // TODO: Phase 2 extracts boost_pick handler
}));
adapter.onAction('vote_', wrapCallbackHandler(async (bot, query) => {
  // Complex inline handler with vote cache + takeover + achievements + streaks
  // TODO: Phase 2 extracts to handleVoteButtonCallback
}));

// ── Submit flow callbacks ──
adapter.onAction('submit_start', wrapCallbackHandler(async (bot, query) => {
  return handleSubmit(bot, query.message);
}));
adapter.onAction('submit_meta_confirm', wrapCallbackHandler(handleMetaConfirm));
adapter.onAction('submit_meta_edit', wrapCallbackHandler(handleMetaEdit));
adapter.onAction('submit_confirm', wrapCallbackHandler(handleSubmitConfirm));
adapter.onAction('submit_cancel', wrapCallbackHandler(handleSubmitCancel));

// ── Score callback ──
adapter.onAction('score_', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
  // TODO: Phase 2 extracts score callback
}));

// ── Art callbacks ──
adapter.onAction('art_theme_locked:', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
  // TODO: Phase 2 extracts locked theme handler
}));
adapter.onAction('art_locked:', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
  // TODO: Phase 2 extracts locked category handler
}));
adapter.onAction('art_', wrapCallbackHandler(async (bot, query) => {
  // Complex inline handler with rate limiting + art queue
  // TODO: Phase 2 extracts to handleArtTemplateCallback
}));
adapter.onAction('artmenu_', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
  // TODO: Phase 2 extracts art menu handler
}));
adapter.onAction('artdbcat:', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
  // TODO: Phase 2 extracts DB art category handler
}));
adapter.onAction('arttext:', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
  // TODO: Phase 2 extracts art text toggle handler
}));
adapter.onAction('artdbtheme:', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
  // TODO: Phase 2 extracts DB art theme handler
}));
adapter.onAction('artcat_', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
  // TODO: Phase 2 extracts legacy art category handler
}));

// ── Promote callbacks ──
adapter.onAction('promo_', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
  // TODO: Phase 2 extracts promote slot handler
}));

// ── Art random ──
adapter.onAction('artrand_', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
  // TODO: Phase 2 extracts art random handler
}));

// ── Download raw art ──
adapter.onAction('dl_', wrapCallbackHandler(async (bot, query) => {
  // Complex inline handler with watermark logic
  // TODO: Phase 2 extracts to handleDownloadCallback
}));

// ── Video callbacks ──
adapter.onAction('vid_', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — delegates to handleVideoCallback
  // TODO: Phase 2 extracts video callback router
}));
adapter.onAction('vidpack:', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — delegates to handleVideoCallback
  // TODO: Phase 2 extracts vidpack handler
}));
adapter.onAction('vidpackverify:', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — delegates to handleVideoCallback
  // TODO: Phase 2 extracts vidpackverify handler
}));

// ── Video alert wizard callbacks (buybot wizard) ──
adapter.onAction('vidoffer_', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
}));
adapter.onAction('vidstill_', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
}));
adapter.onAction('viddir_', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
}));
adapter.onAction('viddir:', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
}));
adapter.onAction('vidconf_', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
}));
adapter.onAction('vscene:', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
}));
adapter.onAction('vcam:', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
}));
adapter.onAction('vcam_custom:', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
}));
adapter.onAction('vlock:', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
}));
adapter.onAction('vidregen_buy_', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
}));
adapter.onAction('vidnav_', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
}));
adapter.onAction('stillnav_', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
}));

// ── Demo card callbacks ──
adapter.onAction('demo_', wrapCallbackHandler(async (bot, query) => {
  // Complex inline handler with n8n webhook
  // TODO: Phase 2 extracts to handleDemoCallback
}));

// ── Buybot wizard callbacks ──
adapter.onAction('bbwiz_', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — delegates to handleBuybotWizardCallback
  // TODO: Phase 2 extracts buybot wizard handler
}));

// ── Heart button ──
adapter.onAction('heart_', wrapCallbackHandler(async (bot, query) => {
  // Complex inline handler with heart badges
  // TODO: Phase 2 extracts to handleHeartButtonCallback
}));

// ── Remove listing ──
adapter.onAction('remove_confirm_', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
}));
adapter.onAction('remove_cancel', wrapCallbackHandler(handleRemoveCancel));

// ── Art wizard callbacks ──
adapter.onAction('wiz:', wrapCallbackHandler(async (bot, query) => {
  return handleWizardCallback(bot, query, supabase);
}));
adapter.onAction('wiz_cancel', wrapCallbackHandler(async (bot, query) => {
  return handleWizardCancel(bot, query, supabase);
}));

// ── Art event callbacks ──
adapter.onAction('artvote:', wrapCallbackHandler(async (bot, query) => {
  return handleArtVoteCallback(bot, query, supabase);
}));
adapter.onAction('artdl', wrapCallbackHandler(async (bot, query) => {
  return handleArtDownloadCallback(bot, query, supabase);
}));
adapter.onAction('artreview:', wrapCallbackHandler(async (bot, query) => {
  return handleArtReviewCallback(bot, query, supabase);
}));

// ── Buybot upload callbacks ──
adapter.onAction('upload:', wrapCallbackHandler(async (bot, query) => {
  return handleUploadCallback(bot, query, supabase);
}));

// ── Art manage callbacks ──
adapter.onAction('artmanage:', wrapCallbackHandler(handleArtManageCallback));

// ── Buybot pool callbacks ──
adapter.onAction('pool:', wrapCallbackHandler(async (bot, query) => {
  const { handlePoolCallback } = require('./commands/buybot-pool');
  return handlePoolCallback(bot, query);
}));

// ── Katapult info callbacks ──
adapter.onAction('kinfo:', wrapCallbackHandler(async (bot, query) => {
  return handleInfoCallback(bot, query, supabase);
}));

// ── Gate callbacks ──
adapter.onAction('gate:', wrapCallbackHandler(async (bot, query) => {
  return handleGateCallback(bot, query, supabase);
}));

// ── /add group setup callbacks ──
adapter.onAction('add_private_', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
  // TODO: Phase 2 extracts add_private handler
}));
adapter.onAction('add_public_', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
  // TODO: Phase 2 extracts add_public handler
}));

// ── Logo choice callbacks ──
adapter.onAction('logo_use_auto', wrapCallbackHandler(async (bot, query) => {
  // Complex inline handler with session management
  // TODO: Phase 2 extracts logo choice handler
}));
adapter.onAction('logo_upload_own', wrapCallbackHandler(async (bot, query) => {
  // Complex inline handler with session management
  // TODO: Phase 2 extracts logo choice handler
}));
adapter.onAction('logotype_', wrapCallbackHandler(async (bot, query) => {
  // Complex inline handler with DNA scan + session management
  // TODO: Phase 2 extracts logo type handler
}));

// ── My stats callback ──
adapter.onAction('my_stats', wrapCallbackHandler(async (bot, query) => {
  return handleMy(bot, query.message);
}));

// ── Welcome pack callbacks ──
adapter.onAction('wp_keep_', wrapCallbackHandler(handleWelcomeKeep));
adapter.onAction('wp_regen_', wrapCallbackHandler(handleWelcomeRegen));
adapter.onAction('wp_skip_', wrapCallbackHandler(handleWelcomeSkip));
adapter.onAction('wp_noregen', wrapCallbackHandler(async (bot, query) => {
  return bot.answerCallbackQuery(query.id, { text: 'No regenerations left!', show_alert: true });
}));

// ── Voter leaderboard callbacks ──
adapter.onAction('voters_', wrapCallbackHandler(async (bot, query) => {
  // Complex inline handler with period toggle + edit message
  // TODO: Phase 2 extracts to handleVoterLeaderboardCallback
}));

// ── Boost callbacks ──
adapter.onAction('boost_cancel', wrapCallbackHandler(async (bot, query) => {
  const { handleBoostCallback } = require('./commands/boost');
  return handleBoostCallback(bot, query);
}));
adapter.onAction('boost_tier:', wrapCallbackHandler(async (bot, query) => {
  const { handleBoostCallback } = require('./commands/boost');
  return handleBoostCallback(bot, query);
}));
adapter.onAction('boost_pick_tok:', wrapCallbackHandler(async (bot, query) => {
  const { handleBoostCallback } = require('./commands/boost');
  return handleBoostCallback(bot, query);
}));
adapter.onAction('boost_', wrapCallbackHandler(async (bot, query) => {
  // boost_<listing_id> from vote cards — open tier picker
  // TODO: Phase 2 extracts to handleBoostListingCallback
}));

// ── Subscription menu ──
adapter.onAction('sub_menu', wrapCallbackHandler(async (bot, query) => {
  // Inline handler — stays in legacy router for now
  // TODO: Phase 2 extracts sub_menu handler
}));
adapter.onAction('sub_', wrapCallbackHandler(async (bot, query) => {
  // Old sub_bronze/silver/gold redirect
  // TODO: Phase 2 extracts sub redirect handler
}));

// ── Upgrade callbacks ──
adapter.onAction('upgrade:', wrapCallbackHandler(async (bot, query) => {
  const { handleUpgradeCallback } = require('./commands/upgrade');
  return handleUpgradeCallback(bot, query);
}));
adapter.onAction('upgradeverify:', wrapCallbackHandler(async (bot, query) => {
  const { handleUpgradeCallback } = require('./commands/upgrade');
  return handleUpgradeCallback(bot, query);
}));

// ── Premium callbacks ──
adapter.onAction('usersub:', wrapCallbackHandler(async (bot, query) => {
  const { handlePremiumCallback } = require('./commands/premium');
  return handlePremiumCallback(bot, query);
}));
adapter.onAction('usersubverify:', wrapCallbackHandler(async (bot, query) => {
  const { handlePremiumCallback } = require('./commands/premium');
  return handlePremiumCallback(bot, query);
}));

// ── Boost subscription callbacks ──
adapter.onAction('boost:', wrapCallbackHandler(async (bot, query) => {
  const { handleBoostCallback } = require('./commands/boost-sub');
  return handleBoostCallback(bot, query);
}));
adapter.onAction('boostverify:', wrapCallbackHandler(async (bot, query) => {
  const { handleBoostCallback } = require('./commands/boost-sub');
  return handleBoostCallback(bot, query);
}));

// ==========================================
// ADAPTER EVENT REGISTRATIONS (Phase 1)
// ==========================================

adapter.onMemberJoin(async (guild, user) => {
  // Delegate to existing handleNewMember logic
  // TODO: review with Claude — handleNewMember takes (bot, msg, supabase) not (guild, user)
  // Full logic stays in legacy bot.on('new_chat_members') above.
});

adapter.onBotAddedToGuild(async (guild) => {
  console.log(`[ADAPTER] Bot added to guild: ${guild.name} (${guild.id})`);
  // Full bot-added logic stays in legacy bot.on('my_chat_member') above.
  // TODO: Phase 2 migrates the group_events logging + admin promotion setup here.
});

adapter.onBotRemovedFromGuild(async (guild) => {
  console.log(`[ADAPTER] Bot removed from guild: ${guild.name} (${guild.id})`);
  // Full listing deactivation logic stays in legacy my_chat_member above.
  // TODO: Phase 2 migrates deactivation + DM notification here.
});

adapter.onPermissionsChanged(async (guild, perms) => {
  console.log(`[ADAPTER] Permissions changed in: ${guild.name}`, perms);
  // Admin promotion setup stays in legacy my_chat_member above.
  // TODO: Phase 2 migrates the admin promotion auto-setup here.
});

// ==========================================
// CALLBACK QUERY HANDLER (with dedup + rate limiting)
// ==========================================

bot.on('callback_query', async (query) => {
  const data = query.data;
  console.log(`[CB] data="${data}" from=${query.from.id} chat=${query.message?.chat?.id}`);

  // Global dedup — reject duplicate callback IDs
  if (isDuplicateCallback(query.id)) {
    return bot.answerCallbackQuery(query.id).catch(e => console.warn('[BOT] duplicate callback answer failed:', e.message));
  }

  // Global per-action cooldown — prevents button-spam across all surfaces.
  // actionFor() returns null for navigation/info/cancel callbacks that
  // shouldn't be throttled; only gated action classes (regen/vote/boost/
  // animate/upgrade/welcome) hit the cooldown. See bot/lib/button-cooldown.
  {
    const { checkCooldown, actionFor } = require('./lib/button-cooldown');
    const action = actionFor(data);
    if (action) {
      const cd = checkCooldown(query.from.id, action);
      if (cd.blocked) {
        return bot.answerCallbackQuery(query.id, {
          text: `Hold on — wait ${cd.remainingSec}s before tapping again.`,
          show_alert: false,
        }).catch(e => console.warn('[BOT] cooldown toast failed:', e.message));
      }
    }
  }

  try {
    // DB health gate — most callbacks need Supabase, block early if down
    if (!isHealthy()) {
      // Allow pure-Telegram actions that don't touch DB
      const dbFreeActions = ['info_', 'help_'];
      const needsDb = !dbFreeActions.some(prefix => data.startsWith(prefix));
      if (needsDb) {
        return bot.answerCallbackQuery(query.id, {
          text: '⚠️ Database temporarily unavailable — try again in a minute.',
          show_alert: true,
        }).catch(e => console.warn('[BOT] DB-down callback answer failed:', e.message));
      }
    }

    // ── Raid callbacks ──
    // SMASH THE RAID button (join)
    if (data.startsWith('raid_join:')) {
      return handleRaidJoin(bot, query);
    }
    // Self-report action buttons (Like/Repost/Comment)
    if (data.startsWith('raid_act:')) {
      return handleRaidAction(bot, query);
    }
    // Admin edit button → DM flow
    if (data.startsWith('raid_edit:')) {
      const raidId = data.split(':')[1];
      return sendAdminControls(bot, query, raidId);
    }
    // Admin DM control callbacks
    if (data.startsWith('radm_')) {
      return handleAdminDmCallback(bot, query);
    }
    // Start another raid (from closing card)
    if (data === 'raid_start_new') {
      await bot.answerCallbackQuery(query.id, { text: 'Use /raid <tweet-url> to start a new raid!' });
      return;
    }
    // Raid art pool management
    if (data.startsWith('rart:')) {
      return handleRaidArtCallback(bot, query);
    }
    // Raid wizard
    if (data.startsWith('rwiz:')) {
      return handleRaidWizardCallback(bot, query);
    }

    // ── NFT callbacks ──
    if (data.startsWith('nft_col:')) {
      const parts = data.replace('nft_col:', '').split(':');
      return handleCollectionCallback(bot, query, parts[0], parts[1]);
    }
    if (data.startsWith('nft_browse:')) {
      const parts = data.replace('nft_browse:', '').split(':');
      return handleBrowseCallback(bot, query, parts[0], parts[1]);
    }
    if (data.startsWith('nft_evt:')) {
      const parts = data.replace('nft_evt:', '').split(':');
      return handleEventCallback(bot, query, parts[0], parts[1]);
    }
    if (data.startsWith('nft_gal:')) {
      const action = data.replace('nft_gal:', '');
      return handleGalleryCallback(bot, query, action);
    }
    if (data.startsWith('nft_heart:')) {
      const pieceId = data.replace('nft_heart:', '');
      return handleNftHeartCallback(bot, query, pieceId);
    }
    if (data.startsWith('nft_finale:')) {
      const parts = data.replace('nft_finale:', '').split(':');
      return handleFinaleCallback(bot, query, parts[0], parts[1]);
    }
    // ── NFT v3 callbacks ──
    if (data.startsWith('nft_wiz:')) {
      const parts = data.replace('nft_wiz:', '').split(':');
      return handleV3WizCallback(bot, query, parts[0], parts.slice(1).join(':'));
    }
    if (data.startsWith('nft_review:')) {
      const parts = data.replace('nft_review:', '').split(':');
      return handleV3ReviewCallback(bot, query, parts[0], parts.slice(1).join(':'));
    }
    if (data.startsWith('nft_resume:')) {
      const parts = data.replace('nft_resume:', '').split(':');
      return handleV3ResumeCallback(bot, query, parts[0], parts.slice(1).join(':'));
    }
    if (data.startsWith('nft_demo:')) {
      const parts = data.replace('nft_demo:', '').split(':');
      return handleNftDemoCallback(bot, query, parts[0], parts.slice(1).join(':'));
    }

    // leaderboard toggles
    if (data === 'leaderboard_today' || data === 'lb_today') {
      return guardedCallback('leaderboard', handleLeaderboard)(bot, query, 'today');
    }
    if (data === 'leaderboard_alltime' || data === 'lb_alltime') {
      return guardedCallback('leaderboard', handleLeaderboard)(bot, query, 'alltime');
    }

    // vote picker
    if (data === 'vote_pick') {
      return guardedCallback('vote', handleVotePickCallback)(bot, query);
    }

    // boost picker (from leaderboard card)
    if (data === 'boost_pick') {
      const { handleBoostPickCallback } = require('./commands/boost');
      return guardedCallback('boost', handleBoostPickCallback)(bot, query);
    }

    // vote buttons — with vote cache
    if (data.startsWith('vote_')) {
      const listingId = data.replace('vote_', '');
      const userId = query.from?.id;

      // Check in-memory cache first — skip DB if already voted
      if (userId && checkVoteCache(userId, listingId)) {
        return bot.answerCallbackQuery(query.id, {
          text: 'Already voted this hour! Try again soon.',
          show_alert: true,
        });
      }

            // Wrap the callback to cache successful votes
      const originalHandler = async (bot, query, listingId) => {
        console.log('[VOTE-CB] Calling handleVoteCallback...');
        try {
          const voteSucceeded = await handleVoteCallback(bot, query, listingId);
          if (!voteSucceeded) return; // Vote failed or already voted — skip takeover
          if (userId) setVoteCache(userId, listingId);

          // Check for voter leaderboard takeover
          try {
            const { checkTakeover, announceTakeover } = require('./services/voter-leaderboard');
            const { getListingById } = require('./services/listings');
            const takeover = await checkTakeover(listingId, userId);
            if (takeover) {
              const listing = await getListingById(listingId);
              if (listing) await announceTakeover(bot, listing, takeover);
              // Track takeover count for TAKEOVER_KING badge
              try {
                const { awardBadge } = require('./services/achievements');
                const { data: user } = await supabase.from('users').select('takeover_count').eq('telegram_user_id', userId).single();
                const newCount = (user?.takeover_count || 0) + 1;
                await supabase.from('users').update({ takeover_count: newCount }).eq('telegram_user_id', userId);
                if (newCount >= 5) await awardBadge(userId, 'TAKEOVER_KING');
              } catch (e) { console.warn('[INDEX] takeover king track:', e.message); }
            }
          } catch (e) {
            console.warn('[INDEX] takeover check failed:', e.message);
          }

          // Check achievements + streaks
          try {
            const { checkVoteBadges } = require('./services/achievements');
            await checkVoteBadges(bot, userId, query.message.chat.id, listingId, query.from?.username);
          } catch (e) { console.warn('[INDEX] vote badge check:', e.message); }

          try {
            const { updateVoteStreak } = require('./services/streaks');
            const streak = await updateVoteStreak(userId);
            if (streak.message) {
              const streakTag = query.from?.username ? `@${query.from.username} — ` : '';
              bot.sendMessage(query.message.chat.id, `${streakTag}${streak.message}`, { parse_mode: 'Markdown' }).catch(e => console.warn('[BOT] streak message send failed:', e.message));
            }
          } catch (e) { console.warn('[INDEX] vote streak update:', e.message); }

          console.log('[VOTE-CB] Success');
        } catch (e) {
          console.error('[VOTE-CB] Error:', e.message);
        }
      };

      return guardedCallback('vote', originalHandler)(bot, query, listingId).catch(e => {
        console.error('[CB-ERR] vote:', e.message);
      });
    }

    // submit flow
    if (data === 'submit_start') {
      return handleSubmit(bot, query.message);
    }
    if (data === 'submit_meta_confirm') {
      return handleMetaConfirm(bot, query);
    }
    if (data === 'submit_meta_edit') {
      return handleMetaEdit(bot, query);
    }
    if (data === 'submit_confirm') {
      return handleSubmitConfirm(bot, query);
    }
    if (data === 'submit_cancel') {
      return handleSubmitCancel(bot, query);
    }

    // score button from submit
    if (data.startsWith('score_')) {
      const ticker = data.replace('score_', '');
      return guardedCallback('score', handleScore)(bot, { chat: { id: query.message.chat.id }, from: query.from }, ticker);
    }

    // art template selection — queued
    // Locked theme/category handlers — MUST be before the art_ catch-all
    if (data.startsWith('art_theme_locked:')) {
      const requiredTier = data.split(':')[1];
      return bot.answerCallbackQuery(query.id, {
        text: `🔒 This theme requires ${requiredTier} tier. Use /upgrade (group) or /premium (DM) to unlock!`,
        show_alert: true,
      });
    }
    if (data.startsWith('art_locked:')) {
      const requiredTier = data.split(':')[1];
      return bot.answerCallbackQuery(query.id, {
        text: `🔒 This category requires ${requiredTier} tier. Use /upgrade (group) or /premium (DM) to unlock!`,
        show_alert: true,
      });
    }

    if (data.startsWith('art_')) {
      const parts = data.split('_');
      const ticker = parts[1];
      const templateKey = parts.slice(2).join('_');
      if (ticker && templateKey) {
        const userId = query.from?.id;
        if (userId) {
          const check = checkRateLimit(userId, 'art');
          if (!check.allowed) {
            return bot.answerCallbackQuery(query.id, {
              text: `⏳ Slow down! Try again in ${check.retryIn}s.`,
              show_alert: false,
            });
          }
        }

        const status = getArtQueueStatus();
        if (status.queued >= 15) {
          return bot.answerCallbackQuery(query.id, {
            text: '🎨 Art engine is busy! Try again in a minute.',
            show_alert: true,
          });
        }

        if (status.processing) {
          await bot.answerCallbackQuery(query.id, {
            text: `🎨 Queued! You're #${status.position + 1} in line...`,
          });
        }

        try {
          await enqueueArt(() => handleArtCallback(bot, query, ticker, templateKey));
        } catch (e) {
          if (e.message === 'QUEUE_FULL') {
            await bot.sendMessage(query.message.chat.id, '🎨 Art engine is overloaded. Try again in a minute.').catch(err => console.error('[TG-SEND]', err.message));
          }
        }
        return;
      }
    }

    // art menu (style picker)
    if (data.startsWith('artmenu_')) {
      const ticker = data.replace('artmenu_', '');
      return handleArtMenuCallback(bot, query, ticker);
    }

    // (locked handlers moved above art_ catch-all)

    // DB art category selection (new system)
    if (data.startsWith('artdbcat:')) {
      const parts = data.replace('artdbcat:', '').split(':');
      const ticker = parts[0];
      const category = parseInt(parts[1]);
      const { handleDbCategoryCallback } = require('./commands/art');
      return handleDbCategoryCallback(bot, query, ticker, category);
    }

    // Art text toggle callback — parts[3] is a short token (8 hex chars)
    // minted via bot/lib/short-token, NOT the full partner cacheId UUID,
    // because the latter would blow past Telegram's 64-byte callback limit.
    if (data.startsWith('arttext:')) {
      const parts = data.replace('arttext:', '').split(':');
      const ticker = parts[0];
      const slug = parts[1];
      const textChoice = parts[2]; // 'yes' or 'no'
      const shortToken = parts[3] || null;
      const { resolveToken } = require('./lib/short-token');
      const partnerCacheId = shortToken ? resolveToken(shortToken) : null;
      const { handleArtTextCallback } = require('./commands/art');
      return handleArtTextCallback(bot, query, ticker, slug, textChoice, partnerCacheId);
    }

    // DB art theme selection (new system)
    if (data.startsWith('artdbtheme:')) {
      const parts = data.replace('artdbtheme:', '').split(':');
      const ticker = parts[0];
      const slug = parts[1];
      const { handleDbThemeCallback } = require('./commands/art');
      return handleDbThemeCallback(bot, query, ticker, slug);
    }

    // legacy art category selection
    if (data.startsWith('artcat_')) {
      const parts = data.replace('artcat_', '').split('_');
      const category = parts.pop();
      const ticker = parts.join('_');
      return handleArtCategoryCallback(bot, query, ticker, category);
    }

    // promote slot selection
    if (data.startsWith('promo_')) {
      const parts = data.replace('promo_', '').split('_');
      const ticker = parts[0];
      const slotType = parts.slice(1).join('_');
      const { handlePromoCallback } = require('./commands/promote');
      return handlePromoCallback(bot, query, ticker, slotType);
    }

    // art random
    if (data.startsWith('artrand_')) {
      const ticker = data.replace('artrand_', '');
      return handleArtRandomCallback(bot, query, ticker);
    }

    // download raw art
    if (data.startsWith('dl_')) {
      const promoCardId = data.replace('dl_', '');
      try {
        const { data: card } = await supabase
          .from('promo_cards')
          .select('image_base64, template_key, listing_id')
          .eq('id', promoCardId)
          .single();
        if (card && card.image_base64) {
          await bot.answerCallbackQuery(query.id, { text: '📥 Sending...' });
          let buffer = Buffer.from(card.image_base64, 'base64');

          // Watermark for free users — Katapult logo at 25% opacity, bottom-right
          const { isListingBoosted } = require('./services/boosts');
          const { watermarkRawArt } = require('./services/art-engine');
          const { canUseFeature, getUserTier } = require('./lib/subscription');
          const isBoosted = card.listing_id ? await isListingBoosted(card.listing_id) : false;
          const dlTier = await getUserTier(query.from.id);
          const skipWatermark = isBoosted || canUseFeature(dlTier, 'watermark_free');
          if (!skipWatermark) {
            buffer = await watermarkRawArt(buffer);
          }

          await bot.sendPhoto(query.message.chat.id, buffer, {
            caption: `🎨 $${card.template_key ? card.template_key.replace(/_/g, ' ').toUpperCase() : 'Art'} — by Katapult`,
          });
        } else {
          await bot.answerCallbackQuery(query.id, { text: 'Art not found.', show_alert: true });
        }
      } catch (e) {
        console.error('[DL] Download failed:', e.message);
        await bot.answerCallbackQuery(query.id, { text: 'Download failed.', show_alert: true });
      }
      return;
    }

    // /video command callbacks (vid_scene, vid_tier, vid_animate, vid_regen, vid_cancel, vidpack)
    if (data.startsWith('vid_') || data.startsWith('vidpack:') || data.startsWith('vidpackverify:')) {
      const { handleVideoCallback } = require('./commands/video');
      await handleVideoCallback(bot, query);
      return;
    }

    // Video alert wizard callbacks (buybot wizard — vidoffer, vidstill, vidconf, etc.)
    if (data.startsWith('vidoffer_') || data.startsWith('vidstill_') ||
        data.startsWith('viddir_') || data.startsWith('viddir:') || data.startsWith('vidconf_') ||
        data.startsWith('vscene:') || data.startsWith('vcam:') || data.startsWith('vcam_custom:') ||
        data.startsWith('vlock:') || data.startsWith('vidregen_buy_') || data.startsWith('vidnav_') || data.startsWith('stillnav_')) {
      await handleBuybotWizardCallback(bot, query);
      return;
    }

    // Demo card generation callbacks (from X Scout n8n leads)
    if (data.startsWith('demo_')) {
      console.log('[DEMO-CB] Received callback:', data, 'from user:', query.from.id, 'chat:', query.message.chat.id);
      try {
        // Parse: demo_{type}_{encodedParams}
        const parts = data.split('_');
        const demoType = parts[1]; // health, vote, buybot

        // Extract lead data from the original message or callback data
        // n8n encodes params in the callback_data or we parse from the message
        const msgText = query.message.text || query.message.caption || '';

        // Build n8n webhook URL with available context
        const params = new URLSearchParams({
          type: demoType,
          chat_id: String(query.message.chat.id),
          message_id: String(query.message.message_id),
          user_id: String(query.from.id),
        });

        // Try to extract ticker from message text (look for $TICKER pattern)
        const tickerMatch = msgText.match(/\$([A-Z]{2,10})/);
        if (tickerMatch) params.set('token_ticker', tickerMatch[1]);

        // If there's extra data encoded after demo_type_
        if (parts.length > 2) {
          params.set('extra', parts.slice(2).join('_'));
        }

        const webhookUrl = `${process.env.DEMO_WEBHOOK_URL || 'https://example.com/webhook/generate-demo'}?${params.toString()}`;
        console.log('[DEMO-CB] Calling n8n:', webhookUrl);

        await bot.answerCallbackQuery(query.id, { text: '🎨 Generating demo card...' });

        const resp = await fetch(webhookUrl, { method: 'GET' });
        console.log('[DEMO-CB] n8n response:', resp.status);
      } catch (e) {
        console.error('[DEMO-CB] Error:', e.message);
        await bot.answerCallbackQuery(query.id, { text: 'Demo generation failed.', show_alert: true }).catch(e => console.warn('[BOT] demo error callback answer failed:', e.message));
      }
      return;
    }

    // buybot setup wizard
    if (data.startsWith('bbwiz_')) {
      await handleBuybotWizardCallback(bot, query);
      return;
    }

    // heart button
    if (data.startsWith('heart_')) {
      const promoCardId = data.replace('heart_', '');
      await handleHeartCallback(bot, query, promoCardId);
      // Check heart badges
      try {
        const { checkHeartBadges } = require('./services/achievements');
        await checkHeartBadges(bot, query.from.id, query.message.chat.id, query.from?.username);
      } catch (e) { console.warn('[INDEX] heart badge check:', e.message); }
      return;
    }

    // remove listing
    if (data.startsWith('remove_confirm_')) {
      const listingId = data.replace('remove_confirm_', '');
      return handleRemoveConfirm(bot, query, listingId);
    }
    if (data === 'remove_cancel') {
      return handleRemoveCancel(bot, query);
    }

    // art wizard callbacks (wiz:gen, wiz:keep, wiz:skip, wiz:done, wiz:goto:N, etc.)
    if (data.startsWith('wiz:')) {
      return handleWizardCallback(bot, query, supabase);
    }
    if (data === 'wiz_cancel') {
      return handleWizardCancel(bot, query, supabase);
    }

    // art event tier vote (artvote:N)
    if (data.startsWith('artvote:')) {
      return handleArtVoteCallback(bot, query, supabase);
    }

    // art event download (artdl)
    if (data === 'artdl') {
      return handleArtDownloadCallback(bot, query, supabase);
    }

    // art event review approve/reject/tier/download (artreview:...)
    if (data.startsWith('artreview:')) {
      return handleArtReviewCallback(bot, query, supabase);
    }

    // buybot upload tier pick (upload:{listingId}:{messageId}:{tier})
    if (data.startsWith('upload:')) {
      return handleUploadCallback(bot, query, supabase);
    }

    // art manage pool browser (artmanage:browse, artmanage:prev, etc.)
    if (data.startsWith('artmanage:')) {
      return handleArtManageCallback(bot, query);
    }

    // buybot pool browser (pool:browse, pool:nav, pool:remove, etc.)
    if (data.startsWith('pool:')) {
      const { handlePoolCallback } = require('./commands/buybot-pool');
      return handlePoolCallback(bot, query);
    }

    // katapult info system (kinfo:menu, kinfo:buybot, kinfo:pricing, etc.)
    if (data.startsWith('kinfo:')) {
      return handleInfoCallback(bot, query, supabase);
    }

    // gate setup callbacks (gate:toggle, gate:tiers, gate:settiers, etc.)
    if (data.startsWith('gate:')) {
      return handleGateCallback(bot, query, supabase);
    }

    // /add group setup callbacks
    if (data.startsWith('add_private_')) {
      const groupId = data.replace('add_private_', '');
      await bot.answerCallbackQuery(query.id, { text: 'Check your DMs!' });
      try {
        const dmMsg = { chat: { id: query.from.id }, from: query.from };
        await handleSubmit(bot, dmMsg, parseInt(groupId));
      } catch (e) {
        await bot.sendMessage(query.message.chat.id,
          `⚠️ I can't DM you. Start a chat with me first: ${process.env.BOT_USERNAME || '@YourBotHandle'}`
        ).catch(err => console.error('[TG-SEND]', err.message));
      }
      return;
    }
    if (data.startsWith('add_public_')) {
      const groupId = data.replace('add_public_', '');
      await bot.answerCallbackQuery(query.id);
      // Use query.from so the session is tied to the user, not the bot
      const fakeMsg = { chat: query.message.chat, from: query.from };
      return handleSubmit(bot, fakeMsg, parseInt(groupId));
    }

    // logo choice during submit: use DexScreener auto or upload own
    if (data === 'logo_use_auto' || data === 'logo_upload_own') {
      const sessions = require('./commands/submit').getActiveSessions();
      const session = sessions.get(query.from.id);
      if (!session || session.step !== 'logo_choice') {
        return bot.answerCallbackQuery(query.id, { text: 'No active submission.' });
      }
      await bot.editMessageReplyMarkup(
        { inline_keyboard: [] },
        { chat_id: query.message.chat.id, message_id: query.message.message_id }
      ).catch(e => console.warn('[BOT] edit markup failed:', e.message));

      if (data === 'logo_use_auto') {
        session.data.logoSource = 'dexscreener';
        session.step = 'logo_type';
        await bot.answerCallbackQuery(query.id, { text: '✅ Using DexScreener logo' });
        await bot.sendMessage(query.message.chat.id, 'What type of logo does your token have?', {
          reply_markup: {
            inline_keyboard: [[
              { text: '🐸 Mascot/Character', callback_data: 'logotype_mascot' },
              { text: '🔤 Text/Icon', callback_data: 'logotype_icon' },
            ]],
          },
        });
      } else {
        session.step = 'logo';
        await bot.answerCallbackQuery(query.id, { text: '📤 Send your logo image' });
        await bot.sendMessage(query.message.chat.id,
          '📷 Send your logo as an image (PNG or JPG, min 200x200).',
        );
      }
      return;
    }

    // logo type selection during submit
    if (data.startsWith('logotype_')) {
      const sessions = require('./commands/submit').getActiveSessions();
      const session = sessions.get(query.from.id);
      if (!session || session.step !== 'logo_type') {
        return bot.answerCallbackQuery(query.id, { text: 'No active submission.' });
      }
      session.data.logoType = data.replace('logotype_', '');
      session.step = 'confirm';
      await bot.answerCallbackQuery(query.id, { text: '✅ Logo type saved' });
      await bot.editMessageReplyMarkup(
        { inline_keyboard: [] },
        { chat_id: query.message.chat.id, message_id: query.message.message_id }
      );

      // DNA Scan: if mascot mode + logo available, call Haiku to describe the mascot
      if (session.data.logoType === 'mascot' && session.data.logoCachedBase64 && process.env.ANTHROPIC_API_KEY) {
        try {
          await bot.sendMessage(query.message.chat.id, '🔍 Analyzing your mascot...');
          const scanRes = await fetch('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-api-key': process.env.ANTHROPIC_API_KEY,
              'anthropic-version': '2023-06-01',
            },
            body: JSON.stringify({
              model: 'claude-haiku-4-5-20251001',
              max_tokens: 150,
              messages: [{
                role: 'user',
                content: [
                  { type: 'image', source: { type: 'base64', media_type: session.data.logoCachedBase64?.startsWith('/9j/') ? 'image/jpeg' : 'image/png', data: session.data.logoCachedBase64 } },
                  { type: 'text', text: 'Describe this crypto token mascot/logo in one sentence for an AI image generator. Focus on: what animal/character it is, key visual features (colors, clothing, accessories, expression), and art style. Example: "A purple cartoon crocodile wearing sunglasses with a gold chain, playful expression, flat illustration style." Respond with ONLY the description, no preamble.' },
                ],
              }],
            }),
          });
          if (scanRes.ok) {
            const scanData = await scanRes.json();
            const desc = scanData.content?.[0]?.text?.trim();
            if (desc) {
              session.data.mascotDescription = desc;
              console.log(`[DNA] Mascot scan: ${desc}`);
            }
          }
        } catch (e) {
          console.error('[DNA] Haiku scan failed:', e.message);
          // Non-fatal — continue without description
        }
      }

      const d = session.data;
      const logoStatus = d.logoSource === 'upload' ? '✅ Uploaded' :
        d.logoSource === 'dexscreener' ? '🔄 Auto (DexScreener)' : '❌ None';
      const logoTypeLabel = d.logoType === 'mascot' ? '🐸 Mascot' : '🔤 Text/Icon';
      let preview =
        `📋 *Confirm Listing*\n\n` +
        `*Name:* ${d.tokenName}\n` +
        `*Ticker:* $${d.tokenTicker}\n` +
        `*Contract:* \`${d.contractAddress}\`\n` +
        `*Logo:* ${logoStatus} (${logoTypeLabel})\n` +
        `*Security:* ✅ Passed\n`;
      if (d.securityWarning) preview += `\n${d.securityWarning}\n`;
      await bot.sendMessage(query.message.chat.id, preview, {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [
              { text: '✅ Confirm', callback_data: 'submit_confirm' },
              { text: '❌ Cancel', callback_data: 'submit_cancel' },
            ],
          ],
        },
      });
      return;
    }

    // my stats
    if (data === 'my_stats') {
      return handleMy(bot, query.message);
    }

    // welcome pack: keep/regen/skip
    if (data.startsWith('wp_keep_')) {
      return handleWelcomeKeep(bot, query);
    }
    if (data.startsWith('wp_regen_')) {
      return handleWelcomeRegen(bot, query);
    }
    if (data.startsWith('wp_skip_')) {
      return handleWelcomeSkip(bot, query);
    }
    if (data === 'wp_noregen') {
      return bot.answerCallbackQuery(query.id, { text: 'No regenerations left!', show_alert: true });
    }

    // voter leaderboard callbacks
    if (data.startsWith('voters_')) {
      const parts = data.replace('voters_', '');
      // voters_TICKER (default 24h) or voters_24h_TICKER or voters_all_TICKER
      let period = '24h';
      let ticker = parts;
      if (parts.startsWith('24h_')) {
        period = '24h';
        ticker = parts.replace('24h_', '');
      } else if (parts.startsWith('all_')) {
        period = 'alltime';
        ticker = parts.replace('all_', '');
      }
      const { getListingByTicker } = require('./services/listings');
      const { formatVoterLeaderboard } = require('./services/voter-leaderboard');
      const listing = await getListingByTicker(ticker);
      if (!listing) {
        return bot.answerCallbackQuery(query.id, { text: 'Token not found', show_alert: true });
      }
      await bot.answerCallbackQuery(query.id);
      const text = await formatVoterLeaderboard(listing, period);
      try {
        await bot.editMessageText(text, {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          parse_mode: 'Markdown',
          reply_markup: {
            inline_keyboard: [
              [
                { text: period === '24h' ? '🕐 24h ●' : '🕐 24h', callback_data: `voters_24h_${ticker}` },
                { text: period === 'alltime' ? '🏆 All-Time ●' : '🏆 All-Time', callback_data: `voters_all_${ticker}` },
              ],
              [{ text: `🗳 Vote for $${ticker}`, callback_data: `vote_${listing.id}` }],
            ],
          },
        });
      } catch (e) {
        await bot.sendMessage(query.message.chat.id, text, { parse_mode: 'Markdown' }).catch(err => console.error('[TG-SEND]', err.message));
      }
      return;
    }

    // boost callbacks (cancel + tier selection + pick-a-token handoff)
    if (data === 'boost_cancel' || data.startsWith('boost_tier:') || data.startsWith('boost_pick_tok:')) {
      const { handleBoostCallback } = require('./commands/boost');
      return handleBoostCallback(bot, query);
    }

    // boost_<listing_id> from vote cards — open tier picker for that token
    if (data.startsWith('boost_') && !data.startsWith('boost:') && !data.startsWith('boostverify:')) {
      const listingId = data.replace('boost_', '');
      const { handleBoostListingCallback } = require('./commands/boost');
      return handleBoostListingCallback(bot, query, listingId);
    }

    // Subscription menu — redirect to new system
    if (data === 'sub_menu') {
      await bot.answerCallbackQuery(query.id);
      const isGroup = query.message.chat.type === 'group' || query.message.chat.type === 'supergroup';
      if (isGroup) {
        const { handleUpgrade } = require('./commands/upgrade');
        return handleUpgrade(bot, { chat: query.message.chat, from: query.from });
      } else {
        const { handlePremium } = require('./commands/premium');
        return handlePremium(bot, { chat: query.message.chat, from: query.from });
      }
    }

    // Old sub_bronze/silver/gold — redirect to new system
    if (data.startsWith('sub_')) {
      await bot.answerCallbackQuery(query.id);
      const isGroup = query.message.chat.type === 'group' || query.message.chat.type === 'supergroup';
      return bot.sendMessage(query.message.chat.id,
        isGroup ? '💎 Use /upgrade to see the new subscription options!' : '💎 Use /premium to see the new subscription options!'
      );
    }

    // Upgrade callbacks (from /upgrade DM flow)
    if (data.startsWith('upgrade:') || data.startsWith('upgradeverify:')) {
      const { handleUpgradeCallback } = require('./commands/upgrade');
      return handleUpgradeCallback(bot, query);
    }

    // Premium callbacks (from /premium DM flow)
    if (data.startsWith('usersub:') || data.startsWith('usersubverify:')) {
      const { handlePremiumCallback } = require('./commands/premium');
      return handlePremiumCallback(bot, query);
    }

    // Boost callbacks (from /boost DM flow)
    if (data.startsWith('boost:') || data.startsWith('boostverify:')) {
      const { handleBoostCallback } = require('./commands/boost-sub');
      return handleBoostCallback(bot, query);
    }

    await bot.answerCallbackQuery(query.id);
  } catch (err) {
    console.error('Callback error:', err.message);
    bot.answerCallbackQuery(query.id, { text: 'Something went wrong.' }).catch(e => console.warn('[BOT] error callback answer failed:', e.message));
  }
});

// ==========================================
// MESSAGE HANDLER (for submit flow steps)
// ==========================================

bot.on('message', async (msg) => {
  if (msg.text?.startsWith('/')) return;

  // Buybot tx hash verification (mid-wizard payment)
  if (msg.text) {
    const txHandled = await handleBuybotTxVerify(bot, msg);
    if (txHandled) return;
  }

  // Buybot custom text input (must be before threshold input)
  if (msg.text) {
    const textHandled = await handleCustomTextInput(bot, msg);
    if (textHandled) return;
  }

  // /nft demo reply upload — checked first so a reply to the demo prompt
  // doesn't get hijacked by the v3 wizard handler. The demo handler returns
  // false unless the photo is a reply to ITS prompt message.
  if (msg.photo && msg.from?.id && pendingDemoUploads.has(`${msg.chat.id}:${msg.from.id}`)) {
    const handled = await handleNftDemoUpload(bot, msg);
    if (handled) return;
  }

  // NFT v3 base image upload (wizard step 2)
  if (msg.photo && msg.from?.id) {
    const v3Key = `${msg.chat.id}:${msg.from.id}`;
    if (pendingV3Uploads.has(v3Key)) {
      const handled = await handleV3PhotoUpload(bot, msg);
      if (handled) return;
    }
  }

  // Partner logo upload for /art partnership/exchange themes
  if (msg.photo || msg.document) {
    const { handlePartnerUpload } = require('./commands/art');
    const partnerHandled = await handlePartnerUpload(bot, msg);
    if (partnerHandled) return;
  }

  // Buybot custom threshold input (works in both group and DM)
  if (msg.text) {
    const handled = await handleCustomThresholdInput(bot, msg);
    if (handled) return;
  }

  // Gate DM input handler (threshold setup + welcome message)
  if (msg.chat.type === 'private' && msg.text) {
    const gateHandled = await handleGateDMInput(bot, msg, supabase);
    if (gateHandled) return;
  }

  // Captcha verification handler
  if (msg.chat.type === 'private' && msg.text && /^\d+$/.test(msg.text.trim())) {
    const { handleCaptchaResponse } = require('./commands/vote');
    const handled = await handleCaptchaResponse(bot, msg);
    if (handled) return;
  }

  // Buybot wizard upload handler (photo/video messages from wizard upload prompt)
  if ((msg.photo || msg.video || msg.document) && msg.from?.id && (msg.chat.type === 'group' || msg.chat.type === 'supergroup')) {
    const wizUploadHandled = await handleWizardUpload(bot, msg);
    if (wizUploadHandled) return;
  }

  // Raid art upload handler (photo messages from pending /raid art upload)
  if ((msg.photo || (msg.document && msg.document.mime_type?.startsWith('image/'))) && msg.from?.id) {
    const raidUploadHandled = await handleRaidArtUpload(bot, msg);
    if (raidUploadHandled) return;
  }

  // Buybot art upload handler (photo messages from pending /buybot upload)
  if ((msg.photo || (msg.document && msg.document.mime_type?.startsWith('image/'))) && msg.from?.id) {
    const uploadHandled = await handlePendingUpload(bot, msg, supabase);
    if (uploadHandled) return;
  }

  // Logo upload handler (photo messages)
  if (msg.photo && msg.from?.id && hasPendingUpload(msg.from.id)) {
    return handleLogoPhoto(bot, msg);
  }

  // Logo cancel handler (text "cancel")
  if (msg.from?.id && hasPendingUpload(msg.from.id)) {
    handleLogoCancel(bot, msg);
    return;
  }

  if (msg.from?.id && hasActiveSession(msg.from.id)) {
    handleSubmitStep(bot, msg);
  }
});

// ==========================================
// SCHEDULED JOBS
// ==========================================

scheduleDailyPost(bot);
scheduleHealthCron(bot);
scheduleTrendingPost(bot);
scheduleVotesReset();
scheduleSessionCleanup();

// Voter reign — daily snapshot of top 3 voters per token for streak achievements
const { scheduleReignCron } = require('./services/voter-reign');
scheduleReignCron(bot);

// Token gate re-verification — every hour
setInterval(() => {
  runReverification(supabase, bot).catch(e => console.error('[GATE] Reverification failed:', e.message));
}, 60 * 60 * 1000);

// Weekly community pulse — Sundays 12:00 UTC
const { scheduleWeeklyPulse } = require('./services/weekly-pulse');
scheduleWeeklyPulse(bot);

// Weekly raid XP reset — Sundays at 00:00 UTC
(function scheduleWeeklyXPReset() {
  const now = new Date();
  const nextSunday = new Date(now);
  nextSunday.setUTCHours(0, 0, 0, 0);
  const daysUntilSunday = (7 - now.getUTCDay()) % 7 || 7;
  nextSunday.setUTCDate(nextSunday.getUTCDate() + daysUntilSunday);
  const msUntil = nextSunday.getTime() - now.getTime();

  setTimeout(async function resetXP() {
    try {
      const { error } = await supabase.from('raid_xp').update({ weekly_xp: 0 }).neq('weekly_xp', 0);
      if (error) console.error('[XP-RESET] Failed:', error.message);
      else console.log('[XP-RESET] Weekly raid XP reset complete');
    } catch (e) { console.error('[XP-RESET] Error:', e.message); }
    setTimeout(resetXP, 7 * 24 * 60 * 60 * 1000);
  }, msUntil);

  console.log(`[XP-RESET] Scheduled weekly raid XP reset for Sundays at 00:00 UTC (first in ${Math.round(msUntil / 60000)} min)`);
})();

// Ad slot management — every 5 min
setInterval(async () => {
  try {
    const { activateQueuedAds, expireOldAds } = require('./services/ad-engine');
    const expired = await expireOldAds();
    const activated = await activateQueuedAds();
    if (expired > 0 || activated > 0) {
      console.log(`[ADS] Expired: ${expired}, Activated: ${activated}`);
    }
  } catch (e) { console.warn('[INDEX] ad engine cycle:', e.message); }
}, 5 * 60 * 1000);
const { scheduleDailyBrief } = require('./services/daily-brief');
scheduleDailyBrief(bot);
// ==========================================
// SESSION CLEANUP (every 10 min)
// ==========================================

function scheduleSessionCleanup() {
  setInterval(() => {
    try {
      const { getActiveSessions, clearSession } = require('./commands/submit');
      if (typeof getActiveSessions === 'function') {
        const sessions = getActiveSessions();
        const now = Date.now();
        const TIMEOUT = 10 * 60 * 1000;
        for (const [userId, session] of sessions.entries()) {
          if (session.startedAt && now - session.startedAt > TIMEOUT) {
            clearSession(userId);
            console.log(`[CLEANUP] Cleared stale submit session for user ${userId}`);
          }
        }
      }
    } catch (e) { console.warn('[INDEX] submit session cleanup:', e.message); }

    try {
      const { cleanupPendingUploads } = require('./commands/logo');
      if (typeof cleanupPendingUploads === 'function') cleanupPendingUploads();
    } catch (e) { console.warn('[INDEX] logo upload cleanup:', e.message); }
  }, 10 * 60 * 1000);

  console.log('[CLEANUP] Scheduled session cleanup every 10 min');
}

// ==========================================
// DAILY VOTES RESET CRON
// ==========================================

function scheduleVotesReset() {
  const checkInterval = 60 * 1000;
  let lastResetDate = null;

  setInterval(async () => {
    const now = new Date();
    const utcHour = now.getUTCHours();
    const utcMin = now.getUTCMinutes();
    const today = now.toISOString().split('T')[0];

    if (utcHour === 0 && utcMin === 0 && lastResetDate !== today) {
      lastResetDate = today;
      console.log('[CRON] Resetting votes_today for all listings...');

      try {
        // Snapshot yesterday's votes before reset
        const { data: listings } = await supabase
          .from('token_listings')
          .select('id, votes_today')
          .gt('votes_today', 0);

        if (listings && listings.length > 0) {
          const yesterday = new Date(Date.now() - 86400000).toISOString().split('T')[0];
          const snapshots = listings.map(l => ({
            listing_id: l.id,
            snapshot_date: yesterday,
            votes_count: l.votes_today,
          }));

          await supabase.from('daily_snapshots').insert(snapshots).catch(e => {
            console.warn('[CRON] Snapshot insert warning:', e.message);
          });

          console.log(`[CRON] Saved ${snapshots.length} daily snapshots`);
        }

        // votes_today is now a cached counter for display purposes
        // The leaderboard reads from the votes table directly (rolling 24h)
        // We still update votes_today as a cache for quick reference
        try {
          const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
          const { data: allListings } = await supabase
            .from('token_listings')
            .select('id')
            .in('status', ['active', 'low_score']);

          if (allListings) {
            for (const listing of allListings) {
              const { count } = await supabase
                .from('votes')
                .select('*', { count: 'exact', head: true })
                .eq('listing_id', listing.id)
                .gte('created_at', since24h);

              await supabase
                .from('token_listings')
                .update({ votes_today: count || 0 })
                .eq('id', listing.id);
            }
            console.log('[CRON] votes_today cache refreshed from rolling 24h');
          }
        } catch (e) {
          console.warn('[CRON] votes_today cache refresh failed:', e.message);
        }

        // Auto-draw expired raffles
        try {
          const { autoDrawExpiredRaffles } = require('./commands/raffle');
          const drawn = await autoDrawExpiredRaffles(bot);
          if (drawn > 0) console.log(`[CRON] Auto-drew ${drawn} expired raffles`);
        } catch (e) {
          console.warn('[CRON] Raffle auto-draw warning:', e.message);
        }
      } catch (e) {
        console.error('[CRON] Votes reset error:', e.message);
      }
    }
  }, checkInterval);

  console.log('[CRON] Scheduled daily votes_today reset at 00:00 UTC');
}

// ==========================================
// EXPRESS SERVER (for health + admin endpoints)
// ==========================================

const express = require('express');
const app = express();
app.use(express.json({ limit: '10mb' }));

app.post('/api/batch-generate', async (req, res) => {
  if (req.headers['x-admin-key'] !== process.env.ADMIN_SECRET) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  try {
    const result = await runBatch();
    await cleanupOldBackgrounds(3);
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/health', (req, res) => {
  const status = getArtQueueStatus();
  res.json({
    status: 'ok',
    artQueue: status,
  });
});

// ── Demo card generation routes (for n8n) ──
const { generateDemoVoteCard, generateDemoBuyAlert, generateDemoHealthScore } = require('./services/demo-cards');
const { GeminiCapExceededError, hashCallerKey } = require('./lib/gemini-logger');

// Build the meta object that the gemini-logger expects. Demo routes all share
// call_site='demo_cards' + caller_type='api_key'; caller_id is a stable hash
// of x-demo-key so we never log the raw key.
function buildDemoGeminiMeta(req) {
  return {
    call_site: 'demo_cards',
    endpoint: req.path,
    caller_id: hashCallerKey(req.headers['x-demo-key']),
    caller_type: 'api_key',
    request_id: req.headers['x-request-id'] || undefined,
  };
}

// Log all incoming requests to demo routes
app.use('/api/demo', (req, res, next) => {
  console.log(`[DEMO] ${req.method} ${req.path} | x-demo-key: ${req.headers['x-demo-key'] ? 'present' : 'MISSING'} | body keys: ${Object.keys(req.body || {}).join(',')} | DEMO_API_KEY env: ${process.env.DEMO_API_KEY ? 'set' : 'NOT SET'}`);
  next();
});

function checkDemoKey(req, res, next) {
  const key = (req.headers['x-demo-key'] || '').trim();
  const expected = (process.env.DEMO_API_KEY || '').trim();
  if (!key || !expected || key !== expected) {
    console.error(`[DEMO] Key mismatch: got "${key}" expected "${expected}"`);
    return res.status(401).json({ error: 'unauthorized', detail: 'demo key mismatch' });
  }
  next();
}

const demoSharp = require('sharp');
const { createClient: createDemoSupabase } = require('@supabase/supabase-js');
const demoSupabase = createDemoSupabase(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

async function compressAndUpload(base64, ticker, type) {
  const buf = Buffer.from(base64, 'base64');
  const compressed = await demoSharp(buf).resize(800, 800, { fit: 'inside' }).jpeg({ quality: 80 }).toBuffer();
  console.log(`[DEMO] Compressed ${Math.round(buf.length / 1024)}KB → ${Math.round(compressed.length / 1024)}KB`);

  const safeTicker = (ticker || 'token').replace(/[^a-zA-Z0-9_-]/g, '') || 'token';
  const filename = `${safeTicker.toLowerCase()}_${type}_${Date.now()}.jpg`;
  console.log(`[DEMO] Uploading to bucket=demo-cards path=${filename} size=${compressed.length} SUPABASE_URL=${process.env.SUPABASE_URL ? 'set' : 'MISSING'} SERVICE_KEY=${process.env.SUPABASE_SERVICE_KEY ? 'set' : 'MISSING'}`);

  const { data, error } = await demoSupabase.storage
    .from('demo-cards')
    .upload(filename, compressed, { contentType: 'image/jpeg', upsert: true });

  if (error) {
    console.error('[DEMO] Storage upload failed:', JSON.stringify(error));
    throw new Error('Storage upload failed: ' + (error.message || error.error || JSON.stringify(error)));
  }

  console.log('[DEMO] Upload success:', JSON.stringify(data));
  const { data: urlData } = demoSupabase.storage.from('demo-cards').getPublicUrl(filename);
  const publicUrl = urlData.publicUrl;
  console.log('[DEMO] Public URL:', publicUrl);
  return publicUrl;
}

// Test endpoint — validates DB prompts without Gemini call
app.post('/api/demo/test-db-prompt', checkDemoKey, async (req, res) => {
  try {
    const { logo_base64, ticker } = req.body;
    if (!ticker) return res.status(400).json({ error: 'ticker required' });

    const { assemblePrompt } = require('./lib/art-engine/prompt-assembler');

    const CAT1_THEMES = [
      'diamond_hands', 'to_the_moon', 'lfg', 'whale_alert', 'hodl', 'bull_run',
      'bear_trap', 'buy_the_dip', 'ath', 'gigachad', 'ape_in', 'dev_based',
      'community_strong', 'when_lambo',
    ];
    const slug = CAT1_THEMES[Math.floor(Math.random() * CAT1_THEMES.length)];

    const result = await assemblePrompt({
      category: 1,
      theme: slug,
      textEnabled: false,
      mascotImage: logo_base64 ? Buffer.from(logo_base64, 'base64') : Buffer.alloc(1),
    });

    res.json({
      success: true,
      theme: slug,
      promptText: result.promptText,
      imageCount: result.images.length,
      promptLength: result.promptText.length,
    });
  } catch (e) {
    console.error('[DEMO] test-db-prompt error:', e.message);
    res.json({ success: false, error: e.message });
  }
});

app.post('/api/demo/votecard', checkDemoKey, async (req, res) => {
  const engine = req.query.engine || req.body.engine || 'db';
  console.log('[DEMO] votecard handler entered, ticker:', req.body?.ticker, 'engine:', engine);
  try {
    const { logo_base64, art_logo_base64, ticker, token_name } = req.body;
    if (!ticker) return res.status(400).json({ error: 'ticker required' });
    const meta = buildDemoGeminiMeta(req);
    const raw = await generateDemoVoteCard({ logo_base64: logo_base64 || null, art_logo_base64: art_logo_base64 || null, ticker, token_name: token_name || ticker, engine, meta });
    const image_url = await compressAndUpload(raw, ticker, 'votecard');
    res.json({ image_url });
  } catch (e) {
    if (e instanceof GeminiCapExceededError) {
      console.warn(`[DEMO] votecard cap-throttled: ${e.message}`);
      return res.status(503).json({ error: 'demo capacity reached', detail: e.message, cap_type: e.capType });
    }
    if (e.message?.startsWith('EMPTY_IMAGE:') || e.message?.startsWith('SAFETY_BLOCK:')) {
      console.warn(`[DEMO] votecard rejected: ${e.message}`);
      return res.status(422).json({ error: 'invalid_input', detail: e.message });
    }
    console.error('[DEMO] votecard error:', e.message, e.stack);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/demo/buyalert', checkDemoKey, async (req, res) => {
  const engine = req.query.engine || req.body.engine || 'db';
  try {
    const { logo_base64, art_logo_base64, ticker, token_name } = req.body;
    console.log(`[DEMO] buyalert | ticker: ${ticker} | engine: ${engine} | art_logo: ${art_logo_base64?.length || 0} chars | badge_logo: ${logo_base64?.length || 0} chars`);
    if (!ticker) return res.status(400).json({ error: 'ticker required' });
    const meta = buildDemoGeminiMeta(req);
    const raw = await generateDemoBuyAlert({ logo_base64: logo_base64 || null, art_logo_base64: art_logo_base64 || null, ticker, token_name: token_name || ticker, engine, meta });
    const image_url = await compressAndUpload(raw, ticker, 'buyalert');
    res.json({ image_url });
  } catch (e) {
    if (e instanceof GeminiCapExceededError) {
      console.warn(`[DEMO] buyalert cap-throttled: ${e.message}`);
      return res.status(503).json({ error: 'demo capacity reached', detail: e.message, cap_type: e.capType });
    }
    if (e.message?.startsWith('EMPTY_IMAGE:') || e.message?.startsWith('SAFETY_BLOCK:')) {
      console.warn(`[DEMO] buyalert rejected: ${e.message}`);
      return res.status(422).json({ error: 'invalid_input', detail: e.message });
    }
    console.error('[DEMO] buyalert error:', e.message, e.stack);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/demo/healthscore', checkDemoKey, async (req, res) => {
  const engine = req.query.engine || req.body.engine || 'db';
  console.log('[DEMO] healthscore handler entered, ticker:', req.body?.ticker, 'engine:', engine);
  try {
    const { logo_base64, art_logo_base64, ticker, token_name } = req.body;
    if (!ticker) return res.status(400).json({ error: 'ticker required' });
    const meta = buildDemoGeminiMeta(req);
    const raw = await generateDemoHealthScore({ logo_base64: logo_base64 || null, art_logo_base64: art_logo_base64 || null, ticker, token_name: token_name || ticker, engine, meta });
    const image_url = await compressAndUpload(raw, ticker, 'healthscore');
    res.json({ image_url });
  } catch (e) {
    if (e instanceof GeminiCapExceededError) {
      console.warn(`[DEMO] healthscore cap-throttled: ${e.message}`);
      return res.status(503).json({ error: 'demo capacity reached', detail: e.message, cap_type: e.capType });
    }
    if (e.message?.startsWith('EMPTY_IMAGE:') || e.message?.startsWith('SAFETY_BLOCK:')) {
      console.warn(`[DEMO] healthscore rejected: ${e.message}`);
      return res.status(422).json({ error: 'invalid_input', detail: e.message });
    }
    console.error('[DEMO] healthscore error:', e.message, e.stack);
    res.status(500).json({ error: e.message });
  }
});

// ════════════════════════════════════════════
// VIDEO DEMO ENDPOINTS
// ════════════════════════════════════════════

const { scanLogoBase64 } = require('./services/demo-cards');
const { generateArt: generateBuybotArt } = require('./commands/buybot-art');
const { scanImageIntelligent, buildVideoPrompt, buildStillPrompt, CAMERA_DIRECTIONS, getDefaultCamera } = require('./services/video-engine-v2');
const { generateVideo } = require('./services/video-generator');
const { renderBuyCardDirect } = require('./services/demo-cards');
const { renderBuyCardOverlay, compositeVideoOverlay } = require('./services/video-overlay');
const crypto = require('crypto');

// Session storage for video demo pipeline (still → animate)
const videoSessions = new Map();
// Expire sessions after 30 min
setInterval(() => {
  const now = Date.now();
  for (const [id, s] of videoSessions) {
    if (now - s.createdAt > 30 * 60 * 1000) videoSessions.delete(id);
  }
}, 5 * 60 * 1000);

function randomFrom(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

// All 8 video scenes for demo randomization
const DEMO_VIDEO_SCENES = ['button_slam', 'power_up', 'meteor_strike', 'gold_rush', 'rally_cry', 'titan_rise', 'money_reign', 'rocket_launch'];

app.post('/api/demo/video/still', checkDemoKey, async (req, res) => {
  try {
    const { logo_base64, art_logo_base64, ticker, token_name, overlay, scene, tier: reqTier } = req.body;
    if (!ticker) return res.status(400).json({ error: 'ticker required' });

    const geminiLogo = art_logo_base64 || logo_base64;
    const useOverlay = overlay !== false;

    // Pick scene — use param if provided, else random from all 8
    const sceneId = scene && DEMO_VIDEO_SCENES.includes(scene) ? scene : randomFrom(DEMO_VIDEO_SCENES);
    const tier = (reqTier && reqTier >= 1 && reqTier <= 4) ? reqTier : randomFrom([3, 4]);
    console.log(`[DEMO-VIDEO] still | ticker: ${ticker} | scene: ${sceneId} | tier: ${tier} | overlay: ${useOverlay}`);

    // 1. DNA scan
    const dna = await scanLogoBase64(geminiLogo, ticker);
    console.log(`[DEMO-VIDEO] DNA: mode=${dna.mode}, desc=${dna.description?.substring(0, 60) || 'null'}`);

    // 2. Generate still — try Core 2 DB first, fall back to video engine variant library
    let prompt;
    try {
      const { assembleCore2Prompt } = require('./lib/buybot-assembler');
      const buybotDna = dna.description ? { mode: dna.mode, description: dna.description } : null;
      // No text in demo video stills — HUD overlay handles all text display.
      // AI text hallucination looks bad for outreach (repeated text on every surface).
      const noTextConfig = { subscriptionTier: 'free', text_enabled_t1: false, text_enabled_t2: false, text_enabled_t3: false, text_enabled_t4: false };
      const core2Result = await assembleCore2Prompt({ scene: sceneId, tier, dna: buybotDna, ticker: ticker.toUpperCase(), videoOnly: true, textConfig: noTextConfig });
      if (core2Result) {
        prompt = core2Result.prompt;
        console.log(`[DEMO-VIDEO] Core2 prompt (${prompt.length} chars): ${prompt.substring(0, 150)}...`);
      }
    } catch (e) { console.warn('[DEMO-VIDEO] Core2 failed:', e.message); }

    if (!prompt) {
      // Old variant library only has T3/T4 — clamp low tiers up to T3
      const variantTier = tier < 3 ? 3 : tier;
      if (variantTier !== tier) console.log(`[DEMO-VIDEO] variant library has no T${tier}, using T${variantTier}`);
      const tokenData = { ticker: ticker.toUpperCase(), mascotDescription: dna.description || null, mascotType: dna.mode === 'mascot' ? 'character' : 'logo' };
      prompt = buildStillPrompt(sceneId, variantTier, tokenData, tier, { preferSimple: true });
      console.log(`[DEMO-VIDEO] fallback prompt (${prompt.length} chars, textTier=${tier}, preferSimple): ${prompt.substring(0, 150)}...`);
    }

    const rawStillBase64 = await generateBuybotArt(prompt, geminiLogo);

    // 3. Overlay if requested
    let outputBase64 = rawStillBase64;
    if (useOverlay) {
      const solAmount = tier === 4 ? randomFrom([20, 30, 40, 50]) : tier === 3 ? randomFrom([5, 10, 15, 20]) : randomFrom([2, 5, 8, 10]);
      const cardBuffer = await renderBuyCardDirect({
        ticker: ticker.toUpperCase(),
        solAmount,
        usdAmount: Math.round(solAmount * 150),
        buyerWallet: crypto.randomBytes(22).toString('base64url').slice(0, 4) + '...' + crypto.randomBytes(22).toString('base64url').slice(0, 4),
        tier,
        artBuffer: Buffer.from(rawStillBase64, 'base64'),
        logoBuffer: logo_base64 ? Buffer.from(logo_base64, 'base64') : null,
        velocityLabel: tier >= 3 ? randomFrom(['BUYING SPREE', 'FOMO ALERT', 'PUMPING']) : null,
        holderCount: Math.floor(Math.random() * 450) + 50,
      });
      outputBase64 = cardBuffer.toString('base64');
    }

    // 4. Scan still for animation context
    let scanData = null;
    try {
      scanData = await scanImageIntelligent(rawStillBase64);
      console.log(`[DEMO-VIDEO] scan: ${scanData?.description?.substring(0, 80) || 'null'}`);
    } catch (e) {
      console.warn('[DEMO-VIDEO] scan failed, will use defaults:', e.message);
    }

    // 5. Upload still
    const still_url = await compressAndUpload(outputBase64, ticker, 'videostill');

    // 6. Store session (including overlay params for ffmpeg composite on animate)
    const solAmount = tier === 4 ? randomFrom([20, 30, 40, 50]) : tier === 3 ? randomFrom([5, 10, 15, 20]) : randomFrom([2, 5, 8, 10]);
    const sessionId = crypto.randomUUID();
    videoSessions.set(sessionId, {
      createdAt: Date.now(),
      stillBase64: rawStillBase64,
      scanData,
      dna,
      ticker: ticker.toUpperCase(),
      tokenName: token_name || ticker,
      tier,
      sceneId,
      useOverlay: useOverlay, // carry through to animate
      logoBase64: logo_base64 || null,
      overlayParams: {
        ticker: ticker.toUpperCase(),
        solAmount,
        usdAmount: Math.round(solAmount * 150),
        buyerWallet: crypto.randomBytes(22).toString('base64url').slice(0, 4) + '...' + crypto.randomBytes(22).toString('base64url').slice(0, 4),
        tier,
        logoBuffer: logo_base64 ? Buffer.from(logo_base64, 'base64') : null,
        velocityLabel: tier >= 3 ? randomFrom(['BUYING SPREE', 'FOMO ALERT', 'PUMPING']) : null,
        holderCount: Math.floor(Math.random() * 450) + 50,
      },
    });

    res.json({
      still_url,
      session_id: sessionId,
      scene: sceneId,
      tier,
      dna_mode: dna.mode,
      dna_desc: dna.description || null,
    });
  } catch (e) {
    console.error('[DEMO-VIDEO] still error:', e.message, e.stack);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/demo/video/animate', checkDemoKey, async (req, res) => {
  req.setTimeout(300000); // 5 min timeout for xAI polling
  try {
    const { session_id, overlay: overlayOverride } = req.body;
    if (!session_id) return res.status(400).json({ error: 'session_id required' });

    const session = videoSessions.get(session_id);
    if (!session) return res.status(404).json({ error: 'Session expired or not found. Generate a still first.' });

    // overlay can be overridden on animate, otherwise use the still's preference
    const wantOverlay = overlayOverride !== undefined ? overlayOverride !== false : session.useOverlay !== false;
    console.log(`[DEMO-VIDEO] animate | session: ${session_id} | ticker: ${session.ticker} | tier: ${session.tier} | overlay: ${wantOverlay}`);

    // 1. Build video prompt
    const cameraIds = Object.keys(CAMERA_DIRECTIONS);
    const cameraId = session.scanData?.best_cameras?.[0] || getDefaultCamera(session.scanData) || randomFrom(cameraIds);

    const tokenData = {
      ticker: session.ticker,
      mascotDescription: session.dna.description || 'the token mascot',
      mascotType: session.dna.mode === 'mascot' ? 'character' : 'logo',
    };

    let videoPrompt;
    if (session.scanData) {
      videoPrompt = buildVideoPrompt(session.sceneId || 'button_slam', session.tier, cameraId, session.scanData, tokenData);
    } else {
      videoPrompt = `Cinematic animation: Slowly orbit the scene with dramatic lighting shifts. Smooth 24fps motion, 6 seconds. Style: cinematic, epic, high quality.`;
    }

    // Strip text rendering instructions from Grok prompt — Grok garbles text.
    // Text is handled by the HUD overlay instead.
    videoPrompt = videoPrompt
      .replace(/The text "[^"]*" and "[^"]*" should remain visible[^.]*\./g, '')
      .replace(/text "[^"]*" should[^.]*\./gi, '')
      .replace(/\s{2,}/g, ' ').trim();

    console.log(`[DEMO-VIDEO] video prompt (${videoPrompt.length} chars): ${videoPrompt.substring(0, 150)}...`);

    // 2. Generate video via xAI (1-3 min)
    const result = await generateVideo({
      imageBase64: session.stillBase64,
      prompt: videoPrompt,
      duration: 6,
    });

    if (!result?.buffer) throw new Error('No video buffer returned from xAI');

    // 3. Composite HUD overlay onto video via ffmpeg (only if overlay requested)
    let finalVideoBuffer = result.buffer;
    if (wantOverlay && session.overlayParams) {
      try {
        console.log(`[DEMO-VIDEO] Rendering HUD overlay for ${session.ticker}...`);
        const overlayPng = await renderBuyCardOverlay(session.overlayParams);
        finalVideoBuffer = await compositeVideoOverlay(result.buffer, overlayPng);
        console.log(`[DEMO-VIDEO] HUD composited: ${Math.round(finalVideoBuffer.length / 1024)}KB`);
      } catch (e) {
        console.warn(`[DEMO-VIDEO] HUD overlay failed, using raw video:`, e.message);
        // Fall back to raw video without overlay
      }
    }

    // 4. Upload MP4 to Supabase
    const safeTicker = (session.ticker || 'token').replace(/[^a-zA-Z0-9_-]/g, '') || 'token';
    const filename = `${safeTicker.toLowerCase()}_video_${Date.now()}.mp4`;

    const { error: uploadErr } = await demoSupabase.storage
      .from('demo-cards')
      .upload(filename, finalVideoBuffer, { contentType: 'video/mp4', upsert: true });

    if (uploadErr) throw new Error('Video upload failed: ' + (uploadErr.message || JSON.stringify(uploadErr)));

    const { data: urlData } = demoSupabase.storage.from('demo-cards').getPublicUrl(filename);
    const video_url = urlData.publicUrl;

    console.log(`[DEMO-VIDEO] video uploaded: ${video_url}`);

    // 4. Clean up session
    videoSessions.delete(session_id);

    res.json({ video_url, duration: 6, camera: cameraId });
  } catch (e) {
    console.error('[DEMO-VIDEO] animate error:', e.message, e.stack);
    res.status(500).json({ error: e.message });
  }
});

// ── Spotlight webhook (n8n → Railway) ───────────────────────────────────────
function checkSpotlightKey(req, res, next) {
  const key = (req.headers['x-spotlight-secret'] || '').trim();
  const expected = (process.env.SPOTLIGHT_SECRET || '').trim();
  if (!key || !expected || key !== expected) {
    console.error('[SPOTLIGHT] Key mismatch');
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
}

app.post('/api/spotlight/alert', checkSpotlightKey, async (req, res) => {
  try {
    const { alerts, milestone } = req.body;

    // Milestone alert
    if (milestone) {
      const result = await handleMilestoneAlert(bot, milestone);
      return res.json(result);
    }

    // Follower alerts (batch)
    if (alerts && Array.isArray(alerts) && alerts.length > 0) {
      const results = await handleSpotlightBatch(bot, alerts);
      return res.json({ success: true, processed: results.length });
    }

    // Single alert (legacy/simple)
    if (req.body.listing_id) {
      const result = await handleSpotlightAlert(bot, req.body);
      return res.json(result);
    }

    res.status(400).json({ error: 'missing alerts or milestone payload' });
  } catch (e) {
    console.error('[SPOTLIGHT] Webhook error:', e.message, e.stack);
    res.status(500).json({ error: e.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🌐 Express running on port ${PORT}`));

bot.on('polling_error', (err) => {
  console.error('Polling error:', err.message);
});

console.log('[ADAPTER] Telegram adapter initialized (Phase 1 refactor)');

process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err);
});