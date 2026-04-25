// api/gate/verify.js
// POST endpoint called by the verification frontend
// Receives: wallet address, signed message, telegram user info
// Returns: verification result (tier, balance, success/fail)

const { createClient } = require('@supabase/supabase-js');
const { getAdapter } = require('../../bot/lib/chains');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

const TIER_EMOJI = { 1: '🥉', 2: '🥈', 3: '🥇', 4: '💎' };

module.exports = async function handler(req, res) {
  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const { walletAddress, signature, message, listingId, chatId, telegramUserId, chain } = req.body;

    if (!walletAddress || !signature || !message || !listingId || !chatId || !telegramUserId) {
      return res.status(400).json({ error: 'Missing required fields.' });
    }

    // Look up chain — prefer explicit body param, fall back to the listing's chain column
    const { data: listing } = await supabase
      .from('token_listings')
      .select('chain')
      .eq('id', listingId)
      .single();
    const resolvedChain = (chain || listing?.chain || 'solana').toLowerCase();
    const adapter = getAdapter(resolvedChain);

    // 1. Verify the signature
    const isValid = adapter.verifySignature(message, signature, walletAddress);
    if (!isValid) {
      return res.status(401).json({ error: 'Invalid signature. Wallet verification failed.' });
    }

    // 2. Get gate config
    const { data: config, error: configErr } = await supabase
      .from('gate_config')
      .select('*')
      .eq('listing_id', listingId)
      .eq('chat_id', chatId)
      .eq('enabled', true)
      .single();

    if (configErr || !config) {
      return res.status(404).json({ error: 'Token gating is not enabled for this group.' });
    }

    // 3. Check token balance
    const balance = await adapter.getTokenBalance(walletAddress, config.token_address);

    // 4. Determine tier
    let tier = 0;
    let tierName = 'Below threshold';
    for (let t = config.tiers_active; t >= 1; t--) {
      const threshold = parseFloat(config[`tier${t}_threshold`]) || 0;
      if (balance >= threshold) {
        tier = t;
        tierName = config[`tier${t}_name`] || `Tier ${t}`;
        break;
      }
    }

    if (tier === 0) {
      return res.status(200).json({
        success: false,
        message: `Insufficient holdings. You have ${balance.toLocaleString()} tokens. Need at least ${Number(config.tier1_threshold).toLocaleString()}.`,
        balance,
        required: parseFloat(config.tier1_threshold),
      });
    }

    // 5. Upsert verification record
    const { data: verification } = await supabase
      .from('gate_verifications')
      .upsert({
        gate_config_id: config.id,
        listing_id: listingId,
        chat_id: chatId,
        telegram_user_id: telegramUserId,
        wallet_address: walletAddress,
        signature,
        token_balance: balance,
        current_tier: tier,
        tier_name: tierName,
        verified: true,
        verified_at: new Date().toISOString(),
        last_checked_at: new Date().toISOString(),
        check_count: 1,
        revoked: false,
      }, { onConflict: 'chat_id,telegram_user_id' })
      .select()
      .single();

    // 6. Log
    await supabase.from('gate_verification_logs').insert({
      verification_id: verification?.id,
      chat_id: chatId,
      telegram_user_id: telegramUserId,
      wallet_address: walletAddress,
      action: 'verified',
      new_tier: tier,
      token_balance: balance,
    });

    // 7. Unmute user via Telegram Bot API
    const BOT_TOKEN = process.env.BOT_TOKEN;
    try {
      await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/restrictChatMember`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          user_id: parseInt(telegramUserId),
          permissions: {
            can_send_messages: true,
            can_send_media_messages: true,
            can_send_polls: true,
            can_send_other_messages: true,
            can_add_web_page_previews: true,
            can_invite_users: true,
          },
        }),
      });

      await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: `${TIER_EMOJI[tier] || ''} <b>Verified!</b> Welcome aboard as <b>${tierName}</b> 🎉`,
          parse_mode: 'HTML',
        }),
      });
    } catch (err) {
      console.error('[GATE-API] Telegram API error:', err.message);
    }

    return res.status(200).json({
      success: true,
      tier,
      tierName,
      balance,
      message: `Welcome! You're verified as ${tierName}.`,
    });

  } catch (err) {
    console.error('[GATE-API] Error:', err);
    return res.status(500).json({ error: 'Verification failed. Please try again.' });
  }
};

