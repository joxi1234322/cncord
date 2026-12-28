# Cncord license server

Cloudflare Worker + D1 database. Sells 30-day keys, binds them to a device, and hands the app a signed token.
Free Cloudflare plan is enough.

## One-time setup (run these in a terminal inside this folder)

1. Install Node.js LTS from https://nodejs.org, then close and reopen the terminal.
2. `npm install`
3. `npx wrangler login`            (a browser opens, log in to Cloudflare and allow)
4. `npx wrangler d1 create cncord-license`
   - Copy the `database_id` it prints into `wrangler.toml` (already filled in for this copy).
   - If it asks "Would you like Wrangler to add it on your behalf?" answer **no**.
5. `npx wrangler d1 execute cncord-license --remote --file=schema.sql`
6. `npm run keygen`                (creates signing-private.jwk.json = SECRET, and license-public-key.txt = public)
7. `npm run deploy`                (prints your URL, like https://cncord-license.YOURNAME.workers.dev)
   - The first time it asks you to choose a workers.dev subdomain name. Pick anything.
   - Put the URL in a new file called `server-url.txt` (one line).
8. `npm run secrets`               (uploads the signing key and a random admin token; the token is saved in admin-token.txt)
9. `npm run newkeys -- --count 100 --days 30 --batch batch1`
   `npx wrangler d1 execute cncord-license --remote --file=out/keys-batch1.sql`
10. `npm run admin -- stats`       (should show 100 unused keys)

Send these two things (both are safe to share) when asked: the Worker URL and the content of `license-public-key.txt`.

## Never share or lose

- `signing-private.jwk.json`  (if it leaks, anyone can forge subscriptions; if you lose it, every customer must re-activate)
- `admin-token.txt`
- `out/keys-*.txt`            (the actual keys, the server only stores their hashes)

Make a backup copy of these three somewhere safe (not on GitHub).

## Daily use

- More keys:        `npm run newkeys -- --count 50 --days 30 --batch batch2`, then import `out/keys-batch2.sql` like step 9.
- Check a key:      `npm run admin -- lookup XXXXX-XXXXX-XXXXX-XXXXX`
- Disable a key:    `npm run admin -- revoke KEY`   (also disables the subscription it belongs to)
- Undo:             `npm run admin -- unrevoke KEY`
- Add days:         `npm run admin -- extend KEY 10`
- Label a key:      `npm run admin -- note KEY "buyer name"`

## Rules built in

- A key adds 30 days. A new key on a device that still has time adds 30 days on top of what is left.
- A subscription can move to another device 2 times (type the same key on the new device).
- All times come from the server clock.
- 20 wrong keys from one IP within an hour blocks that IP for the rest of the hour.

## Windows tip

If PowerShell says "running scripts is disabled", either use the classic Command Prompt (cmd), or run once:
`Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`

## Update 2 (pause credit, owner keys, subscribers panel)

If your database was made with the first version, do this once (from this folder):

1. Copy the new files over the old ones (src/index.js, schema.sql, migrate-2.sql, scripts/keys.mjs).
2. `npx wrangler d1 execute cncord-license --remote --file=migrate-2.sql`   (run it only ONCE; a second run says "duplicate column")
3. `npm run deploy`

New things:

- Days stand still while the app cannot open. The app reports when its signing ends: if that passed, the days stood still from that
  moment until the app comes back, up to 30 days in total per subscription. A gap with no known cause (a revoked certificate, or a
  deleted app) gives back up to 5 days in total per subscription, and only when the app was away 4 days or more (it runs 3 days
  without the server). Change `UNKNOWN_MIN_AWAY`, `UNKNOWN_CAP` and `KNOWN_CAP` at the top of `src/index.js` for other limits.
  The signing date comes from the app itself, so somebody who forges requests can still get the 30 days: that is why it is capped.
- `npm run admin -- lookup KEY` now shows when the app was last seen, when its signing ends, the days given back, and the Discord account.
  Use it before you give extra days to somebody who writes to you.
- Owner keys: `npm run newkeys -- --count 1 --days 365 --owner --batch owner-noir`, then import the .sql file like any other batch.
  An app activated with an owner key gets the Subscribers panel in Settings > Cncord (only if the Discord account is one of the two owners).

## Referral (invite 3 friends, get 5 days free)

Implemented, flag-gated off by default, not deployed. See `REFERRAL.md` for design,
client contract, deploy and rollback steps. Tests: `npm test`.
