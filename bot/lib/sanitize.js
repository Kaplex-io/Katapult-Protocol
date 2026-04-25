// bot/lib/sanitize.js — Input sanitization utilities

function sanitizeInput(input, { maxLength = 500, allowMarkdown = false } = {}) {
  if (typeof input !== 'string') return '';
  let clean = input.trim().slice(0, maxLength);
  clean = clean.replace(/\0/g, '');
  clean = clean.replace(/[\x00-\x09\x0B-\x0C\x0E-\x1F\x7F]/g, '');
  if (!allowMarkdown) {
    clean = clean.replace(/[_*\[\]()~`>#+=|{}.!\\-]/g, '\\$&');
  }
  return clean;
}

function sanitizeTicker(ticker) {
  if (typeof ticker !== 'string') return '';
  return ticker.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 10);
}

function sanitizeAddress(address) {
  if (typeof address !== 'string') return '';
  const trimmed = address.trim();

  // EVM — 0x + 40 hex chars. Preserve case (ethers validates the checksum).
  if (/^0x[a-fA-F0-9]{40}$/.test(trimmed)) return trimmed;

  // Solana — base58, 32-44 chars. Strip anything outside the base58 alphabet.
  const clean = trimmed.replace(/[^123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz]/g, '');
  if (clean.length < 32 || clean.length > 44) return '';
  return clean;
}

function sanitizeNumber(input, { min = 0, max = 1e12, defaultVal = 0 } = {}) {
  const num = parseFloat(input);
  if (isNaN(num) || !isFinite(num)) return defaultVal;
  return Math.max(min, Math.min(max, num));
}

function sanitizeThreshold(input) {
  return sanitizeNumber(input, { min: 1, max: 10000000, defaultVal: 50 });
}

function sanitizeForPrompt(input, maxLength = 200) {
  if (typeof input !== 'string') return '';
  let clean = input.trim().slice(0, maxLength);
  clean = clean.replace(/ignore (all |previous |above )?instructions/gi, '');
  clean = clean.replace(/you are now/gi, '');
  clean = clean.replace(/new instructions?:/gi, '');
  clean = clean.replace(/system prompt/gi, '');
  clean = clean.replace(/<[^>]+>/g, '');
  return clean;
}

module.exports = { sanitizeInput, sanitizeTicker, sanitizeAddress, sanitizeNumber, sanitizeThreshold, sanitizeForPrompt };
