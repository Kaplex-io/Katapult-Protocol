// @katapult_demo_bot — standalone demo art generator.
// Anyone can DM this bot, send a logo or paste a CA, and get sample
// vote / buy alert / health score cards generated through the same
// Gemini + composite pipeline used by the main bot.
//
// Runs as a second TelegramBot instance inside the main process so it
// shares Supabase, Gemini, and the rendering services without needing
// a separate Railway deployment.

const TelegramBot = require('node-telegram-bot-api');
const sharp = require('sharp');

const {
  generateDemoVoteCard,
  generateDemoBuyAlert,
  generateDemoHealthScore,
} = require('../services/demo-cards');

const { isContractAddress, lookupToken } = require('./dex');
const { isWhitelisted } = require('../lib/whitelist');
const {
  getSession,
  setSession,
  clearSession,
  checkRate,
  recordUse,
  RATE_LIMIT_PER_HOUR,
} = require('./state');

const STEP = {
  IDLE: 'idle',
  WAITING_INPUT: 'waiting_input',
  WAITING_TICKER: 'waiting_ticker',
  WAITING_TYPE: 'waiting_type',
  GENERATING: 'generating',
};

const DEMO_TYPES = {
  health: { label: 'Health Score', fn: generateDemoHealthScore },
  vote: { label: 'Vote Card', fn: generateDemoVoteCard },
  buy: { label: 'Buy Alert', fn: generateDemoBuyAlert },
};

const COMMANDS = [
  { command: 'demo', description: 'Generate a demo card' },
  { command: 'start', description: 'How this bot works' },
  { command: 'help', description: 'Quick guide' },
  { command: 'cancel', description: 'Reset current session' },
];

const WELCOME = [
  '*Katapult Demo Bot* 🎨',
  '',
  'Generate sample art for any token — perfect for shilling, pitch decks, or showing the bot to a community.',
  '',
  '*How it works:*',
  '1. Send a logo image *or* paste a Solana CA',
  '2. Pick a card type: Health · Vote · Buy Alert',
  '3. Get back a generated card you can save and share',
  '',
  `Limit: ${RATE_LIMIT_PER_HOUR} demos per hour. Type /demo to start.`,
].join('\n');

// Buttons embed the owner userId so groups don't let Bob hijack Alice's flow.
function typeMenu(uid) {
  return {
    inline_keyboard: [
      [
        { text: '❤️ Health', callback_data: `demo:type:health:${uid}` },
        { text: '🗳 Vote', callback_data: `demo:type:vote:${uid}` },
        { text: '🚨 Buy Alert', callback_data: `demo:type:buy:${uid}` },
      ],
      [{ text: '✖️ Cancel', callback_data: `demo:cancel:${uid}` }],
    ],
  };
}

function afterMenu(uid) {
  return {
    inline_keyboard: [
      [
        { text: '🔁 Generate Another', callback_data: `demo:again:same:${uid}` },
        { text: '🎲 Different Type', callback_data: `demo:again:type:${uid}` },
      ],
      [{ text: '🆕 New Token', callback_data: `demo:reset:${uid}` }],
    ],
  };
}

async function downloadPhotoAsBase64(bot, token, fileId) {
  const file = await bot.getFile(fileId);
  const url = `https://api.telegram.org/file/bot${token}/${file.file_path}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`Telegram file download ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  // Normalize to PNG so Gemini + canvas always handle it cleanly.
  const png = await sharp(buf).png().toBuffer();
  return png.toString('base64');
}

// In groups we reply-to the user's message so multiple flows in the same chat stay legible.
function replyOpts(msg, extra = {}) {
  const isGroup = msg?.chat?.type && msg.chat.type !== 'private';
  return isGroup
    ? { reply_to_message_id: msg.message_id, ...extra }
    : { ...extra };
}

