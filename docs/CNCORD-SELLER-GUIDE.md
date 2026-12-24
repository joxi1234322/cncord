# Seller guide

All commands run in the `server/` folder after the one-time setup in `server/README.md`.

## Keys

- 100 keys of 30 days: `npm run newkeys -- --count 100 --days 30 --batch batch1`, then
  `npx wrangler d1 execute cncord-license --remote --file=out/keys-batch1.sql`. The keys to sell are in `out/keys-batch1.txt`.
- Owner key (a year, opens the Subscribers panel for the two owner Discord accounts):
  `npm run newkeys -- --count 1 --days 365 --owner --batch owner-noir`, import the same way.
- The server stores only hashes. Keep `out/keys-*.txt`, `admin-token.txt` and `signing-private.jwk.json` safe and out of GitHub.

## Looking at a subscriber

`npm run admin -- lookup KEY` shows the status, the end date, the days left, how many times it moved, when the app was last seen,
when its signing ends, the Discord account, and the days given back (`signing_expired` and `unexplained`).

Other commands: `stats`, `revoke KEY` (also disables the subscription), `unrevoke KEY`, `extend KEY DAYS`, `note KEY "buyer"`.

## When somebody writes that the app stopped working

1. **Signing expired (Sideloadly, 7 days)**: nothing to do. When the app comes back, the server gives back the exact time it could not open
   (at most 30 days in total per subscription).
2. **Certificate revoked (Scarlet, ESign...)**: the server can't tell it from a deleted app. Away 4 days or more, it gives back up to 5 days
   in total by itself. For more, run `lookup`: `last_seen` shows when the app was last reached and `credit_days` what was given back already.
   Give extra days with `extend` only when the story matches the dates, and ask for a screenshot of the revoked message.
3. **Deleted by the user**: the days keep counting (4 days or more away gives the small allowance of case 2 once).
4. **New phone or reset**: the key moves 2 times. After that: `lookup` to check, then `extend`/new key, or `revoke` and sell a new one.

The numbers (`UNKNOWN_MIN_AWAY`, `UNKNOWN_CAP`, `KNOWN_CAP`) are at the top of `server/src/index.js`; run `npm run deploy` after changing them.
The signing date comes from the app, so somebody who forges requests could still get the capped days.

## What subscribers are told

The About screen (accepted once, and always in Settings > Cncord > About Cncord) says all of the above, that the Discord username and id are
stored, that Cncord is a modified client not approved by Discord, and that it is based on Endcord. Change its text in `aboutSections()` in
`ios/Sources/LicenseGate.m` if your rules change.

## Costs

Cloudflare free plan and a public GitHub repository cost nothing. A private repository has few macOS minutes. A domain (about 10 USD a year)
is optional and lets you move the server without rebuilding the app, because the address is built into the app.
