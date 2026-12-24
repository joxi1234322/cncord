-- Run this ONCE on a database made with the first version (a fresh database made from schema.sql does not need it).
ALTER TABLE keys ADD COLUMN owner INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subs ADD COLUMN owner INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subs ADD COLUMN last_seen INTEGER;
ALTER TABLE subs ADD COLUMN sign_exp INTEGER;
ALTER TABLE subs ADD COLUMN credit_known INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subs ADD COLUMN credit_unknown INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subs ADD COLUMN discord_id TEXT;
ALTER TABLE subs ADD COLUMN discord_name TEXT;
