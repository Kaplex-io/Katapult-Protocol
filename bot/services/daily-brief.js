// bot/services/daily-brief.js
// Katapult Daily Brief — Solana ecosystem news + market data + trending tokens
//
// Posts to @KatapultTrending channel twice daily (8am + 8pm UTC)
// Data comes from news_queue table (populated by n8n workflows)
// Falls back to cached/default data if n8n hasn't pushed yet
//
// Features:
//   - SOL/BTC/ETH prices with 24h change
//   - Fear & Greed index
//   - Solana network stats (TPS, TVL, volume, fees)
//   - Pump.fun daily stats
//   - Curated headlines (AI-filtered by n8n)
//   - "Did you know" ecosystem facts
//   - Trending on Katapult (top 3 from leaderboard)
//   - Sponsored spotlight for boosted tokens
//
// n8n pushes data to news_queue table with type field:
//   'prices' — SOL/BTC/ETH prices
//   'network' — Solana network stats
//   'headlines' — curated news headlines
//   'pumpfun' — pump.fun daily stats
//   'fear_greed' — fear & greed index
//   'did_you_know' — ecosystem facts
//
// Admin commands:
//   /admin_brief — force post daily brief
//   /news on|off — toggle news in group (future)

const { supabase } = require('../lib/supabase');
const { ce, EMOJI } = require('../lib/custom-emoji');

