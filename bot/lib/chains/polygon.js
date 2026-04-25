// bot/lib/chains/polygon.js
// Polygon PoS adapter. Uses Alchemy RPC + ethers.js for EVM primitives.
// Cloned from base.js — see docs/architecture/goplus-evm-mapping.md for field mapping.
//
// Env vars:
//   ALCHEMY_API_KEY_POLYGON — from https://dashboard.alchemy.com/
//
// GoPlus chain ID: 137
// DexScreener chainId: 'polygon'
// Native token: POL (formerly MATIC)
// Block explorer: https://polygonscan.com

const { ChainNotImplementedError } = require('./_errors');
const { ethers } = require('ethers');

const CHAIN = 'polygon';
const ALCHEMY_KEY = process.env.ALCHEMY_API_KEY_POLYGON;
const RPC_URL = () => ALCHEMY_KEY
  ? `https://polygon-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`
  : 'https://polygon-rpc.com'; // public fallback, rate-limited

const GOPLUS_CHAIN_ID = '137';
const DEXSCREENER_CHAIN_ID = 'polygon';
const ALCHEMY_NETWORK = 'MATIC_MAINNET';

const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
];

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
  return Number(ethers.formatUnits(raw, decimals));
}

async function findPayment() {
  throw new ChainNotImplementedError(CHAIN, 'findPayment');
}

async function fetchTokenMetadata(contractAddress) {
  const _start = Date.now();
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${contractAddress}`);
    const data = await res.json();
    const pairs = data.pairs?.filter(p => p.chainId === DEXSCREENER_CHAIN_ID) || [];
    if (pairs.length === 0) {
      console.log('[multichain-phase2]', { op: `${CHAIN}.fetchTokenMetadata`, address: contractAddress, hasData: false, reason: `no_${CHAIN}_pairs`, durationMs: Date.now() - _start });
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
    console.log('[multichain-phase2]', { op: `${CHAIN}.fetchTokenMetadata`, address: contractAddress, hasData: true, ticker: meta.ticker, durationMs: Date.now() - _start });
    return meta;
  } catch (err) {
    console.error('[multichain-phase2]', { op: `${CHAIN}.fetchTokenMetadata`, address: contractAddress, hasData: false, error: err.message, durationMs: Date.now() - _start });
    return null;
  }
}

// ── Security & holder data ───────────────────────────────────────────────────
// GoPlus EVM field mapping — identical across all EVM chains.
// See docs/architecture/goplus-evm-mapping.md for field-by-field reference.

async function fetchSecurityData(contractAddress) {
  const _start = Date.now();
  try {
    const res = await fetch(`https://api.gopluslabs.io/api/v1/token_security/${GOPLUS_CHAIN_ID}?contract_addresses=${contractAddress}`);
    const data = await res.json();
    if (data.code !== 1 || !data.result) {
      console.log('[multichain-phase2]', { op: `${CHAIN}.fetchSecurityData`, address: contractAddress, hasData: false, reason: 'bad_response', durationMs: Date.now() - _start });
      return null;
    }

    const token = data.result[contractAddress.toLowerCase()] || Object.values(data.result)[0];
    if (!token) {
      console.log('[multichain-phase2]', { op: `${CHAIN}.fetchSecurityData`, address: contractAddress, hasData: false, reason: 'no_token_in_result', durationMs: Date.now() - _start });
      return null;
    }

    let top10HolderPct = 0;
    if (token.holders && token.holders.length > 0) {
      top10HolderPct = token.holders
        .slice(0, 10)
        .reduce((sum, h) => sum + parseFloat(h.percent || '0'), 0) * 100;
    }

    // EVM GoPlus dex[] has NO burn_percent field (only Solana does)
    let maxLpBurnPct = 0;
    let hasLpData = false;
    if (token.dex && token.dex.length > 0) {
      hasLpData = true;
    }

    let lpLockedPct = 0;
    if (token.lp_holders && token.lp_holders.length > 0) {
      for (const holder of token.lp_holders) {
        if (holder.is_locked) lpLockedPct += parseFloat(holder.percent || '0') * 100;
      }
    }

    const result = {
      is_mint_renounced: token.is_mintable === '0',
      is_freeze_renounced: true,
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
      total_tvl: (token.dex || []).reduce((sum, d) => sum + parseFloat(d.liquidity || '0'), 0),
      creator_pct: token.creator_percent ? parseFloat(token.creator_percent) * 100 : 0,
      is_honeypot: token.is_honeypot === '1',
      is_proxy: token.is_proxy === '1',
      is_open_source: token.is_open_source === '1',
    };
    console.log('[multichain-phase2]', { op: `${CHAIN}.fetchSecurityData`, address: contractAddress, hasData: true, holders: result.holder_count, mintable: !result.is_mint_renounced, durationMs: Date.now() - _start });
    return result;
  } catch (err) {
    console.error('[multichain-phase2]', { op: `${CHAIN}.fetchSecurityData`, address: contractAddress, hasData: false, error: err.message, durationMs: Date.now() - _start });
    return null;
  }
}

