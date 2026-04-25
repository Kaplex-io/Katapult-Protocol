// bot/services/scoring.js
// Katapult Score Engine v3 — chain-aware via adapter pattern
// Security + holder data fetched through bot/lib/chains/ adapters.
// DexScreener liquidity data fetched directly (chain-agnostic API).

const { supabase } = require('../lib/supabase');
const { safeFetch } = require('../lib/safeFetch');
const { getAdapter, isSupported } = require('../lib/chains');

// ============================================
// DATA FETCHERS
// ============================================

// fetchGoPlus — legacy compat wrapper. New code should use adapter.fetchSecurityData().
async function fetchGoPlus(contractAddress) {
  const adapter = getAdapter('solana');
  return adapter.fetchSecurityData(contractAddress);
}

/**
 * DexScreener — liquidity, volume, age, market data
 */
const DEX_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes

async function fetchDexScreener(contractAddress, chain) {
  // Check Supabase cache first
  try {
    const { data: cached } = await supabase
      .from('dex_cache')
      .select('response_data, cached_at')
      .eq('contract_address', contractAddress)
      .single();

    if (cached && cached.response_data) {
      const age = Date.now() - new Date(cached.cached_at).getTime();
      if (age < DEX_CACHE_TTL_MS) {
        // Never serve a cached $0 or null liquidity — purge and refetch
        if (!cached.response_data.liquidity_usd) {
          console.warn(`[SCORE] Stale $0 cache purged for ${contractAddress}`);
          try {
            await supabase.from('dex_cache').delete().eq('contract_address', contractAddress);
          } catch (e) { console.warn('[SCORING] cache purge failed:', e.message); }
          // fall through to fresh fetch
        } else {
          console.log(`[SCORE] DexScreener cache hit for ${contractAddress} (${Math.round(age / 60000)}m old)`);
          return cached.response_data;
        }
      }
    }
  } catch (e) { console.warn('[SCORING] no cache, fetch fresh:', e.message); }

  // Fetch fresh from DexScreener
  try {
    const res = await safeFetch(`https://api.dexscreener.com/latest/dex/tokens/${contractAddress}`);
    if (!res.ok) {
      console.error(`[SCORE] DexScreener HTTP ${res.status} for ${contractAddress}`);
      return null;
    }
    const data = await res.json();
    if (!data.pairs || data.pairs.length === 0) return null;

    // Filter to the correct chain's pairs if chain is specified
    let filteredPairs = data.pairs;
    if (chain) {
      const chainPairs = data.pairs.filter(p => p.chainId === chain);
      if (chainPairs.length > 0) filteredPairs = chainPairs;
      // If no pairs match the chain, fall back to all pairs (better than nothing)
    }
    const pair = filteredPairs.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];
    console.log('[multichain-cleanup]', { op: 'fetchDexScreener', address: contractAddress, requestedChain: chain || 'any', selectedChain: pair.chainId, liquidity: pair.liquidity?.usd || 0 });

    const isPumpFun = pair.dexId === 'pumpfun';
    const result = {
      liquidity_usd: pair.liquidity?.usd || 0,
      volume_24h: pair.volume?.h24 || 0,
      price_change_24h: pair.priceChange?.h24 || 0,
      pair_created_at: pair.pairCreatedAt || null,
      fdv: pair.fdv || 0,
      market_cap: pair.marketCap || 0,
      tx_count_24h: (pair.txns?.h24?.buys || 0) + (pair.txns?.h24?.sells || 0),
      buys_24h: pair.txns?.h24?.buys || 0,
      sells_24h: pair.txns?.h24?.sells || 0,
      dex_id: pair.dexId || null,
      is_prebond: isPumpFun && !pair.liquidity?.usd,
    };

    // Cache in Supabase
    try {
      await supabase
        .from('dex_cache')
        .upsert({
          contract_address: contractAddress,
          response_data: result,
          cached_at: new Date().toISOString(),
        }, { onConflict: 'contract_address' });
      console.log(`[SCORE] DexScreener cached for ${contractAddress}`);
    } catch (e) {
      console.warn('[SCORE] DexScreener cache write failed:', e.message);
    }

    return result;
  } catch (err) {
    console.error('[SCORE] DexScreener fetch error:', err.message);
    return null;
  }
}

