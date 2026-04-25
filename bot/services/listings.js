const { supabase } = require('../lib/supabase');

async function submitToken({ telegramUserId, tokenName, tokenTicker, contractAddress, chain = 'solana', telegramUrl, twitterUrl, websiteUrl, groupChatId, submittedFrom = 'group' }) {
  // Require group association — no orphan listings
  if (!groupChatId) {
    return { error: 'A group must be associated with this listing. Run /submit in a group or provide a group ID.' };
  }

  // check for duplicate contract
  const { data: existing } = await supabase
    .from('token_listings')
    .select('id, token_ticker')
    .eq('contract_address', contractAddress)
    .single();

  if (existing) {
    return { error: `This contract is already listed as $${existing.token_ticker}` };
  }

  const { data, error } = await supabase
    .from('token_listings')
    .insert({
      telegram_user_id: telegramUserId,
      token_name: tokenName,
      token_ticker: tokenTicker.toUpperCase(),
      contract_address: contractAddress,
      chain,
      group_chat_id: groupChatId || null,
      telegram_url: telegramUrl || null,
      twitter_url: twitterUrl || null,
      website_url: websiteUrl || null,
    })
    .select()
    .single();

  if (error) {
    console.error('Error submitting token:', error);
    return { error: 'Failed to submit token. Try again.' };
  }

  // increment user's tokens_listed count
  const { data: usr } = await supabase
    .from('users')
    .select('tokens_listed')
    .eq('telegram_user_id', telegramUserId)
    .single();

  if (usr) {
    await supabase
      .from('users')
      .update({ tokens_listed: (usr.tokens_listed || 0) + 1 })
      .eq('telegram_user_id', telegramUserId);
  }

  return { data };
}

async function getListingByTicker(ticker) {
  const { data } = await supabase
    .from('token_listings')
    .select('*, token_health(*)')
    .eq('token_ticker', ticker.toUpperCase())
    .single();
  return data;
}

async function getListingByContract(contractAddress) {
  const { data } = await supabase
    .from('token_listings')
    .select('*, token_health(*)')
    .eq('contract_address', contractAddress)
    .single();
  return data;
}

async function getListingsByGroup(groupChatId) {
  const { data } = await supabase
    .from('token_listings')
    .select('id, token_name, token_ticker, votes_today, votes_all_time, status')
    .eq('group_chat_id', String(groupChatId))
    .in('status', ['active', 'low_score'])
    .order('votes_today', { ascending: false });
  return data || [];
}

async function getLeaderboard(type = 'today', limit = 10) {
  if (type === 'alltime') {
    const { data } = await supabase
      .from('token_listings')
      .select('id, token_name, token_ticker, contract_address, votes_today, votes_all_time, badge, token_health(katapult_score)')
      .in('status', ['active', 'low_score'])
      .order('votes_all_time', { ascending: false })
      .limit(limit);
    return data || [];
  }

  // Rolling 24h — count votes from last 24 hours per listing
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  const { data: voteCounts } = await supabase
    .rpc('get_rolling_24h_votes', { since_time: since, result_limit: limit });

  if (!voteCounts || voteCounts.length === 0) {
    // Fallback to votes_today if RPC not available
    const { data } = await supabase
      .from('token_listings')
      .select('id, token_name, token_ticker, contract_address, votes_today, votes_all_time, badge, token_health(katapult_score)')
      .in('status', ['active', 'low_score'])
      .order('votes_today', { ascending: false })
      .limit(limit);
    return data || [];
  }

  // Enrich with listing data
  const listingIds = voteCounts.map(v => v.listing_id);
  const { data: listings } = await supabase
    .from('token_listings')
    .select('id, token_name, token_ticker, contract_address, votes_today, votes_all_time, badge, token_health(katapult_score)')
    .in('id', listingIds)
    .in('status', ['active', 'low_score']);

  if (!listings) return [];

  // Merge vote counts and sort
  const listingMap = new Map(listings.map(l => [l.id, l]));
  const result = voteCounts
    .filter(v => listingMap.has(v.listing_id))
    .map(v => ({
      ...listingMap.get(v.listing_id),
      votes_24h: v.vote_count,
      votes_today: v.vote_count, // override votes_today with rolling count for display
    }));

  return result;
}

async function getBoostedListings() {
  const now = new Date().toISOString();

  const { data } = await supabase
    .from('boost_slots')
    .select('*, token_listings(token_name, token_ticker, votes_today, badge)')
    .eq('active', true)
    .gt('expires_at', now)
    .order('started_at', { ascending: true });

  return data || [];
}

async function getListingById(id) {
  const { data } = await supabase
    .from('token_listings')
    .select('*')
    .eq('id', id)
    .single();
  return data;
}

async function removeListing(listingId) {
  // Fetch listing details needed for non-listing_id FK tables
  const { data: listing } = await supabase
    .from('token_listings')
    .select('contract_address, group_chat_id')
    .eq('id', listingId)
    .single();

  // Delete all FK-dependent data first (order doesn't matter, all point to listing_id)
  await supabase.from('promo_cards').delete().eq('listing_id', listingId);
  await supabase.from('buy_card_pool').delete().eq('listing_id', listingId);
  await supabase.from('token_health').delete().eq('listing_id', listingId);
  await supabase.from('votes').delete().eq('listing_id', listingId);
  await supabase.from('payments').delete().eq('listing_id', listingId);
  await supabase.from('daily_snapshots').delete().eq('listing_id', listingId);
  await supabase.from('boost_slots').delete().eq('listing_id', listingId);
  await supabase.from('art_usage').delete().eq('listing_id', listingId);
  await supabase.from('art_generation_log').delete().eq('listing_id', listingId);
  await supabase.from('ad_slots').delete().eq('listing_id', listingId);

  // Delete buybot data keyed by contract_address + group_id
  if (listing?.contract_address && listing?.group_chat_id) {
    await supabase.from('buybot_config').delete()
      .eq('token_address', listing.contract_address)
      .eq('group_id', String(listing.group_chat_id));
    await supabase.from('buy_events').delete()
      .eq('token_address', listing.contract_address)
      .eq('group_id', String(listing.group_chat_id));
  }

  // Delete the listing itself
  const { error } = await supabase
    .from('token_listings')
    .delete()
    .eq('id', listingId);

  if (error) {
    console.error('[LISTINGS] Remove failed:', error.message);
    return { error: 'Failed to remove listing.' };
  }

  return { success: true };
}

module.exports = {
  submitToken,
  getListingByTicker,
  getListingByContract,
  getListingById,
  getListingsByGroup,
  getLeaderboard,
  getBoostedListings,
  removeListing,
};