// bot/commands/score.js
// /score TICKER — run health check and show Katapult Score breakdown

const { supabase } = require('../lib/supabase');
const { scoreToken } = require('../services/scoring');
const { chainDisplayName } = require('../lib/chains');
const { getAdapter } = require('../adapters/telegram/singleton');
const { chan, asInteraction, compatActionsFromInlineKeyboard, guildFromChat, userFromId } = require('../adapters/telegram/compat');

async function handleScore(bot, msg, ticker) {
  // Defensive: ensure ticker is always a string (may receive match array from wrappers)
  if (ticker && typeof ticker !== 'string') ticker = String(ticker);
  const chatId = msg.chat.id;

  if (!ticker) {
    return getAdapter().sendAnnouncement(chan(chatId), { text: '📊 Usage: `/score TICKER`\n\nExample: `/score BONK`', raw: true });
  }

  ticker = ticker.toUpperCase().replace(/@\S+/g, '').trim();

  // Find the token
  const { data: listing, error } = await supabase
    .from('token_listings')
    .select('id, token_ticker, token_name, contract_address, chain')
    .ilike('token_ticker', ticker)
    .eq('status', 'active')
    .limit(1)
    .single();

  if (error || !listing) {
    return getAdapter().sendAnnouncement(chan(chatId), { text: `❌ Token *${ticker}* not found. Submit it first with /submit.`, raw: true });
  }

  // Send "analyzing" message
  const chainName = chainDisplayName(listing.chain || 'solana');
  const loadResult = await getAdapter().sendAnnouncement(chan(chatId), { text: `🔍 Analyzing *$${listing.token_ticker}* on ${chainName}...\n_Checking GoPlus security, DexScreener..._`, raw: true });
  const loadMsgId = loadResult.messageId;

  try {
    // Check bonding status first
    const { data: bondCheck } = await supabase
      .from('token_listings')
      .select('bonding_status')
      .eq('id', listing.id)
      .single();

    // Run the scoring engine (returns null for pre-bond)
    const result = await scoreToken(listing.contract_address, listing.id, listing.chain);

    // Unsupported chain — show "coming soon" message
    if (result && result.score === null) {
      return getAdapter().editMessage(chan(chatId), loadMsgId, {
        text: `${result.message}\n\n*$${listing.token_ticker}* is on ${listing.chain || 'an unsupported chain'}. Scoring data sources are being integrated.`,
        raw: true,
      });
    }

    // Pre-bond display
    if (!result || bondCheck?.bonding_status === 'prebond') {
      // Fetch basic metrics from DexScreener directly
      let price = 'N/A', fdv = 'N/A', vol = '0', holders = 'Unknown';
      try {
        const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${listing.contract_address}`);
        const json = await res.json();
        const pair = json.pairs?.[0];
        if (pair) {
          price = pair.priceUsd ? `$${parseFloat(pair.priceUsd).toFixed(6)}` : 'N/A';
          fdv = pair.fdv ? `$${Math.round(pair.fdv).toLocaleString()}` : 'N/A';
          vol = pair.volume?.h24 ? `$${Math.round(pair.volume.h24).toLocaleString()}` : '$0';
        }
      } catch (e) { console.warn('[SCORE] DexScreener fetch failed:', e.message); }

      let text = `⏳ *$${listing.token_ticker} — Bonding Phase*\n\n`;
      text += `This token is still on PumpFun's bonding curve.\n`;
      text += `Health scoring begins after graduation to Raydium.\n\n`;
      text += `📊 *Current Metrics:*\n`;
      text += `  Price: ${price}\n`;
      text += `  FDV: ${fdv}\n`;
      text += `  24h Vol: ${vol}\n`;
      text += `  Holders: ${holders}\n\n`;
      text += `🔔 We'll notify this group when $${listing.token_ticker} graduates.\n`;
      text += `   Run /score again anytime to check status.`;

      return getAdapter().editMessage(chan(chatId), loadMsgId, { text, raw: true });
    }

    // Build the response
    const s = result.score;
    const d = result.data;
    const b = result.breakdown;

    // Score emoji
    let scoreEmoji = '🔴';
    if (s >= 80) scoreEmoji = '🟢';
    else if (s >= 60) scoreEmoji = '🟡';
    else if (s >= 40) scoreEmoji = '🟠';

    // Badge
    let badgeText = '';
    if (result.badge === 'gold') badgeText = ' 🏆 GOLD';
    else if (result.badge === 'verified') badgeText = ' ✅ VERIFIED';

    // Score bar
    const filled = Math.round(s / 10);
    const bar = '█'.repeat(filled) + '░'.repeat(10 - filled);

    let text = `${scoreEmoji} *KATAPULT SCORE: ${s}/100*${badgeText}\n`;
    text += `${bar}\n\n`;
    text += `*$${listing.token_ticker}* — ${listing.token_name || 'Unknown'}\n\n`;

    text += `*📊 Breakdown:*\n`;
    text += `💧 Liquidity: ${b.liquidity}/20 — ${b._liquidity_raw}\n`;
    text += `🔑 Mint renounced: ${b.mint_renounced}/15 — ${d.mint_renounced ? '✅ Yes' : '❌ No'}\n`;
    text += `❄️ Freeze renounced: ${b.freeze_renounced}/10 — ${d.freeze_renounced ? '✅ Yes' : '❌ No'}\n`;
    text += `👥 Holder spread: ${b.holder_distribution}/15 — ${b._holder_dist_raw}\n`;
    text += `📈 Holder count: ${b.holder_count}/10 — ${b._holder_count_raw}\n`;
    text += `⏰ Token age: ${b.token_age}/10 — ${b._age_raw}\n`;
    text += `📊 Volume ratio: ${b.volume_ratio}/10 — ${b._volume_raw}\n`;
    text += `🔓 Sellability: ${b.sellability}/5 — ${b._sell_raw}\n`;
    text += `🔐 LP status: ${b.lp_status}/5 — ${b._lp_raw}\n`;

    // Honeypot warning
    if (d.honeypot) {
      text += `\n🚨 *WARNING: Honeypot detected!*\n`;
    }

    text += `\n_Score powered by GoPlus + DexScreener + Helius_`;
    text += `\n_Run /score again anytime to refresh._`;

    const scoreKb = [
          [
            { text: '🗳 Vote', callback_data: `vote_${listing.id}` },
            { text: '🎨 Art', callback_data: `artmenu_${listing.token_ticker}` },
          ],
          [
            { text: '📋 Leaderboard', callback_data: 'leaderboard_today' },
            { text: '🔥 Boost', callback_data: `boost_tier:${listing.token_ticker}:0.3` },
          ],
        ];
    await getAdapter().editMessage(chan(chatId), loadMsgId, { text, raw: true, actions: compatActionsFromInlineKeyboard(scoreKb) });

  } catch (err) {
    console.error('Score command error:', err);
    await getAdapter().editMessage(chan(chatId), loadMsgId, { text: `❌ Error scoring *$${listing.token_ticker}*. Try again in a moment.`, raw: true });
  }
}

module.exports = { handleScore };