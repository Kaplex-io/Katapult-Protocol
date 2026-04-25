-- ============================================
-- MIGRATION 002: Token Gating System
-- Run in Supabase SQL Editor
-- ============================================

-- GATE CONFIG — per-listing gating settings
CREATE TABLE IF NOT EXISTS gate_config (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id uuid NOT NULL REFERENCES token_listings(id) ON DELETE CASCADE,
  chat_id text NOT NULL,
  token_address text NOT NULL,
  enabled boolean DEFAULT false,
  is_premium boolean DEFAULT false,
  tiers_active int DEFAULT 1 CHECK (tiers_active BETWEEN 1 AND 4),
  tier1_name text DEFAULT 'Member',
  tier1_threshold numeric DEFAULT 1000,
  tier2_name text DEFAULT 'VIP',
  tier2_threshold numeric DEFAULT 50000,
  tier3_name text DEFAULT 'Diamond',
  tier3_threshold numeric DEFAULT 250000,
  tier4_name text DEFAULT 'Whale',
  tier4_threshold numeric DEFAULT 1000000,
  reverify_interval_hours int DEFAULT 24,
  welcome_message text DEFAULT 'This group is token-gated. Verify your holdings to unlock access.',
  last_reverify_at timestamptz,
  created_at timestamptz DEFAULT now(),
  UNIQUE(listing_id),
  UNIQUE(chat_id)
);

CREATE INDEX IF NOT EXISTS idx_gate_config_chat ON gate_config(chat_id, enabled);

-- GATE VERIFICATIONS — wallet → user records
CREATE TABLE IF NOT EXISTS gate_verifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gate_config_id uuid NOT NULL REFERENCES gate_config(id) ON DELETE CASCADE,
  listing_id uuid NOT NULL REFERENCES token_listings(id) ON DELETE CASCADE,
  chat_id text NOT NULL,
  telegram_user_id text NOT NULL,
  telegram_username text,
  wallet_address text NOT NULL,
  signature text,
  token_balance numeric DEFAULT 0,
  current_tier int DEFAULT 0,
  tier_name text,
  verified boolean DEFAULT false,
  verified_at timestamptz,
  last_checked_at timestamptz,
  check_count int DEFAULT 0,
  revoked boolean DEFAULT false,
  revoked_at timestamptz,
  revoked_reason text,
  created_at timestamptz DEFAULT now(),
  UNIQUE(chat_id, telegram_user_id)
);

CREATE INDEX IF NOT EXISTS idx_gate_verifications_chat ON gate_verifications(chat_id, verified, revoked);
CREATE INDEX IF NOT EXISTS idx_gate_verifications_recheck ON gate_verifications(verified, revoked, last_checked_at);

-- GATE VERIFICATION LOGS — audit trail
CREATE TABLE IF NOT EXISTS gate_verification_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  verification_id uuid REFERENCES gate_verifications(id) ON DELETE SET NULL,
  chat_id text NOT NULL,
  telegram_user_id text NOT NULL,
  wallet_address text,
  action text NOT NULL, -- 'verified', 'revoked', 'upgraded', 'downgraded'
  old_tier int,
  new_tier int,
  token_balance numeric,
  reason text,
  created_at timestamptz DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_gate_logs_chat ON gate_verification_logs(chat_id);
CREATE INDEX IF NOT EXISTS idx_gate_logs_action ON gate_verification_logs(action);
