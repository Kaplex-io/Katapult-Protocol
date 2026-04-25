// bot/services/subscription-cron.js
// Daily subscription check: expiry reminders + downgrade processing

const { supabase } = require('../lib/supabase');
const { PRICING, clearCache } = require('../lib/subscription');

/**
 * Start the subscription cron — runs daily at startup + every 24h
 */
function startSubscriptionCron(bot) {
  console.log('[SUB-CRON] Subscription cron started');

  // Run once on startup (delayed 30s to let bot connect)
  setTimeout(() => {
    runSubscriptionCheck(bot).catch(e => console.error('[SUB-CRON] Startup run failed:', e.message));
  }, 30000);

  // Run every 24 hours
  setInterval(() => {
    runSubscriptionCheck(bot).catch(e => console.error('[SUB-CRON] Scheduled run failed:', e.message));
  }, 24 * 60 * 60 * 1000);
}

async function runSubscriptionCheck(bot) {
  console.log('[SUB-CRON] Running subscription check...');
  await sendExpiryReminders(bot);
  await processExpiredSubscriptions(bot);
  console.log('[SUB-CRON] Complete');
}

// ─── Expiry Reminders ──────────────────────────────────────────────────────────

async function sendExpiryReminders(bot) {
  const now = Date.now();

  // 7-day reminders
  await sendRemindersForWindow(bot, now, 7, '⏰ Your subscription expires in 7 days!');
  // 3-day reminders
  await sendRemindersForWindow(bot, now, 3, '⚠️ Your subscription expires in 3 days!');
}

async function sendRemindersForWindow(bot, nowMs, daysOut, header) {
  const targetTime = nowMs + daysOut * 24 * 60 * 60 * 1000;
  const windowMs = 12 * 60 * 60 * 1000; // ±12 hours to avoid duplicate reminders

  const { data: subs } = await supabase
    .from('subscriptions')
    .select('*')
    .gt('expires_at', new Date(targetTime - windowMs).toISOString())
    .lt('expires_at', new Date(targetTime + windowMs).toISOString())
    .neq('tier', 'free');

  for (const sub of (subs || [])) {
    const renewAmount = sub.entity_type === 'group'
      ? PRICING.group[sub.tier]?.sol
      : PRICING.user[sub.tier]?.sol;

    const command = sub.entity_type === 'group' ? '/upgrade' : '/premium';

    const tierEmoji = sub.tier === 'premium' ? '👑' : '⭐';
    let features = '';
    if (sub.tier === 'premium') {
      features = sub.entity_type === 'group'
        ? '✅ 10 art gens/day per member\n✅ 4-tier buybot config\n✅ All 9 video scenes + Director mode\n✅ Full token gating (4 tiers)'
        : '✅ 30 art gens/day\n✅ All video scenes\n✅ Multi-ref collab art\n✅ No watermark';
    } else {
      features = sub.entity_type === 'group'
        ? '✅ 5 art gens/day per member\n✅ 3-tier buybot config\n✅ 5 video scenes\n✅ No watermark'
        : '✅ 15 art gens/day\n✅ No watermark\n✅ Video access';
    }

    const msg = `${header}\n\n` +
      `${tierEmoji} *${sub.tier.charAt(0).toUpperCase() + sub.tier.slice(1)}* — ${renewAmount} SOL/month\n\n` +
      `*Features you'll lose:*\n${features}\n\n` +
      `Renew now to keep everything: ${command}`;

    if (!sub.paid_by) continue;
    try {
      await bot.sendMessage(sub.paid_by, msg);
      console.log(`[SUB-CRON] Sent ${daysOut}-day reminder to ${sub.paid_by}`);
    } catch (err) {
      console.error(`[SUB-CRON] Failed to send reminder to ${sub.paid_by}:`, err.message);
    }
  }
}

// ─── Downgrade Processing ──────────────────────────────────────────────────────

async function processExpiredSubscriptions(bot) {
  // 3-day grace period: only downgrade subs that expired MORE than 3 days ago
  const graceCutoff = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);

  const { data: expired } = await supabase
    .from('subscriptions')
    .select('*')
    .lt('expires_at', graceCutoff.toISOString())
    .neq('tier', 'free');

  for (const sub of (expired || [])) {
    console.log(`[SUB-CRON] Downgrading ${sub.entity_type} ${sub.entity_id} from ${sub.tier} to free`);

    const previousTier = sub.tier;

    // Set to free
    await supabase
      .from('subscriptions')
      .update({ tier: 'free', updated_at: new Date().toISOString() })
      .eq('id', sub.id);

    // Log to history
    await supabase
      .from('subscription_history')
      .insert({
        entity_type: sub.entity_type,
        entity_id: sub.entity_id,
        tier: 'free',
        previous_tier: previousTier,
        action: 'expire',
        paid_by: sub.paid_by,
      });

    clearCache(sub.entity_type, sub.entity_id);

    // Announce downgrade in group
    if (sub.entity_type === 'group') {
      try {
        const { announceUpgrade } = require('../lib/upgrade-announcer');
        await announceUpgrade(bot, sub.entity_id, 'free', previousTier, 'payment');
      } catch (e) { console.warn('[SUB-CRON] downgrade announcement failed:', e.message); }
    }

    // Apply downgrade effects for groups
    if (sub.entity_type === 'group') {
      try {
        await supabase
          .from('token_art_config')
          .update({ rotating_pool: false })
          .eq('chat_id', sub.entity_id);
      } catch (e) { console.warn('[SUB-CRON] rotating pool disable failed:', e.message); }
    }

    // Notify the payer with win-back offer
    if (!sub.paid_by) continue;
    const command = sub.entity_type === 'group' ? '/upgrade' : '/premium';
    const tierEmoji = previousTier === 'premium' ? '👑' : '⭐';
    let lostFeatures = '';
    if (previousTier === 'premium') {
      lostFeatures = sub.entity_type === 'group'
        ? '❌ 4-tier buybot → 2-tier\n❌ All video scenes → highest tier only\n❌ 100 art pool slots → 4\n❌ Token gating disabled'
        : '❌ 30 art/day → 0 personal gens\n❌ All video scenes → locked\n❌ Multi-ref art → locked';
    } else {
      lostFeatures = sub.entity_type === 'group'
        ? '❌ 3-tier buybot → 2-tier\n❌ 5 video scenes → highest tier only\n❌ 20 art pool slots → 4'
        : '❌ 15 art/day → 0 personal gens\n❌ Video access → locked';
    }

    try {
      await bot.sendMessage(sub.paid_by,
        `😔 *Your ${tierEmoji} ${previousTier} subscription has expired.*\n\n` +
        `*What changed:*\n${lostFeatures}\n\n` +
        `Your saved art and videos are preserved — renew anytime.\n\n` +
        `💎 Renew now: ${command}`,
        { parse_mode: 'Markdown' }
      );
    } catch (err) {
      console.error(`[SUB-CRON] Failed to send expiry notice to ${sub.paid_by}:`, err.message);
    }
  }
}

module.exports = { startSubscriptionCron };
