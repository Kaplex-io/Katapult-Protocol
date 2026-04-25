// bot/services/ad-engine.js
// Katapult Ad Engine — pricing tiers, slot management, active ad queries

const { supabase } = require('../lib/supabase');

// Slot types and base pricing
const SLOT_TYPES = {
  vote_button: {
    name: 'Vote Card Button',
    emoji: '🗳',
    desc: 'Your ad button appears on ALL vote cards',
    baseSol: 0.05,
    defaultHours: 24,
  },
  brief_spotlight: {
    name: 'Daily Brief Spotlight',
    emoji: '📰',
    desc: 'Featured in the next Daily Brief (8am or 8pm UTC)',
    baseSol: 0.1,
    defaultHours: 12, // covers one brief cycle
  },
  channel_promo: {
    name: 'Channel Promo Post',
    emoji: '📢',
    desc: 'Standalone promo posted to @KatapultTrending',
    baseSol: 0.15,
    defaultHours: 1, // one-time post
  },
};

// Price multiplier based on active listing count
async function getPriceMultiplier() {
  try {
    const { count } = await supabase
      .from('token_listings')
      .select('*', { count: 'exact', head: true })
      .in('status', ['active', 'low_score']);
    const n = count || 0;
    if (n >= 500) return 8;
    if (n >= 200) return 4;
    if (n >= 50) return 2;
    return 1;
  } catch (e) {
    return 1;
  }
}

async function getSlotPrice(slotType) {
  const slot = SLOT_TYPES[slotType];
  if (!slot) return null;
  const multiplier = await getPriceMultiplier();
  return {
    ...slot,
    sol: +(slot.baseSol * multiplier).toFixed(4),
    multiplier,
  };
}

async function getAllPrices() {
  const multiplier = await getPriceMultiplier();
  const result = {};
  for (const [key, slot] of Object.entries(SLOT_TYPES)) {
    result[key] = {
      ...slot,
      sol: +(slot.baseSol * multiplier).toFixed(4),
      multiplier,
    };
  }
  return result;
}

// Check if a slot type currently has an active ad
async function getActiveSlot(slotType) {
  try {
    const { data } = await supabase
      .from('ad_slots')
      .select('*, token_listings(token_ticker, token_name)')
      .eq('slot_type', slotType)
      .eq('status', 'active')
      .gt('expires_at', new Date().toISOString())
      .order('expires_at', { ascending: false })
      .limit(1)
      .single();
    return data || null;
  } catch (e) {
    return null;
  }
}

// Get the next available start time for a slot type
async function getNextAvailableTime(slotType) {
  const active = await getActiveSlot(slotType);
  if (!active) return new Date(); // available now

  // Check queue
  const { data: queued } = await supabase
    .from('ad_slots')
    .select('expires_at')
    .eq('slot_type', slotType)
    .in('status', ['active', 'queued'])
    .order('expires_at', { ascending: false })
    .limit(1);

  if (queued && queued.length > 0) {
    return new Date(queued[0].expires_at);
  }
  return new Date(active.expires_at);
}

// Purchase a slot — create pending ad
async function purchaseSlot(slotType, listingId, buyerTelegramId, label, url) {
  const price = await getSlotPrice(slotType);
  if (!price) return { error: 'Invalid slot type' };

  const nextAvailable = await getNextAvailableTime(slotType);
  const isQueued = nextAvailable > new Date();
  const startsAt = nextAvailable;
  const expiresAt = new Date(startsAt.getTime() + price.defaultHours * 60 * 60 * 1000);

  const { data, error } = await supabase.from('ad_slots').insert({
    slot_type: slotType,
    listing_id: listingId,
    buyer_telegram_id: String(buyerTelegramId),
    advertiser_telegram_id: buyerTelegramId,
    label: label || null,
    url: url || null,
    amount_sol: price.sol,
    status: 'pending',
    started_at: startsAt.toISOString(),
    expires_at: expiresAt.toISOString(),
    active: false,
  }).select('id').single();

  if (error) return { error: error.message };

  return {
    id: data.id,
    slotType,
    price: price.sol,
    startsAt,
    expiresAt,
    isQueued,
    waitHours: isQueued ? Math.round((nextAvailable - Date.now()) / (1000 * 60 * 60)) : 0,
  };
}

// Confirm payment — activate the ad
async function confirmPayment(adSlotId, txHash) {
  const { data: slot, error: fetchErr } = await supabase
    .from('ad_slots')
    .select('*')
    .eq('id', adSlotId)
    .single();

  if (fetchErr || !slot) return { error: 'Ad slot not found' };
  if (slot.status === 'active') return { error: 'Already active' };

  const now = new Date();
  const startsAt = new Date(slot.started_at);
  const isReady = startsAt <= now;

  const { error } = await supabase
    .from('ad_slots')
    .update({
      tx_hash: txHash,
      status: isReady ? 'active' : 'queued',
      active: isReady,
      started_at: isReady ? now.toISOString() : slot.started_at,
      expires_at: slot.expires_at,
    })
    .eq('id', adSlotId);

  if (error) return { error: error.message };

  return {
    activated: isReady,
    queued: !isReady,
    slot,
  };
}

// Activate queued ads when their time comes (run on cron)
async function activateQueuedAds() {
  const now = new Date().toISOString();
  const { data: ready } = await supabase
    .from('ad_slots')
    .select('id, started_at, expires_at')
    .eq('status', 'queued')
    .lte('started_at', now);

  if (!ready || ready.length === 0) return 0;

  let activated = 0;
  for (const slot of ready) {
    await supabase
      .from('ad_slots')
      .update({ status: 'active', active: true })
      .eq('id', slot.id);
    activated++;
  }
  return activated;
}

// Expire old ads (run on cron)
async function expireOldAds() {
  const now = new Date().toISOString();
  const { data } = await supabase
    .from('ad_slots')
    .update({ status: 'expired', active: false })
    .eq('status', 'active')
    .lte('expires_at', now)
    .select('id');
  return data?.length || 0;
}

// Get active ad for vote card button (used by vote.js)
async function getActiveVoteButtonAd() {
  return getActiveSlot('vote_button');
}

// Get active spotlight for daily brief
async function getActiveBriefSpotlight() {
  return getActiveSlot('brief_spotlight');
}

module.exports = {
  SLOT_TYPES,
  getSlotPrice,
  getAllPrices,
  getActiveSlot,
  getNextAvailableTime,
  purchaseSlot,
  confirmPayment,
  activateQueuedAds,
  expireOldAds,
  getActiveVoteButtonAd,
  getActiveBriefSpotlight,
};