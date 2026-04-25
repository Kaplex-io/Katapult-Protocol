// api/helius/webhook.js
// Legacy intake path — existing Helius webhooks registered before the
// unified /api/webhooks/buy endpoint point here. Forwards to the new handler
// with chain=solana forced.

const buyHandler = require('../webhooks/buy');

module.exports = async function handler(req, res) {
  req.query = { ...(req.query || {}), chain: 'solana' };
  return buyHandler(req, res);
};
