// bot/lib/chains/base.js
// Base (Coinbase L2) adapter. Uses Alchemy RPC + ethers.js for EVM primitives.
//
// Env vars:
//   ALCHEMY_API_KEY_BASE   — from https://dashboard.alchemy.com/
//   RECEIVING_WALLET_BASE  — 0x... wallet that collects payments on Base
//
// Signature scheme: EIP-191 personal_sign. Frontend calls
// `signer.signMessage(message)` (MetaMask/Rainbow/Coinbase Wallet); backend
// recovers the address with ethers.verifyMessage() and compares case-insensitively.

const { ChainNotImplementedError } = require('./_errors');
const { ethers } = require('ethers');

const CHAIN = 'base';
const ALCHEMY_KEY = process.env.ALCHEMY_API_KEY_BASE;
const RPC_URL = () => ALCHEMY_KEY
  ? `https://base-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`
  : 'https://mainnet.base.org'; // public fallback, rate-limited

// Minimal ERC-20 ABI — just what we need for balance lookups
const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
];

// Lightweight provider cache — one per process
let _provider = null;
function provider() {
  if (!_provider) _provider = new ethers.JsonRpcProvider(RPC_URL());
  return _provider;
}

function verifySignature(message, signature, walletAddress) {
  try {
    const recovered = ethers.verifyMessage(message, signature);
    return recovered.toLowerCase() === walletAddress.toLowerCase();
  } catch (err) {
    console.error(`[CHAIN:${CHAIN}] Signature verify error:`, err.message);
    return false;
  }
}

async function getTokenBalance(walletAddress, tokenAddress) {
  const contract = new ethers.Contract(tokenAddress, ERC20_ABI, provider());
  const [raw, decimals] = await Promise.all([
    contract.balanceOf(walletAddress),
    contract.decimals(),
  ]);
  // ethers v6 returns BigInt for uint256 and number for uint8
  return Number(ethers.formatUnits(raw, decimals));
}

// Base doesn't implement findPayment — subscription payments are SOL-only for
// simplicity. Users buy tokens on Base but pay for Katapult features in SOL.
async function findPayment() {
  throw new ChainNotImplementedError(CHAIN, 'findPayment');
}

