-- Phase 2: Add Ethereum, BSC, Polygon, Arbitrum to supported chains
-- Apply via Supabase SQL editor when ready to accept listings on new chains.

ALTER TABLE token_listings
  DROP CONSTRAINT IF EXISTS token_listings_chain_check,
  ADD CONSTRAINT token_listings_chain_check
    CHECK (chain IN ('solana', 'base', 'ethereum', 'bsc', 'polygon', 'arbitrum'));
