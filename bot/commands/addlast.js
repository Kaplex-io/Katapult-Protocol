// bot/commands/addlast.js
// /addlast — Admin command to add the most recent art card to the vote pool

const { supabase } = require('../lib/supabase');

async function handleAddLast(bot, msg) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;

  // Check admin
  try {
    const member = await bot.getChatMember(chatId, userId);
    if (!['administrator', 'creator'].includes(member.status)) {
      return bot.sendMessage(chatId, '⚠️ Admin only command.');
    }
  } catch (e) {
    return bot.sendMessage(chatId, '⚠️ Could not verify admin status.');
  }

  // Find group's registered token
  const { data: listing } = await supabase
    .from('token_listings')
    .select('id, token_ticker')
    .eq('group_chat_id', chatId.toString())
    .single();

  if (!listing) {
    return bot.sendMessage(chatId, '⚠️ No token registered for this group. Use /add first.');
  }

  const ticker = listing.token_ticker;

  // Find most recent promo card for this token (not yet in vote pool)
  const { data: lastCard, error } = await supabase
    .from('promo_cards')
    .select('id, in_vote_pool')
    .eq('listing_id', listing.id)
    .order('created_at', { ascending: false })
    .limit(1)
    .single();

  if (error || !lastCard) {
    return bot.sendMessage(chatId, `⚠️ No recent art found for $${ticker}. Generate one with /art first.`);
  }

  if (lastCard.in_vote_pool) {
    return bot.sendMessage(chatId, `⚠️ The most recent card for $${ticker} is already in the vote pool.`);
  }

  // Check pool capacity
  const { getGroupTier, getArtPoolLimit } = require('../lib/subscription');
  const groupTier = await getGroupTier(chatId);
  const maxPool = getArtPoolLimit(groupTier);
  const { count: currentPool } = await supabase
    .from('promo_cards')
    .select('*', { count: 'exact', head: true })
    .eq('listing_id', listing.id)
    .eq('card_type', 'art_command')
    .eq('in_vote_pool', true);

  if ((currentPool || 0) >= maxPool) {
    const upgradeNote = groupTier === 'free' ? ' /upgrade to expand.' : '';
    return bot.sendMessage(chatId, `⚠️ Pool is full (${currentPool}/${maxPool}).${upgradeNote} Use /art manage to swap.`);
  }

  // Add to vote pool
  const { error: updateError } = await supabase
    .from('promo_cards')
    .update({
      in_vote_pool: true,
      added_to_pool_at: new Date().toISOString(),
    })
    .eq('id', lastCard.id);

  if (updateError) {
    console.error('[ADDLAST] Update error:', updateError.message);
    return bot.sendMessage(chatId, '⚠️ Failed to add card to vote pool. Try again.');
  }

  return bot.sendMessage(chatId, `✅ Last art card added to vote pool for $${ticker}! 🔥`);
}

module.exports = { handleAddLast };
