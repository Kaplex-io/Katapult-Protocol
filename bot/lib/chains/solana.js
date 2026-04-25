// bot/lib/chains/solana.js
// Solana adapter — wraps existing Helius-based logic behind the unified chain interface.
// This is a 1:1 port of the code that used to live in api/gate/verify.js and
// bot/lib/payment-match.js. No behavior change.

const nacl = require('tweetnacl');
const bs58 = require('bs58');

const HELIUS_API_KEY = process.env.HELIUS_API_KEY;
const HELIUS_RPC = () => `https://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`;
const RPC_TIMEOUT_MS = 15_000;

const CHAIN = 'solana';

function verifySignature(message, signatureBase58, walletAddress) {
  try {
    const publicKey = bs58.decode(walletAddress);
    const signatureBytes = bs58.decode(signatureBase58);
    const messageBytes = new TextEncoder().encode(message);
    return nacl.sign.detached.verify(messageBytes, signatureBytes, publicKey);
  } catch (err) {
    console.error(`[CHAIN:${CHAIN}] Signature verify error:`, err.message);
    return false;
  }
}

async function getTokenBalance(walletAddress, tokenMintAddress) {
  const response = await fetch(HELIUS_RPC(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'getTokenAccountsByOwner',
      params: [
        walletAddress,
        { mint: tokenMintAddress },
        { encoding: 'jsonParsed' },
      ],
    }),
  });

  const data = await response.json();
  if (data.error) throw new Error(data.error.message);

  const accounts = data.result?.value || [];
  if (accounts.length === 0) return 0;

  let total = 0;
  for (const account of accounts) {
    const info = account.account.data.parsed.info;
    total += parseFloat(info.tokenAmount.uiAmount || 0);
  }
  return total;
}

async function findPayment({ expectedAmount, afterTimestamp, beforeTimestamp, receivingWallet, isUsed }) {
  const wallet = receivingWallet || process.env.RECEIVING_WALLET;
  const used = typeof isUsed === 'function' ? isUsed : async () => false;

  const sigController = new AbortController();
  const sigTimeout = setTimeout(() => sigController.abort(), RPC_TIMEOUT_MS);
  const sigResponse = await fetch(HELIUS_RPC(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'getSignaturesForAddress',
      params: [wallet, { limit: 20 }],
    }),
    signal: sigController.signal,
  });
  clearTimeout(sigTimeout);

  const sigData = await sigResponse.json();
  const signatures = sigData.result || [];

  const windowSigs = signatures.filter(sig => {
    const sigTime = sig.blockTime * 1000;
    return sigTime >= afterTimestamp && sigTime <= beforeTimestamp;
  });

  for (const sig of windowSigs) {
    if (await used(sig.signature)) continue; // already consumed by another subscription

    const txController = new AbortController();
    const txTimeout = setTimeout(() => txController.abort(), RPC_TIMEOUT_MS);
    const txResponse = await fetch(HELIUS_RPC(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getTransaction',
        params: [sig.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }],
      }),
      signal: txController.signal,
    });
    clearTimeout(txTimeout);

    const txData = await txResponse.json();
    const tx = txData.result;
    if (!tx) continue;

    const instructions = tx.transaction?.message?.instructions || [];
    for (const ix of instructions) {
      if (ix.program === 'system' && ix.parsed?.type === 'transfer') {
        const info = ix.parsed.info;
        if (info.destination === wallet) {
          const amountSol = info.lamports / 1e9;
          if (amountSol >= expectedAmount * 0.99) {
            return {
              txHash: sig.signature,
              amount: amountSol,
              sender: info.source,
            };
          }
        }
      }
    }
  }

  return null;
}

