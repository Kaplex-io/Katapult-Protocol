// bot/commands/katapult-info.js
// Progressive disclosure info system
// Group teaser → DM feature explorer → sub-pages
// All inline keyboard navigation, no typing required

const { supabase } = require('../lib/supabase');

// ================================================================
// GROUP TEASER — shown on first /buybot or /katapult
// ================================================================

async function sendGroupTeaser(bot, chatId, ticker) {
  await bot.sendMessage(chatId,
    `🚀 <b>Katapult Buy Bot</b> — $${ticker}\n\n` +
    `Cinematic buy alerts powered by AI art.\n` +
    `The most visual buy bot on Solana.`,
    {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [
            { text: '⚡ Set Up Now', callback_data: 'kinfo:setup' },
            { text: '📖 What\'s Katapult?', callback_data: 'kinfo:menu' },
          ],
        ],
      },
    }
  );
}

// ================================================================
// DM MAIN MENU — feature explorer
// ================================================================

async function sendMainMenu(bot, chatId) {
  await bot.sendMessage(chatId,
    `🏗 <b>Welcome to Katapult Protocol</b>\n\n` +
    `The all-in-one toolkit for Solana token communities.\n\n` +
    `Tap any feature to learn more:`,
    {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [{ text: '🎨 Buy Bot & Art Engine', callback_data: 'kinfo:buybot' }],
          [{ text: '🔐 Token Gating', callback_data: 'kinfo:gating' }],
          [{ text: '📊 Health Score & Monitoring', callback_data: 'kinfo:health' }],
          [{ text: '🗳 Community Tools', callback_data: 'kinfo:community' }],
          [{ text: '💰 Plans & Pricing', callback_data: 'kinfo:pricing' }],
        ],
      },
    }
  );
}

// ================================================================
// FEATURE PAGES
// ================================================================