function escapeHtml(text) {
  return String(text).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

const TRENDING_CHANNEL_ID = process.env.TRENDING_CHANNEL_ID || '@KatapultTrending';

// ============================================
// MAIN BRIEF GENERATOR
// ============================================

async function generateDailyBrief() {
  // Fetch all data from news_queue (latest of each type)
  const prices = await getLatestQueueItem('prices');
  const network = await getLatestQueueItem('network');
  const headlines = await getLatestQueueItem('headlines');
  const pumpfun = await getLatestQueueItem('pumpfun');
  const fearGreed = await getLatestQueueItem('fear_greed');
  const didYouKnow = await getRandomFact();

  // Get trending tokens from Katapult leaderboard
  const trending = await getTrendingTokens();

  // Get sponsored spotlight (active boost with highest votes)
  const spotlight = await getSponsoredSpotlight();

  // Build the brief
  const now = new Date();
  const dateStr = now.toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });

  const timeEmoji = now.getUTCHours() < 12 ? '🌅' : '🌆';

  // Animated custom emoji — Premium users see the ⚡ bolts pulse and the 💰 money
  // bag jiggle; everyone else sees plain fallbacks via the <tg-emoji> tags.
  const aBolt = ce(EMOJI.bolt, '⚡');
  const aMoney = ce(EMOJI.money, '💰');

  let text = `${timeEmoji} <b>Katapult Daily Brief — ${dateStr}</b>\n\n`;

  // Markets section
  if (prices?.data) {
    const p = prices.data;
    const solChange = formatChange(p.sol_24h_change);
    const btcChange = formatChange(p.btc_24h_change);
    const ethChange = formatChange(p.eth_24h_change);

    text += `${aMoney} <b>Markets</b>\n`;
    text += `SOL $${formatPrice(p.sol_price)} (${solChange})`;
    text += ` | BTC $${formatPrice(p.btc_price)} (${btcChange})`;
    text += ` | ETH $${formatPrice(p.eth_price)} (${ethChange})\n`;
  }

  // Fear & Greed
  if (fearGreed?.data) {
    const fg = fearGreed.data;
    const fgEmoji = fg.value >= 75 ? '🤑' : fg.value >= 55 ? '😏' : fg.value >= 45 ? '😐' : fg.value >= 25 ? '😰' : '😱';
    text += `${fgEmoji} Fear & Greed: ${fg.value} (${fg.label})\n`;
  }

  text += '\n';

  // Solana Pulse
  if (network?.data) {
    const n = network.data;
    const feeLevel = n.priority_fees === 'high' ? '🔴 High' : n.priority_fees === 'medium' ? '🟡 Medium' : '🟢 Low';

    text += `${aBolt} <b>Solana Pulse</b>\n`;
    const pulseItems = [];
    if (n.tps) pulseItems.push(`TPS: ${formatNum(n.tps)}`);
    if (n.tvl) pulseItems.push(`TVL: $${formatNum(n.tvl)}`);
    if (pulseItems.length > 0) text += pulseItems.join(' | ') + '\n';
    if (n.dex_volume_24h) text += `24h DEX Volume: $${formatNum(n.dex_volume_24h)}\n`;
    text += `Priority Fees: ${feeLevel}\n`;
    if (n.active_wallets) text += `Active Wallets (24h): ${formatNum(n.active_wallets)}\n`;
    text += '\n';
  }

  // Pump.fun section
  if (pumpfun?.data) {
    const pf = pumpfun.data;
    text += `🎰 <b>Pump.fun Today</b>\n`;
    if (pf.tokens_launched) text += `Tokens launched: ${formatNum(pf.tokens_launched)}\n`;
    if (pf.biggest_graduation) text += `Biggest graduation: $${escapeHtml(pf.biggest_graduation.ticker)} ($${formatNum(pf.biggest_graduation.mcap)} mcap)\n`;
    if (pf.top_volume) text += `Top volume: $${escapeHtml(pf.top_volume.ticker)} ($${formatNum(pf.top_volume.volume)})\n`;
    text += '\n';
  }

  // Headlines
  if (headlines?.data && headlines.data.items && headlines.data.items.length > 0) {
    text += `📰 <b>Headlines</b>\n`;
    for (const item of headlines.data.items.slice(0, 4)) {
      text += `• ${escapeHtml(item.title)}`;
      if (item.source) text += ` <i>(${escapeHtml(item.source)})</i>`;
      text += '\n';
    }
    text += '\n';
  }

  // Did you know
  if (didYouKnow?.data && didYouKnow.data.fact) {
    text += `💡 <b>Did You Know?</b>\n`;
    text += `${escapeHtml(didYouKnow.data.fact)}\n\n`;
  }

  // Boost Trending Recap
  try {
    const { getDailyTrendingRecap, formatTrendingRecap } = require('./boost-events');
    const recap = await getDailyTrendingRecap();
    if (recap) {
      text += formatTrendingRecap(recap);
    }
  } catch (e) { console.warn('[DAILY-BRIEF] trending recap:', e.message); }

  // Trending on Katapult (by votes)
  if (trending.length > 0) {
    const rankEmoji = ['🥇', '🥈', '🥉'];
    text += `🗳 <b>Top Voted on Katapult</b>\n`;
    for (let i = 0; i < Math.min(trending.length, 3); i++) {
      const t = trending[i];
      const scoreEmoji = t.score >= 80 ? '🟢' : t.score >= 60 ? '🟡' : t.score >= 40 ? '🟠' : '🔴';
      const bolt = i === 0 ? `${aBolt} ` : '';
      text += `${bolt}${rankEmoji[i]} $${escapeHtml(t.ticker)} — ${t.votes} votes`;
      if (t.score) text += ` | KS: ${t.score} ${scoreEmoji}`;
      text += '\n';
    }
    text += '\n';
  }

  // Sponsored spotlight
  if (spotlight) {
    text += `${aBolt} <b>Spotlight: $${escapeHtml(spotlight.ticker)}</b> — ${escapeHtml(spotlight.name)}\n`;
    const details = [];
    if (spotlight.holders) details.push(`${formatNum(spotlight.holders)} holders`);
    if (spotlight.liquidity) details.push(`$${formatNum(spotlight.liquidity)} liquidity`);
    if (spotlight.votes) details.push(`${spotlight.votes} votes`);
    if (details.length > 0) text += details.join(' · ') + '\n';
  }

  // Footer
  text += `\n<i>Powered by @KatapultLaunchBot</i>`;

  return text;
}

// ============================================
// POST TO CHANNEL + GROUPS
// ============================================

