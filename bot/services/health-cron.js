// bot/services/health-cron.js
// Tier 3: Periodic re-scan of all active tokens
// Runs every 6 hours — re-scores tokens and suspends rugs

const { supabase } = require('../lib/supabase');
const { scoreToken, fetchDexScreenerFresh } = require('./scoring');
const { getAdapter } = require('../adapters/telegram/singleton');
const { chan, compatActionsFromInlineKeyboard } = require('../adapters/telegram/compat');

const RESCAN_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const SUSPEND_THRESHOLD = 15; // Score below this = auto-suspend
const WARNING_THRESHOLD = 30; // Score below this = warning badge
const BATCH_DELAY_MS = 3000; // 3 second delay between token scans (rate limit protection)

let bot = null; // Set by scheduleHealthCron
const ADMIN_CHAT_ID = parseInt(process.env.ADMIN_CHAT_ID || process.env.OWNER_USER_ID || '0', 10);

/**
 * Re-score all active tokens and take action on score changes
 */
async function runHealthRescan() {
  console.log('[HEALTH-CRON] Starting periodic health rescan...');
  const startTime = Date.now();

  // Get all active tokens
  const { data: tokens, error } = await supabase
    .from('token_listings')
    .select('id, token_ticker, token_name, contract_address, chain, status, telegram_user_id')
    .in('status', ['active', 'low_score']);

  if (error || !tokens || tokens.length === 0) {
    console.log('[HEALTH-CRON] No tokens to rescan.');
    return { scanned: 0, suspended: 0, warnings: 0 };
  }

  let scanned = 0;
  let suspended = 0;
  let warnings = 0;
  let errors = 0;
  const suspendedTokens = [];
  const warningTokens = [];

  for (const token of tokens) {
    try {
      let result = await scoreToken(token.contract_address, token.id, token.chain);
      if (!result || result.score === null) {
        console.log(`[HEALTH-CRON] Skipping $${token.token_ticker} — ${result?.status || 'no score (pre-bond)'}`);
        continue;
      }
      scanned++;

      // Before any status downgrade, delete the dex_cache row and re-verify with a live fetch
      // to guard against stale $0 cache causing a false low score
      if (result.score < WARNING_THRESHOLD && token.status === 'active') {
        try { await supabase.from('dex_cache').delete().eq('contract_address', token.contract_address); } catch (e) { console.warn('[HEALTH-CRON] dex_cache delete failed:', e.message); }
        const freshDex = await fetchDexScreenerFresh(token.contract_address, token.chain);
        const freshLiquidity = freshDex?.liquidity_usd || 0;
        const freshLiqStr = freshLiquidity >= 1000
          ? `$${(freshLiquidity / 1000).toFixed(1)}K`
          : `$${Math.round(freshLiquidity)}`;
        console.log(`[HEALTH-CRON] Double-checked ${token.contract_address} — fresh liquidity: ${freshLiqStr}`);

        if (freshLiquidity > 0) {
          // Cache is now cleared; re-score will fetch fresh DexScreener
          result = await scoreToken(token.contract_address, token.id, token.chain);
        }
      }

      // AUTO-SUSPEND: Score dropped below threshold
      if (result.score < SUSPEND_THRESHOLD && token.status === 'active') {
        await supabase
          .from('token_listings')
          .update({ status: 'suspended' })
          .eq('id', token.id);
        suspended++;
        suspendedTokens.push({ ticker: token.token_ticker, score: result.score, owner: token.telegram_user_id });
        console.log(`[HEALTH-CRON] SUSPENDED $${token.token_ticker} — score ${result.score}`);
      }

      // LOW SCORE: Hide from leaderboard
      else if (result.score < WARNING_THRESHOLD && token.status === 'active') {
        await supabase
          .from('token_listings')
          .update({ status: 'low_score' })
          .eq('id', token.id);
        warnings++;
        warningTokens.push({ ticker: token.token_ticker, score: result.score });
        console.log(`[HEALTH-CRON] LOW SCORE $${token.token_ticker} — score ${result.score}`);
      }

      // RECOVERED: Score improved above threshold
      else if (result.score >= WARNING_THRESHOLD && token.status === 'low_score') {
        await supabase
          .from('token_listings')
          .update({ status: 'active' })
          .eq('id', token.id);
        console.log(`[HEALTH-CRON] RECOVERED $${token.token_ticker} — score ${result.score}`);
      }

      // Rate limit protection
      await new Promise(resolve => setTimeout(resolve, BATCH_DELAY_MS));

    } catch (e) {
      errors++;
      console.error(`[HEALTH-CRON] Error scoring $${token.token_ticker}:`, e.message);
    }
  }

  const elapsed = Math.round((Date.now() - startTime) / 1000);
  console.log(`[HEALTH-CRON] Complete — ${scanned} scanned, ${suspended} suspended, ${warnings} warnings, ${errors} errors in ${elapsed}s`);

  // Notify admin about suspensions
  if (bot && suspendedTokens.length > 0) {
    let msg = `🚨 *Health Cron — ${suspended} tokens suspended:*\n\n`;
    for (const t of suspendedTokens) {
      msg += `• $${t.ticker} — Score ${t.score}\n`;
    }
    msg += `\n${scanned} total scanned in ${elapsed}s`;
    try {
      await getAdapter().sendAnnouncement(chan(ADMIN_CHAT_ID), { text: msg, raw: true });
    } catch (e) { console.warn('[HEALTH-CRON] admin notification failed:', e.message); }
  }

  // Notify token owners about suspensions
  if (bot) {
    for (const t of suspendedTokens) {
      try {
        await getAdapter().sendAnnouncement(chan(t.owner), {
          text: `⚠️ *$${t.ticker} has been suspended*\n\n` +
          `Katapult Score dropped to ${t.score}/100.\n\n` +
          `Possible reasons:\n` +
          `• Liquidity removed\n` +
          `• Honeypot detected\n` +
          `• Suspicious holder activity\n\n` +
          `Fix the issue and run /score ${t.ticker} to re-check.`,
          raw: true,
        }).catch(e => console.warn('[HEALTH-CRON] owner DM failed (may have blocked bot):', e.message));
      } catch (e) { console.warn('[HEALTH-CRON] owner notification failed:', e.message); }
    }
  }

  // Check for market cap milestones after rescoring
  if (bot) {
    try {
      const { checkMilestones } = require('./milestones');
      await checkMilestones(bot);
    } catch (e) {
      console.warn('[HEALTH] Milestone check failed:', e.message);
    }
  }

  return { scanned, suspended, warnings, errors, elapsed };
}

/**
 * Schedule the health cron to run every 6 hours
 */
function scheduleHealthCron(botInstance) {
  bot = botInstance;

  // Run first scan 5 minutes after startup (let everything initialize)
  setTimeout(() => {
    runHealthRescan().catch(e => console.error('[HEALTH-CRON] First run failed:', e.message));
  }, 5 * 60 * 1000);

  // Then every 6 hours
  setInterval(() => {
    runHealthRescan().catch(e => console.error('[HEALTH-CRON] Scheduled run failed:', e.message));
  }, RESCAN_INTERVAL_MS);

  const nextRunMin = Math.round(5);
  console.log(`[HEALTH-CRON] Scheduled — first run in ${nextRunMin} min, then every 6 hours`);
}

module.exports = {
  runHealthRescan,
  scheduleHealthCron,
};