const PAGES = {
  buybot: {
    text:
      `🎨 <b>Buy Bot & Art Engine</b>\n\n` +
      `Cinematic buy cards with AI-generated art for every tier of buy alert.\n\n` +
      `• 4 alert tiers — Buy, Notable Buy, Big Buy, Whale Alert\n` +
      `• AI art backgrounds that escalate in intensity per tier\n` +
      `• Community art events with voting\n` +
      `• Admin art wizard with regen budget\n` +
      `• Default Katapult art included out of the box\n` +
      `• Custom art uploads by admin\n` +
      `• Velocity detection — Buying Spree & FOMO alerts\n` +
      `• Smart captions with score, holders, CA\n` +
      `• /video — cinematic AI video clips (9 scenes, 4 tiers)`,
    buttons: [
      [{ text: '🛠 How Art Events Work', callback_data: 'kinfo:artevents' }],
      [{ text: '⚡ Alert Tiers Explained', callback_data: 'kinfo:tiers' }],
      [{ text: '◀️ Back to Menu', callback_data: 'kinfo:menu' }],
    ],
  },

  artevents: {
    text:
      `🎨 <b>Community Art Events</b>\n\n` +
      `Admins start timed art events where the whole community can generate buy card art.\n\n` +
      `<b>How it works:</b>\n` +
      `1. Admin runs /buybot artevent [minutes]\n` +
      `2. Bot announces the event, unlocks /buyart\n` +
      `3. Community generates art and it posts with vote buttons\n` +
      `4. Members vote on which tier each piece fits\n` +
      `5. Event ends → admin reviews top voted pieces\n` +
      `6. Approved art goes live in the buy card pool\n\n` +
      `First-time setup? The initial /buybot activation triggers a community setup event automatically.`,
    buttons: [
      [{ text: '◀️ Back to Buy Bot', callback_data: 'kinfo:buybot' }],
      [{ text: '◀️ Back to Menu', callback_data: 'kinfo:menu' }],
    ],
  },

  tiers: {
    text:
      `⚡ <b>Alert Tiers</b>\n\n` +
      `Every buy triggers a cinematic alert. Bigger buys get more intense art and video.\n\n` +
      `Each of our 9 scenes has 4 intensity tiers — the same theme escalates from chill to absolute chaos as buy size increases.\n\n` +
      `🟢 <b>Tier 1 — BUY</b> (default: 0.5+ SOL)\n` +
      `Grounded, street-level energy. Clean composition.\n\n` +
      `🔵 <b>Tier 2 — NOTABLE BUY</b> (default: 3+ SOL)\n` +
      `City-scale momentum. The scene heats up.\n\n` +
      `🟣 <b>Tier 3 — BIG BUY</b> (default: 10+ SOL)\n` +
      `Epic scale. Destruction, lightning, dramatic camera work.\n\n` +
      `🟠 <b>Tier 4 — WHALE ALERT</b> (default: 25+ SOL)\n` +
      `Cosmic-level chaos. Maximum cinematic intensity.\n\n` +
      `3,000+ AI prompts power the art engine. Every alert is unique.\n\n` +
      `Admins can customize SOL thresholds per tier.`,
    buttons: [
      [{ text: '◀️ Back to Buy Bot', callback_data: 'kinfo:buybot' }],
      [{ text: '◀️ Back to Menu', callback_data: 'kinfo:menu' }],
    ],
  },

  gating: {
    text:
      `🔐 <b>Token Gating</b>\n\n` +
      `Control group access based on wallet holdings. Fully automated.\n\n` +
      `• New members auto-restricted on join\n` +
      `• /verify sends a wallet connect link\n` +
      `• User signs a message (no token approvals ever)\n` +
      `• Bot checks SPL token balance via real-time on-chain data\n` +
      `• Meets threshold → auto-unmuted\n` +
      `• Periodic re-verification (if they sell, access revoked)\n\n` +
      `<b>Tiered Access (Premium):</b>\n` +
      `• Up to 4 tiers (Member / VIP / Diamond / Whale)\n` +
      `• Different thresholds per tier\n` +
      `• Admin dashboard with verified user list\n` +
      `• Configurable re-verify intervals`,
    buttons: [
      [{ text: '🔧 Set Up Gating', callback_data: 'kinfo:setupgate' }],
      [{ text: '◀️ Back to Menu', callback_data: 'kinfo:menu' }],
    ],
  },

  health: {
    text:
      `📊 <b>Health Score & Monitoring</b>\n\n` +
      `Automated on-chain health scoring for listed tokens.\n\n` +
      `• 0-100 health score from real-time on-chain security + liquidity data\n` +
      `• Liquidity, holder distribution, contract security\n` +
      `• Auto-generated health score cards\n` +
      `• Suspicious activity detection\n` +
      `• Stale cache protection (false $0 liquidity handled)\n` +
      `• Score shown on every buy alert\n\n` +
      `Tokens scoring too low get flagged. Admins and community can monitor health in real-time with /score.`,
    buttons: [
      [{ text: '◀️ Back to Menu', callback_data: 'kinfo:menu' }],
    ],
  },

  community: {
    text:
      `🗳 <b>Community Tools</b>\n\n` +
      `Everything your community needs to stay engaged.\n\n` +
      `• <b>Voting system</b> — community votes on listed tokens\n` +
      `• <b>Art generation</b> — /art command with 30+ themes\n` +
      `• <b>Video generation</b> — /video creates cinematic AI clips (9 scenes)\n` +
      `• <b>Achievements & badges</b> — 20+ badges for voting, streaks, milestones\n` +
      `• <b>Leaderboards</b> — top voters, voter takeover system\n` +
      `• <b>Daily briefs</b> — automated market summaries\n` +
      `• <b>Weekly pulse</b> — community activity roundup\n` +
      `• <b>Raffle system</b> — tie into art events and boosts\n` +
      `• <b>Token boosts</b> — competitive trending with decay (0.3–2.0 SOL)\n` +
      `• <b>Featured themes</b> — rotating free premium theme every 3 days`,
    buttons: [
      [{ text: '◀️ Back to Menu', callback_data: 'kinfo:menu' }],
    ],
  },

  pricing: {
    text:
      `💰 <b>Plans & Pricing</b>\n\n` +
      `<b>🏠 Group Plans</b> (via /upgrade in your group):\n\n` +
      `<b>Free:</b>\n` +
      `• Default Katapult art included\n` +
      `• 3 AI art gens/day per member\n` +
      `• 2-tier buybot config\n` +
      `• Health scoring & community tools\n\n` +
      `<b>⭐ Standard — 0.5 SOL/month:</b>\n` +
      `• 5 art gens/day per member\n` +
      `• 3-tier buybot config, 6 video scenes\n` +
      `• Basic token gating (1 tier)\n` +
      `• No watermark on art\n\n` +
      `<b>👑 Premium — 1.0 SOL/month:</b>\n` +
      `• 10 art gens/day per member\n` +
      `• 4-tier buybot config, all 9 video scenes + Director mode\n` +
      `• Full token gating (4 tiers)\n` +
      `• Premium community events with raffle\n\n` +
      `<b>👤 Personal Plans</b> (via /premium in DM):\n\n` +
      `<b>⭐ Standard — 0.15 SOL/month:</b>\n` +
      `• 15 art gens/day, no watermark\n` +
      `• 10 video credits/week (6 scenes)\n\n` +
      `<b>👑 Premium — 0.3 SOL/month:</b>\n` +
      `• 30 art gens/day, all video scenes, multi-ref art\n` +
      `• 30 video credits/week (all 9 scenes)\n\n` +
      `💎 <b>Video Credit Packs</b> — one-time purchase, instant credits:\n` +
      `5 for 0.05 SOL · 15 for 0.12 SOL · 30 for 0.20 SOL`,
    buttons: [
      [
        { text: '⭐ Group Upgrade', callback_data: 'kinfo:buystandard' },
        { text: '👑 Group Premium', callback_data: 'kinfo:buypremium' },
      ],
      [{ text: '👤 Personal Plans → /premium', callback_data: 'sub_menu' }],
      [{ text: '◀️ Back to Menu', callback_data: 'kinfo:menu' }],
    ],
  },
};

