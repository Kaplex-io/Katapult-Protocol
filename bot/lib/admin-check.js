// bot/lib/admin-check.js — Centralized admin verification with caching

const adminCache = new Map();
const CACHE_TTL = 5 * 60 * 1000;

async function isAdmin(bot, chatId, userId) {
  const key = chatId.toString();
  const now = Date.now();
  const cached = adminCache.get(key);
  if (cached && now < cached.expiresAt) {
    return cached.admins.has(userId.toString());
  }
  try {
    const member = await bot.getChatMember(chatId, userId);
    const isAdm = ['administrator', 'creator'].includes(member.status);
    const admins = await bot.getChatAdministrators(chatId);
    const adminSet = new Set(admins.map(a => a.user.id.toString()));
    adminCache.set(key, { admins: adminSet, expiresAt: now + CACHE_TTL });
    return isAdm;
  } catch (e) {
    console.error('[ADMIN] Check failed:', e.message);
    return false;
  }
}

function clearAdminCache(chatId) {
  adminCache.delete(chatId.toString());
}

module.exports = { isAdmin, clearAdminCache };
