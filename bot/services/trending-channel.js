// bot/services/trending-channel.js
// Daily top 3 auto-post to @KatapultTrending channel
// Runs at 00:05 UTC (after votes reset at 00:00 UTC) — posts today's winners
// Admin command: /forcetrending

const { supabase } = require('../lib/supabase');
const { compositeCard } = require('./art-engine');
const { generateWithQA, buildVariation } = require('./batch-generator');
const { getTemplate } = require('../config/templates');
const { ce, EMOJI } = require('../lib/custom-emoji');

function escapeHtml(text) {
  return String(text).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

const CHANNEL_ID = process.env.TRENDING_CHANNEL_ID || '@KatapultTrending';
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID || process.env.OWNER_USER_ID || '0';

async function postDailyTop3(bot) {
  console.log('[TRENDING] Starting daily top 3 post...');

  try {
    // Get top 3 by votes_today (call BEFORE the reset cron wipes them)
    const { data: listings } = await supabase
      .from('token_listings')
      .select('id, token_name, token_ticker, votes_today, votes_all_time, logo_cached_base64, logo_type, group_chat_id, token_health(katapult_score)')
      .in('status', ['active', 'low_score'])
      .order('votes_today', { ascending: false })
      .limit(3);

    if (!listings || listings.length === 0) {
      console.log('[TRENDING] No listings to post');
      return;
    }

    // Filter out tokens with 0 votes
    const top3 = listings.filter(l => (l.votes_today || 0) > 0);
    if (top3.length === 0) {
      console.log('[TRENDING] No tokens with votes today');
      return;
    }

    const rankEmoji = ['🥇', '🥈', '🥉'];
    const aBolt = ce(EMOJI.bolt, '⚡');

    // Build text summary — bolt accent on the #1 line, animates for Premium.
    let summaryText = `🏆 <b>Daily Trending — Top Tokens</b>\n\n`;
    for (let i = 0; i < top3.length; i++) {
      const t = top3[i];
      const score = t.token_health?.[0]?.katapult_score || '—';
      const lineBolt = i === 0 ? ` ${aBolt}` : '';
      summaryText += `${rankEmoji[i]} <b>$${escapeHtml(t.token_ticker)}</b> — ${t.votes_today} votes (Score: ${score})${lineBolt}\n`;
    }
    summaryText += '\n🗳 Vote: @KatapultLaunchBot\n';
    summaryText += '📝 Submit your token: t.me/KatapultLaunchBot?start=submit';

    // Post text summary first
    await bot.sendMessage(CHANNEL_ID, summaryText, {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [
            { text: '🗳 Vote Now', url: 'https://t.me/KatapultLaunchBot?start=vote' },
            { text: '📝 Submit Token', url: 'https://t.me/KatapultLaunchBot?start=submit' },
          ],
        ],
      },
    });

    // Generate and post art card for #1 token (if it has a logo)
    const winner = top3[0];
    if (winner.logo_cached_base64) {
      try {
        // Pick a random hype template for the winner card
        const hypeTemplates = ['lfg', 'pump_it', 'bull_run', 'ape_in', 'lets_go'];
        const templateKey = hypeTemplates[Math.floor(Math.random() * hypeTemplates.length)];
        const template = getTemplate(templateKey);

        if (template) {
          template.logoType = winner.logo_type || 'auto';
          const variation = buildVariation();
          const genResult = await generateWithQA(template, variation, winner.logo_cached_base64);

          if (genResult && genResult.imageBase64) {
            const artBuffer = Buffer.from(genResult.imageBase64, 'base64');
            const score = winner.token_health?.[0]?.katapult_score || null;
            const cardData = {
              ticker: winner.token_ticker,
              tokenName: winner.token_name,
              votes: winner.votes_today || 0,
              rank: 1,
              score,
              badge: score >= 80 ? 'gold' : score >= 60 ? 'verified' : null,
              logoBase64: winner.logo_cached_base64,
            };

            // Premium=true for channel posts (no watermark on trending cards)
            const imageBuffer = await compositeCard(template, cardData, artBuffer, null, true);

            // Five animated bolts on each side — HTML parse mode + custom emoji
            // so Premium users see them pulse; everyone else sees static ⚡×5.
            const bigBolts = ce(EMOJI.bolt, '⚡').repeat(5);
            const tickerSafe = escapeHtml(winner.token_ticker);
            const scoreSafe = score || '—';
            const winnerCaption =
              `${bigBolts} <b>#1 TRENDING</b> ${bigBolts}\n\n` +
              `<b>$${tickerSafe}</b>\n` +
              `${winner.votes_today} votes today · Score: ${scoreSafe}\n\n` +
              `Vote now: @KatapultLaunchBot`;

            // Post to the public trending channel
            await bot.sendPhoto(CHANNEL_ID, imageBuffer, {
              caption: winnerCaption,
              parse_mode: 'HTML',
            });

            // Also post to the winner's own group so their community sees the
            // #1 moment in the chat they actually hang out in. Failures here
            // don't affect the channel post (best-effort cross-post).
            if (winner.group_chat_id) {
              try {
                const groupCaption =
                  `${bigBolts} <b>YOU'RE #1 TRENDING ON KATAPULT TODAY</b> ${bigBolts}\n\n` +
                  `<b>$${tickerSafe}</b>\n` +
                  `${winner.votes_today} votes today · Score: ${scoreSafe}\n\n` +
                  `Share the win: @KatapultTrending`;
                await bot.sendPhoto(winner.group_chat_id, imageBuffer, {
                  caption: groupCaption,
                  parse_mode: 'HTML',
                });
                console.log(`[TRENDING] Cross-posted #1 card to ${winner.token_ticker}'s group (${winner.group_chat_id})`);
              } catch (crossErr) {
                console.warn(`[TRENDING] Cross-post to ${winner.token_ticker}'s group failed:`, crossErr.message);
              }
            }
          }
        }
      } catch (e) {
        console.error('[TRENDING] Winner card generation failed:', e.message);
        // Text summary already posted, this is bonus — don't fail the whole thing
      }
    }

    // Notify admin
    await bot.sendMessage(ADMIN_CHAT_ID, `✅ Daily trending posted to ${CHANNEL_ID} — ${top3.length} tokens`).catch(e => console.warn('[TRENDING] admin notification failed:', e.message));

    console.log('[TRENDING] Daily top 3 posted successfully');
  } catch (e) {
    console.error('[TRENDING] Daily post failed:', e.message);
    await bot.sendMessage(ADMIN_CHAT_ID, `❌ Daily trending failed: ${e.message}`).catch(e2 => console.warn('[TRENDING] admin error notification failed:', e2.message));
  }
}

