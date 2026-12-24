# Test checklist (on a device)

Use test keys: `npm run newkeys -- --count 3 --days 1 --batch test1` and import them.

## First start
- [ ] The home screen shows the name Cncord and the icon.
- [ ] The first screen shows the app icon, "Cncord", the subtitle, "Dev: Cfno X Noir", the key field and Activate. Nothing is cut off, also on a small phone and in landscape.
- [ ] Switch the phone between light and dark: the screen follows.
- [ ] A wrong key shows an error and a haptic. A good key shows the welcome animation, then "Continue".
- [ ] After Continue: the About screen with four cards. Open is dim until "Accepted all this" is ticked. Open enters the app.
- [ ] The About screen is not shown again on the next start. Settings > Cncord > About Cncord shows it again with Close.

## Settings > Cncord
- [ ] Subscription: account, expiry date with days left, "Enter a new key" adds time (welcome screen shows the new end).
- [ ] Developers, Buy a key / Support (two Instagram rows with the icon, Discord server) open the right links.
- [ ] Privacy: the Face ID row shows on a phone that can unlock; turning it on asks Face ID once; closing the app for 30 seconds locks it; a failed attempt stays locked and the button tries again.
- [ ] With an owner key and an owner Discord account: the Subscribers panel lists users with days left. With any other account it is not there.

## Pause and reminders
- [ ] Change a test subscription with the admin tool and check the reminders arrive (3 days, 1 day, end).
- [ ] Let the Sideloadly signing expire, reinstall, and check the days did not run during the gap (`lookup` shows `signing_expired`).

## If something fails
Run the iOS workflow again with `extras` = off. If that builds, the problem is in the extras; send the error text.
