-- 007-subscriptions.sql
-- Subscription system tables: subscriptions, history, daily usage tracking

-- Active subscriptions (one per entity)
CREATE TABLE IF NOT EXISTS subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type TEXT NOT NULL CHECK (entity_type IN ('group', 'user')),
  entity_id BIGINT NOT NULL,
  tier TEXT NOT NULL DEFAULT 'free' CHECK (tier IN ('free', 'standard', 'premium')),
  paid_by BIGINT,
  tx_signature TEXT,
  amount_sol DECIMAL,
  started_at TIMESTAMPTZ DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  is_trial BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sub_entity_unique
  ON subscriptions(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_sub_expires
  ON subscriptions(expires_at) WHERE expires_at IS NOT NULL;

-- Subscription history (audit trail)
CREATE TABLE IF NOT EXISTS subscription_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type TEXT NOT NULL,
  entity_id BIGINT NOT NULL,
  tier TEXT NOT NULL,
  previous_tier TEXT,
  action TEXT NOT NULL CHECK (action IN ('upgrade', 'downgrade', 'renew', 'expire', 'boost', 'trial_start', 'trial_expire')),
  paid_by BIGINT,
  tx_signature TEXT,
  amount_sol DECIMAL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sub_history_entity
  ON subscription_history(entity_type, entity_id);

-- Daily usage tracking
CREATE TABLE IF NOT EXISTS daily_usage (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type TEXT NOT NULL CHECK (entity_type IN ('group', 'user')),
  entity_id BIGINT NOT NULL,
  usage_date DATE NOT NULL DEFAULT CURRENT_DATE,
  art_gens INTEGER NOT NULL DEFAULT 0,
  video_still_regens INTEGER NOT NULL DEFAULT 0,
  video_regens INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_entity_date
  ON daily_usage(entity_type, entity_id, usage_date);

-- Enable RLS on all three tables
ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE daily_usage ENABLE ROW LEVEL SECURITY;

-- Service role policies (bot uses service key)
CREATE POLICY "service_all_subscriptions" ON subscriptions
  FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "service_all_sub_history" ON subscription_history
  FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "service_all_daily_usage" ON daily_usage
  FOR ALL USING (true) WITH CHECK (true);
