-- 025-spotlight-system.sql
-- Katapult Spotlight — monitors token X accounts for notable new followers,
-- generates dual-reference AI art (follower PFP + token mascot).

-- ── spotlight_config: per-group spotlight settings ──────────────────────────
create table if not exists spotlight_config (
  id                  uuid default gen_random_uuid() primary key,
  group_id            text not null,
  listing_id          uuid references token_listings(id) on delete cascade,
  twitter_handle      text not null,
  enabled             boolean not null default false,
  min_threshold       int not null default 500,
  subscription_tier   text not null default 'standard',
  last_known_followers int not null default 0,
  created_at          timestamptz default now()
);
create unique index if not exists idx_spotlight_config_group
  on spotlight_config (group_id);
create index if not exists idx_spotlight_config_enabled
  on spotlight_config (enabled) where enabled = true;
alter table spotlight_config enable row level security;

-- ── spotlight_followers: last-seen follower IDs for diffing ─────────────────
create table if not exists spotlight_followers (
  id              uuid default gen_random_uuid() primary key,
  listing_id      uuid references token_listings(id) on delete cascade,
  follower_ids    jsonb not null default '[]'::jsonb,
  last_checked_at timestamptz default now(),
  updated_at      timestamptz default now()
);
create unique index if not exists idx_spotlight_followers_listing
  on spotlight_followers (listing_id);
alter table spotlight_followers enable row level security;

-- ── spotlight_events: individual follow alert history ────────────────────────
create table if not exists spotlight_events (
  id                    uuid default gen_random_uuid() primary key,
  listing_id            uuid references token_listings(id) on delete cascade,
  group_id              text not null,
  follower_x_id         text not null,
  follower_username     text not null,
  follower_display_name text,
  follower_count        int not null,
  follower_pfp_url      text,
  tier                  int not null check (tier between 0 and 3),
  art_file_id           text,
  notified              boolean not null default false,
  created_at            timestamptz default now()
);
create index if not exists idx_spotlight_events_listing
  on spotlight_events (listing_id, created_at desc);
create unique index if not exists idx_spotlight_events_dedup
  on spotlight_events (listing_id, follower_x_id);
alter table spotlight_events enable row level security;
