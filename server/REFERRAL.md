# Referral: invite 3 friends, get 5 days free

Share Cncord with friends. When **3 distinct people** install and activate with your referral
code, your subscription is extended by **5 days, once**. Server side only in this change;
the client contract for the bundle/native teams is at the bottom.

**Status: implemented locally, NOT deployed.** Everything is behind the `REFERRAL_ENABLED`
flag (absent/off = referral routes return 404 and `/v1/activate` ignores `referralCode`
completely, so the existing license flow is byte-for-byte the old behavior).

## Design decisions

- **One code per subscription, forever.** 16 characters from the same Crockford-style
  alphabet as license keys (no I/L/O/U), shown as `XXXX-XXXX-XXXX-XXXX`. 80 bits of
  randomness, so codes cannot be guessed or enumerated. Input is normalized like keys
  (case/dashes ignored, O→0, I/L→1).
- **The code is public, not a credential.** It is stored in plain text because the owner
  must be able to re-read and share it. Knowing a code only attributes a future *paid*
  activation to its owner; it can never grant days by itself. All owner endpoints use the
  existing auth: `{sub, device, vendor}` must match a non-revoked subscription (same check
  as `/v1/profile`).
- **A friend counts only on a genuinely new activation**: an unused key redeemed on a
  device/vendor that has never had a subscription. Renewals, rebinds, returning expired
  users, and owner-key activations never count.
- **Attribution is best-effort on the activation path.** A bad/missing code, or even a
  missing migration, never fails or delays a paid activation; the response just carries
  `referral: {attributed: false}`.
- **The reward is granted automatically** the moment the 3rd friend activates, extending
  from `max(now, current end)` (like `/admin/extend`), so an already-expired referrer
  revives with 5 days from now. `/v1/referral/claim` is the idempotent repair/revive path.
- **No PII, no raw device id** in the referral tables: only
  `SHA-256("cncord-referral-device-v1:" + device_id)`. (The pre-existing `subs` table
  still stores raw device/vendor ids as before; this feature does not add to that.)

## Schema (`migrate-3-referral.sql`, additive, idempotent)

| Table | Purpose | Key constraints |
|---|---|---|
| `referrals` | one share code per subscription | `code` PK, `referrer_sub_id` UNIQUE, `disabled` kill-switch |
| `referral_activations` | one row per counted friend | `referee_sub_id` UNIQUE (attributed once, ever), `device_hash` UNIQUE (same device never counts twice, for anyone) |
| `referral_rewards` | one row per granted milestone | PK `(referrer_sub_id, milestone)` — the exactly-once guarantee |

Fresh installs get the same tables from `schema.sql`; existing databases run the migration.

### Exactly-once grant

`tryGrantReward` runs one atomic D1 `batch`: (1) `INSERT OR IGNORE` the reward row, guarded
in SQL by `count >= 3` and referrer not revoked; (2) `UPDATE subs SET expires_at =
MAX(now, expires_at) + 5 days` **only where a reward row with this request's `claim_id`
exists**. A concurrent loser inserts nothing, so its update matches nothing. Double-claim,
4th friend, and claim-after-auto-grant are all no-ops (tested).

## Endpoints (all POST, JSON, flag-gated)

