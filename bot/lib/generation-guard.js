// bot/lib/generation-guard.js
// Shared generation watchdog — wraps any Gemini/xAI call with timeout
// detection and user notification. Prevents silent hangs across all
// generation flows (welcome pack, raid wizard, buybot art, video stills).

/**
 * Wrap a generation function with a timeout watchdog.
 * If the generation doesn't complete within timeoutMs, sends a
 * notification to the user and returns null.
 *
 * @param {Function} generatorFn - Async function that performs the generation
 * @param {Object} opts
 * @param {Object} opts.bot - Telegram bot instance
 * @param {number|string} opts.chatId - Chat to notify on timeout
 * @param {number} opts.timeoutMs - Timeout in milliseconds (default 90s)
 * @param {string} opts.label - What's being generated (for the message)
 * @param {string} [opts.retryCallback] - Callback data for retry button
 * @returns {Promise<*>} Result of generatorFn, or null on timeout
 */
async function withGenerationGuard(generatorFn, opts) {
  const {
    bot,
    chatId,
    timeoutMs = 90000,
    label = 'Generation',
    retryCallback = null,
  } = opts;

  let completed = false;

  const timeoutPromise = new Promise((resolve) => {
    setTimeout(() => {
      if (!completed) {
        resolve(null);
      }
    }, timeoutMs);
  });

  const generationPromise = (async () => {
    try {
      const result = await generatorFn();
      completed = true;
      return result;
    } catch (e) {
      completed = true;
      throw e;
    }
  })();

  const result = await Promise.race([generationPromise, timeoutPromise]);

  if (!completed) {
    // Timed out — notify user
    console.warn(`[GEN-GUARD] ${label} timed out after ${timeoutMs}ms in chat ${chatId}`);

    const buttons = [];
    if (retryCallback) {
      buttons.push([{ text: '🔄 Retry', callback_data: retryCallback }]);
    }

    try {
      await bot.sendMessage(chatId,
        `⚠️ ${label} timed out. ${retryCallback ? 'Tap retry or try again later.' : 'Please try again.'}`,
        buttons.length ? { reply_markup: { inline_keyboard: buttons } } : {}
      );
    } catch (_) {}

    return null;
  }

  return result;
}

module.exports = { withGenerationGuard };