// ================================================================
// CALLBACK HANDLER
// ================================================================

async function handleInfoCallback(bot, callbackQuery, supabaseClient) {
  const action = callbackQuery.data.replace('kinfo:', '');
  const chatId = callbackQuery.message.chat.id;
  const userId = callbackQuery.from.id.toString();
  const isPrivate = callbackQuery.message.chat.type === 'private';

  await bot.answerCallbackQuery(callbackQuery.id);

  // --- Menu ---
  if (action === 'menu') {
    if (isPrivate) return sendMainMenu(bot, chatId);
    try {
      await sendMainMenu(bot, userId);
      await bot.sendMessage(chatId, `📖 Info sent to your DMs @${callbackQuery.from.username || 'admin'}.`);
    } catch (err) {
      await bot.sendMessage(chatId, '❌ Can\'t DM you. Start a chat with me first (@KatapultLaunchBot).');
    }
    return;
  }

  // --- Setup: activate buybot directly ---
  if (action === 'setup') {
    try {
      // Remove the teaser buttons so it can't be tapped again
      await bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
        chat_id: chatId, message_id: callbackQuery.message.message_id,
      }).catch(e => console.warn('[KATAPULT-INFO] edit markup failed:', e.message));

      const { handleBuybot } = require('./buybot');
      const fakeMsg = { chat: callbackQuery.message.chat, from: callbackQuery.from };
      await handleBuybot(bot, fakeMsg, ['on']);
    } catch (e) {
      console.error('[KINFO] Setup callback error:', e.message);
      await bot.sendMessage(chatId, '❌ Setup failed. Try running `/buybot on` directly.', { parse_mode: 'Markdown' });
    }
    return;
  }

  // --- Setup gate redirect ---
  if (action === 'setupgate') {
    await bot.sendMessage(chatId, '🔐 Run /gate setup in your group to configure token gating.');
    return;
  }

  // --- Buy Standard ---
  if (action === 'buystandard') {
    await bot.sendMessage(chatId,
      `⭐ <b>Upgrade to Standard — 0.5 SOL/month</b>\n\n` +
      `Run /upgrade in your group to start the payment flow.\n` +
      `The bot will DM you with the wallet address and verify your transaction automatically.`,
      { parse_mode: 'HTML' }
    );
    return;
  }

  // --- Buy Premium ---
  if (action === 'buypremium') {
    await bot.sendMessage(chatId,
      `👑 <b>Upgrade to Premium — 1.0 SOL/month</b>\n\n` +
      `Run /upgrade in your group to start the payment flow.\n` +
      `The bot will DM you with the wallet address and verify your transaction automatically.`,
      { parse_mode: 'HTML' }
    );
    return;
  }

  // --- Feature pages ---
  const page = PAGES[action];
  if (page) {
    const targetChat = isPrivate ? chatId : userId;
    try {
      await bot.sendMessage(targetChat, page.text, {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: page.buttons },
      });
      if (!isPrivate) {
        await bot.sendMessage(chatId, `📖 Info sent to your DMs @${callbackQuery.from.username || 'admin'}.`);
      }
    } catch (err) {
      if (!isPrivate) {
        await bot.sendMessage(chatId, '❌ Can\'t DM you. Start a chat with me first (@KatapultLaunchBot).');
      }
    }
  }
}

