-- 023-raid-system.sql
-- Raid bot system — coordinated X engagement campaigns from Telegram groups

-- ── raid_config: per-group raid settings ─────────────────────────────────────
create table if not exists raid_config (
  id              uuid default gen_random_uuid() primary key,
  group_id        text not null,
  listing_id      uuid references token_listings(id),
  theme           text not null default 'war_room',
  default_timer   int not null default 30,
  default_target_likes   int,
  default_target_rts     int,
  default_target_replies int,
  auto_pin        boolean not null default true,
  created_at      timestamptz default now()
);
create unique index if not exists idx_raid_config_group
  on raid_config (group_id);
alter table raid_config enable row level security;

-- ── raid_art_pool: mirrors buy_card_pool structure ───────────────────────────
create table if not exists raid_art_pool (
  id              uuid default gen_random_uuid() primary key,
  group_id        text not null,
  listing_id      uuid references token_listings(id),
  tier            int not null check (tier between 1 and 5),
  theme           text not null default 'war_room',
  media_type      text not null default 'image' check (media_type in ('image', 'video')),
  image_base64    text,
  file_id         text,
  source          text not null default 'wizard' check (source in ('wizard', 'upload')),
  prompt_used     text,
  active          boolean not null default true,
  is_uploaded     boolean not null default false,
  created_at      timestamptz default now()
);
create index if not exists idx_raid_art_pool_group_tier
  on raid_art_pool (group_id, theme, tier, active);
alter table raid_art_pool enable row level security;

-- ── raid_events: one row per raid session ────────────────────────────────────
create table if not exists raid_events (
  id              uuid default gen_random_uuid() primary key,
  group_id        text not null,
  listing_id      uuid references token_listings(id),
  tweet_urls      jsonb not null default '[]',
  current_tweet_index int not null default 0,
  status          text not null default 'active' check (status in ('active', 'completed', 'cancelled')),
  current_stage   int not null default 1,
  theme           text not null default 'war_room',
  timer_minutes   int not null default 30,
  target_likes    int,
  target_rts      int,
  target_replies  int,
  actual_likes    int,
  actual_rts      int,
  actual_replies  int,
  raider_count    int not null default 0,
  pinned_message_id bigint,
  started_by      text,
  created_at      timestamptz default now(),
  expires_at      timestamptz
);
create index if not exists idx_raid_events_group_status
  on raid_events (group_id, status);
alter table raid_events enable row level security;

-- ── raid_participants: per-raid, per-user actions ────────────────────────────
create table if not exists raid_participants (
  id              uuid default gen_random_uuid() primary key,
  raid_id         uuid not null references raid_events(id) on delete cascade,
  user_id         text not null,
  username        text,
  actions         jsonb not null default '{"like": false, "rt": false, "reply": false, "quote": false}',
  xp_earned       int not null default 0,
  joined_at       timestamptz default now(),
  unique (raid_id, user_id)
);
create index if not exists idx_raid_participants_raid
  on raid_participants (raid_id);
alter table raid_participants enable row level security;

-- ── raid_xp: lifetime XP tracking per user per group ─────────────────────────
create table if not exists raid_xp (
  id              uuid default gen_random_uuid() primary key,
  user_id         text not null,
  group_id        text not null,
  username        text,
  total_xp        int not null default 0,
  weekly_xp       int not null default 0,
  streak_days     int not null default 0,
  last_raid_date  date,
  raid_count      int not null default 0,
  title           text not null default 'recruit',
  badges          jsonb not null default '[]',
  unique (user_id, group_id)
);
create index if not exists idx_raid_xp_group_weekly
  on raid_xp (group_id, weekly_xp desc);
alter table raid_xp enable row level security;
