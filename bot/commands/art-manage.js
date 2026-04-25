// bot/commands/art-manage.js
// /art manage — Admin manages vote card art pool
// DM-based browser for art_backgrounds and promo_cards
// Browse, add/remove from pool, download, delete — context-aware UX

const { supabase } = require('../lib/supabase');
const { getGroupTier, getArtPoolLimit, canUseFeature } = require('../lib/subscription');

// Active sessions: key = `${userId}` → { type, items, index, chatId, listingId, removed, lastMsgId }
const sessions = new Map();

// ================================================================
// /art manage — Entry point
// ================================================================

async function handleArtManage(bot, msg) {
  const chatId = msg.chat.id;
  const userId = msg.from.id.toString();
  const isGroup = msg.chat.type === 'group' || msg.chat.type === 'supergroup';

  if (!isGroup) {
    return bot.sendMessage(chatId, '⚠️ `/art manage` only works in group chats.', { parse_mode: 'Markdown' });
  }

  // Admin check
  const admins = await bot.getChatAdministrators(chatId);
  const isAdmin = admins.some((a) => a.user.id.toString() === userId);
  if (!isAdmin) {
    return bot.sendMessage(chatId, '⛔ Only admins can manage vote card art.');
  }

  // Get listing for this group
  const { data: listing } = await supabase
    .from('token_listings')
    .select('id, token_ticker')
    .eq('group_chat_id', chatId.toString())
    .in('status', ['active', 'low_score'])
    .single();

  if (!listing) {
    return bot.sendMessage(chatId, '❌ No token listed for this group.');
  }

  // Count promo cards: total, in pool, and pool art_command only
  const { count: totalPromo } = await supabase
    .from('promo_cards')
    .select('*', { count: 'exact', head: true })
    .eq('listing_id', listing.id);

  const { count: poolCount } = await supabase
    .from('promo_cards')
    .select('*', { count: 'exact', head: true })
    .eq('listing_id', listing.id)
    .eq('in_vote_pool', true);

  const customCount = poolCount || 0;

  // Pool size limit — only custom art counts against limit
  const grpTier = await getGroupTier(chatId);
  const maxPool = getArtPoolLimit(grpTier);
  const poolFull = (customCount || 0) >= maxPool;
  const hasRotation = canUseFeature(grpTier, 'rotating_pool');
  let poolStatus;
  if (poolFull && !hasRotation) {
    poolStatus = `📦 Custom art: <b>${customCount}/${maxPool}</b> ⚠️ FULL — /upgrade for more`;
  } else if (poolFull && hasRotation) {
    poolStatus = `📦 Custom art: <b>${customCount}/${maxPool}</b> (rotating — oldest replaced)`;
  } else {
    poolStatus = `📦 Custom art: <b>${customCount || 0}/${maxPool}</b>`;
  }

  // Query hot list — cards with fires not in pool
  const { data: hotCards } = await supabase
    .from('promo_cards')
    .select('id, hearts, creator_username')
    .eq('listing_id', listing.id)
    .eq('card_type', 'art_command')
    .eq('in_vote_pool', false)
    .gt('hearts', 0)
    .order('hearts', { ascending: false })
    .limit(5);

  let hotListText = '';
  if (hotCards && hotCards.length > 0) {
    hotListText = '\n🔥 <b>Hot List</b> — cards with fires waiting:\n';
    for (const hc of hotCards) {
      const creator = hc.creator_username ? ` by @${hc.creator_username}` : '';
      hotListText += `  🔥 ${hc.hearts} fires${creator}\n`;
    }
    if (poolFull && grpTier === 'free') {
      hotListText += '\n💡 /upgrade to Standard for 20 pool slots, or Premium for 100.';
    }
  }

  try {
    await bot.sendMessage(userId,
      `🎨 <b>Vote Card Art Manager — $${listing.token_ticker}</b>\n\n` +
      `${poolStatus}\n` +
      `🖼 In vote rotation: <b>${poolCount || 0}</b>` +
      `${hotListText}\n\n` +
      `Browse your art cards:`,
      {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [
              { text: `🖼 Art Cards (${totalPromo || 0})`, callback_data: `artmanage:browse:promo:${listing.id}` },
            ],
          ],
        },
      }
    );
    await bot.sendMessage(chatId, `🎨 Art manager sent to your DMs @${msg.from.username || 'admin'}.`);
  } catch (e) {
    await bot.sendMessage(chatId, '❌ Can\'t DM you. Start a chat with @KatapultLaunchBot first.');
  }
}

// ================================================================
// CALLBACK HANDLER
// ================================================================

