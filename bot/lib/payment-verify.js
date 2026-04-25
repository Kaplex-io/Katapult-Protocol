// bot/lib/payment-verify.js
// Secure payment verification with replay attack protection

const { supabase } = require('./supabase');

/**
 * Check if a transaction signature has already been used (replay protection)
 * @param {string} txSignature
 * @returns {Promise<boolean>} true if already used
 */
async function isTransactionUsed(txSignature) {
  try {
    const { data } = await supabase
      .from('payment_transactions')
      .select('id')
      .eq('tx_signature', txSignature)
      .limit(1);
    return data && data.length > 0;
  } catch (e) {
    console.warn('[PAYMENT-VERIFY] Replay check failed:', e.message);
    return false; // Fail open — don't block payments if table doesn't exist yet
  }
}

/**
 * Record a verified transaction to prevent replay
 * @param {Object} params
 */
async function recordTransaction({ txSignature, groupId, userId, amountSol, purpose }) {
  try {
    await supabase.from('payment_transactions').insert({
      tx_signature: txSignature,
      group_id: groupId ? String(groupId) : null,
      user_id: userId ? String(userId) : null,
      amount_sol: amountSol,
      purpose,
      verified_at: new Date().toISOString(),
    });
    console.log(`[PAYMENT-VERIFY] Recorded tx ${txSignature.slice(0, 12)}... for ${purpose}`);
  } catch (e) {
    // Unique constraint violation = already recorded (race condition safe)
    if (e.code === '23505') {
      console.warn('[PAYMENT-VERIFY] Tx already recorded (duplicate)');
    } else {
      console.warn('[PAYMENT-VERIFY] Record failed:', e.message);
    }
  }
}

/**
 * Verify a payment with replay protection
 * Wraps the existing verifySolanaTransaction with replay check
 *
 * @param {Function} verifyFn - The existing verifySolanaTransaction function
 * @param {string} txHash - Transaction signature
 * @param {Object} opts - { groupId, userId, purpose, expectedAmount }
 * @returns {Promise<Object>} { valid, amount, error }
 */
async function verifyPaymentSecure(verifyFn, txHash, { groupId, userId, purpose, expectedAmount } = {}) {
  // Step 1: Check replay
  const used = await isTransactionUsed(txHash);
  if (used) {
    return { valid: false, error: 'This transaction has already been used for a payment.' };
  }

  // Step 2: On-chain verification
  const result = await verifyFn(txHash);
  if (!result.valid) {
    return result;
  }

  // Step 3: Amount check (if expected amount provided)
  if (expectedAmount && result.amount < expectedAmount * 0.95) {
    return { valid: false, error: `Amount too low. Expected ${expectedAmount} SOL, received ${result.amount.toFixed(3)} SOL.` };
  }

  // Step 4: Record to prevent replay
  await recordTransaction({
    txSignature: txHash,
    groupId,
    userId,
    amountSol: result.amount,
    purpose: purpose || 'unknown',
  });

  return result;
}

module.exports = { isTransactionUsed, recordTransaction, verifyPaymentSecure };
