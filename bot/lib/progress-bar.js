// bot/lib/progress-bar.js
// Live progress-bar status messages for long-running external API calls
// (Gemini image, xAI video). Edits a Telegram message every few seconds
// to synthesize a filling bar + stage wording, so users don't think the
// bot is frozen while we wait on slow upstream providers.

const BAR_SEGMENTS = 10;
const FILL = '▰';
const EMPTY = '▱';
const EDIT_INTERVAL_MS = 2000;

// Themed stage packs — one is picked at random per gen so users see variety
// instead of the same wording every time. Also keeps the status brand-neutral
// (no "Google is slow", "Gemini failed", etc).
const IMAGE_PACKS = [
  // 💾 RAM / hardware
  [
    { atSec: 9,  text: '💾 Allocating 47GB of RAM...' },
    { atSec: 18, text: '🧊 Yeah, this is why RAM is so expensive...' },
    { atSec: 25, text: '🔥 GPU fans spinning up — almost there' },
  ],
  // 📡 datacenter ops
  [
    { atSec: 9,  text: '📡 Hunting for a free GPU...' },
    { atSec: 18, text: '💸 This frame is costing us $0.003...' },
    { atSec: 25, text: '🪫 Draining a small power plant — hang on' },
  ],
  // 🪛 on-call
  [
    { atSec: 9,  text: '🪛 Paging the on-call engineer...' },
    { atSec: 18, text: "📟 They're awake now, very grumpy..." },
    { atSec: 25, text: '☕ Waiting on their first sip of coffee' },
  ],
  // 🪙 crypto miner
  [
    { atSec: 9,  text: '🪙 Borrowing GPU cycles from the miners...' },
    { atSec: 18, text: "⛏ They're pissed — paying them in vibes..." },
    { atSec: 25, text: '💎 One more block — almost there' },
  ],
  // 🧹 datacenter intern
  [
    { atSec: 9,  text: '🧹 The intern is restarting the server...' },
    { atSec: 18, text: '📎 They tried turning it off and on again...' },
    { atSec: 25, text: '🙏 Pretending they fixed it — almost done' },
  ],
  // 🪫 power grid
  [
    { atSec: 9,  text: '🪫 Drawing extra juice from the grid...' },
    { atSec: 18, text: '⚡ A small town just lost power...' },
    { atSec: 25, text: '🔋 Rationing the last few watts — hang on' },
  ],
];

const VIDEO_PACKS = [
  // 🎬 film crew
  [
    { atSec: 30, text: '🎬 Rolling film...' },
    { atSec: 50, text: '🎞 Directing another take...' },
    { atSec: 70, text: '🎥 Final cut inbound — hang tight' },
  ],
  // 🚀 launchpad
  [
    { atSec: 30, text: '🚀 Ignition sequence...' },
    { atSec: 50, text: '🌌 Cleared the tower, full throttle...' },
    { atSec: 70, text: '⭐ Deep space burn — still climbing' },
  ],
  // 🧙 wizard
  [
    { atSec: 30, text: '🧙 Summoning the vision...' },
    { atSec: 50, text: '✨ Weaving the reel...' },
    { atSec: 70, text: '📜 Final enchantment takes time' },
  ],
];

function pickImageStages() {
  return IMAGE_PACKS[Math.floor(Math.random() * IMAGE_PACKS.length)];
}

function pickVideoStages() {
  return VIDEO_PACKS[Math.floor(Math.random() * VIDEO_PACKS.length)];
}
// Once the bar hits its synthetic cap (gen is running longer than expected),
// stretch the edit cadence so we stop eating Telegram's ~1/sec chat edit budget.
// The counter still advances, just slower. Critical so the final sendPhoto isn't
// delayed 10-20s waiting for the rate-limit queue to drain.
const CAPPED_EDIT_INTERVAL_MS = 10000;
const MAX_SYNTHETIC_PCT = 0.95; // never show 100% until we actually finish

/**
 * Start a live progress bar on an existing status message.
 *
 * @param {Object} bot - node-telegram-bot-api instance
 * @param {Object} target
 * @param {number|string} target.chatId
 * @param {number} target.messageId
 * @param {Object} opts
 * @param {string} opts.title - Top line (e.g. "🎬 Generating video")
 * @param {number} opts.expectedSeconds - Expected duration for % calc
 * @param {Array<{atSec: number, text: string}>} [opts.stages] - Stage text swaps by elapsed seconds
 * @param {string} [opts.parseMode='Markdown']
 * @returns {{ stop: (outcome?: 'success'|'fail') => Promise<void> }}
 */
function startProgressBar(bot, { chatId, messageId }, opts) {
  const { title, expectedSeconds, stages = [], parseMode = 'Markdown' } = opts;
  const startedAt = Date.now();
  let stopped = false;
  let lastText = '';
  let lastEditAt = 0;

  const render = (pct, elapsedSec) => {
    const filled = Math.max(0, Math.min(BAR_SEGMENTS, Math.floor(pct * BAR_SEGMENTS)));
    const bar = FILL.repeat(filled) + EMPTY.repeat(BAR_SEGMENTS - filled);
    const pctLabel = `${Math.floor(pct * 100)}%`;

    // Pick highest-threshold stage whose atSec <= elapsed
    let stageText = '';
    for (const s of stages) {
      if (elapsedSec >= s.atSec) stageText = s.text;
    }

    const lines = [
      `${title}`,
      `\`${bar}\`  ${pctLabel}`,
      `⏱️ ${elapsedSec}s${stageText ? ` — ${stageText}` : ''}`,
    ];
    return lines.join('\n');
  };

  const tick = async () => {
    if (stopped) return;
    const elapsedMs = Date.now() - startedAt;
    const elapsedSec = Math.floor(elapsedMs / 1000);
    const pct = Math.min(MAX_SYNTHETIC_PCT, elapsedMs / (expectedSeconds * 1000));
    // Bar is capped at 95% → throttle edits so we don't burn the chat's rate-limit
    // budget while waiting for a slow gen to finish.
    if (pct >= MAX_SYNTHETIC_PCT && (Date.now() - lastEditAt) < CAPPED_EDIT_INTERVAL_MS) return;
    const text = render(pct, elapsedSec);
    if (text === lastText) return;
    lastText = text;
    lastEditAt = Date.now();
    try {
      await bot.editMessageText(text, {
        chat_id: chatId,
        message_id: messageId,
        parse_mode: parseMode,
      });
    } catch (e) {
      // "message is not modified" and rate limits are fine to swallow
      const msg = e.message || '';
      if (!/not modified|Too Many Requests|message to edit not found/i.test(msg)) {
        console.warn('[PROGRESS-BAR] edit failed:', msg);
      }
    }
  };

  // Immediate first render so the bar shows up right away
  tick();
  const timer = setInterval(tick, EDIT_INTERVAL_MS);

  return {
    async stop(outcome = 'success') {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      if (outcome === 'success') {
        const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
        const text = [
          title,
          `\`${FILL.repeat(BAR_SEGMENTS)}\`  100%`,
          `✅ Done in ${elapsedSec}s`,
        ].join('\n');
        try {
          await bot.editMessageText(text, {
            chat_id: chatId,
            message_id: messageId,
            parse_mode: parseMode,
          });
        } catch (_) {}
      }
    },
  };
}

module.exports = { startProgressBar, pickImageStages, pickVideoStages };
