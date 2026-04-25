-- Community-only chains: tokens can be listed for voting, art, and raids
-- but don't have full adapter support (no health scoring, no buybot).
-- The adapter will be added later — listings retroactively pick it up.

ALTER TABLE token_listings
  DROP CONSTRAINT IF EXISTS token_listings_chain_check,
  ADD CONSTRAINT token_listings_chain_check
    CHECK (chain IN (
      -- Full adapter support
      'solana', 'base', 'ethereum', 'bsc', 'polygon', 'arbitrum',
      -- Community-only (no adapter yet)
      'xrpl', 'ton', 'tron', 'cardano', 'sui'
    ));