async function postDailyBrief(bot) {
  try {
    const text = await generateDailyBrief();

    // Get trending for buttons
    const trending = await getTrendingTokens();
    const buttons = [];

    if (trending.length > 0) {
      buttons.push([
        { text: `🗳 Vote for $${trending[0].ticker}`, url: `https://t.me/KatapultLaunchBot?start=vote` },
        { text: '📝 Submit Token', url: 'https://t.me/KatapultLaunchBot?start=submit' },
      ]);
    } else {
      buttons.push([
        { text: '🗳 Vote Now', url: 'https://t.me/KatapultLaunchBot?start=vote' },
        { text: '📝 Submit Token', url: 'https://t.me/KatapultLaunchBot?start=submit' },
      ]);
    }

    buttons.push([
      { text: '📊 Full Leaderboard', url: 'https://t.me/KatapultLaunchBot?start=leaderboard' },
    ]);

    // Post to trending channel
    try {
      await bot.sendMessage(TRENDING_CHANNEL_ID, text, {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: { inline_keyboard: buttons },
      });
      console.log('[BRIEF] Posted daily brief to trending channel');
    } catch (e) {
      console.error('[BRIEF] Channel post failed:', e.message);
    }

    // Post to subscribed groups (groups that opted in via /news on)
    try {
      const { data: subscribedGroups } = await supabase
        .from('group_settings')
        .select('group_chat_id')
        .eq('news_enabled', true);

      if (subscribedGroups && subscribedGroups.length > 0) {
        // Group buttons use callback_data so votes happen in-group
        const groupButtons = [];
        if (trending.length > 0) {
          groupButtons.push([
            { text: `🗳 Vote for $${trending[0].ticker}`, callback_data: `vote_${trending[0].id}` },
            { text: '📝 Submit Token', url: 'https://t.me/KatapultLaunchBot?start=submit' },
          ]);
        } else {
          groupButtons.push([
            { text: '🗳 Vote Now', url: 'https://t.me/KatapultLaunchBot?start=vote' },
            { text: '📝 Submit Token', url: 'https://t.me/KatapultLaunchBot?start=submit' },
          ]);
        }
        groupButtons.push([
          { text: '📊 Full Leaderboard', url: 'https://t.me/KatapultLaunchBot?start=leaderboard' },
        ]);

        for (const group of subscribedGroups) {
          try {
            // Append per-group raid context (streak + weekly MVP)
            let groupText = text;
            try {
              const raidAddendum = await buildRaidBriefSection(group.group_chat_id);
              if (raidAddendum) groupText += raidAddendum;
            } catch (e) { /* raid section is optional */ }

            await bot.sendMessage(group.group_chat_id, groupText, {
              parse_mode: 'HTML',
              disable_web_page_preview: true,
              reply_markup: { inline_keyboard: groupButtons },
            });
          } catch (e) {
            console.warn(`[BRIEF] Group ${group.group_chat_id} post failed:`, e.message);
          }
        }
        console.log(`[BRIEF] Posted to ${subscribedGroups.length} subscribed groups`);
      }
    } catch (e) {
      console.warn('[BRIEF] group_settings query failed:', e.message);
    }

    // Mark queue items as consumed
    await supabase
      .from('news_queue')
      .update({ consumed: true })
      .eq('consumed', false);

    return { success: true };
  } catch (e) {
    console.error('[BRIEF] Daily brief failed:', e.message);
    return { success: false, error: e.message };
  }
}

// ============================================
// SCHEDULER — 8am + 8pm UTC
// ============================================

function scheduleDailyBrief(bot) {
  const checkInterval = 60 * 1000;
  let lastBriefKey = null;

  setInterval(async () => {
    const now = new Date();
    const utcHour = now.getUTCHours();
    const utcMin = now.getUTCMinutes();
    const today = now.toISOString().split('T')[0];
    const briefKey = `${today}-${utcHour < 12 ? 'am' : 'pm'}`;

    // Post at 8:00 UTC and 20:00 UTC
    if ((utcHour === 8 || utcHour === 20) && utcMin === 0 && lastBriefKey !== briefKey) {
      lastBriefKey = briefKey;
      console.log(`[BRIEF] Posting ${utcHour === 8 ? 'morning' : 'evening'} brief...`);
      await postDailyBrief(bot);
    }
  }, checkInterval);

  console.log('[BRIEF] Scheduled daily briefs at 8:00 + 20:00 UTC');
}

