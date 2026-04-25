// bot/demos/handlers.js
// Telegram handler for /demo, /demo <scene>, /demo stop.
// Registered from bot/index.js via bot.onText.

const { isAdmin } = require('../lib/admin-check');
const { DEMOS, getScene, menuLines } = require('./registry');
const { DemoRunner } = require('./runner');

let _runner = null;
function getRunner(bot) {
  if (!_runner) _runner = new DemoRunner(bot);
  return _runner;
}

function menuText() {
  return [
    '🎬 DEMO — pick a scene',
    '',
    ...menuLines(),
    '',
    '/demo stop — cancel a running demo',
  ].join('\n');
}

async function ensureAdmin(bot, msg) {
  const userId = msg.from && msg.from.id;
  if (!userId) return false;

  const symonId = process.env.SYMON_TELEGRAM_ID;
  if (symonId && String(userId) === String(symonId)) return true;

  if (msg.chat.type === 'private') return true;

  try {
    return await isAdmin(bot, msg.chat.id, userId);
  } catch (e) {
    console.warn('[DEMO] admin check failed:', e.message);
    return false;
  }
}

async function handleDemo(bot, msg, match) {
  const ok = await ensureAdmin(bot, msg);
  if (!ok) {
    const uid = msg.from && msg.from.id;
    console.log('[DEMO] non-admin user', uid, 'denied in chat', msg.chat.id);
    return; // silent drop — no reply to avoid group noise
  }

  const chatId = msg.chat.id;
  const runner = getRunner(bot);

  const raw = (match && match[1] ? match[1] : '').replace(/@\w+/g, '').trim();
  const parts = raw.length ? raw.split(/\s+/) : [];
  const sub = parts[0] ? parts[0].toLowerCase() : '';

  if (!sub) {
    await bot.sendMessage(chatId, menuText());
    return;
  }

  if (sub === 'stop') {
    const cancelled = await runner.cancel(chatId, { notify: true });
    if (!cancelled) await bot.sendMessage(chatId, 'no demo running.');
    return;
  }

  if (!DEMOS[sub]) {
    await bot.sendMessage(chatId, `no scene named '${sub}'. try /demo to see options.`);
    return;
  }

  const sceneFn = getScene(sub);
  if (!sceneFn) {
    await bot.sendMessage(
      chatId,
      `🎬 DEMO: '${sub}' not implemented yet — coming in a later shipment.`
    );
    return;
  }

  let generator;
  try {
    generator = sceneFn(runner, chatId, { bot, msg });
  } catch (e) {
    console.error('[DEMO] scene instantiation failed:', sub, e.message);
    await bot.sendMessage(chatId, '⚠️ demo error: ' + e.message);
    return;
  }

  // Fire-and-forget — runner manages lifecycle per chat.
  runner.run(chatId, generator, { bot, msg }).catch(e => {
    console.error('[DEMO] scene run rejected:', sub, e.message);
  });
}

module.exports = { handleDemo, getRunner };
