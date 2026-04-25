// bot/lib/payment-match.js
// Chain-agnostic payment verification. Routes through the chain adapter registry
// so Solana, Base, etc. all use the same call signature. Defaults to Solana for
// existing call sites that don't pass a chain.

const { supabase } = require('./supabase');
const { getAdapter } = require('./chains');

const REVENUE_WALLET = process.env.RECEIVING_WALLET; // Solana wallet — kept for legacy callers

/**
 * Find a payment transfer matching the expected subscription payment.
 * Skips transactions already recorded against a subscription or its history.
 *
 * @param {Object} opts
 * @param {number} opts.expectedAmount - native unit (e.g. 0.5 SOL, 0.001 ETH)
 * @param {number} opts.afterTimestamp - Unix ms, search window start
 * @param {number} opts.beforeTimestamp - Unix ms, search window end
 * @param {string} [opts.chain='solana'] - chain slug
 * @param {string} [opts.receivingWallet] - override destination wallet (chain-specific default used if omitted)
 * @returns {Promise<{signature: string, amount: number, sender: string}|null>}
 */
async function findMatchingTransaction({ expectedAmount, afterTimestamp, beforeTimestamp, chain = 'solana', receivingWallet }) {
  try {
    const adapter = getAdapter(chain);
    const wallet = receivingWallet || (chain === 'solana' ? REVENUE_WALLET : null);

    // Dedupe happens inside the adapter's candidate loop so we skip already-used
    // txs and keep looking, instead of stopping at the first hit.
    const isUsed = async (txHash) => {
      const [sub, hist] = await Promise.all([
        supabase.from('subscriptions').select('id').eq('tx_signature', txHash).limit(1),
        supabase.from('subscription_history').select('id').eq('tx_signature', txHash).limit(1),
      ]);
      return (sub.data?.length > 0) || (hist.data?.length > 0);
    };

    const match = await adapter.findPayment({
      expectedAmount,
      afterTimestamp,
      beforeTimestamp,
      receivingWallet: wallet,
      isUsed,
    });
    if (!match) return null;

    console.log(`[PAYMENT] Matched ${chain} tx: ${match.txHash}, amount: ${match.amount}`);
    // Legacy callers expect `signature` — keep that key for backward compat.
    return {
      signature: match.txHash,
      amount: match.amount,
      sender: match.sender,
    };
  } catch (err) {
    console.error('[PAYMENT] Error finding transaction:', err.message);
    return null;
  }
}

module.exports = { findMatchingTransaction, REVENUE_WALLET };
