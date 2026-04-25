// bot/lib/scrub.js — API key scrubbing for safe logging

const SENSITIVE_PATTERNS = [
  /(?:api[_-]?key|apikey|token|secret|password|authorization)[=:]\s*['"]?([a-zA-Z0-9_\-\.]{20,})/gi,
  /eyJ[a-zA-Z0-9_-]{20,}\.[a-zA-Z0-9_-]{20,}\.[a-zA-Z0-9_-]{20,}/g,
  /sk-ant-[a-zA-Z0-9_-]{20,}/g,
  /Bearer\s+[a-zA-Z0-9_\-\.]{30,}/gi,
];

function scrub(text) {
  if (typeof text !== 'string') return String(text);
  let clean = text;
  for (const pattern of SENSITIVE_PATTERNS) {
    clean = clean.replace(pattern, '[REDACTED]');
  }
  return clean;
}

module.exports = { scrub };
