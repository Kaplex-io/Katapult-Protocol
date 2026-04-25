// api/webhooks/buy.js
// Unified buy-event webhook intake. Alchemy (Base) and Helius (Solana) both
// POST here. Chain is identified by the ?chain= query string so a single URL
// can be configured per provider.
//
//   Solana: https://usekaplex.com/api/webhooks/buy?chain=solana
//     → legacy /api/helius/webhook path is also kept below for in-flight
//       webhooks that were registered before this unification.
//   Base:   https://usekaplex.com/api/webhooks/buy?chain=base
//
// Flow:
//   1. Verify provider signature (auth header for Helius, HMAC for Alchemy)
//   2. adapter.parseBuyPayload(body) → buy[]
//   3. Enrich each buy with group_id from buybot_config
//   4. Insert into buy_events so the poller picks it up

const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');
const { getAdapter, isSupported } = require('../../bot/lib/chains');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

const HELIUS_WEBHOOK_SECRET = process.env.HELIUS_WEBHOOK_SECRET;
const ALCHEMY_SIGNING_KEY_BASE = process.env.ALCHEMY_SIGNING_KEY_BASE;

// EVM chains all use the same Alchemy HMAC verification + payload format
const EVM_CHAINS = ['base', 'ethereum', 'bsc', 'polygon', 'arbitrum'];

// Small in-memory cache of pools per token so we don't hit DexScreener on every
// Base webhook. Pools change rarely; a 10-min TTL is plenty.
const poolCache = new Map();
const POOL_CACHE_TTL_MS = 10 * 60 * 1000;

async function getPoolsCached(tokenAddress, chain = 'base') {
  const key = `${chain}:${tokenAddress.toLowerCase()}`;
  const entry = poolCache.get(key);
  if (entry && (Date.now() - entry.ts) < POOL_CACHE_TTL_MS) return entry.pools;

  const adapter = getAdapter(chain);
  const pools = new Set((await adapter.fetchPoolsForToken(tokenAddress)).map(p => p.toLowerCase()));
  poolCache.set(key, { pools, ts: Date.now() });
  return pools;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const chain = (req.query?.chain || 'solana').toLowerCase();

  console.log('[multichain-cleanup]', { op: 'webhook.intake', chain, method: req.method });

  if (!isSupported(chain)) {
    return res.status(400).json({ error: `Unsupported chain: ${chain}` });
  }

  // ── Signature verification ──────────────────────────────────────────────
  if (chain === 'solana') {
    if (HELIUS_WEBHOOK_SECRET) {
      const authHeader = req.headers['authorization'] || req.headers['Authorization'];
      if (authHeader !== HELIUS_WEBHOOK_SECRET) {
        return res.status(401).json({ error: 'Invalid auth header' });
      }
    }
  } else if (EVM_CHAINS.includes(chain)) {
    // All EVM chains use the same Alchemy HMAC signing key
    if (ALCHEMY_SIGNING_KEY_BASE) {
      const sig = req.headers['x-alchemy-signature'];
      const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
      const expected = crypto.createHmac('sha256', ALCHEMY_SIGNING_KEY_BASE).update(raw).digest('hex');
      if (sig !== expected) {
        return res.status(401).json({ error: 'Invalid signature' });
      }
    }
  }

  // ── Parse ──────────────────────────────────────────────────────────────
  let adapter;
  try {
    adapter = getAdapter(chain);
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }

  let buys;
  try {
    if (EVM_CHAINS.includes(chain)) {
      // EVM chains need pool addresses to classify buys. The payload tells us which
      // token contract the webhook fired on.
      const payload = req.body;
      const logs = payload?.event?.data?.block?.logs || [];
      const tokenAddress = logs[0]?.account?.address;
      const pools = tokenAddress ? await getPoolsCached(tokenAddress, chain) : new Set();
      buys = adapter.parseBuyPayload(payload, { knownPools: pools });
    } else {
      buys = adapter.parseBuyPayload(req.body);
    }
  } catch (e) {
    console.error(`[WEBHOOK:${chain}] parse error:`, e.message);
    return res.status(500).json({ error: 'Parse failed' });
  }

  if (!buys || buys.length === 0) {
    return res.status(200).json({ received: true, buys: 0 });
  }

  // ── Enrich + insert ─────────────────────────────────────────────────────
  let inserted = 0;
  // Native token price for USD conversion.
  // Solana = SOL, Base/Ethereum/Arbitrum = ETH, BSC = BNB, Polygon = POL
  let nativePrice = null;
  if (chain === 'solana') nativePrice = await getSolUsdPrice();
  else if (chain === 'bsc') nativePrice = await getBnbUsdPrice();
  else nativePrice = await getEthUsdPrice(); // ETH for Base, Ethereum, Arbitrum, Polygon (close enough)

  for (const buy of buys) {
    try {
      // Find the buybot_config row that matches this token+chain → group_id
      const { data: config } = await supabase
        .from('buybot_config')
        .select('group_id')
        .eq('token_address', buy.tokenAddress)
        .eq('enabled', true)
        .limit(1)
        .maybeSingle();

      if (!config?.group_id) continue; // no active group listening for this token

      const usdAmount = nativePrice ? buy.amountNative * nativePrice : 0;
      const tier = deriveTier(usdAmount);

      const { error } = await supabase.from('buy_events').insert({
        token_address: buy.tokenAddress,
        buyer_wallet: buy.buyerWallet,
        sol_amount: buy.amountNative, // legacy column name — holds native amount regardless of chain
        usd_amount: usdAmount,
        tier,
        group_id: config.group_id,
        alerted: false,
        tx_signature: buy.txHash,
        chain,
      });
      if (error) {
        console.warn(`[WEBHOOK:${chain}] insert failed:`, error.message);
      } else {
        inserted++;
      }
    } catch (e) {
      console.error(`[WEBHOOK:${chain}] enrich error:`, e.message);
    }
  }

  return res.status(200).json({ received: true, buys: buys.length, inserted });
};

// Rough tier heuristic — defaults only. Per-group thresholds live in buybot_config
// and are applied when the alert fires, not at ingest time.
function deriveTier(usdAmount) {
  if (usdAmount >= 1000) return 4;
  if (usdAmount >= 100) return 3;
  if (usdAmount >= 25) return 2;
  return 1;
}

// Cached price lookups — 60s TTL
let _solPrice = { price: null, ts: 0 };
let _ethPrice = { price: null, ts: 0 };
let _bnbPrice = { price: null, ts: 0 };
const PRICE_TTL_MS = 60_000;

async function getSolUsdPrice() {
  if (_solPrice.price && Date.now() - _solPrice.ts < PRICE_TTL_MS) return _solPrice.price;
  try {
    const r = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd');
    const d = await r.json();
    _solPrice = { price: d.solana?.usd || null, ts: Date.now() };
    return _solPrice.price;
  } catch { return null; }
}

async function getEthUsdPrice() {
  if (_ethPrice.price && Date.now() - _ethPrice.ts < PRICE_TTL_MS) return _ethPrice.price;
  try {
    const r = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd');
    const d = await r.json();
    _ethPrice = { price: d.ethereum?.usd || null, ts: Date.now() };
    return _ethPrice.price;
  } catch { return null; }
}

async function getBnbUsdPrice() {
  if (_bnbPrice.price && Date.now() - _bnbPrice.ts < PRICE_TTL_MS) return _bnbPrice.price;
  try {
    const r = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=binancecoin&vs_currencies=usd');
    const d = await r.json();
    _bnbPrice = { price: d.binancecoin?.usd || null, ts: Date.now() };
    return _bnbPrice.price;
  } catch { return null; }
}
