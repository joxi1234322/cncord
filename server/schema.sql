-- One row per sold key. Only the SHA-256 of the key is stored, never the key itself.
CREATE TABLE IF NOT EXISTS keys (
  key_hash   TEXT PRIMARY KEY,
  days       INTEGER NOT NULL DEFAULT 30,
  status     TEXT NOT NULL DEFAULT 'unused',   -- unused | used | revoked
  sub_id     TEXT,
  note       TEXT,
  batch      TEXT,
  created_at INTEGER NOT NULL,
  used_at    INTEGER,
  owner      INTEGER NOT NULL DEFAULT 0       -- 1: the subscription made with it gets the owner panel
);

-- One row per subscription (one per device). Redeeming more keys on the same device adds time to it.
CREATE TABLE IF NOT EXISTS subs (
  id         TEXT PRIMARY KEY,
  device_id  TEXT NOT NULL,
  vendor_id  TEXT,
  expires_at INTEGER NOT NULL,
  rebinds    INTEGER NOT NULL DEFAULT 0,
  revoked    INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  owner      INTEGER NOT NULL DEFAULT 0,
  last_seen  INTEGER,                         -- when the app last reached the server
  sign_exp   INTEGER,                         -- when the app's signing ends, as the app reported at that time
  credit_known   INTEGER NOT NULL DEFAULT 0,  -- seconds given back because the signing ran out
  credit_unknown INTEGER NOT NULL DEFAULT 0,  -- seconds given back for a gap with no known cause
  discord_id   TEXT,
  discord_name TEXT
);
CREATE INDEX IF NOT EXISTS idx_subs_device ON subs(device_id);
CREATE INDEX IF NOT EXISTS idx_subs_vendor ON subs(vendor_id);

-- Failed-attempt counters per IP (hashed)
CREATE TABLE IF NOT EXISTS rl (
  bucket   TEXT PRIMARY KEY,
  count    INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);

-- Referral feature (see REFERRAL.md). Existing databases get these from migrate-3-referral.sql.
CREATE TABLE IF NOT EXISTS referrals (
  code             TEXT PRIMARY KEY,
  referrer_sub_id  TEXT NOT NULL UNIQUE,
  created_at       INTEGER NOT NULL,
  disabled         INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(referrer_sub_id);

CREATE TABLE IF NOT EXISTS referral_activations (
  id              TEXT PRIMARY KEY,
  referrer_sub_id TEXT NOT NULL,
  referee_sub_id  TEXT NOT NULL UNIQUE,
  device_hash     TEXT NOT NULL UNIQUE,
  source          TEXT NOT NULL DEFAULT 'activate',
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_referral_activations_referrer ON referral_activations(referrer_sub_id);

CREATE TABLE IF NOT EXISTS referral_rewards (
  referrer_sub_id TEXT NOT NULL,
  milestone       INTEGER NOT NULL,
  days            INTEGER NOT NULL,
  status          TEXT NOT NULL DEFAULT 'granted',
  claim_id        TEXT NOT NULL,
  granted_at      INTEGER NOT NULL,
  PRIMARY KEY (referrer_sub_id, milestone)
);
