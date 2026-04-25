// bot/lib/chains/sui.js
// SUI (Mysten Labs Move chain) adapter — Tier 3 metadata chain.
//
// Tier 3 means: full metadata + price via DexScreener, partial health
// score (no security data, no holder count), buybot "coming soon".
// Adapter interface stays unchanged — SUI proves the pattern holds for
// Move-based chains with `package::module::type` coin identifiers.
//
// Key differences vs EVM chains:
//   - Coin types use Move format, not 40-char addresses.
//     Example: 0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC
//   - No GoPlus support — fetchSecurityData() returns null.
//   - No free indexer for holder counts — fetchHolderData() returns null.
//   - Buybot requires WebSocket subscriptions (suix_subscribeEvent) — not webhooks.
//     Marked as ChainNotImplementedError until infrastructure lands.
//   - Signature verification is Ed25519 (same curve as Solana) — implementable later
//     via @mysten/sui.js, stubbed for now to avoid a new dependency for a Tier 3 chain.

const { ChainNotImplementedError } = require('./_errors');

const CHAIN = 'sui';
const DISPLAY_NAME = 'Sui';
const DEXSCREENER_CHAIN_ID = 'sui';
const RPC_ENDPOINT = 'https://fullnode.mainnet.sui.io:443';

// SUI coin type: 0x<package>::<module>::<TYPE>
// Package ID: 1-64 hex chars after 0x
// Module and type: Move identifiers (alphanumeric + underscore, start with letter/underscore)
const SUI_COIN_TYPE_RE = /^0x[a-fA-F0-9]{1,64}::[a-zA-Z_][a-zA-Z0-9_]*::[a-zA-Z_][a-zA-Z0-9_]*$/;

function validateAddress(input) {
  if (!input || typeof input !== 'string') return { valid: false, kind: null };
  if (SUI_COIN_TYPE_RE.test(input.trim())) return { valid: true, kind: 'token' };
  return { valid: false, kind: null };
}

// ── Signature / balance (deferred) ───────────────────────────────────────────

function verifySignature(/* message, signature, walletAddress */) {
  // SUI uses Ed25519 (same as Solana). Implementable via @mysten/sui.js verifyPersonalMessage.
  // Deferred to avoid adding a dependency for a Tier 3 metadata-only chain.
  // See QUICK_WINS.md.
  throw new ChainNotImplementedError(CHAIN, 'verifySignature');
}

async function getTokenBalance(/* walletAddress, tokenAddress */) {
  // Use suix_getBalance RPC method when implementing. Deferred — not needed for listing flow.
  // See QUICK_WINS.md.
  throw new ChainNotImplementedError(CHAIN, 'getTokenBalance');
}

// SUI doesn't implement findPayment — subscription payments are SOL-only.
async function findPayment() {
  throw new ChainNotImplementedError(CHAIN, 'findPayment — subscriptions are paid in SOL only');
}

// ── Token metadata ───────────────────────────────────────────────────────────

async function fetchTokenMetadata(contractAddress) {
  const _start = Date.now();

  // Primary: DexScreener — same shape as EVM chains, filter by chainId === 'sui'
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${contractAddress}`);
    const data = await res.json();
    const pairs = (data.pairs || []).filter(p => p.chainId === DEXSCREENER_CHAIN_ID);

    if (pairs.length > 0) {
      pairs.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
      const top = pairs[0];
      const meta = {
        chain: CHAIN,
        contractAddress,
        ticker: top.baseToken?.symbol,
        name: top.baseToken?.name,
        priceUsd: parseFloat(top.priceUsd) || 0,
        liquidityUsd: top.liquidity?.usd || 0,
        volume24h: top.volume?.h24 || 0,
        pairAddress: top.pairAddress,
        dexId: top.dexId,
        url: top.url,
      };
      console.log('[multichain-sui]', { op: 'sui.fetchTokenMetadata', address: contractAddress, hasData: true, source: 'dexscreener', ticker: meta.ticker, durationMs: Date.now() - _start });
      return meta;
    }

    console.log('[multichain-sui]', { op: 'sui.fetchTokenMetadata', address: contractAddress, hasData: false, source: 'dexscreener', reason: 'no_sui_pairs', willTryRpc: true });
  } catch (err) {
    console.warn('[multichain-sui]', { op: 'sui.fetchTokenMetadata', address: contractAddress, source: 'dexscreener', error: err.message, willTryRpc: true });
  }

  // Fallback: SUI RPC suix_getCoinMetadata for minimum viable metadata
  try {
    const res = await fetch(RPC_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'suix_getCoinMetadata',
        params: [contractAddress],
      }),
    });
    const data = await res.json();
    const result = data?.result;
    if (!result) {
      console.log('[multichain-sui]', { op: 'sui.fetchTokenMetadata', address: contractAddress, hasData: false, source: 'rpc', reason: 'no_metadata', durationMs: Date.now() - _start });
      return null;
    }
    const meta = {
      chain: CHAIN,
      contractAddress,
      ticker: result.symbol || null,
      name: result.name || null,
      decimals: typeof result.decimals === 'number' ? result.decimals : null,
      logoUrl: result.iconUrl || null,
      description: result.description || null,
      priceUsd: 0, // no DexScreener data
      liquidityUsd: 0,
      volume24h: 0,
    };
    console.log('[multichain-sui]', { op: 'sui.fetchTokenMetadata', address: contractAddress, hasData: true, source: 'rpc', ticker: meta.ticker, durationMs: Date.now() - _start });
    return meta;
  } catch (err) {
    console.error('[multichain-sui]', { op: 'sui.fetchTokenMetadata', address: contractAddress, hasData: false, source: 'rpc', error: err.message, durationMs: Date.now() - _start });
    return null;
  }
}

// ── Security & holder data (Tier 3 — both null) ──────────────────────────────

async function fetchSecurityData(contractAddress) {
  // GoPlus does not support SUI — confirmed via /supported_chains endpoint.
  // No other free security API exists for SUI tokens. Return null intentionally.
  console.log('[multichain-sui]', { op: 'sui.fetchSecurityData', address: contractAddress, hasData: false, reason: 'no_goplus_support' });
  return null;
}

async function fetchHolderData(contractAddress) {
  // No free indexer for SUI holder counts. Suiscan/SuiVision don't have public APIs.
  // Would require running our own indexer or using paid services.
  console.log('[multichain-sui]', { op: 'sui.fetchHolderData', address: contractAddress, hasData: false, reason: 'no_holder_source' });
  return null;
}

// ── Buybot — requires WebSocket infrastructure ───────────────────────────────

async function createBuyWebhook() {
  throw new ChainNotImplementedError(
    CHAIN,
    'createBuyWebhook — SUI buybot requires WebSocket subscription infrastructure (suix_subscribeEvent). Coming soon.'
  );
}

async function deleteBuyWebhook() {
  throw new ChainNotImplementedError(
    CHAIN,
    'deleteBuyWebhook — SUI buybot requires WebSocket subscription infrastructure. Coming soon.'
  );
}

function parseBuyPayload() {
  throw new ChainNotImplementedError(
    CHAIN,
    'parseBuyPayload — SUI buys arrive via WebSocket, not webhook payloads. Coming soon.'
  );
}

module.exports = {
  chain: CHAIN,
  displayName: DISPLAY_NAME,
  validateAddress,
  verifySignature,
  getTokenBalance,
  findPayment,
  fetchTokenMetadata,
  fetchSecurityData,
  fetchHolderData,
  createBuyWebhook,
  deleteBuyWebhook,
  parseBuyPayload,
  SUI_COIN_TYPE_RE,
};
