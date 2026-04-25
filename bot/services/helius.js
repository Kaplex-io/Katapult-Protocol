// bot/services/helius.js
// Backwards-compat shim. All the Helius webhook logic now lives in
// bot/lib/chains/solana.js. Callers that still require('./helius') keep working
// without modification; new code should use the chain adapter directly:
//
//   const { getAdapter } = require('./lib/chains');
//   const adapter = getAdapter('solana');
//   await adapter.createBuyWebhook({ tokenAddress, webhookUrl });

const { getAdapter } = require('../lib/chains');

const WEBHOOK_URL = 'https://usekaplex.com/api/helius/webhook';
const solana = getAdapter('solana');

async function createWebhook(mintAddress) {
  return solana.createBuyWebhook({ tokenAddress: mintAddress, webhookUrl: WEBHOOK_URL });
}

async function deleteWebhook(webhookId) {
  return solana.deleteBuyWebhook(webhookId);
}

// Helius raw API passthroughs — not yet on the adapter but kept for legacy callers
async function listWebhooks() {
  const HELIUS_API_KEY = process.env.HELIUS_API_KEY;
  if (!HELIUS_API_KEY) throw new Error('HELIUS_API_KEY not set');
  const res = await fetch(`https://api.helius.xyz/v0/webhooks?api-key=${HELIUS_API_KEY}`);
  if (!res.ok) throw new Error(`Helius listWebhooks failed (${res.status}): ${await res.text()}`);
  return res.json();
}

async function findExistingWebhook(mintAddress) {
  try {
    const webhooks = await listWebhooks();
    return webhooks.find(wh => wh.accountAddresses?.includes(mintAddress)) || null;
  } catch (e) {
    console.error('[HELIUS] listWebhooks failed:', e.message);
    return null;
  }
}

// parseSwapTransaction — legacy single-buy shape. Adapter returns an array now,
// so we return the first entry (or null) to match the original signature.
function parseSwapTransaction(payload) {
  const buys = solana.parseBuyPayload(payload);
  if (buys.length === 0) return null;
  const b = buys[0];
  return {
    isBuy: true,
    buyerWallet: b.buyerWallet,
    solAmount: b.amountNative,
    tokenAmount: b.tokenAmount,
    tokenMint: b.tokenAddress,
    txSignature: b.txHash,
  };
}

module.exports = { createWebhook, deleteWebhook, listWebhooks, findExistingWebhook, parseSwapTransaction };
