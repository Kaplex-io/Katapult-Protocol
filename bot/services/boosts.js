// bot/services/boosts.js
// Katapult Competitive Boost System — decay-based trending
//
// Model: Every SOL spent on a boost adds boost points to a token.
// Points decay with a 12-hour half-life. Tokens compete for top 5
// trending spots. No caps — boost as many times as you want.

const { Connection, PublicKey, LAMPORTS_PER_SOL } = require('@solana/web3.js');
const { supabase } = require('../lib/supabase');

// Config
const SOLANA_RPC = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
const RECEIVING_WALLET = process.env.RECEIVING_WALLET;
const HALF_LIFE_HOURS = 12; // boost points halve every 12 hours
const POINTS_PER_SOL = 100; // 1 SOL = 100 boost points
const TRENDING_SLOTS = 5; // show top 5 in trending
const MIN_BOOST_SOL = 0.1; // minimum boost amount

const BOOST_TIERS = [
  { sol: 0.3, label: '⚡ Quick Boost',  points: 30  },
  { sol: 0.5, label: '🔥 Power Boost',  points: 50  },
  { sol: 1.0, label: '💎 Mega Boost',   points: 100 },
  { sol: 2.0, label: '🚀 Ultra Boost',  points: 200 },
];

const connection = new Connection(SOLANA_RPC, 'confirmed');

/**
 * Calculate decayed score for a single boost
 * score = points × 2^(-hours_elapsed / half_life)
 */
function decayedScore(amountSol, startedAt) {
  const hoursElapsed = (Date.now() - new Date(startedAt).getTime()) / (1000 * 60 * 60);
  const points = amountSol * POINTS_PER_SOL;
  return points * Math.pow(2, -hoursElapsed / HALF_LIFE_HOURS);
}

/**
 * Get the top N trending tokens by decayed boost score.
 * Returns array of { listing_id, token_ticker, token_name, boost_score, total_spent }
 */
async function getTrendingTokens(limit = TRENDING_SLOTS) {
  // Fetch all boosts from last 3 days (after 3 days at 12h half-life, score is <2% — negligible)
  const cutoff = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();

  const { data: boosts, error } = await supabase
    .from('boost_slots')
    .select(`
      listing_id, amount_paid, started_at,
      token_listings ( id, token_ticker, token_name, votes_today, badge )
    `)
    .gt('started_at', cutoff)
    .order('started_at', { ascending: false });

  if (error || !boosts) {
    console.error('[BOOSTS] getTrendingTokens error:', error?.message);
    return [];
  }

  // Aggregate decayed scores by listing
  const scoreMap = new Map();
  for (const b of boosts) {
    if (!b.token_listings) continue;
    const lid = b.listing_id;
    const existing = scoreMap.get(lid) || {
      listing_id: lid,
      token_ticker: b.token_listings.token_ticker,
      token_name: b.token_listings.token_name,
      votes_today: b.token_listings.votes_today || 0,
      badge: b.token_listings.badge,
      boost_score: 0,
      total_spent: 0,
    };
    existing.boost_score += decayedScore(b.amount_paid, b.started_at);
    existing.total_spent += b.amount_paid;
    scoreMap.set(lid, existing);
  }

  // Sort by decayed score, return top N (only include tokens with meaningful score)
  return Array.from(scoreMap.values())
    .filter(t => t.boost_score >= 0.5) // filter out dust
    .sort((a, b) => b.boost_score - a.boost_score)
    .slice(0, limit);
}

/**
 * Check if a token has any active boost score (for watermark bypass etc.)
 */
async function isListingBoosted(listingId) {
  const cutoff = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
  const { data } = await supabase
    .from('boost_slots')
    .select('amount_paid, started_at')
    .eq('listing_id', listingId)
    .gt('started_at', cutoff);

  if (!data || data.length === 0) return false;
  const totalScore = data.reduce((sum, b) => sum + decayedScore(b.amount_paid, b.started_at), 0);
  return totalScore >= 0.5;
}

/**
 * Get the current boost score for a specific token
 */