async function fetchHolderData(contractAddress) {
  console.log('[multichain-phase2]', { op: `${CHAIN}.fetchHolderData`, address: contractAddress, hasData: false, reason: 'not_implemented' });
  return null;
}

// ── Buy webhook / swap parsing (Alchemy Custom Webhooks) ──────────────────────

const ALCHEMY_NOTIFY_BASE = 'https://dashboard.alchemy.com/api';
const ALCHEMY_AUTH_TOKEN = process.env.ALCHEMY_AUTH_TOKEN;
const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

async function fetchPoolsForToken(tokenAddress) {
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${tokenAddress}`);
    const data = await res.json();
    return (data.pairs || [])
      .filter(p => p.chainId === DEXSCREENER_CHAIN_ID)
      .map(p => p.pairAddress?.toLowerCase())
      .filter(Boolean);
  } catch (err) {
    console.error(`[CHAIN:${CHAIN}] fetchPoolsForToken:`, err.message);
    return [];
  }
}

async function createBuyWebhook({ tokenAddress, webhookUrl }) {
  console.log('[multichain-phase2]', { op: `${CHAIN}.createBuyWebhook`, address: tokenAddress, webhookUrl });
  if (!ALCHEMY_AUTH_TOKEN) throw new Error('ALCHEMY_AUTH_TOKEN not set');

  const pools = await fetchPoolsForToken(tokenAddress);
  if (pools.length === 0) {
    throw new Error(`No ${CHAIN} pools found for ${tokenAddress} — can't classify buys`);
  }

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
      network: ALCHEMY_NETWORK,
      webhook_type: 'GRAPHQL',
      webhook_url: webhookUrl,
      graphql_query: graphql,
    }),
  });
  if (!res.ok) throw new Error(`Alchemy createWebhook failed (${res.status}): ${await res.text()}`);
  const whData = await res.json();
  const whId = whData.data?.id || whData.id;
  console.log('[multichain-phase2]', { op: `${CHAIN}.createBuyWebhook`, address: tokenAddress, webhookId: whId, success: true });
  return whId;
}

async function deleteBuyWebhook(webhookId) {
  console.log('[multichain-phase2]', { op: `${CHAIN}.deleteBuyWebhook`, webhookId });
  if (!ALCHEMY_AUTH_TOKEN) throw new Error('ALCHEMY_AUTH_TOKEN not set');
  const res = await fetch(`${ALCHEMY_NOTIFY_BASE}/delete-webhook?webhook_id=${webhookId}`, {
    method: 'DELETE',
    headers: { 'X-Alchemy-Token': ALCHEMY_AUTH_TOKEN },
  });
  if (!res.ok) throw new Error(`Alchemy deleteWebhook failed (${res.status}): ${await res.text()}`);
  return true;
}

function parseBuyPayload(payload, { knownPools = new Set() } = {}) {
  const blocks = payload?.event?.data?.block ? [payload.event.data.block] : [];
  const buys = [];

  for (const block of blocks) {
    for (const log of (block.logs || [])) {
      const from = '0x' + (log.topics?.[1] || '').slice(-40);
      const to = '0x' + (log.topics?.[2] || '').slice(-40);
      const amountRaw = log.data ? BigInt(log.data) : 0n;

      if (!knownPools.has(from.toLowerCase())) continue;

      const ethValue = log.transaction?.value ? Number(BigInt(log.transaction.value)) / 1e18 : 0;

      buys.push({
        buyerWallet: to,
        amountNative: ethValue,
        tokenAmount: Number(amountRaw),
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