async function fetchTokenMetadata(contractAddress) {
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${contractAddress}`);
    const data = await res.json();
    const pairs = data.pairs?.filter(p => p.chainId === 'solana') || [];
    if (pairs.length === 0) return null;
    pairs.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
    const top = pairs[0];
    return {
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
  } catch (err) {
    console.error(`[CHAIN:${CHAIN}] fetchTokenMetadata error:`, err.message);
    return null;
  }
}

// ── Security & holder data (moved from services/scoring.js) ─────────────────

const { safeFetch } = require('../safeFetch');

/**
 * GoPlus Solana token security data.
 * Returns a normalized security object or null if unavailable.
 */
async function fetchSecurityData(contractAddress) {
  try {
    const res = await safeFetch(`https://api.gopluslabs.io/api/v1/solana/token_security?contract_addresses=${contractAddress}`);
    const data = await res.json();
    if (data.code !== 1 || !data.result) return null;

    const token = data.result[contractAddress] || Object.values(data.result)[0];
    if (!token) return null;

    // Holder concentration — sum top 10 from holders array
    let top10HolderPct = 0;
    if (token.holders && token.holders.length > 0) {
      top10HolderPct = token.holders
        .slice(0, 10)
        .reduce((sum, h) => sum + parseFloat(h.percent || '0'), 0) * 100;
    }

    // LP burn detection — from dex array burn_percent field
    let maxLpBurnPct = 0;
    let hasLpData = false;
    if (token.dex && token.dex.length > 0) {
      for (const pool of token.dex) {
        if (pool.burn_percent > maxLpBurnPct) maxLpBurnPct = pool.burn_percent;
      }
      hasLpData = true;
    }

    // LP lock detection — from lp_holders array
    let lpLockedPct = 0;
    if (token.lp_holders && token.lp_holders.length > 0) {
      for (const holder of token.lp_holders) {
        if (holder.is_locked) lpLockedPct += parseFloat(holder.percent || '0') * 100;
      }
    }

    // Transfer fee detection
    let hasTransferFee = false;
    let transferFeeRate = 0;
    if (token.transfer_fee && Object.keys(token.transfer_fee).length > 0) {
      hasTransferFee = true;
      transferFeeRate = parseFloat(token.transfer_fee.max_fee_rate || '0');
    }

    return {
      is_mint_renounced: token.mintable?.status === '0',
      is_freeze_renounced: token.freezable?.status === '0',
      is_closable: token.closable?.status === '1',
      metadata_mutable: token.metadata_mutable?.status === '1',
      non_transferable: token.non_transferable === '1',
      holder_count: parseInt(token.holder_count || '0'),
      top10_holder_pct: Math.round(top10HolderPct * 100) / 100,
      holders_raw: token.holders || [],
      lp_burn_pct: maxLpBurnPct,
      lp_locked_pct: lpLockedPct,
      has_lp_data: hasLpData,
      has_transfer_fee: hasTransferFee,
      transfer_fee_rate: transferFeeRate,
      token_name: token.metadata?.name || null,
      token_symbol: token.metadata?.symbol || null,
      total_supply: parseFloat(token.total_supply || '0'),
      dex_pools: token.dex || [],
      total_tvl: (token.dex || []).reduce((sum, d) => sum + parseFloat(d.tvl || '0'), 0),
      creator_pct: token.creator_percentage ? parseFloat(token.creator_percentage) * 100 : 0,
    };
  } catch (err) {
    console.error(`[CHAIN:${CHAIN}] fetchSecurityData error:`, err.message);
    return null;
  }
}

/**
 * Helius holder count for Solana tokens.
 * Returns { holderCount, top10Pct } or null.
 */
async function fetchHolderData(contractAddress) {
  if (!HELIUS_API_KEY) return null;
  try {
    const res = await safeFetch(HELIUS_RPC(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getTokenAccounts',
        params: { mint: contractAddress, limit: 1, page: 1 },
      }),
    });
    const data = await res.json();
    if (data?.error) {
      console.warn(`[CHAIN:${CHAIN}] Helius RPC error for ${contractAddress}: ${data.error.message || JSON.stringify(data.error)}`);
      return null;
    }
    const total = data?.result?.total || data?.result?.total_count || null;
    if (total === null) return null;
    return { holderCount: total, top10Pct: null }; // top10Pct comes from GoPlus, not Helius
  } catch (err) {
    console.error(`[CHAIN:${CHAIN}] fetchHolderData error:`, err.message);
    return null;
  }
}

// ── Buy webhook / swap parsing (ported from services/helius.js) ───────────────