function scheduleTrendingPost(bot) {
  // Run at 00:05 UTC daily (5 min after votes reset to catch final tallies)
  // NOTE: The trending post runs BEFORE the votes reset cron (00:00) wipes votes_today
  // Sequence: 00:00 = reset, 00:05 = post yesterday's snapshot
  // Actually — we post at 23:55 UTC to capture today's votes BEFORE reset
  // OR — the votes reset cron saves snapshots first, then trending reads snapshots
  // For simplicity: trending fires at 00:05, reads from daily_snapshots table

  const checkInterval = 60 * 1000; // check every minute
  let lastPostDate = null;

  setInterval(() => {
    const now = new Date();
    const utcHour = now.getUTCHours();
    const utcMin = now.getUTCMinutes();
    const today = now.toISOString().split('T')[0];

    // Fire at 00:05 UTC, once per day
    // At this point, votes_today has been reset but daily_snapshots has yesterday's data
    if (utcHour === 0 && utcMin === 5 && lastPostDate !== today) {
      lastPostDate = today;
      postDailyTop3FromSnapshots(bot);
    }
  }, checkInterval);

  console.log('[TRENDING] Scheduled daily top 3 post at 00:05 UTC');
}

// Version that reads from snapshots (after votes_today has been reset)
async function postDailyTop3FromSnapshots(bot) {
  console.log('[TRENDING] Posting from daily snapshots...');

  try {
    const yesterday = new Date(Date.now() - 86400000).toISOString().split('T')[0];

    const { data: snapshots } = await supabase
      .from('daily_snapshots')
      .select('listing_id, votes_count, token_listings(id, token_name, token_ticker, logo_cached_base64, logo_type, votes_all_time, token_health(katapult_score))')
      .eq('snapshot_date', yesterday)
      .order('votes_count', { ascending: false })
      .limit(3);

    if (!snapshots || snapshots.length === 0) {
      console.log('[TRENDING] No snapshots for yesterday, falling back to live data');
      return postDailyTop3(bot); // fallback to live query
    }

    const top3 = snapshots.filter(s => s.votes_count > 0);
    if (top3.length === 0) {
      console.log('[TRENDING] No tokens with votes yesterday');
      return;
    }

    const rankEmoji = ['🥇', '🥈', '🥉'];

    let summaryText = `🏆 *Daily Trending — ${yesterday}*\n\n`;
    for (let i = 0; i < top3.length; i++) {
      const t = top3[i].token_listings;
      const score = t?.token_health?.[0]?.katapult_score || '—';
      summaryText += `${rankEmoji[i]} *$${t?.token_ticker}* — ${top3[i].votes_count} votes (Score: ${score})\n`;
    }
    summaryText += '\n🗳 Vote: @KatapultLaunchBot\n';
    summaryText += '📝 Submit your token: t.me/KatapultLaunchBot?start=submit';

    await bot.sendMessage(CHANNEL_ID, summaryText, {
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          [
            { text: '🗳 Vote Now', url: 'https://t.me/KatapultLaunchBot?start=vote' },
            { text: '📝 Submit Token', url: 'https://t.me/KatapultLaunchBot?start=submit' },
          ],
        ],
      },
    });

    // Generate winner card
    const winner = top3[0].token_listings;
    if (winner?.logo_cached_base64) {
      try {
        const hypeTemplates = ['lfg', 'pump_it', 'bull_run', 'ape_in', 'lets_go'];
        const templateKey = hypeTemplates[Math.floor(Math.random() * hypeTemplates.length)];
        const template = getTemplate(templateKey);

        if (template) {
          template.logoType = winner.logo_type || 'auto';
          const variation = buildVariation();
          const genResult = await generateWithQA(template, variation, winner.logo_cached_base64);

          if (genResult && genResult.imageBase64) {
            const artBuffer = Buffer.from(genResult.imageBase64, 'base64');
            const score = winner.token_health?.[0]?.katapult_score || null;
            const cardData = {
              ticker: winner.token_ticker,
              tokenName: winner.token_name,
              votes: top3[0].votes_count,
              rank: 1,
              score,
              badge: score >= 80 ? 'gold' : score >= 60 ? 'verified' : null,
              logoBase64: winner.logo_cached_base64,
            };

            const imageBuffer = await compositeCard(template, cardData, artBuffer, null, true);

            await bot.sendPhoto(CHANNEL_ID, imageBuffer, {
              caption: `🥇 *#1 Trending — $${winner.token_ticker}*\n\n` +
                `${top3[0].votes_count} votes yesterday | Score: ${score || '—'}\n\n` +
                `Vote now: @KatapultLaunchBot`,
              parse_mode: 'Markdown',
            });
          }
        }
      } catch (e) {
        console.error('[TRENDING] Winner card generation failed:', e.message);
      }
    }

    await bot.sendMessage(ADMIN_CHAT_ID, `✅ Daily trending (from snapshots) posted — ${top3.length} tokens`).catch(e => console.warn('[TRENDING] admin snapshot notification failed:', e.message));
  } catch (e) {
    console.error('[TRENDING] Snapshot post failed:', e.message);
    await bot.sendMessage(ADMIN_CHAT_ID, `❌ Daily trending failed: ${e.message}`).catch(e2 => console.warn('[TRENDING] admin snapshot error notification failed:', e2.message));
  }
}

module.exports = { postDailyTop3, scheduleTrendingPost };