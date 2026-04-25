// bot/services/video-credits.js
// Video credit tracking for /video command.
// Credits reset monthly. Allowance based on user subscription tier.

const { supabase } = require('../lib/supabase');

const WEEKLY_ALLOWANCE = {
  free: 0,
  standard: 10,
  premium: 30,
};

function getWeeklyAllowance(userTier) {
  return WEEKLY_ALLOWANCE[userTier] || 0;
}

/**
 * Get or create video credits for the current billing period.
 * If no row exists for this month, creates one with the tier's allowance.
 */
async function getOrCreateCredits(userId, userTier) {
  // Weekly periods — Monday to Monday
  const now = new Date();
  const dayOfWeek = now.getUTCDay(); // 0=Sun, 1=Mon
  const daysSinceMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
  const periodStart = new Date(now);
  periodStart.setUTCDate(periodStart.getUTCDate() - daysSinceMonday);
  periodStart.setUTCHours(0, 0, 0, 0);
  const periodStartStr = periodStart.toISOString();

  const periodEnd = new Date(periodStart);
  periodEnd.setUTCDate(periodEnd.getUTCDate() + 7);
  const periodEndStr = periodEnd.toISOString();

  // Check for existing row this period
  const { data: existing } = await supabase
    .from('video_credits')
    .select('*')
    .eq('user_id', userId)
    .gte('period_start', periodStartStr)
    .lt('period_start', periodEndStr)
    .single();

  if (existing) {
    return {
      credits_remaining: existing.credits_remaining,
      credits_used: existing.credits_used_this_period,
      period_end: existing.period_end,
      id: existing.id,
    };
  }

  // Create new row for this period
  const allowance = getWeeklyAllowance(userTier);
  const { data: created, error } = await supabase
    .from('video_credits')
    .insert({
      user_id: userId,
      credits_remaining: allowance,
      credits_used_this_period: 0,
      period_start: periodStartStr,
      period_end: periodEndStr,
    })
    .select()
    .single();

  if (error) {
    console.error('[VIDEO-CREDITS] Create failed:', error.message);
    return { credits_remaining: 0, credits_used: 0, period_end: periodEndStr, id: null };
  }

  return {
    credits_remaining: created.credits_remaining,
    credits_used: created.credits_used_this_period,
    period_end: created.period_end,
    id: created.id,
  };
}

/**
 * Consume one video credit. Only call after successful video delivery.
 * Returns updated credits or throws if none remaining.
 */
async function consumeCredit(userId) {
  const now = new Date();
  const dayOfWeek = now.getUTCDay();
  const daysSinceMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
  const periodStart = new Date(now);
  periodStart.setUTCDate(periodStart.getUTCDate() - daysSinceMonday);
  periodStart.setUTCHours(0, 0, 0, 0);

  const { data, error } = await supabase
    .from('video_credits')
    .select('id, credits_remaining, credits_used_this_period')
    .eq('user_id', userId)
    .gte('period_start', periodStart.toISOString())
    .single();

  if (!data || data.credits_remaining <= 0) {
    throw new Error('No video credits remaining');
  }

  const { error: updateErr } = await supabase
    .from('video_credits')
    .update({
      credits_remaining: data.credits_remaining - 1,
      credits_used_this_period: data.credits_used_this_period + 1,
      updated_at: new Date().toISOString(),
    })
    .eq('id', data.id);

  if (updateErr) throw new Error('Failed to consume credit: ' + updateErr.message);

  return {
    credits_remaining: data.credits_remaining - 1,
    credits_used: data.credits_used_this_period + 1,
  };
}

// ════════════════════════════════════════════
// CREDIT PACKS — one-time purchase, adds to current period
// ════════════════════════════════════════════

const CREDIT_PACKS = [
  { id: 'pack_5',  credits: 5,  solPrice: 0.05, label: '5 Credits — 0.05 SOL' },
  { id: 'pack_15', credits: 15, solPrice: 0.12, label: '15 Credits — 0.12 SOL' },
  { id: 'pack_30', credits: 30, solPrice: 0.20, label: '30 Credits — 0.20 SOL' },
];

/**
 * Add purchased credits to the user's current period.
 * Creates a period row if none exists.
 */
async function addPurchasedCredits(userId, userTier, credits) {
  const current = await getOrCreateCredits(userId, userTier);
  if (!current.id) throw new Error('Could not find or create credit period');

  const { error } = await supabase
    .from('video_credits')
    .update({
      credits_remaining: current.credits_remaining + credits,
      updated_at: new Date().toISOString(),
    })
    .eq('id', current.id);

  if (error) throw new Error('Failed to add credits: ' + error.message);

  return {
    credits_remaining: current.credits_remaining + credits,
    credits_added: credits,
  };
}

module.exports = { getOrCreateCredits, consumeCredit, getWeeklyAllowance, addPurchasedCredits, WEEKLY_ALLOWANCE, CREDIT_PACKS };
