// bot/lib/upgrade-announcer.js
// Fires celebration or downgrade message in group chat on tier change

const { supabase } = require('./supabase');

async function announceUpgrade(bot, chatId, newTier, previousTier, source) {
  if (newTier === previousTier) return;

  const tierEmoji = { free: '🆓', standard: '⭐', premium: '👑' };
  const emoji = tierEmoji[newTier] || '🆓';

  // Get the token ticker for this group
  let ticker = 'your community';
  try {
    const { data: listing } = await supabase
      .from('token_listings')
      .select('token_ticker')
      .eq('group_chat_id', String(chatId))
      .in('status', ['active', 'low_score'])
      .limit(1)
      .single();
    if (listing) ticker = listing.token_ticker;
  } catch (e) { console.warn('[UPGRADE-ANNOUNCER] ticker lookup failed:', e.message); }

  if (newTier === 'free') {
    // Downgrade message (gentler)
    try {
      await bot.sendMessage(chatId,
        `ℹ️ $${ticker} subscription has expired.\n\n` +
        `Your existing art and settings are preserved.\n` +
        `Some features are now limited. /upgrade to reactivate.`
      );
    } catch (e) { console.warn('[UPGRADE-ANNOUNCER] downgrade message send failed:', e.message); }
    return;
  }

  let unlockText = '';
  if (newTier === 'standard') {
    unlockText = [
      '✅ 15+ new art themes unlocked',
      '✅ Video buy alerts (6 scenes)',
      '✅ /video — 10 AI video credits/week',
      '✅ Scene picker + camera control',
      '✅ Art pool expanded to 20/tier',
      '✅ Watermark removed',
    ].join('\n');
  }
  if (newTier === 'premium') {
    unlockText = [
      '✅ All 30+ art themes unlocked',
      '✅ /video — 30 AI video credits/week (all 9 scenes)',
      '✅ Milestone celebration cards',
      '✅ Collab & partnership art',
      '✅ Director mode + full camera control',
      '✅ Art pool expanded to 100/tier',
    ].join('\n');
  }

  const sourceText = {
    payment: 'Admin subscription',
    boost: 'Community boost',
    manual: 'Katapult team',
  }[source] || 'Upgrade';

  try {
    await bot.sendMessage(chatId,
      `🎉 $${ticker} upgraded to ${emoji} ${newTier.toUpperCase()}!\n\n` +
      `${unlockText}\n\n` +
      `Upgraded by: ${sourceText}\n` +
      `Full details: /groupstatus`
    );
  } catch (e) {
    console.error('[ANNOUNCE] Failed to send upgrade message:', e.message);
  }
}

module.exports = { announceUpgrade };
