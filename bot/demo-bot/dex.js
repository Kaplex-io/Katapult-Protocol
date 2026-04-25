// Minimal DexScreener lookup for the demo bot.
// Returns { ticker, name, logoBase64 } or null.
// Standalone — does not touch the main bot's dex_cache table.

const SOLANA_CA_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const EVM_CA_RE = /^0x[a-fA-F0-9]{40}$/;

function isContractAddress(input) {
  if (!input || typeof input !== 'string') return false;
  const trimmed = input.trim();
  return SOLANA_CA_RE.test(trimmed) || EVM_CA_RE.test(trimmed);
}

async function fetchAsBase64(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > 5 * 1024 * 1024) return null;
    return buf.toString('base64');
  } catch {
    return null;
  }
}

async function lookupToken(contractAddress) {
  const ca = contractAddress.trim();
  let data;
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${ca}`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    data = await res.json();
  } catch {
    return null;
  }

  const pairs = Array.isArray(data?.pairs) ? data.pairs : [];
  if (pairs.length === 0) return null;

  const top = pairs.slice().sort((a, b) =>
    (b?.liquidity?.usd || 0) - (a?.liquidity?.usd || 0)
  )[0];

  const baseToken = top?.baseToken || {};
  const ticker = (baseToken.symbol || '').toUpperCase().trim();
  const name = baseToken.name || ticker;
  const imageUrl = top?.info?.imageUrl || null;

  let logoBase64 = null;
  if (imageUrl) logoBase64 = await fetchAsBase64(imageUrl);

  return {
    ticker: ticker || 'TOKEN',
    name: name || ticker || 'Token',
    logoBase64,
    chain: top?.chainId || 'unknown',
  };
}

module.exports = {
  isContractAddress,
  lookupToken,
};