// ================================================================
// /help or /katapult — Direct access to menu
// ================================================================

// Quick text-only command list — /help
async function handleHelp(bot, msg) {
  const help =
    `🚀 <b>Katapult Commands</b>\n\n` +
    `<b>Discovery:</b>\n` +
    `/leaderboard — Trending tokens\n` +
    `/score — Security score\n` +
    `/stats — Token dashboard\n` +
    `/voters — Top voters for a token\n\n` +
    `<b>Actions:</b>\n` +
    `/vote — Vote for a token\n` +
    `/art — AI hype card\n` +
    `/video — AI video (Quick Generate or Studio Mode)\n` +
    `/submit — List your token\n` +
    `/boost — Promote token or boost group tier\n` +
    `/promote — Buy ad slots\n` +
    `/raffle — Create or view raffles\n\n` +
    `<b>Account:</b>\n` +
    `/my — Your dashboard\n` +
    `/premium — Personal subscription (DM)\n` +
    `/badges — Achievement badges\n` +
    `/verify — Wallet verification\n\n` +
    `<b>Buy Bot:</b>\n` +
    `/buybot on — Enable buy alerts\n` +
    `/buybot wizard — Setup wizard\n` +
    `/buybot art — AI art wizard\n` +
    `/buybot reset — Reset config\n\n` +
    `<b>Group Admin:</b>\n` +
    `/add — Set up token for this group\n` +
    `/upgrade — Group subscription\n` +
    `/threshold — Set fire threshold\n` +
    `/addlast — Add last art to pool\n` +
    `/gate setup — Token gating\n` +
    `/logo — Manage token logo\n` +
    `/remove — Delist a token\n\n` +
    `💎 /katapult — Interactive feature explorer`;

  return bot.sendMessage(msg.chat.id, help, { parse_mode: 'HTML' });
}

// Interactive feature explorer — /katapult
async function handleKatapult(bot, msg) {
  const isPrivate = msg.chat.type === 'private';
  if (isPrivate) return sendMainMenu(bot, msg.chat.id);

  // In groups, show explorer with buttons (callbacks must match PAGES keys)
  return bot.sendMessage(msg.chat.id,
    `💎 <b>Katapult Protocol</b>\n\n` +
      `The all-in-one toolkit for Solana token communities.\n\n` +
      `Tap a category to explore:`,
    {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [
            { text: '🤖 Buy Bot & Art', callback_data: 'kinfo:buybot' },
            { text: '🔐 Token Gating', callback_data: 'kinfo:gating' },
          ],
          [
            { text: '🗳 Community Tools', callback_data: 'kinfo:community' },
            { text: '📊 Health Score', callback_data: 'kinfo:health' },
          ],
          [
            { text: '💰 Plans & Pricing', callback_data: 'kinfo:pricing' },
            { text: '💎 Premium', callback_data: 'sub_menu' },
          ],
        ],
      },
    }
  );
}

module.exports = {
  sendGroupTeaser,
  sendMainMenu,
  handleInfoCallback,
  handleHelp,
  handleKatapult,
};