const HELIUS_BASE = 'https://api.helius.xyz/v0';
const WSOL = 'So11111111111111111111111111111111111111112';

async function listWebhooks() {
  if (!HELIUS_API_KEY) throw new Error('HELIUS_API_KEY not set');
  const res = await fetch(`${HELIUS_BASE}/webhooks?api-key=${HELIUS_API_KEY}`);
  if (!res.ok) throw new Error(`Helius listWebhooks failed (${res.status}): ${await res.text()}`);
  return res.json();
}

async function findExistingWebhook(tokenAddress) {
  try {
    const webhooks = await listWebhooks();
    return webhooks.find(wh => wh.accountAddresses?.includes(tokenAddress)) || null;
  } catch (e) {
    console.error(`[CHAIN:${CHAIN}] listWebhooks failed:`, e.message);
    return null;
  }
}

async function createBuyWebhook({ tokenAddress, webhookUrl }) {
  if (!HELIUS_API_KEY) throw new Error('HELIUS_API_KEY not set');
  const existing = await findExistingWebhook(tokenAddress);
  if (existing) return existing.webhookID;

  const res = await fetch(`${HELIUS_BASE}/webhooks?api-key=${HELIUS_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      webhookURL: webhookUrl,
      transactionTypes: ['SWAP'],
      accountAddresses: [tokenAddress],
      webhookType: 'enhanced',
      authHeader: process.env.HELIUS_WEBHOOK_SECRET || '',
    }),
  });
  if (!res.ok) throw new Error(`Helius createWebhook failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  return data.webhookID;
}

async function deleteBuyWebhook(webhookId) {
  if (!HELIUS_API_KEY) throw new Error('HELIUS_API_KEY not set');
  const res = await fetch(`${HELIUS_BASE}/webhooks/${webhookId}?api-key=${HELIUS_API_KEY}`, {
    method: 'DELETE',
  });
  if (!res.ok) throw new Error(`Helius deleteWebhook failed (${res.status}): ${await res.text()}`);
  return true;
}

// Parse a Helius enhanced SWAP webhook payload.
// Returns an array of buys: [{ buyerWallet, amountNative, tokenAmount, tokenAddress, txHash }]
function parseBuyPayload(payload) {
  const txs = Array.isArray(payload) ? payload : [payload];
  const buys = [];

  for (const tx of txs) {
    if (tx.type !== 'SWAP') continue;
    const buyer = tx.feePayer;
    if (!buyer) continue;

    const tokenReceived = (tx.tokenTransfers || []).find(
      t => t.toUserAccount === buyer && t.mint !== WSOL
    );
    if (!tokenReceived) continue;

    let solAmount = 0;
    const swapEvent = tx.events?.swap;
    if (swapEvent?.nativeInput?.amount) {
      solAmount = swapEvent.nativeInput.amount / 1e9;
    } else if (swapEvent?.tokenInputs?.length) {
      const wsolInput = swapEvent.tokenInputs.find(t => t.mint === WSOL);
      if (wsolInput) solAmount = (wsolInput.tokenAmount || wsolInput.rawTokenAmount?.tokenAmount / Math.pow(10, 9)) || 0;
    }

    if (solAmount <= 0) {
      const wsolSpent = (tx.tokenTransfers || [])
        .filter(t => t.fromUserAccount === buyer && t.mint === WSOL)
        .reduce((sum, t) => sum + (t.tokenAmount || 0), 0);
      if (wsolSpent > 0) {
        solAmount = wsolSpent;
      } else {
        const lamportsSent = (tx.nativeTransfers || [])
          .filter(t => t.fromUserAccount === buyer && t.amount > 1_000_000)
          .reduce((sum, t) => sum + (t.amount || 0), 0);
        solAmount = lamportsSent / 1e9;
      }
    }
    if (solAmount <= 0) continue;

    buys.push({
      buyerWallet: buyer,
      amountNative: solAmount,
      tokenAmount: tokenReceived.tokenAmount,
      tokenAddress: tokenReceived.mint,
      txHash: tx.signature,
    });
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
};
