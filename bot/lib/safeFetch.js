// bot/lib/safeFetch.js
// Fetch wrapper with timeout protection — prevents hanging on slow/dead APIs

const { scrub } = require('./scrub');

async function safeFetch(url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { ...options, signal: controller.signal });
    return resp;
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error(`Fetch timed out: ${scrub(url.substring(0, 80))}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { safeFetch };