// ============================================
// DATA HELPERS
// ============================================

async function getLatestQueueItem(type) {
  try {
    const { data } = await supabase
      .from('news_queue')
      .select('data, created_at')
      .eq('type', type)
      .order('created_at', { ascending: false })
      .limit(1)
      .single();

        if (!data) return null;

    // Check freshness — ignore data older than 24 hours
    const age = Date.now() - new Date(data.created_at).getTime();
    if (age > 24 * 60 * 60 * 1000) return null;

    // Parse data if it's a string
    if (typeof data.data === 'string') {
      try {
        data.data = JSON.parse(data.data);
      } catch (e) {
        console.warn('[BRIEF] Failed to parse data for type:', data.type || 'unknown');
        return null;
      }
    }

    return data;
  } catch (e) {
    console.warn('[BRIEF] queue item fetch failed:', e.message);
    return null;
  }
}
async function getRandomFact() {
  try {
    const { data: facts } = await supabase
      .from('news_queue')
      .select('data')
      .eq('type', 'did_you_know');
    if (!facts || facts.length === 0) return null;
    const pick = facts[Math.floor(Math.random() * facts.length)];
    let parsed = pick.data;
    if (typeof parsed === 'string') {
      try { parsed = JSON.parse(parsed); } catch (e) { return null; }
    }
    return { data: parsed };
  } catch (e) {
    console.warn('[BRIEF] random fact fetch failed:', e.message);
    return null;
  }
}
async function getTrendingTokens() {
  try {
    const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

    // Get vote counts per listing in last 24h
    const { data: listings } = await supabase
      .from('token_listings')
      .select('id, token_ticker, token_name, votes_today, votes_all_time')
      .in('status', ['active', 'low_score'])
      .order('votes_today', { ascending: false })
      .limit(5);

    if (!listings || listings.length === 0) return [];

    // Enrich with health data
    const result = [];
    for (const l of listings) {
      let score = null;
      let holders = null;
      let liquidity = null;
      try {
        const { data: health } = await supabase
          .from('token_health')
          .select('katapult_score, holder_count, liquidity_usd')
          .eq('listing_id', l.id)
          .single();
        if (health) {
          score = health.katapult_score;
          holders = health.holder_count;
          liquidity = health.liquidity_usd;
        }
      } catch (e) { console.warn('[BRIEF] trending health fetch:', e.message); }

      result.push({
        id: l.id,
        ticker: l.token_ticker,
        name: l.token_name,
        votes: l.votes_today || 0,
        votesAllTime: l.votes_all_time || 0,
        score,
        holders,
        liquidity,
      });
    }

    return result.filter(t => t.votes > 0 || t.votesAllTime > 0);
  } catch (e) {
    console.error('[BRIEF] Trending fetch error:', e.message);
    return [];
  }
}

async function getSponsoredSpotlight() {
  try {
    const { data: boost } = await supabase
      .from('boost_slots')
      .select(`
        listing_id,
        token_listings (
          id, token_ticker, token_name, votes_today, votes_all_time
        )
      `)
      .eq('active', true)
      .gt('expires_at', new Date().toISOString())
      .order('started_at', { ascending: false })
      .limit(1)
      .single();

    if (!boost || !boost.token_listings) return null;

    const listing = boost.token_listings;

    // Get health data
    let holders = null;
    let liquidity = null;
    try {
      const { data: health } = await supabase
        .from('token_health')
        .select('holder_count, liquidity_usd')
        .eq('listing_id', listing.id)
        .single();
      if (health) {
        holders = health.holder_count;
        liquidity = health.liquidity_usd;
      }
    } catch (e) { console.warn('[BRIEF] spotlight health fetch:', e.message); }

    return {
      ticker: listing.token_ticker,
      name: listing.token_name,
      votes: listing.votes_today || 0,
      holders,
      liquidity,
    };
  } catch (e) {
    console.warn('[BRIEF] spotlight fetch failed:', e.message);
    return null;
  }
}

// ============================================
// /news COMMAND — Toggle news in group
// ============================================

