// bot/services/graduation-notifier.js
// Polls pre-bond tokens hourly for graduation from PumpFun to Raydium.
// When detected: updates status, runs first health score, notifies group.

const { supabase } = require('../lib/supabase');
const { scoreToken } = require('./scoring');
const { ce, EMOJI } = require('../lib/custom-emoji');
const { getAdapter } = require('../adapters/telegram/singleton');
const { chan, compatActionsFromInlineKeyboard } = require('../adapters/telegram/compat');

function escapeHtml(text) {
  return String(text).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

/**
 * Check all pre-bond tokens for graduation.
 * Called hourly + 5 min after boot.
 */
async function checkPrebondGraduations(bot) {
  const { data: prebondTokens } = await supabase
    .from('token_listings')
    .select('id, contract_address, token_ticker, token_name, group_chat_id, chain')
    .eq('bonding_status', 'prebond')
    .eq('status', 'active');

  if (!prebondTokens?.length) return;

  console.log(`[GRADUATION] Checking ${prebondTokens.length} pre-bond tokens...`);

  for (const token of prebondTokens) {
    try {
      const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${token.contract_address}`);
      const json = await res.json();
      const pair = json.pairs?.[0];

      // Graduated = no longer pumpfun dexId OR has real liquidity
      if (pair && pair.dexId !== 'pumpfun' && pair.liquidity?.usd > 0) {
        console.log(`[GRADUATION] ${token.token_ticker} graduated! dexId: ${pair.dexId}, liquidity: $${pair.liquidity.usd}`);

        // Update status
        await supabase
          .from('token_listings')
          .update({ bonding_status: 'graduated' })
          .eq('id', token.id);

        // Run first real health score
        try {
          await scoreToken(token.contract_address, token.id, token.chain);
          console.log(`[GRADUATION] First health score saved for ${token.token_ticker}`);
        } catch (e) {
          console.error(`[GRADUATION] Health score failed for ${token.token_ticker}:`, e.message);
        }

        // Notify the group
        if (bot && token.group_chat_id) {
          try {
            const dexName = pair.dexId === 'raydium' ? 'Raydium' : pair.dexId || 'a DEX';
            const liq = pair.liquidity?.usd ? `$${Math.round(pair.liquidity.usd).toLocaleString()}` : 'live';

            const aBolt = ce(EMOJI.bolt, '⚡');
            const aRocket = ce(EMOJI.rocket, '🚀');
            const tickerSafe = escapeHtml(token.token_ticker);
            const dexSafe = escapeHtml(dexName);
            await getAdapter().sendAnnouncement(chan(token.group_chat_id), {
              text: `${aBolt}${aRocket} <b>GRADUATED</b> ${aBolt}\n` +
              `<b>$${tickerSafe}</b> is live on ${dexSafe}\n` +
              `${liq} liquidity\n\n` +
              `📊 Run /score ${tickerSafe} to see your first health score — metrics are now live!`,
              raw: true,
            });
          } catch (e) {
            console.warn(`[GRADUATION] Notification failed for ${token.token_ticker}:`, e.message);
          }

          // Post to trending channel
          try {
            const TRENDING_CHANNEL_ID = process.env.TRENDING_CHANNEL_ID || '@KatapultTrending';
            await getAdapter().sendAnnouncement(chan(TRENDING_CHANNEL_ID), {
              text: `🎓 *$${token.token_ticker} GRADUATED!*\n\n` +
              `Now trading on ${dexName} with ${liq} liquidity.\n` +
              `Health scoring is now live.\n\n` +
              `_Check the score → @KatapultLaunchBot_`,
              raw: true,
              actions: compatActionsFromInlineKeyboard([[
                    { text: `📊 View Score`, url: 'https://t.me/KatapultLaunchBot?start=vote' },
                  ]]),
            });
          } catch (e) { console.warn('[GRADUATION] Trending post failed:', e.message); }
        }
      }
    } catch (e) {
      console.error(`[GRADUATION] Error checking ${token.token_ticker}:`, e.message);
    }
  }
}

/**
 * Start the graduation polling cron.
 * @param {object} bot - Telegram bot instance
 */
function startGraduationPoller(bot) {
  // Check every hour
  setInterval(() => checkPrebondGraduations(bot), 60 * 60 * 1000);
  // First check 5 min after boot
  setTimeout(() => checkPrebondGraduations(bot), 5 * 60 * 1000);
  console.log('[GRADUATION] Poller started — checks every 1 hour, first run in 5 min');
}

module.exports = { checkPrebondGraduations, startGraduationPoller };
