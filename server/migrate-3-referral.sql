-- Referral feature (share Cncord, 3 distinct activated friends = +5 days for the referrer, once).
-- Additive only: no DROP / DELETE / ALTER. Safe to run more than once (IF NOT EXISTS everywhere).
-- Apply BEFORE deploying code that has REFERRAL_ENABLED on; with the flag off the Worker never
-- touches these tables, so order is not critical as long as the flag stays off until this ran.
--   npx wrangler d1 execute cncord-license --remote --file=migrate-3-referral.sql

-- One referral code per subscription. The code itself is stored in plain text on purpose:
-- it is a public share code (the owner sends it to friends), not a credential. Knowing a code
-- only attributes a future paid activation to its owner; it can never grant days by itself.
CREATE TABLE IF NOT EXISTS referrals (
  code             TEXT PRIMARY KEY,            -- normalized: 16 chars, Crockford-style alphabet, no dashes
  referrer_sub_id  TEXT NOT NULL UNIQUE,        -- subs.id of the owner; one code per subscription, ever
  created_at       INTEGER NOT NULL,
  disabled         INTEGER NOT NULL DEFAULT 0   -- 1: admin kill-switch for a single code (set by hand in D1)
);
CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(referrer_sub_id);

-- One row per counted friend activation. No PII and no raw device id: device_hash is
-- SHA-256("cncord-referral-device-v1:" + device_id). The UNIQUE constraints are the anti-abuse core:
--   referee_sub_id UNIQUE -> a subscription can be attributed to one referrer, once, ever
--   device_hash    UNIQUE -> the same device can never count twice, for anyone
CREATE TABLE IF NOT EXISTS referral_activations (
  id              TEXT PRIMARY KEY,
  referrer_sub_id TEXT NOT NULL,
  referee_sub_id  TEXT NOT NULL UNIQUE,
  device_hash     TEXT NOT NULL UNIQUE,
  source          TEXT NOT NULL DEFAULT 'activate',  -- activate | redeem
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_referral_activations_referrer ON referral_activations(referrer_sub_id);

-- One row per granted milestone. PRIMARY KEY (referrer_sub_id, milestone) is what makes the
-- +5 days exactly-once even under concurrent claims: only the request whose INSERT lands
-- (claim_id matches) runs the UPDATE that extends the subscription, in the same D1 batch.
CREATE TABLE IF NOT EXISTS referral_rewards (
  referrer_sub_id TEXT NOT NULL,
  milestone       INTEGER NOT NULL,             -- 3 = the "3 friends" milestone (only one for now)
  days            INTEGER NOT NULL,             -- days granted (5)
  status          TEXT NOT NULL DEFAULT 'granted',
  claim_id        TEXT NOT NULL,                -- UUID of the request that won the grant
  granted_at      INTEGER NOT NULL,
  PRIMARY KEY (referrer_sub_id, milestone)
);