async function handleNewsToggle(bot, msg, args) {
  if (msg.chat.type === 'private') {
    return bot.sendMessage(msg.chat.id, '⚠️ /news is for group chats. Use @KatapultTrending for the news channel.');
  }

  // Check if user is admin
  try {
    const member = await bot.getChatMember(msg.chat.id, msg.from.id);
    if (!['administrator', 'creator'].includes(member.status)) {
      return bot.sendMessage(msg.chat.id, '⚠️ Only group admins can toggle news.');
    }
  } catch (e) {
    return bot.sendMessage(msg.chat.id, '⚠️ Could not verify admin status.');
  }

  const action = args[0]?.toLowerCase();

  if (action === 'on') {
    await supabase
      .from('group_settings')
      .upsert({
        group_chat_id: msg.chat.id,
        news_enabled: true,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'group_chat_id' });

    return bot.sendMessage(msg.chat.id,
      '✅ *Daily Brief enabled!*\n\nThis group will receive the Katapult Daily Brief at 8am and 8pm UTC.\n\nUse `/news off` to disable.',
      { parse_mode: 'Markdown' }
    );
  }

  if (action === 'off') {
    await supabase
      .from('group_settings')
      .upsert({
        group_chat_id: msg.chat.id,
        news_enabled: false,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'group_chat_id' });

    return bot.sendMessage(msg.chat.id, '❌ Daily Brief disabled for this group.');
  }

  // No args — show current status
  let enabled = false;
  try {
    const { data } = await supabase
      .from('group_settings')
      .select('news_enabled')
      .eq('group_chat_id', msg.chat.id)
      .single();
    enabled = data?.news_enabled || false;
  } catch (e) { console.warn('[BRIEF] news settings fetch:', e.message); }

  return bot.sendMessage(msg.chat.id,
    `📰 *Daily Brief: ${enabled ? 'ON ✅' : 'OFF ❌'}*\n\n` +
    `The Katapult Daily Brief delivers Solana market data, news, and trending tokens twice daily.\n\n` +
    `\`/news on\` — Enable\n` +
    `\`/news off\` — Disable`,
    { parse_mode: 'Markdown' }
  );
}

// ============================================
// FORMAT HELPERS
// ============================================

function formatPrice(n) {
  if (!n) return '—';
  if (n >= 10000) return Math.round(n).toLocaleString();
  if (n >= 100) return n.toFixed(0);
  if (n >= 1) return n.toFixed(2);
  return n.toFixed(4);
}

function formatChange(n) {
  if (n === null || n === undefined) return '—';
  const sign = n >= 0 ? '+' : '';
  return `${sign}${n.toFixed(1)}%`;
}

function formatNum(n) {
  if (!n) return '0';
  if (n >= 1000000000) return (n / 1000000000).toFixed(1) + 'B';
  if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
  return Math.round(n).toString();
}

// ============================================
// RAID BRIEF SECTION — per-group addendum
// ============================================

async function buildRaidBriefSection(groupChatId) {
  try {
    const { getGroupStreak, getRaidLeaderboard } = require('./raid-engine');

    const streak = await getGroupStreak(groupChatId);
    const leaders = await getRaidLeaderboard(groupChatId, 'weekly');
    const mvp = leaders[0];

    if (!streak && !mvp) return null;

    let section = '\n\n⚔️ <b>Raid Report</b>\n';

    if (streak >= 3) {
      section += `🔥 Raid streak: <b>${streak} days</b>`;
      if (streak === 7) section += ' — 1 week strong!';
      else if (streak === 14) section += ' — Two weeks!';
      else if (streak === 30) section += ' — LEGENDARY!';
      section += '\n';
    }

    if (mvp && mvp.weekly_xp > 0) {
      const name = mvp.username ? `@${mvp.username}` : mvp.user_id.slice(0, 8);
      section += `🏆 Weekly MVP: <b>${name}</b> (${mvp.weekly_xp} XP)\n`;
    }

    return section;
  } catch (e) {
    return null;
  }
}

module.exports = {
  generateDailyBrief,
  postDailyBrief,
  scheduleDailyBrief,
  handleNewsToggle,
};