async function startDemoFlow(bot, msg) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  setSession(chatId, userId, { step: STEP.WAITING_INPUT, logoBase64: null, ticker: null, tokenAddress: null, tokenName: null });
  await bot.sendMessage(chatId,
    '*Step 1 — give me a token to work with*\n\n' +
    'Reply to this message with one of:\n' +
    '• A logo image (PNG/JPG)\n' +
    '• A Solana contract address\n' +
    '• An EVM contract (0x…)\n\n' +
    'Type /cancel to abort.',
    { parse_mode: 'Markdown', ...replyOpts(msg) }
  );
}

async function handleCAInput(bot, msg, ca) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  await bot.sendChatAction(chatId, 'typing');
  const lookup = await lookupToken(ca);
  if (!lookup) {
    await bot.sendMessage(chatId,
      '⚠️ Could not find that token on DexScreener. Double-check the address or send a logo image instead.',
      replyOpts(msg)
    );
    return;
  }

  setSession(chatId, userId, {
    step: STEP.WAITING_TYPE,
    tokenAddress: ca,
    ticker: lookup.ticker,
    tokenName: lookup.name,
    logoBase64: lookup.logoBase64,
  });

  const lines = [
    `Found *${lookup.ticker}* (${lookup.name}) on \`${lookup.chain}\``,
    lookup.logoBase64 ? '✅ Logo loaded from DexScreener' : '⚠️ No logo on DexScreener — cards will use a generic mascot. Send a logo image now to override.',
    '',
    'Pick a demo type:',
  ];
  await bot.sendMessage(chatId, lines.join('\n'), {
    parse_mode: 'Markdown',
    reply_markup: typeMenu(userId),
    ...replyOpts(msg),
  });
}

async function handlePhotoInput(bot, token, msg) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  await bot.sendChatAction(chatId, 'typing');
  let logoBase64;
  try {
    const photo = msg.photo[msg.photo.length - 1];
    logoBase64 = await downloadPhotoAsBase64(bot, token, photo.file_id);
  } catch (err) {
    console.error('[DEMO-BOT] photo download failed:', err.message);
    await bot.sendMessage(chatId, '⚠️ Could not read that image. Try sending it again as a photo.', replyOpts(msg));
    return;
  }

  const sess = getSession(chatId, userId) || {};
  setSession(chatId, userId, { ...sess, logoBase64 });

  if (sess.ticker) {
    setSession(chatId, userId, { step: STEP.WAITING_TYPE });
    await bot.sendMessage(chatId, '✅ Logo updated. Pick a demo type:', {
      reply_markup: typeMenu(userId),
      ...replyOpts(msg),
    });
    return;
  }

  setSession(chatId, userId, { step: STEP.WAITING_TICKER });
  await bot.sendMessage(chatId,
    '✅ Logo received.\n\n*Step 2 — what ticker should I use?*\n\nReply with the ticker (e.g. `DOGE`) or type `skip` to use `DEMO`.',
    { parse_mode: 'Markdown', ...replyOpts(msg) }
  );
}

async function handleTickerInput(bot, msg, text) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const sess = getSession(chatId, userId);
  if (!sess) return;

  let ticker = text.trim();
  if (ticker.toLowerCase() === 'skip') ticker = 'DEMO';
  ticker = ticker.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 12);
  if (!ticker) {
    await bot.sendMessage(chatId, '⚠️ That ticker has no usable characters. Try again or type `skip`.', replyOpts(msg));
    return;
  }

  setSession(chatId, userId, { ticker, tokenName: ticker, step: STEP.WAITING_TYPE });
  await bot.sendMessage(chatId, `Using *${ticker}*. Pick a demo type:`, {
    parse_mode: 'Markdown',
    reply_markup: typeMenu(userId),
    ...replyOpts(msg),
  });
}

