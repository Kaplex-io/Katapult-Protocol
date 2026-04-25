-- 026-nft-atom-engine.sql
-- NFT V3: Atom-based trait engine — combinatorial prompt generation
-- from a library of ~3,520 trait atoms with body-part occupation,
-- state machine, chaos pools, hero atoms, and safety risk tracking.

-- ── nft_atoms: the full trait library ────────────────────────────────────────
-- Each atom is a prompt fragment that can be combined with others
-- to build unique per-piece prompts. Sampled at generation time based
-- on rarity tier, chaos flag, capability requirements, body-part
-- occupation, state conflicts, and hero constraints.
create table if not exists nft_atoms (
  id                        text primary key,
  category                  text not null,
  fragment                  text not null,
  label                     text not null,
  tier                      text not null check (tier in ('common', 'uncommon', 'rare', 'legendary')),
  is_chaos                  boolean not null default false,
  weight                    int not null default 10,
  is_hero                   boolean not null default false,
  requires                  jsonb not null default '[]',
  conflicts_with            jsonb not null default '[]',
  body_parts                jsonb not null default '[]',
  covers                    jsonb not null default '[]',
  removes                   jsonb not null default '[]',
  overrides_character_lock  boolean not null default false,
  requires_hand             boolean not null default false,
  states_requires           jsonb not null default '[]',
  states_prohibits          jsonb not null default '[]',
  safety_risk               text not null default 'low' check (safety_risk in ('low', 'medium', 'high')),
  theme_blacklist           jsonb,
  created_at                timestamptz default now()
);
create index if not exists idx_nft_atoms_cat_tier_chaos
  on nft_atoms (category, tier, is_chaos);
create index if not exists idx_nft_atoms_hero
  on nft_atoms (category) where is_hero = true;
create index if not exists idx_nft_atoms_safety
  on nft_atoms (safety_risk);
alter table nft_atoms enable row level security;

-- ── nft_generation_jobs: resumable batch generation jobs ─────────────────────
-- Each job processes a set of slots (one per piece). Survives bot restarts
-- via DB-backed state + heartbeat. Workers restore from 'running'/'paused'.
create table if not exists nft_generation_jobs (
  id                  uuid default gen_random_uuid() primary key,
  collection_id       uuid references nft_collections(id) on delete cascade,
  admin_user_id       text not null,
  collection_name     text,
  collection_size     int not null,
  theme_slug          text not null,
  base_image_base64   text,
  capability_scan     jsonb,
  rarity_distribution jsonb not null default '{"common":0.60,"uncommon":0.25,"rare":0.10,"legendary":0.05}',
  categories_enabled  jsonb,
  chaos_settings      jsonb not null default '{"enabled":false}',
  generation_mode     text not null default 'batch'
                      check (generation_mode in ('batch', 'wave')),
  wave_size           int default 10,
  preserve_character  boolean not null default true,
  status              text not null default 'pending'
                      check (status in ('pending', 'in_progress', 'paused', 'complete', 'failed')),
  completed_count     int not null default 0,
  failed_count        int not null default 0,
  last_heartbeat      timestamptz default now(),
  group_id            text,
  listing_id          uuid references token_listings(id),
  created_at          timestamptz default now(),
  updated_at          timestamptz default now(),
  completed_at        timestamptz
);
create index if not exists idx_nft_jobs_status
  on nft_generation_jobs (status) where status in ('in_progress', 'paused');
create index if not exists idx_nft_jobs_collection
  on nft_generation_jobs (collection_id);
create index if not exists idx_nft_jobs_group
  on nft_generation_jobs (group_id);
alter table nft_generation_jobs enable row level security;

-- ── nft_generation_slots: per-piece slot state ───────────────────────────────
-- One row per piece to generate. Status tracks progress so interrupted
-- jobs can resume from the last incomplete slot. Atoms are pre-selected
-- and stored so resume uses the same atoms.
create table if not exists nft_generation_slots (
  id                  uuid default gen_random_uuid() primary key,
  job_id              uuid not null references nft_generation_jobs(id) on delete cascade,
  slot_index          int not null,
  piece_rarity        text not null,
  atoms_selected      jsonb,
  prompt_assembled    text,
  status              text not null default 'pending'
                      check (status in ('pending', 'generating', 'generated', 'failed', 'approved', 'rejected')),
  output_image_base64 text,
  piece_id            uuid references nft_pieces(id) on delete set null,
  regen_count         int not null default 0,
  safety_rejections   int not null default 0,
  error_message       text,
  updated_at          timestamptz default now(),
  unique (job_id, slot_index)
);
create index if not exists idx_nft_slots_job_status
  on nft_generation_slots (job_id, status);
alter table nft_generation_slots enable row level security;

-- ── nft_collection_scans: capability scan results per collection ─────────────
create table if not exists nft_collection_scans (
  id              uuid default gen_random_uuid() primary key,
  collection_id   uuid references nft_collections(id) on delete cascade,
  listing_id      uuid references token_listings(id),
  scan_data       jsonb not null,
  base_image_hash text,
  created_at      timestamptz default now()
);
create index if not exists idx_nft_scans_collection
  on nft_collection_scans (collection_id);
alter table nft_collection_scans enable row level security;

-- ── Extend nft_collections for v3 ───────────────────────────────────────────
alter table nft_collections
  add column if not exists theme_slug text;
alter table nft_collections
  add column if not exists base_image_base64 text;
alter table nft_collections
  add column if not exists capability_scan jsonb;
alter table nft_collections
  add column if not exists generation_job_id uuid;
alter table nft_collections
  add column if not exists chaos_enabled boolean not null default false;
alter table nft_collections
  add column if not exists background_style text not null default 'scene'
  check (background_style in ('scene', 'minimal', 'mixed'));