/**
 * DexScreener — live fetch, bypasses cache (used for double-check before suspension)
 */
async function fetchDexScreenerFresh(contractAddress, chain) {
  try {
    const res = await safeFetch(`https://api.dexscreener.com/latest/dex/tokens/${contractAddress}`);
    if (!res.ok) {
      console.error(`[SCORE] DexScreener (fresh) HTTP ${res.status} for ${contractAddress}`);
      return null;
    }
    const data = await res.json();
    if (!data.pairs || data.pairs.length === 0) return null;

    let filteredPairs = data.pairs;
    if (chain) {
      const chainPairs = data.pairs.filter(p => p.chainId === chain);
      if (chainPairs.length > 0) filteredPairs = chainPairs;
    }
    const pair = filteredPairs.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];

    return {
      liquidity_usd: pair.liquidity?.usd || 0,
      volume_24h: pair.volume?.h24 || 0,
      price_change_24h: pair.priceChange?.h24 || 0,
      pair_created_at: pair.pairCreatedAt || null,
      fdv: pair.fdv || 0,
      market_cap: pair.marketCap || 0,
      tx_count_24h: (pair.txns?.h24?.buys || 0) + (pair.txns?.h24?.sells || 0),
      buys_24h: pair.txns?.h24?.buys || 0,
      sells_24h: pair.txns?.h24?.sells || 0,
    };
  } catch (err) {
    console.error('[SCORE] DexScreener (fresh) fetch error:', err.message);
    return null;
  }
}

// fetchHolderCount — legacy compat wrapper. New code should use adapter.fetchHolderData().
async function fetchHolderCount(contractAddress) {
  const adapter = getAdapter('solana');
  const result = await adapter.fetchHolderData(contractAddress);
  return result?.holderCount || null;
}

// ============================================
// SCORING ENGINE v3
// ============================================