async function handleArtManageCallback(bot, query) {
  const data = query.data;
  const userId = query.from.id.toString();
  const dmChatId = query.message.chat.id;
  const parts = data.split(':');
  // artmanage:{action}:{...params}

  const action = parts[1];

  // SECURITY: every artmanage callback must target a listing the clicker
  // has legitimate access to. The entry point (/art manage) already checks
  // group admin status before sending these DM buttons. Without this
  // re-check a malicious user who had ever received these buttons could
  // craft callbacks in DM with a different listingId and mutate another
  // group's pool (delete cards, flip pool state, etc).
  async function requireListingAdmin(listingId) {
    if (!listingId) return true; // actions without listingId (nav/close) allowed
    const { data: listing } = await supabase
      .from('token_listings')
      .select('group_chat_id')
      .eq('id', listingId)
      .single();
    if (!listing || !listing.group_chat_id) {
      await bot.answerCallbackQuery(query.id, { text: 'Listing not found.', show_alert: true });
      return false;
    }
    try {
      const admins = await bot.getChatAdministrators(listing.group_chat_id);
      const ok = admins.some((a) => a.user.id.toString() === userId);
      if (!ok) {
        await bot.answerCallbackQuery(query.id, {
          text: '🔒 Only admins of this token\'s group can manage its art.',
          show_alert: true,
        });
        return false;
      }
      return true;
    } catch (e) {
      console.warn('[ART-MANAGE] admin check failed:', e.message);
      await bot.answerCallbackQuery(query.id, { text: 'Could not verify admin status.' });
      return false;
    }
  }

  // ── Browse: load items and show first ──
  if (action === 'browse') {
    const type = parts[2]; // 'bg' or 'promo'
    const listingId = parts[3];
    if (!await requireListingAdmin(listingId)) return;

    let items = [];
    if (type === 'bg') {
      const { data: bgs } = await supabase
        .from('art_backgrounds')
        .select('id, used_count')
        .order('created_at', { ascending: false })
        .limit(100);
      items = (bgs || []).map(b => ({ ...b, _type: 'bg' }));
    } else {
      // Pull ALL promo_cards, pool cards first
      const { data: promos } = await supabase
        .from('promo_cards')
        .select('id, card_type, in_vote_pool, hearts, creator_username, template_key, created_at')
        .eq('listing_id', listingId)
        .order('in_vote_pool', { ascending: false })
        .order('created_at', { ascending: false })
        .limit(100);
      items = (promos || []).map(p => ({ ...p, _type: 'promo' }));
    }

    if (items.length === 0) {
      await bot.answerCallbackQuery(query.id, { text: 'No items in this pool.' });
      return;
    }

    // Pool limits are GROUP tier only — user premium doesn't inflate group pool
    let sessionTier = 'free';
    try {
      const { data: lst } = await supabase.from('token_listings').select('group_chat_id').eq('id', listingId).single();
      sessionTier = lst?.group_chat_id ? await getGroupTier(lst.group_chat_id) : 'free';
    } catch (e) { console.warn('[ART-MANAGE] group tier lookup failed:', e.message); }

    sessions.set(userId, { type, items, index: 0, listingId, removed: 0, lastMsgId: null, _grpTier: sessionTier });
    await bot.answerCallbackQuery(query.id);
    await showItem(bot, dmChatId, userId);
    return;
  }

  // ── Navigation ──
  if (action === 'prev' || action === 'next') {
    const session = sessions.get(userId);
    if (!session) return bot.answerCallbackQuery(query.id, { text: 'Session expired.' });

    if (action === 'prev' && session.index > 0) session.index--;
    if (action === 'next' && session.index < session.items.length - 1) session.index++;

    await bot.answerCallbackQuery(query.id);
    await showItem(bot, dmChatId, userId);
    return;
  }

  // ── Add to Pool ──
  if (action === 'addpool') {
    const session = sessions.get(userId);
    if (!session) return bot.answerCallbackQuery(query.id, { text: 'Session expired.' });

    // Check pool size limit — only cards IN the pool count
    const { count: currentPool } = await supabase
      .from('promo_cards')
      .select('*', { count: 'exact', head: true })
      .eq('listing_id', session.listingId)
      .eq('card_type', 'art_command')
      .eq('in_vote_pool', true);

    const grpTier = session._grpTier || 'free';
    const maxPool = getArtPoolLimit(grpTier);

    if ((currentPool || 0) >= maxPool && !canUseFeature(grpTier, 'rotating_pool')) {
      return bot.answerCallbackQuery(query.id, {
        text: `⚠️ Pool is full (${currentPool}/${maxPool}). Upgrade for more: /upgrade`,
        show_alert: true,
      });
    }

    const item = session.items[session.index];
    await supabase.from('promo_cards').update({ in_vote_pool: true, added_to_pool_at: new Date().toISOString() }).eq('id', item.id);
    item.in_vote_pool = true;

    await bot.answerCallbackQuery(query.id, { text: '✅ Added to pool' });
    await showItem(bot, dmChatId, userId);
    return;
  }

  // ── Remove from Pool ──
  if (action === 'rmpool') {
    const session = sessions.get(userId);
    if (!session) return bot.answerCallbackQuery(query.id, { text: 'Session expired.' });

    const item = session.items[session.index];
    await supabase.from('promo_cards').update({ in_vote_pool: false }).eq('id', item.id);
    item.in_vote_pool = false;

    await bot.answerCallbackQuery(query.id, { text: '❌ Removed from pool' });
    await showItem(bot, dmChatId, userId);
    return;
  }

  // ── Delete Forever (only for cards NOT in pool) ──
  if (action === 'delete') {
    const session = sessions.get(userId);
    if (!session) return bot.answerCallbackQuery(query.id, { text: 'Session expired.' });

    const item = session.items[session.index];

    // Safety: never delete cards that are in the pool
    if (item.in_vote_pool) {
      return bot.answerCallbackQuery(query.id, { text: '⚠️ Remove from pool first.' });
    }

    const table = item._type === 'bg' ? 'art_backgrounds' : 'promo_cards';
    try {
      const { error: delErr } = await supabase.from(table).delete().eq('id', item.id);
      if (delErr) throw delErr;
    } catch (e) {
      console.error(`[ART-MANAGE] Delete failed on ${table}:`, e.message);
      await bot.answerCallbackQuery(query.id, { text: '⚠️ Delete failed. Try again.' });
      return;
    }
    session.items.splice(session.index, 1);
    session.removed++;

    if (session.items.length === 0) {
      await bot.answerCallbackQuery(query.id, { text: 'Deleted. Pool is now empty.' });
      sessions.delete(userId);
      await bot.sendMessage(dmChatId, `✅ Done. Removed ${session.removed} item(s). Pool is empty.`);
      return;
    }

    if (session.index >= session.items.length) session.index = session.items.length - 1;
    await bot.answerCallbackQuery(query.id, { text: '🗑 Deleted forever' });
    await showItem(bot, dmChatId, userId);
    return;
  }

  // ── Remove (legacy — for backgrounds) ──
  if (action === 'remove') {
    const session = sessions.get(userId);
    if (!session) return bot.answerCallbackQuery(query.id, { text: 'Session expired.' });

    const item = session.items[session.index];
    const table = item._type === 'bg' ? 'art_backgrounds' : 'promo_cards';

    try {
      const { error: delErr } = await supabase.from(table).delete().eq('id', item.id);
      if (delErr) throw delErr;
    } catch (e) {
      console.error(`[ART-MANAGE] Remove failed on ${table}:`, e.message);
      await bot.answerCallbackQuery(query.id, { text: '⚠️ Remove failed. Try again.' });
      return;
    }
    session.items.splice(session.index, 1);
    session.removed++;

    if (session.items.length === 0) {
      await bot.answerCallbackQuery(query.id, { text: 'Removed. Pool is now empty.' });
      sessions.delete(userId);
      await bot.sendMessage(dmChatId, `✅ Done. Removed ${session.removed} item(s). Pool is empty.`);
      return;
    }

    if (session.index >= session.items.length) session.index = session.items.length - 1;
    await bot.answerCallbackQuery(query.id, { text: '🗑 Removed' });
    await showItem(bot, dmChatId, userId);
    return;
  }

  // ── Download ──
  if (action === 'download') {
    const session = sessions.get(userId);
    if (!session) return bot.answerCallbackQuery(query.id, { text: 'Session expired.' });

    const item = session.items[session.index];
    const table = item._type === 'bg' ? 'art_backgrounds' : 'promo_cards';

    const { data: row } = await supabase
      .from(table)
      .select(item._type === 'bg' ? 'image_base64' : 'image_base64, image_url')
      .eq('id', item.id)
      .single();

    if (!row) {
      return bot.answerCallbackQuery(query.id, { text: 'Image not found.' });
    }

    let buf = null;
    if (row.image_base64) {
      buf = Buffer.from(row.image_base64, 'base64');
    } else if (row.image_url) {
      try {
        const res = await fetch(row.image_url);
        if (res.ok) buf = Buffer.from(await res.arrayBuffer());
      } catch (e) { console.warn('[ART-MANAGE] image URL fetch:', e.message); }
    }

    if (!buf) {
      return bot.answerCallbackQuery(query.id, { text: 'Could not load image.' });
    }

    await bot.answerCallbackQuery(query.id, { text: '📥 Sending...' });
    await bot.sendDocument(dmChatId, buf, {
      caption: `${item._type === 'bg' ? 'Background' : 'Promo Card'} — ${item.id.slice(0, 8)}`,
    }, { filename: `art-${item.id.slice(0, 8)}.png`, contentType: 'image/png' });
    return;
  }

  // ── Done ──
  if (action === 'done') {
    const session = sessions.get(userId);
    const removed = session?.removed || 0;
    sessions.delete(userId);

    await bot.answerCallbackQuery(query.id);
    await bot.sendMessage(dmChatId,
      `✅ <b>Art manager closed.</b>\n` +
      (removed > 0 ? `🗑 Removed ${removed} item(s).` : 'No changes made.'),
      { parse_mode: 'HTML' }
    );
    return;
  }
}

