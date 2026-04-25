// bot/lib/chains/detect.js
// Auto-detect which chain a contract address belongs to. Users never pick a
// chain — they paste a CA and the system figures out where it lives.
//
// Strategy:
//   1. Quick-classify by address format:
//      - `0x<hex>::<module>::<TYPE>` = SUI (the `::` is a unique discriminator)
//      - `0x+40hex` = EVM
//      - base58 32-44 chars = Solana
//   2. If EVM (ambiguous — could be Base/Ethereum/BSC/etc.), query DexScreener
//      once and pick the chain with the most liquidity. DexScreener uses
//      chainId values that match our adapter slugs ("base", "ethereum", etc.).
//   3. If still ambiguous or no liquidity found, return null and let the caller
//      surface an error to the user.

const { SUPPORTED_CHAINS } = require('./index');

const EVM_ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;
const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/; // base58, no 0/O/I/l
// SUI Move coin type: 0x<package>::<module>::<TYPE>. The `::` is unique —
// cannot collide with EVM (40 hex) or Solana (base58). Package ID is 1-64
// hex chars, module and type are Move identifiers.
const SUI_COIN_TYPE_RE = /^0x[a-fA-F0-9]{1,64}::[a-zA-Z_][a-zA-Z0-9_]*::[a-zA-Z_][a-zA-Z0-9_]*$/;

// DexScreener returns these chainId strings. We only care about the ones we
// actually support; everything else gets filtered out.
const DEXSCREENER_CHAIN_MAP = {
  'solana': 'solana',
  'base': 'base',
  'ethereum': 'ethereum',
  'bsc': 'bsc',
  'arbitrum': 'arbitrum',
  'polygon': 'polygon',
  'sui': 'sui',
};

/**
 * Detect which chain a contract address belongs to.
 *
 * @param {string} contractAddress - raw CA input (may have whitespace)
 * @returns {Promise<{chain: string, confidence: 'high'|'medium'|'low', pairs: number}|null>}
 */
async function detectChain(contractAddress) {
  if (!contractAddress) return null;
  const addr = contractAddress.trim();

  // SUI Move coin type — the `::` is a unique discriminator. Check first so we
  // don't fall through to EVM/Solana regex (SUI package IDs can be 40-hex too,
  // but a bare 0x+40hex without `::` is EVM, not SUI).
  if (SUI_COIN_TYPE_RE.test(addr)) {
    return { chain: 'sui', confidence: 'high', pairs: 0 };
  }

  // EVM format
  if (EVM_ADDRESS_RE.test(addr)) {
    // Query DexScreener to pick which EVM chain this token lives on
    const best = await pickEvmChainFromDex(addr);
    if (best) return best;
    // Couldn't narrow it down — safest bet is the chain with most active meme trading on EVM.
    // For now we don't guess; caller should prompt for clarification.
    return null;
  }

  // Solana format
  if (SOLANA_ADDRESS_RE.test(addr)) {
    // Could in theory still be something else base58-encoded, but in our universe
    // base58 + not-0x = Solana. Confidence is high.
    return { chain: 'solana', confidence: 'high', pairs: 0 };
  }

  return null;
}

async function pickEvmChainFromDex(addr) {
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${addr}`);
    const data = await res.json();
    const pairs = data.pairs || [];
    if (pairs.length === 0) return null;

    // Group by chainId, sum liquidity
    const byChain = {};
    for (const p of pairs) {
      const slug = DEXSCREENER_CHAIN_MAP[p.chainId];
      if (!slug) continue;
      if (!SUPPORTED_CHAINS.includes(slug)) continue;
      byChain[slug] = byChain[slug] || { liquidity: 0, pairs: 0 };
      byChain[slug].liquidity += p.liquidity?.usd || 0;
      byChain[slug].pairs += 1;
    }

    const chains = Object.entries(byChain).sort((a, b) => b[1].liquidity - a[1].liquidity);
    if (chains.length === 0) return null;

    const [topChain, topStats] = chains[0];
    // Confidence: high if one chain dominates, medium if the top is at least 2x the runner-up
    let confidence = 'high';
    if (chains.length > 1) {
      const [, runnerUp] = chains[1];
      if (topStats.liquidity < runnerUp.liquidity * 2) confidence = 'medium';
    }
    return { chain: topChain, confidence, pairs: topStats.pairs };
  } catch (err) {
    console.error('[CHAIN-DETECT] DexScreener lookup failed:', err.message);
    return null;
  }
}

module.exports = { detectChain, EVM_ADDRESS_RE, SOLANA_ADDRESS_RE, SUI_COIN_TYPE_RE };