function calculateScore(goplus, dex, holderCount, contractAddress = '') {
  let score = 0;
  const breakdown = {};

  // Best holder count: GoPlus > Helius > 0
  const goplusHolders = goplus?.holder_count || 0;
  const heliusHolders = holderCount || 0;
  const holders = goplusHolders > 1 ? goplusHolders : (heliusHolders > 0 ? heliusHolders : 0);
  const top10Pct = goplus?.top10_holder_pct || 0;

  if (holders === 0 && goplusHolders === 0 && heliusHolders === 0) {
    console.warn(`[SCORE] All holder sources returned 0 for ${contractAddress} — GoPlus: ${goplusHolders}, Helius: ${heliusHolders}`);
  }

  // 1. LIQUIDITY (0-20 pts) — DexScreener primary, GoPlus TVL fallback
  const liquidity = dex?.liquidity_usd || goplus?.total_tvl || 0;
  if (liquidity >= 500000) breakdown.liquidity = 20;
  else if (liquidity >= 100000) breakdown.liquidity = 17;
  else if (liquidity >= 50000) breakdown.liquidity = 14;
  else if (liquidity >= 20000) breakdown.liquidity = 11;
  else if (liquidity >= 10000) breakdown.liquidity = 8;
  else if (liquidity >= 5000) breakdown.liquidity = 5;
  else if (liquidity >= 1000) breakdown.liquidity = 2;
  else breakdown.liquidity = 0;
  breakdown._liquidity_raw = `$${formatNum(liquidity)}`;

  // 2. MINT AUTHORITY RENOUNCED (0-15 pts)
  if (goplus) {
    breakdown.mint_renounced = goplus.is_mint_renounced ? 15 : 0;
    breakdown._mint_raw = goplus.is_mint_renounced ? 'Yes' : 'No';
  } else {
    breakdown.mint_renounced = 0;
    breakdown._mint_raw = 'Unknown';
  }

  // 3. FREEZE AUTHORITY (0-10 pts)
  if (goplus) {
    breakdown.freeze_renounced = goplus.is_freeze_renounced ? 10 : 0;
    breakdown._freeze_raw = goplus.is_freeze_renounced ? 'Yes' : 'No';
  } else {
    breakdown.freeze_renounced = 0;
    breakdown._freeze_raw = 'Unknown';
  }

  // 4. HOLDER DISTRIBUTION (0-15 pts)
  if (top10Pct > 0) {
    if (top10Pct <= 20) breakdown.holder_distribution = 15;
    else if (top10Pct <= 35) breakdown.holder_distribution = 12;
    else if (top10Pct <= 50) breakdown.holder_distribution = 8;
    else if (top10Pct <= 70) breakdown.holder_distribution = 4;
    else if (top10Pct <= 85) breakdown.holder_distribution = 2;
    else breakdown.holder_distribution = 0;
    breakdown._holder_dist_raw = `Top 10: ${top10Pct.toFixed(1)}%`;
  } else {
    breakdown.holder_distribution = 0;
    breakdown._holder_dist_raw = 'N/A';
  }

  // 5. HOLDER COUNT (0-10 pts)
  if (holders >= 10000) breakdown.holder_count = 10;
  else if (holders >= 5000) breakdown.holder_count = 9;
  else if (holders >= 1000) breakdown.holder_count = 7;
  else if (holders >= 500) breakdown.holder_count = 5;
  else if (holders >= 200) breakdown.holder_count = 3;
  else if (holders >= 50) breakdown.holder_count = 1;
  else breakdown.holder_count = 0;
  breakdown._holder_count_raw = holders > 0 ? formatNum(holders) : 'N/A';

  // 6. TOKEN AGE (0-10 pts)
  if (dex && dex.pair_created_at) {
    const ageMs = Date.now() - dex.pair_created_at;
    const ageDays = ageMs / (1000 * 60 * 60 * 24);
    if (ageDays >= 90) breakdown.token_age = 10;
    else if (ageDays >= 30) breakdown.token_age = 8;
    else if (ageDays >= 14) breakdown.token_age = 6;
    else if (ageDays >= 7) breakdown.token_age = 4;
    else if (ageDays >= 3) breakdown.token_age = 2;
    else if (ageDays >= 1) breakdown.token_age = 1;
    else breakdown.token_age = 0;
    breakdown._age_raw = `${Math.round(ageDays)} days`;
  } else {
    breakdown.token_age = 0;
    breakdown._age_raw = 'N/A';
  }

  // 7. VOLUME RATIO (0-10 pts)
  if (dex && liquidity > 0 && dex.volume_24h > 0) {
    const ratio = dex.volume_24h / liquidity;
    if (ratio >= 0.3 && ratio <= 5) breakdown.volume_ratio = 10;
    else if (ratio >= 0.1 && ratio <= 10) breakdown.volume_ratio = 7;
    else if (ratio >= 0.05) breakdown.volume_ratio = 4;
    else breakdown.volume_ratio = 1;
    breakdown._volume_raw = `$${formatNum(dex.volume_24h)} 24h vol`;
  } else {
    breakdown.volume_ratio = 0;
    breakdown._volume_raw = '$0 24h vol';
  }

  // 8. SELLABILITY (0-5 pts) — based on actual sell transactions
  if (dex && dex.sells_24h > 10) {
    breakdown.sellability = 5;
    breakdown._sell_raw = `✅ ${dex.sells_24h} sells in 24h`;
  } else if (dex && dex.sells_24h > 0) {
    breakdown.sellability = 3;
    breakdown._sell_raw = `⚠️ ${dex.sells_24h} sells in 24h`;
  } else if (dex && dex.tx_count_24h > 0) {
    breakdown.sellability = 2;
    breakdown._sell_raw = '⚠️ Low sell activity';
  } else {
    breakdown.sellability = 0;
    breakdown._sell_raw = '⚠️ No activity';
  }

  // 9. LP STATUS (0-5 pts) — from GoPlus dex burn_percent + lp_holders
  const lpBurnPct = goplus?.lp_burn_pct || 0;
  const lpLockedPct = goplus?.lp_locked_pct || 0;
  const isPumpFun = contractAddress.toLowerCase().endsWith('pump');

  if (isPumpFun) {
    breakdown.lp_status = 5;
    breakdown._lp_raw = '🔥 Pump.fun (auto-burned)';
  } else if (lpBurnPct >= 90) {
    breakdown.lp_status = 5;
    breakdown._lp_raw = `🔥 ${lpBurnPct.toFixed(0)}% burned`;
  } else if (lpBurnPct >= 50) {
    breakdown.lp_status = 4;
    breakdown._lp_raw = `🔥 ${lpBurnPct.toFixed(0)}% burned`;
  } else if (lpLockedPct >= 80) {
    breakdown.lp_status = 4;
    breakdown._lp_raw = `🔒 ${lpLockedPct.toFixed(0)}% locked`;
  } else if (lpLockedPct >= 50 || lpBurnPct >= 20) {
    breakdown.lp_status = 2;
    breakdown._lp_raw = lpBurnPct > 0 ? `🔥 ${lpBurnPct.toFixed(0)}% burned` : `🔒 ${lpLockedPct.toFixed(0)}% locked`;
  } else {
    breakdown.lp_status = 0;
    breakdown._lp_raw = '⚠️ Not locked';
  }

  // Sum all scored categories
  for (const key of Object.keys(breakdown)) {
    if (key.startsWith('_')) continue;
    score += breakdown[key];
  }

  // Badge
  let badge = null;
  if (score >= 80) badge = 'gold';
  else if (score >= 60) badge = 'verified';

  return { score: Math.min(score, 100), breakdown, badge };
}