async function getTokenBoostScore(listingId) {
  const cutoff = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
  const { data } = await supabase
    .from('boost_slots')
    .select('amount_paid, started_at')
    .eq('listing_id', listingId)
    .gt('started_at', cutoff);

  if (!data || data.length === 0) return 0;
  return data.reduce((sum, b) => sum + decayedScore(b.amount_paid, b.started_at), 0);
}

async function isTxUsed(txHash) {
  const { data } = await supabase
    .from('payments')
    .select('id')
    .eq('tx_hash', txHash)
    .limit(1);

  return data && data.length > 0;
}

async function verifySolanaTransaction(txHash, minSol) {
  const requiredSol = minSol || MIN_BOOST_SOL;
  try {
    const tx = await connection.getTransaction(txHash, {
      commitment: 'confirmed',
      maxSupportedTransactionVersion: 0
    });

    if (!tx) {
      return { valid: false, error: 'Transaction not found on Solana. Make sure it\'s confirmed.' };
    }

    if (tx.meta && tx.meta.err) {
      return { valid: false, error: 'Transaction failed on-chain.' };
    }

    const accountKeys = tx.transaction.message.staticAccountKeys
      || tx.transaction.message.accountKeys;

    let receivingIndex = -1;
    for (let i = 0; i < accountKeys.length; i++) {
      const key = accountKeys[i];
      const keyStr = typeof key === 'string' ? key : key.toBase58();
      if (keyStr === RECEIVING_WALLET) {
        receivingIndex = i;
        break;
      }
    }

    if (receivingIndex === -1) {
      return { valid: false, error: 'Transaction does not send SOL to the Katapult wallet.' };
    }

    const preBalance = tx.meta.preBalances[receivingIndex];
    const postBalance = tx.meta.postBalances[receivingIndex];
    const receivedLamports = postBalance - preBalance;
    const receivedSol = receivedLamports / LAMPORTS_PER_SOL;

    if (receivedSol < requiredSol) {
      return {
        valid: false,
        error: `Received ${receivedSol.toFixed(4)} SOL but boost costs ${requiredSol} SOL.`
      };
    }

    return { valid: true, amount: receivedSol };

  } catch (err) {
    console.error('Solana RPC error:', err);
    return { valid: false, error: 'Failed to verify transaction. Try again in a moment.' };
  }
}

/**
 * Record a boost payment. No duration — decay handles visibility.
 */
async function activateBoost(listingId, telegramUserId, txHash, amountSol) {
  const now = new Date();

  const { error: payError } = await supabase
    .from('payments')
    .insert({
      tx_hash: txHash,
      amount_sol: amountSol,
      service_type: 'boost',
      telegram_user_id: parseInt(telegramUserId),
      listing_id: listingId,
      verified: true,
      verified_at: now.toISOString()
    });

  if (payError) {
    console.error('Payment insert error:', payError);
    if (payError.code === '23505') {
      return { success: false, error: 'This transaction has already been used.' };
    }
    return { success: false, error: 'Failed to record payment.' };
  }

  const { data, error: boostError } = await supabase
    .from('boost_slots')
    .insert({
      listing_id: listingId,
      buyer_telegram_id: telegramUserId,
      tx_hash: txHash,
      amount_paid: amountSol,
      started_at: now.toISOString(),
      expires_at: new Date(now.getTime() + 72 * 60 * 60 * 1000).toISOString(), // 72h for cleanup
      active: true
    })
    .select()
    .single();

  if (boostError) {
    console.error('Boost slot insert error:', boostError);
    return { success: false, error: 'Failed to record boost.' };
  }

  return { success: true, boost: data, points: amountSol * POINTS_PER_SOL };
}

module.exports = {
  getTrendingTokens,
  getTokenBoostScore,
  isListingBoosted,
  isTxUsed,
  verifySolanaTransaction,
  activateBoost,
  BOOST_TIERS,
  TRENDING_SLOTS,
  HALF_LIFE_HOURS,
  POINTS_PER_SOL,
  MIN_BOOST_SOL,
  RECEIVING_WALLET
};
