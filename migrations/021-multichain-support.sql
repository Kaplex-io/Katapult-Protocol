-- migrations/021-multichain-support.sql
-- Adds chain tracking to buy events, token gates, and listings.
-- Subscription payments stay SOL-only — simpler and most users already hold SOL.

-- buy_events: native amount column stays named sol_amount (it's "native")
--             but new rows need to know which chain they came from
alter table buy_events
  add column if not exists chain text default 'solana' not null;

create index if not exists idx_buy_events_chain_alerted
  on buy_events (chain, alerted);

-- Token gates can target EVM tokens, so gate tables need chain awareness
alter table gate_config
  add column if not exists chain text default 'solana' not null;

alter table gate_verifications
  add column if not exists chain text default 'solana' not null;

-- token_listings already has chain but let's enforce NOT NULL going forward
alter table token_listings
  alter column chain set default 'solana';

update token_listings set chain = 'solana' where chain is null;

alter table token_listings
  alter column chain set not null;