async function generateAndSend(bot, query, typeKey) {
  const chatId = query.message.chat.id;
  const userId = query.from.id;
  const sess = getSession(chatId, userId);
  if (!sess || !sess.ticker) {
    await bot.sendMessage(chatId, 'Session expired. Type /demo to start over.');
    return;
  }

  const def = DEMO_TYPES[typeKey];
  if (!def) {
    await bot.sendMessage(chatId, 'Unknown demo type.');
    return;
  }

  const whitelisted = isWhitelisted(userId);
  const rate = checkRate(userId);
  if (!whitelisted && !rate.allowed) {
    const mins = Math.ceil(rate.resetMs / 60000);
    await bot.sendMessage(chatId,
      `⏳ You've used your ${RATE_LIMIT_PER_HOUR} demos for this hour. Try again in ~${mins} min.`
    );
    return;
  }

  setSession(chatId, userId, { step: STEP.GENERATING, lastType: typeKey });
  await bot.sendChatAction(chatId, 'upload_photo');
  const statusMsg = await bot.sendMessage(chatId, `🎨 Generating *${def.label}* for *${sess.ticker}*… (15-30s)`, { parse_mode: 'Markdown' });

  try {
    const base64 = await def.fn({
      logo_base64: sess.logoBase64 || null,
      art_logo_base64: sess.logoBase64 || null,
      ticker: sess.ticker,
      token_name: sess.tokenName || sess.ticker,
      engine: 'db',
    });

    if (!base64) throw new Error('renderer returned empty');

    if (!whitelisted) recordUse(userId);
    const buffer = Buffer.from(base64, 'base64');
    const usageLine = whitelisted
      ? 'Unlimited (whitelisted)'
      : `Demos used this hour: ${rate.used + 1}/${RATE_LIMIT_PER_HOUR}`;
    await bot.sendPhoto(chatId, buffer, {
      caption: `*${def.label}* — ${sess.ticker}\n${usageLine}`,
      parse_mode: 'Markdown',
      reply_markup: afterMenu(userId),
    });
    setSession(chatId, userId, { step: STEP.WAITING_TYPE });
  } catch (err) {
    console.error('[DEMO-BOT] generation failed:', err);
    await bot.sendMessage(chatId,
      `⚠️ Generation failed: ${err.message || 'unknown error'}\n\nTry again or pick a different type.`,
      { reply_markup: typeMenu(userId) }
    );
    setSession(chatId, userId, { step: STEP.WAITING_TYPE });
  } finally {
    bot.deleteMessage(chatId, statusMsg.message_id).catch(() => {});
  }
}