async function fetchTokenMetadata(contractAddress) {
  const _start = Date.now();
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${contractAddress}`);
    const data = await res.json();
    const pairs = data.pairs?.filter(p => p.chainId === 'base') || [];
    if (pairs.length === 0) {
      console.log('[multichain-phase1]', { op: 'base.fetchTokenMetadata', address: contractAddress, hasData: false, reason: 'no_base_pairs', durationMs: Date.now() - _start });
      return null;
    }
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
    console.log('[multichain-phase1]', { op: 'base.fetchTokenMetadata', address: contractAddress, hasData: true, ticker: meta.ticker, durationMs: Date.now() - _start });
    return meta;
  } catch (err) {
    console.error('[multichain-phase1]', { op: 'base.fetchTokenMetadata', address: contractAddress, hasData: false, error: err.message, durationMs: Date.now() - _start });
    return null;
  }
}

// ── Security & holder data ───────────────────────────────────────────────────

/**
 * GoPlus security data for Base (chain ID 8453).
 * Same shape as Solana adapter's fetchSecurityData — callers don't need to branch.
 */
async function fetchSecurityData(contractAddress) {
  const _start = Date.now();
  try {
    const res = await fetch(`https://api.gopluslabs.io/api/v1/token_security/8453?contract_addresses=${contractAddress}`);
    const data = await res.json();
    if (data.code !== 1 || !data.result) {
      console.log('[multichain-phase1]', { op: 'base.fetchSecurityData', address: contractAddress, hasData: false, reason: 'bad_response', durationMs: Date.now() - _start });
      return null;
    }

    const token = data.result[contractAddress.toLowerCase()] || Object.values(data.result)[0];
    if (!token) {
      console.log('[multichain-phase1]', { op: 'base.fetchSecurityData', address: contractAddress, hasData: false, reason: 'no_token_in_result', durationMs: Date.now() - _start });
      return null;
    }

    // Holder concentration — GoPlus EVM returns holders as an array
    let top10HolderPct = 0;
    if (token.holders && token.holders.length > 0) {
      top10HolderPct = token.holders
        .slice(0, 10)
        .reduce((sum, h) => sum + parseFloat(h.percent || '0'), 0) * 100;
    }

    // LP info — EVM GoPlus dex[] has NO burn_percent field (only Solana does).
    // EVM LP burn detection is not available through GoPlus — always 0.
    let maxLpBurnPct = 0;
    let hasLpData = false;
    if (token.dex && token.dex.length > 0) {
      // EVM dex entries use "liquidity" not "tvl", and have no burn_percent
      hasLpData = true;
    }

    let lpLockedPct = 0;
    if (token.lp_holders && token.lp_holders.length > 0) {
      for (const holder of token.lp_holders) {
        if (holder.is_locked) lpLockedPct += parseFloat(holder.percent || '0') * 100;
      }
    }

    const result = {
      // EVM GoPlus uses different field names — normalize to match Solana shape
      is_mint_renounced: token.is_mintable === '0',
      is_freeze_renounced: true, // EVM tokens don't have freeze authority
      is_closable: false,
      metadata_mutable: false,
      non_transferable: false,
      holder_count: parseInt(token.holder_count || '0'),
      top10_holder_pct: Math.round(top10HolderPct * 100) / 100,
      holders_raw: token.holders || [],
      lp_burn_pct: maxLpBurnPct,
      lp_locked_pct: lpLockedPct,
      has_lp_data: hasLpData,
      has_transfer_fee: token.buy_tax !== '0' || token.sell_tax !== '0',
      transfer_fee_rate: Math.max(parseFloat(token.buy_tax || '0'), parseFloat(token.sell_tax || '0')),
      token_name: token.token_name || null,
      token_symbol: token.token_symbol || null,
      total_supply: parseFloat(token.total_supply || '0'),
      dex_pools: token.dex || [],
      // EVM GoPlus uses "liquidity" not "tvl" for pool value
      total_tvl: (token.dex || []).reduce((sum, d) => sum + parseFloat(d.liquidity || '0'), 0),
      creator_pct: token.creator_percent ? parseFloat(token.creator_percent) * 100 : 0,
      // EVM-specific fields
      is_honeypot: token.is_honeypot === '1',
      is_proxy: token.is_proxy === '1',
      is_open_source: token.is_open_source === '1',
    };
    console.log('[multichain-phase1]', { op: 'base.fetchSecurityData', address: contractAddress, hasData: true, holders: result.holder_count, mintable: !result.is_mint_renounced, durationMs: Date.now() - _start });
    return result;
  } catch (err) {
    console.error('[multichain-phase1]', { op: 'base.fetchSecurityData', address: contractAddress, hasData: false, error: err.message, durationMs: Date.now() - _start });
    return null;
  }
}

/**
 * Holder data for Base tokens.
 * GoPlus already returns holder_count in fetchSecurityData, so this
 * returns null — the scoring engine uses the GoPlus holder count.
 * TODO: Implement Alchemy getTokenBalances for accurate holder count
 */
async function fetchHolderData(contractAddress) {
  // Base holder count comes from GoPlus fetchSecurityData().holder_count.
  // Alchemy's alchemy_getTokenBalances could give more accurate data but
  // requires paginating all holders — non-trivial. Punt for now.
  console.log('[multichain-phase1]', { op: 'base.fetchHolderData', address: contractAddress, hasData: false, reason: 'not_implemented' });
  return null;
}

// ── Buy webhook / swap parsing (Alchemy Custom Webhooks) ──────────────────────
//
// Alchemy "Custom Webhooks" let us filter blocks via GraphQL. We filter for
// ERC-20 Transfer logs on a given token contract, then classify each transfer
// as a buy by checking whether the `from` address is a known DEX pool. Pool
// addresses are pulled from DexScreener at webhook-creation time.
//
// Env:
//   ALCHEMY_AUTH_TOKEN       — Dashboard → Notify → Auth token (NOT the RPC API key)
//   ALCHEMY_SIGNING_KEY_BASE — optional, enables signature verification on intake

const ALCHEMY_NOTIFY_BASE = 'https://dashboard.alchemy.com/api';
const ALCHEMY_AUTH_TOKEN = process.env.ALCHEMY_AUTH_TOKEN;
const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

