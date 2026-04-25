-- Add SUI to the supported chains CHECK constraint on token_listings.
--
-- SUI is a Tier 3 chain: full metadata + price via DexScreener, partial
-- health score (security data unavailable), buybot deferred (requires
-- WebSocket subscription infrastructure, not webhooks).
--
-- ORDERING: Apply this migration AFTER the code deploy that introduces
-- the SUI adapter. If applied before the deploy, existing code has no
-- SUI adapter registered so inserts with chain='sui' would never happen
-- — safe either way, but aligning is cleanest.
--
-- Note: token_listings.contract_address is already `text` (no length
-- constraint), which accepts SUI coin types up to ~100 chars. No column
-- change needed.

ALTER TABLE token_listings
  DROP CONSTRAINT IF EXISTS token_listings_chain_check,
  ADD CONSTRAINT token_listings_chain_check
    CHECK (chain IN (
      -- Full adapter support
      'solana', 'base', 'ethereum', 'bsc', 'polygon', 'arbitrum',
      -- Tier 3 metadata-only (adapter exists, limited scoring/buybot)
      'sui',
      -- Community-only fallback (no adapter yet)
      'xrpl', 'ton', 'tron', 'cardano'
    ));
