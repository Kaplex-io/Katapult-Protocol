-- 024-nft-system.sql
-- NFT Collection System — batch collection generator + community NFT events

-- ── nft_collections: admin-generated collections (Mode 1) ────────────────────
create table if not exists nft_collections (
  id              uuid default gen_random_uuid() primary key,
  group_id        text not null,
  listing_id      uuid references token_listings(id),
  name            text not null,
  style           text not null,
  total_pieces    int not null,
  generated_count int not null default 0,
  status          text not null default 'generating'
                  check (status in ('generating', 'complete', 'failed')),
  dna_snapshot    jsonb,
  created_by      text not null,
  created_at      timestamptz default now()
);
create index if not exists idx_nft_collections_group
  on nft_collections (group_id, status);
alter table nft_collections enable row level security;

-- ── nft_pieces: individual pieces in a collection or event ───────────────────
create table if not exists nft_pieces (
  id              uuid default gen_random_uuid() primary key,
  collection_id   uuid references nft_collections(id) on delete cascade,
  event_id        uuid,  -- FK added after nft_events table created
  group_id        text not null,
  listing_id      uuid references token_listings(id),
  creator_user_id text,
  creator_username text,
  piece_index     int,
  image_base64    text,
  file_id         text,
  traits          jsonb not null default '{}',
  rarity          text check (rarity in ('common', 'uncommon', 'rare', 'legendary')),
  hearts          int not null default 0,
  qualified       boolean not null default false,
  auto_locked     boolean not null default false,
  is_winner       boolean not null default false,
  prompt_used     text,
  message_id      bigint,
  created_at      timestamptz default now()
);
create index if not exists idx_nft_pieces_collection
  on nft_pieces (collection_id, piece_index);
create index if not exists idx_nft_pieces_event
  on nft_pieces (event_id, hearts desc);
alter table nft_pieces enable row level security;

-- ── nft_events: community NFT event sessions (Mode 2) ───────────────────────
create table if not exists nft_events (
  id              uuid default gen_random_uuid() primary key,
  group_id        text not null,
  listing_id      uuid references token_listings(id),
  status          text not null default 'active'
                  check (status in ('active', 'ended', 'finalizing', 'completed')),
  duration_days   int not null default 7,
  collection_size int not null default 25,
  heart_threshold int not null default 3,
  rarity_preset   text not null default 'standard'
                  check (rarity_preset in ('standard', 'steep', 'flat')),
  style           text,
  total_submissions int not null default 0,
  total_hearts    int not null default 0,
  pinned_message_id bigint,
  dashboard_message_id bigint,
  started_by      text not null,
  created_at      timestamptz default now(),
  ends_at         timestamptz not null
);
create unique index if not exists idx_nft_events_group_active
  on nft_events (group_id) where status = 'active';
create index if not exists idx_nft_events_group_status
  on nft_events (group_id, status);
alter table nft_events enable row level security;

-- add FK from nft_pieces to nft_events now that table exists
alter table nft_pieces
  add constraint fk_nft_pieces_event
  foreign key (event_id) references nft_events(id) on delete cascade;

-- ── nft_hearts: per-user hearts on NFT pieces ───────────────────────────────
create table if not exists nft_hearts (
  id              uuid default gen_random_uuid() primary key,
  piece_id        uuid not null references nft_pieces(id) on delete cascade,
  user_id         text not null,
  username        text,
  created_at      timestamptz default now(),
  unique (piece_id, user_id)
);
create index if not exists idx_nft_hearts_piece
  on nft_hearts (piece_id);
alter table nft_hearts enable row level security;

-- ── Rarity distribution presets (used by event finalization) ─────────────────
-- standard: 60/25/10/5  steep: 50/25/15/10  flat: 40/30/20/10
-- Stored in code, not DB — this comment documents them for reference.
