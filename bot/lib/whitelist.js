// bot/lib/whitelist.js — Admin whitelist for unlimited access during testing

const ADMIN_IDS = [parseInt(process.env.OWNER_USER_ID || '0', 10), parseInt(process.env.ADMIN_CHAT_ID || '0', 10)].filter(Boolean);

function isWhitelisted(userId) {
  return ADMIN_IDS.includes(Number(userId));
}

module.exports = { isWhitelisted, ADMIN_IDS };