async function fetchPoolsForToken(tokenAddress) {
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${tokenAddress}`);
    const data = await res.json();
    return (data.pairs || [])
      .filter(p => p.chainId === 'base')
      .map(p => p.pairAddress?.toLowerCase())
      .filter(Boolean);
  } catch (err) {
    console.error(`[CHAIN:${CHAIN}] fetchPoolsForToken:`, err.message);
    return [];
  }
}

async function createBuyWebhook({ tokenAddress, webhookUrl }) {
  console.log('[multichain-phase1]', { op: 'base.createBuyWebhook', address: tokenAddress, webhookUrl });
  if (!ALCHEMY_AUTH_TOKEN) throw new Error('ALCHEMY_AUTH_TOKEN not set');

  const pools = await fetchPoolsForToken(tokenAddress);
  if (pools.length === 0) {
    throw new Error(`No Base pools found for ${tokenAddress} — can't classify buys`);
  }

  // GraphQL filter: only ERC-20 Transfer logs on this token contract. We also
  // pull the parent transaction so the receiver can compute native ETH spent.
  const graphql = `{
    block {
      logs(filter: {
        addresses: ["${tokenAddress}"],
        topics: ["${ERC20_TRANSFER_TOPIC}"]
      }) {
        data
        topics
        account { address }
        transaction {
          hash
          from { address }
          to { address }
          value
        }
      }
    }
  }`;

  const res = await fetch(`${ALCHEMY_NOTIFY_BASE}/create-webhook`, {
    method: 'POST',
    headers: { 'X-Alchemy-Token': ALCHEMY_AUTH_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      network: 'BASE_MAINNET',
      webhook_type: 'GRAPHQL',
      webhook_url: webhookUrl,
      graphql_query: graphql,
    }),
  });
  if (!res.ok) throw new Error(`Alchemy createWebhook failed (${res.status}): ${await res.text()}`);
  const whData = await res.json();
  const whId = whData.data?.id || whData.id;
  console.log('[multichain-phase1]', { op: 'base.createBuyWebhook', address: tokenAddress, webhookId: whId, success: true });
  return whId;
}

async function deleteBuyWebhook(webhookId) {
  console.log('[multichain-phase1]', { op: 'base.deleteBuyWebhook', webhookId });
  if (!ALCHEMY_AUTH_TOKEN) throw new Error('ALCHEMY_AUTH_TOKEN not set');
  const res = await fetch(`${ALCHEMY_NOTIFY_BASE}/delete-webhook?webhook_id=${webhookId}`, {
    method: 'DELETE',
    headers: { 'X-Alchemy-Token': ALCHEMY_AUTH_TOKEN },
  });
  if (!res.ok) throw new Error(`Alchemy deleteWebhook failed (${res.status}): ${await res.text()}`);
  return true;
}

// Parse Alchemy Custom Webhook payload into buy events.
// Returns [{ buyerWallet, amountNative, tokenAmount, tokenAddress, txHash }]
// Caller passes `knownPools` — lowercase set of DEX pair addresses for classification.
function parseBuyPayload(payload, { knownPools = new Set() } = {}) {
  const blocks = payload?.event?.data?.block ? [payload.event.data.block] : [];
  const buys = [];

  for (const block of blocks) {
    for (const log of (block.logs || [])) {
      // Transfer(from, to, amount) — topics[1]=from, topics[2]=to, data=amount (hex)
      const from = '0x' + (log.topics?.[1] || '').slice(-40);
      const to = '0x' + (log.topics?.[2] || '').slice(-40);
      const amountRaw = log.data ? BigInt(log.data) : 0n;

      // Buy = transfer FROM a pool TO a wallet
      if (!knownPools.has(from.toLowerCase())) continue;

      // Native ETH spent comes from the parent tx value when the buyer sent
      // ETH directly; aggregator buys show 0 here and need a follow-up receipt
      // fetch to sum WETH unwraps. Caller can enrich.
      const ethValue = log.transaction?.value ? Number(BigInt(log.transaction.value)) / 1e18 : 0;

      buys.push({
        buyerWallet: to,
        amountNative: ethValue,
        tokenAmount: Number(amountRaw), // raw units — caller divides by 10^decimals
        tokenAddress: log.account?.address || null,
        txHash: log.transaction?.hash,
      });
    }
  }

  return buys;
}

module.exports = {
  chain: CHAIN,
  verifySignature,
  getTokenBalance,
  findPayment,
  fetchTokenMetadata,
  fetchSecurityData,
  fetchHolderData,
  createBuyWebhook,
  deleteBuyWebhook,
  parseBuyPayload,
  fetchPoolsForToken,
};