function startDemoBot() {
  const token = process.env.BOT_TOKEN_DEMO;
  if (!token) {
    console.log('[DEMO-BOT] BOT_TOKEN_DEMO not set — demo bot disabled.');
    return null;
  }

  const bot = new TelegramBot(token, {
    polling: { params: { allowed_updates: ['message', 'callback_query'] } },
  });

  bot.setMyCommands(COMMANDS).catch(e => console.warn('[DEMO-BOT] setMyCommands:', e.message));
  console.log('[DEMO-BOT] @katapult_demo_bot polling started');

  bot.on('polling_error', (err) => {
    console.error('[DEMO-BOT] polling error:', err.code || err.message);
  });

  bot.onText(/^\/(start|help)(@\w+)?\b/, (msg) => {
    bot.sendMessage(msg.chat.id, WELCOME, { parse_mode: 'Markdown', ...replyOpts(msg) });
  });

  bot.onText(/^\/demo(@\w+)?\b/, (msg) => {
    startDemoFlow(bot, msg).catch(err =>
      console.error('[DEMO-BOT] /demo failed:', err.message)
    );
  });

  bot.onText(/^\/cancel(@\w+)?\b/, (msg) => {
    clearSession(msg.chat.id, msg.from.id);
    bot.sendMessage(msg.chat.id, '✖️ Session cleared. Type /demo to start fresh.', replyOpts(msg));
  });

  bot.on('message', async (msg) => {
    if (!msg.chat || !msg.from) return;
    if (msg.text && msg.text.startsWith('/')) return;

    const chatId = msg.chat.id;
    const userId = msg.from.id;
    const isGroup = msg.chat.type !== 'private';
    const sess = getSession(chatId, userId);

    // In groups, only engage if the user has an active session OR pasted a CA.
    // Otherwise the bot would respond to every random message.
    const hasText = !!msg.text;
    const hasPhoto = !!(msg.photo && msg.photo.length > 0);
    const looksLikeCA = hasText && isContractAddress(msg.text.trim());

    if (isGroup && !sess && !looksLikeCA) return;

    if (hasPhoto) {
      if (!sess) await startDemoFlow(bot, msg);
      return handlePhotoInput(bot, token, msg);
    }

    if (!hasText) return;
    const text = msg.text.trim();

    if (!sess) {
      if (isContractAddress(text)) {
        await startDemoFlow(bot, msg);
        setSession(chatId, userId, { step: STEP.WAITING_INPUT });
        return handleCAInput(bot, msg, text);
      }
      return bot.sendMessage(chatId, 'Type /demo to start, or paste a contract address.', replyOpts(msg));
    }

    if (sess.step === STEP.WAITING_INPUT) {
      if (isContractAddress(text)) return handleCAInput(bot, msg, text);
      return bot.sendMessage(chatId, 'That doesn\'t look like a contract address. Send a logo image, paste a CA, or /cancel.', replyOpts(msg));
    }

    if (sess.step === STEP.WAITING_TICKER) {
      return handleTickerInput(bot, msg, text);
    }

    if (sess.step === STEP.WAITING_TYPE) {
      return bot.sendMessage(chatId, 'Pick a demo type from the buttons above, or /demo to start over.', {
        reply_markup: typeMenu(userId),
        ...replyOpts(msg),
      });
    }
  });

  bot.on('callback_query', async (query) => {
    const data = query.data || '';
    const chatId = query.message?.chat?.id;
    const userId = query.from.id;
    if (!chatId) return;

    // demo:<action>(:arg)?:ownerId — ownerId locks the button to the original requester.
    const parts = data.split(':');
    if (parts[0] !== 'demo') {
      return bot.answerCallbackQuery(query.id).catch(() => {});
    }
    const ownerId = parseInt(parts[parts.length - 1], 10);
    if (Number.isFinite(ownerId) && ownerId !== userId) {
      return bot.answerCallbackQuery(query.id, { text: 'These buttons aren\'t yours — run /demo to start your own.', show_alert: true }).catch(() => {});
    }

    const action = parts[1];
    const arg = parts.length > 3 ? parts[2] : null;

    try {
      if (action === 'cancel') {
        clearSession(chatId, userId);
        await bot.answerCallbackQuery(query.id, { text: 'Cancelled' });
        return bot.sendMessage(chatId, '✖️ Session cleared. /demo to start again.');
      }

      if (action === 'reset') {
        await bot.answerCallbackQuery(query.id);
        return startDemoFlow(bot, { chat: query.message.chat, from: query.from, message_id: query.message.message_id });
      }

      if (action === 'type') {
        const typeKey = arg;
        await bot.answerCallbackQuery(query.id, { text: `Generating ${DEMO_TYPES[typeKey]?.label || ''}…` });
        return generateAndSend(bot, query, typeKey);
      }

      if (action === 'again') {
        if (arg === 'same') {
          const sess = getSession(chatId, userId);
          if (!sess?.lastType) {
            await bot.answerCallbackQuery(query.id, { text: 'No previous type — pick one' });
            return bot.sendMessage(chatId, 'Pick a demo type:', { reply_markup: typeMenu(userId) });
          }
          await bot.answerCallbackQuery(query.id, { text: 'Generating again…' });
          return generateAndSend(bot, query, sess.lastType);
        }
        if (arg === 'type') {
          await bot.answerCallbackQuery(query.id);
          return bot.sendMessage(chatId, 'Pick a demo type:', { reply_markup: typeMenu(userId) });
        }
      }

      await bot.answerCallbackQuery(query.id);
    } catch (err) {
      console.error('[DEMO-BOT] callback error:', err.message);
      bot.answerCallbackQuery(query.id, { text: 'Something went wrong' }).catch(() => {});
    }
  });

  return bot;
}

module.exports = { startDemoBot };