// ================================================================
// Show current item with context-aware caption + buttons
// ================================================================

async function showItem(bot, dmChatId, userId) {
  const session = sessions.get(userId);
  if (!session) return;

  const item = session.items[session.index];
  const table = item._type === 'bg' ? 'art_backgrounds' : 'promo_cards';
  const pos = `${session.index + 1}/${session.items.length}`;

  // Fetch image for this item
  const selectCols = item._type === 'bg'
    ? 'image_base64'
    : 'image_base64, image_url, in_vote_pool, hearts, creator_username, template_key';

  const { data: row } = await supabase
    .from(table)
    .select(selectCols)
    .eq('id', item.id)
    .single();

  // Sync pool status from DB (may have changed)
  if (row && item._type === 'promo') {
    item.in_vote_pool = row.in_vote_pool;
    item.hearts = row.hearts;
    item.creator_username = row.creator_username;
    item.template_key = row.template_key;
  }

  let buf = null;
  if (row?.image_base64) {
    buf = Buffer.from(row.image_base64, 'base64');
  } else if (row?.image_url) {
    try {
      const res = await fetch(row.image_url);
      if (res.ok) buf = Buffer.from(await res.arrayBuffer());
    } catch (e) { console.warn('[ART-MANAGE] image URL fetch:', e.message); }
  }

  // ── Build caption ──
  let caption = '';
  if (item._type === 'bg') {
    caption = `📦 Background — ${pos}\nID: ${item.id.slice(0, 8)}\nUsed: ${item.used_count || 0}x`;
  } else {
    const poolStatus = item.in_vote_pool ? '✅ IN POOL' : '⬜ NOT IN POOL';
    // Show pool capacity
    const grpTier = session._grpTier || 'free';
    const maxPool = getArtPoolLimit(grpTier);
    const { count: currentPool } = await supabase
      .from('promo_cards')
      .select('*', { count: 'exact', head: true })
      .eq('listing_id', session.listingId)
      .eq('card_type', 'art_command')
      .eq('in_vote_pool', true);
    caption = `🎨 Card ${pos} — ${poolStatus}\n📦 Pool: ${currentPool || 0}/${maxPool}`;
    const hearts = item.hearts || 0;
    const creator = item.creator_username;
    if (creator) {
      caption += `\n🔥 ${hearts} | 🎨 by @${creator}`;
    } else if (hearts > 0) {
      caption += `\n🔥 ${hearts}`;
    }
    if (item.template_key) {
      caption += `\nTemplate: ${item.template_key}`;
    }
  }

  // ── Build buttons ──
  const nav = [];
  if (session.index > 0) nav.push({ text: '◀️ Back', callback_data: 'artmanage:prev' });
  if (session.index < session.items.length - 1) nav.push({ text: '▶️ Next', callback_data: 'artmanage:next' });

  let actionRow = [];
  let extraRow = [];

  if (item._type === 'bg') {
    // Backgrounds: simple remove + download
    actionRow = [
      { text: '🗑 Remove', callback_data: 'artmanage:remove' },
      { text: '📥 Download', callback_data: 'artmanage:download' },
    ];
  } else if (item.in_vote_pool) {
    // Promo card IN pool: remove from pool + download
    actionRow = [
      { text: '❌ Remove from Pool', callback_data: 'artmanage:rmpool' },
      { text: '📥 Download', callback_data: 'artmanage:download' },
    ];
  } else {
    // Promo card NOT in pool: add to pool + download, delete forever
    actionRow = [
      { text: '✅ Add to Pool', callback_data: 'artmanage:addpool' },
      { text: '📥 Download', callback_data: 'artmanage:download' },
    ];
    extraRow = [
      { text: '🗑 Delete Forever', callback_data: 'artmanage:delete' },
    ];
  }

  const rows = [nav, actionRow];
  if (extraRow.length > 0) rows.push(extraRow);
  rows.push([{ text: '✅ Done', callback_data: 'artmanage:done' }]);

  const keyboard = { inline_keyboard: rows.filter(r => r.length > 0) };

  if (buf) {
    await bot.sendPhoto(dmChatId, buf, { caption, reply_markup: keyboard });
  } else {
    await bot.sendMessage(dmChatId, `${caption}\n⚠️ Image could not be loaded.`, { reply_markup: keyboard });
  }
}

module.exports = { handleArtManage, handleArtManageCallback };