Auth body for owner endpoints: `{sub, device, vendor}` exactly like `/v1/profile`
(the bundle's `postLicense(auth, path, body)` already sends this).

### `POST /v1/referral/code`
Get-or-create my code. Requires an **active** subscription.
```json
{ "ok": true, "referral": {
  "enabled": true, "code": "AB3D...", "code_formatted": "AB3D-....-....-....",
  "share_link": "https://<site>/get?ref=AB3D..." ,
  "count": 1, "needed": 3, "remaining": 2, "reward_days": 5,
  "reward_status": "in_progress", "granted_at": null,
  "exp": 1234567890, "days_left": 24 } }
```
`share_link` is `null` unless `REFERRAL_SHARE_URL` is set (see deploy steps).

### `POST /v1/referral/progress`
Same response shape, never creates a code (`code: null` until `/code` is called).
Works for an expired subscription so the app can show "your 5 days are ready".
`reward_status`: `not_started` | `in_progress` | `ready` (≥3, not yet granted — claim
will grant) | `granted`.

### `POST /v1/referral/claim`
Idempotent grant. Success: `{ok:true, granted_now:bool, exp, days_left, referral:{...}}`.
Not enough friends yet: `{ok:false, error:"referral_incomplete", referral:{...}}`.
After a grant the client must call `/v1/check` to refresh its signed token (claim returns
no token, on purpose: token issuing stays in one place).

### `POST /v1/activate` + optional `referralCode`  ← preferred attribution path
Native activation screen adds an optional "Referral code (optional)" field and sends it
alongside `{key, device, vendor}`. Response gains `referral: {attributed: bool}` when the
flag is on and a code was sent. Activation succeeds regardless of the code.

### `POST /v1/referral/redeem`  ← fallback if native screen can't change
`{sub, device, vendor, referralCode}` attributes this subscription after activation.
Only for subscriptions **created within the last 7 days**, once ever — so at launch the
existing user base cannot be retroactively farmed, and a friend who forgot the code at
activation can still add it from Settings. Errors: `invalid_code`, `self_referral`,
`already_counted`, `referral_window_closed`, `referrer_inactive`, `owner_not_counted`.

Common errors: `404 not_found` (flag off — hide the UI), `403 unknown` (auth mismatch),
`expired`, `429 rate_limited`.

## Anti-abuse

- Self-referral blocked three ways: same subscription, same device id, or same vendor id
  as the referrer.
- Same device counts once ever (`device_hash` UNIQUE); same subscription is attributed
  once ever (`referee_sub_id` UNIQUE). Reinstalling doesn't help: vendor match finds the
  old subscription, and a renewal activation never counts.
- Each counted friend must redeem a real unused key on a new device, so farming costs a
  30-day key per fake friend to earn 5 days once. **Warning:** if free/trial keys are ever
  issued through this server's `keys` table, trial activations would count — do not issue
  free keys here, or add a key-type flag first. (The website 5-hour trial is a separate
  system and does not touch this server.)
- Failed referral attempts (bad auth, bad code) are rate-limited per IP in the existing
  `rl` table under a separate `refip:` bucket: 20/hour, same as activation. Referral
  guessing cannot lock anyone out of key activation, and vice versa.
- Reward is once per referrer (milestone 3 only). Extra friends are recorded but earn
  nothing until/unless a future milestone is added.
- Per-code kill switch: `UPDATE referrals SET disabled = 1 WHERE code = '...';`

## Client contract (bundle + native teams)

**Where:** Settings → Cncord → "Invite friends" row/section, visible only when
`/v1/referral/progress` (or `/code`) returns `ok` — a 404 means the feature is off, hide
the section entirely, no error toast.

**Progress UI data:** everything comes from the `referral` object above. Suggested copy:
- `not_started` / `in_progress`: "Invite 3 friends who activate Cncord and get 5 days
  free. {count}/3 friends joined." + code + Share button.
- `ready`: "You earned 5 free days!" + Claim button → `POST /v1/referral/claim`, then
  `/v1/check`, then refresh days-left UI.
- `granted`: "5 free days added 🎉 {count} friends joined." (Share button can stay.)

**Share text** (use `share_link` when non-null, else just the code):
```
Try Cncord — Discord, but better on iPhone. Get it here: {share_link}
Use my referral code {code_formatted} when you activate.
```
Link format is `{REFERRAL_SHARE_URL}?ref={CODE}` (code without dashes). Important honesty
note: tapping the link does **not** auto-attribute — there is no deep-link into the
sideloaded app. The landing page should display the `ref` code prominently next to the
IPA download, and the friend types it at activation (or in Settings via redeem).

**Friend side:** native activation screen gets an optional referral-code field →
`referralCode` on `/v1/activate`. If that screen cannot change soon, bundle shows a
one-time "Got a referral code from a friend?" prompt after first activation (only while
the subscription is < 7 days old; remember dismissal locally) → `/v1/referral/redeem`.
Server is the source of truth; local flags only control prompt visibility.

**Do not** invent counts client-side, cache progress across days, or show the section to
expired users as an invite CTA (progress still loads for them; show claim state instead).

## Deploy steps (parent/ayoube — nothing here was run)

1. Apply the migration (additive, safe to re-run):
   `npx wrangler d1 execute cncord-license --remote --file=migrate-3-referral.sql`
2. Deploy the Worker **with the flag still off** (default): `npm run deploy`.
   Verify: `POST /v1/referral/progress` → 404; normal activate/check still work.
3. Set vars (wrangler.toml `[vars]` or dashboard — these are not secrets):
   `REFERRAL_ENABLED = "1"` and `REFERRAL_SHARE_URL = "https://<cncord site>/<get page>"`.
   Redeploy.
4. Verify with your own subscription: `/v1/referral/code` returns a code, progress shows
   `0/3`. Then one real friend activation with the code → progress `1/3`.
5. Ship the client UI only after step 4 (404-hiding makes early client ship safe anyway).

## Rollback

Set `REFERRAL_ENABLED` to `"0"` (or remove it) and redeploy: routes 404, activation
ignores codes, license flow is exactly the old one. Tables and any already-granted 5 days
stay (granted days are not clawed back). No migration rollback is needed; the tables are
inert when the flag is off.

## Admin queries (manual, D1 console)

```sql
SELECT COUNT(*) FROM referrals;                                   -- codes created
SELECT COUNT(*) FROM referral_activations;                        -- friends counted
SELECT COUNT(*) FROM referral_rewards;                            -- rewards granted
SELECT referrer_sub_id, COUNT(*) n FROM referral_activations
 GROUP BY 1 ORDER BY n DESC LIMIT 20;                             -- top referrers
UPDATE referrals SET disabled = 1 WHERE code = '...';             -- kill one code
```

## Tests

`node --test test/referral.test.mjs` (or `npm test`) — 10 tests, in-memory SQLite fake D1
(real UNIQUE constraints + batch), throwaway signing key, no network: migration
idempotency, flag-off 404 + untouched activation (even without referral tables),
flag-on-without-migration activation still succeeds, code idempotency/format/auth,
3-friend auto-grant exactly once (4th friend + re-claim no-op, device stored hashed),
self/duplicate/renewal/owner/invalid never count, redeem 7-day window, concurrent claims
grant once, expired referrer revives, per-IP rate limit isolation, existing
activate+check flow unchanged.