// ============================================
// MAIN SCORING FUNCTION
// ============================================

async function scoreToken(contractAddress, listingId, chain) {
  // Resolve chain from listing if not passed directly
  if (!chain && listingId) {
    try {
      const { data: listing } = await supabase
        .from('token_listings')
        .select('bonding_status, chain')
        .eq('id', listingId)
        .single();
      chain = listing?.chain || 'solana';
      if (listing?.bonding_status === 'prebond') {
        console.log(`[SCORE] Skipping pre-bond token: ${contractAddress}`);
        return null;
      }
    } catch (e) { console.warn('[SCORING] listing lookup failed:', e.message); }
  }
  chain = chain || 'solana';

  // If chain isn't supported at all, return early
  if (!isSupported(chain)) {
    console.log(`[SCORE] Chain "${chain}" not supported — returning unavailable`);
    return {
      score: null,
      status: 'unsupported_chain',
      badge: null,
      message: `⏳ Health score coming soon for ${chain}`,
    };
  }

  // Tier 3 chains (metadata-only) don't have security or holder data sources.
  // Short-circuit with a "coming soon" partial-score message rather than running
  // calculateScore and getting misleading low scores from missing components.
  // TODO: real partial scoring (QUICK_WINS #15) — calculate what we can from
  // DexScreener data, normalize against achievable max. For now, ship null.
  const METADATA_ONLY_CHAINS = ['sui'];
  if (METADATA_ONLY_CHAINS.includes(chain)) {
    console.log(`[multichain-sui]`, { op: 'scoreToken.metadataOnly', chain, address: contractAddress, reason: 'no_security_no_holders' });
    return {
      score: null,
      status: 'partial_score_coming_soon',
      badge: null,
      message: `⏳ Full health score for ${chain} coming soon — security data limited on this chain`,
    };
  }

  console.log(`[SCORE] Scoring token: ${contractAddress} (chain: ${chain})`);

  const adapter = getAdapter(chain);

  // Fetch security + DexScreener in parallel; holder data as fallback
  const [goplus, dex] = await Promise.all([
    adapter.fetchSecurityData(contractAddress),
    fetchDexScreener(contractAddress, chain),
  ]);

  // Holder count: prefer security data, fall back to adapter's fetchHolderData
  let holderCount = (goplus?.holder_count > 1) ? goplus.holder_count : null;
  if (!holderCount) {
    const holderData = await adapter.fetchHolderData(contractAddress);
    holderCount = holderData?.holderCount || null;
  }

  console.log('[multichain-phase1]', { op: 'scoreToken.dataFetch', chain, address: contractAddress, hasSecurity: !!goplus, hasDex: !!dex, holderCount: holderCount || 0 });

  let { score, breakdown, badge } = calculateScore(goplus, dex, holderCount, contractAddress);

  // Suspicious drop check: if score fell 15+ pts and DexScreener has $0 liquidity, use GoPlus TVL
  if ((dex?.liquidity_usd || 0) === 0 && goplus?.total_tvl > 0) {
    try {
      const { data: prevHealth } = await supabase
        .from('token_health')
        .select('katapult_score')
        .eq('listing_id', listingId)
        .single();
      if (prevHealth && (prevHealth.katapult_score - score) >= 15) {
        console.warn(`[SCORE] Suspicious drop — using GoPlus fallback for ${contractAddress}`);
        const fallbackDex = { ...(dex || {}), liquidity_usd: goplus.total_tvl };
        ({ score, breakdown, badge } = calculateScore(goplus, fallbackDex, holderCount, contractAddress));
      }
    } catch (e) { console.warn('[SCORING] no previous score on record:', e.message); }
  }

  // Best holder count — preserve previous if all sources fail
  let bestHolderCount = (goplus?.holder_count || 0) > 1 ? goplus.holder_count : (holderCount || 0);
  let bestTop10Pct = goplus?.top10_holder_pct || 0;

  if ((bestHolderCount === 0 || bestTop10Pct === 0) && listingId) {
    try {
      const { data: prev } = await supabase
        .from('token_health')
        .select('holder_count, top10_holder_pct')
        .eq('listing_id', listingId)
        .single();
      if (bestHolderCount === 0 && prev?.holder_count > 0) {
        console.warn(`[SCORE] Holder count dropped to 0 but previous was ${prev.holder_count} — keeping previous (API likely failed)`);
        bestHolderCount = prev.holder_count;
      }
      if (bestTop10Pct === 0 && prev?.top10_holder_pct > 0) {
        console.warn(`[SCORE] Top10 pct dropped to 0 but previous was ${prev.top10_holder_pct}% — keeping previous`);
        bestTop10Pct = prev.top10_holder_pct;
      }
    } catch (e) { console.warn('[SCORING] previous holder data fetch failed:', e.message); }
  }

  // Upsert into token_health
  const healthData = {
    listing_id: listingId,
    katapult_score: score,
    liquidity_usd: dex?.liquidity_usd || goplus?.total_tvl || 0,
    holder_count: bestHolderCount,
    top10_holder_pct: bestTop10Pct,
    contract_renounced: goplus?.is_mint_renounced || false,
    honeypot_check: goplus ? !goplus.is_closable : true,
        lp_locked: contractAddress.toLowerCase().endsWith('pump') || (goplus?.lp_burn_pct || 0) >= 50 || (goplus?.lp_locked_pct || 0) >= 50,

    updated_at: new Date().toISOString(),
  };

  const { data: existing } = await supabase
    .from('token_health')
    .select('id')
    .eq('listing_id', listingId)
    .limit(1);

  if (existing && existing.length > 0) {
    await supabase.from('token_health').update(healthData).eq('listing_id', listingId);
  } else {
    await supabase.from('token_health').insert(healthData);
  }

  if (badge) {
    await supabase.from('token_listings').update({ badge }).eq('id', listingId);
  }

  const isPrebond = dex?.is_prebond || false;

  return {
    score,
    breakdown,
    badge,
    is_prebond: isPrebond,
    data: {
      liquidity: dex?.liquidity_usd || goplus?.total_tvl || 0,
      volume_24h: dex?.volume_24h || 0,
      holders: bestHolderCount,
      top10_pct: goplus?.top10_holder_pct || null,
      mint_renounced: goplus?.is_mint_renounced || false,
      freeze_renounced: goplus?.is_freeze_renounced || false,
      lp_burn_pct: goplus?.lp_burn_pct || 0,
      lp_locked_pct: goplus?.lp_locked_pct || 0,
      honeypot: goplus ? goplus.is_closable : false,
      age_days: dex?.pair_created_at
        ? Math.round((Date.now() - dex.pair_created_at) / (1000 * 60 * 60 * 24))
        : null,
    },
  };
}

function formatNum(n) {
  if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
  return Math.round(n).toString();
}

module.exports = {
  scoreToken,
  fetchGoPlus,
  fetchDexScreener,
  fetchDexScreenerFresh,
  fetchHolderCount,
  calculateScore,
};