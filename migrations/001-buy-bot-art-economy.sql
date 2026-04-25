-- ============================================
-- MIGRATION: Buy Bot Art Economy
-- Run in Supabase SQL Editor
-- ============================================

-- BUY CARD POOL
-- Approved art images used as buy card backgrounds
CREATE TABLE IF NOT EXISTS buy_card_pool (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id uuid REFERENCES token_listings(id) ON DELETE CASCADE, -- NULL = global default art
  image_base64 text NOT NULL,
  tier int CHECK (tier BETWEEN 1 AND 4), -- NULL = all tiers
  media_type text DEFAULT 'image',
  source text DEFAULT 'upload',
  submitted_by_user_id bigint,
  submitted_by_username text,
  admin_approved boolean DEFAULT false,
  approved_at timestamptz DEFAULT now(),
  active boolean DEFAULT true,
  used_count int DEFAULT 0,
  created_at timestamptz DEFAULT now()
);

-- For global default art lookups (listing_id IS NULL)
CREATE INDEX IF NOT EXISTS idx_buy_card_pool_global ON buy_card_pool(active, tier) WHERE listing_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_buy_card_pool_listing ON buy_card_pool(listing_id);
CREATE INDEX IF NOT EXISTS idx_buy_card_pool_active ON buy_card_pool(listing_id, active);

-- ART EVENTS
-- Community art submission events started by group admins
CREATE TABLE IF NOT EXISTS art_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id uuid NOT NULL REFERENCES token_listings(id) ON DELETE CASCADE,
  group_id text NOT NULL,
  created_by bigint NOT NULL,
  ends_at timestamptz NOT NULL,
  status text DEFAULT 'active' CHECK (status IN ('active', 'ended')),
  total_submissions int DEFAULT 0,
  created_at timestamptz DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_art_events_group ON art_events(group_id, status);
CREATE INDEX IF NOT EXISTS idx_art_events_listing ON art_events(listing_id);

-- ART EVENT SUBMISSIONS
-- Individual art pieces submitted by community during events
CREATE TABLE IF NOT EXISTS art_event_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES art_events(id) ON DELETE CASCADE,
  listing_id uuid NOT NULL REFERENCES token_listings(id) ON DELETE CASCADE,
  submitted_by_user_id bigint NOT NULL,
  submitted_by_username text,
  image_base64 text NOT NULL,
  votes int DEFAULT 0,
  status text DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at timestamptz DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_art_submissions_event ON art_event_submissions(event_id);
CREATE INDEX IF NOT EXISTS idx_art_submissions_status ON art_event_submissions(event_id, status);

-- ART EVENT VOTES
-- Dedup votes per user per submission
CREATE TABLE IF NOT EXISTS art_event_votes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  submission_id uuid NOT NULL REFERENCES art_event_submissions(id) ON DELETE CASCADE,
  telegram_user_id bigint NOT NULL,
  created_at timestamptz DEFAULT now(),
  UNIQUE(submission_id, telegram_user_id)
);

-- BUY BOT CONFIG
-- Per-listing tier thresholds (separate from group-level buybot_config)
CREATE TABLE IF NOT EXISTS buy_bot_config (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id uuid NOT NULL REFERENCES token_listings(id) ON DELETE CASCADE,
  threshold_t1 numeric DEFAULT 0.5,  -- SOL: tier 1 minimum
  threshold_t2 numeric DEFAULT 3,    -- SOL: tier 2 minimum
  threshold_t3 numeric DEFAULT 10,   -- SOL: tier 3 minimum
  threshold_t4 numeric DEFAULT 25,   -- SOL: tier 4 minimum
  tiers_active int DEFAULT 4,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  UNIQUE(listing_id)
);

-- RPC: increment event submission counter atomically
CREATE OR REPLACE FUNCTION increment_event_submissions(event_uuid UUID)
RETURNS void AS $$
BEGIN
  UPDATE art_events
  SET total_submissions = total_submissions + 1
  WHERE id = event_uuid;
END;
$$ LANGUAGE plpgsql;
