const { supabase } = require('../lib/supabase');

async function castVote(listingId, telegramUserId) {
  // Single atomic RPC: insert vote + increment all counters in one transaction
  const { data, error } = await supabase.rpc('record_vote', {
    p_listing_id: listingId,
    p_telegram_user_id: telegramUserId,
  });

  if (error) {
    console.error('[VOTE] RPC error:', error.message);
    return { error: 'vote_failed' };
  }

  // RPC returns JSON: { error: 'already_voted' } or { success: true, new_total: N }
  if (data?.error === 'already_voted') {
    return { error: 'already_voted' };
  }

  return { success: true, newTotal: data?.new_total || 1 };
}

module.exports = { castVote };
