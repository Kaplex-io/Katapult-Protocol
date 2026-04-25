-- 033-gemini-call-log.sql
-- Gemini cost fence Phase 1 (logging + caps only, no behavior change beyond
-- cap enforcement). Wires into bot/lib/gemini-logger.js (loggedGeminiCall
-- helper). Sauron reads from gemini_call_log / gemini_spend_daily for its
-- cost_alerts monitor.
--
-- Root cause being solved: March Gemini bill CA$202, ~1000-3300 images
-- billed but only ~32 logged to any Supabase table. Eight call sites in
-- Katapult currently write zero telemetry. This migration creates the
-- write target + the per-pipeline cap table.

create table if not exists gemini_call_log (
  id                  bigserial primary key,
  created_at          timestamptz not null default now(),
  call_site           text not null,
  endpoint            text,
  caller_id           text,
  caller_type         text,
  model               text,
  prompt_hash         text,
  request_params      jsonb,
  retry_count         int not null default 0,
  success             boolean,
  error_code          text,
  duration_ms         int,
  estimated_cost_usd  numeric(10, 6),
  billing_units       int not null default 1,
  cached_hit          boolean not null default false,
  request_id          text
);

create index if not exists idx_gcl_site_time
  on gemini_call_log (call_site, created_at desc);

create index if not exists idx_gcl_prompt_hash
  on gemini_call_log (prompt_hash);

create index if not exists idx_gcl_caller
  on gemini_call_log (caller_id, created_at desc);

create index if not exists idx_gcl_failures
  on gemini_call_log (created_at desc)
  where success = false;

-- Daily aggregation view. Used by Sauron Check 1 (per-pipeline cap approach)
-- and by ad-hoc cost analysis ("what burned most on 04-23?").
create or replace view gemini_spend_daily as
select
  date(created_at)                                 as day,
  call_site,
  count(*)                                         as total_calls,
  count(*) filter (where success = true)           as successes,
  count(*) filter (where success = false)          as failures,
  count(*) filter (where retry_count > 0)          as retry_waste,
  count(*) filter (where cached_hit = true)        as cache_hits,
  sum(estimated_cost_usd)                          as daily_cost_usd,
  count(distinct caller_id)                        as unique_callers
from gemini_call_log
group by date(created_at), call_site;

-- Hourly view. Used for Sauron's hourly cap check + burst detection.
create or replace view gemini_spend_hourly as
select
  date_trunc('hour', created_at)                   as hour,
  call_site,
  count(*)                                         as calls,
  sum(estimated_cost_usd)                          as hourly_cost_usd,
  count(*) filter (where success = false)          as failures
from gemini_call_log
group by date_trunc('hour', created_at), call_site;

-- Per-pipeline caps. Single source of truth for the gemini-logger helper's
-- cap check. Tune after 48h of real data; conservative starting values are
-- seeded below. Global cap (across all call_sites) lives in env var
-- GEMINI_GLOBAL_DAILY_CAP_USD (default 25.00) — not in this table.
create table if not exists gemini_pipeline_caps (
  call_site       text primary key,
  daily_cap_usd   numeric(10, 2) not null,
  hourly_cap_usd  numeric(10, 2),
  enabled         boolean not null default true,
  updated_at      timestamptz not null default now()
);

-- Seed the 8 known call_sites. Values are intentionally conservative: safer
-- to have an admin bump a cap after a throttled run than to discover a
-- runaway pipeline after it drains the budget.
insert into gemini_pipeline_caps (call_site, daily_cap_usd, hourly_cap_usd) values
  ('demo_cards',        10.00, 2.00),
  ('buybot_video',       5.00, 1.50),
  ('buybot_art',         5.00, 1.50),
  ('video_stills',       3.00, 1.00),
  ('spotlight_alert',    1.00, 0.50),
  ('art_events',         2.00, 0.75),
  ('nft_style_preview',  2.00, 0.75),
  ('nft_demo',           3.00, 1.00)
on conflict (call_site) do nothing;
