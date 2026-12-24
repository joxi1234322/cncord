# Cncord (iOS)

Cncord is a Discord client mod for iOS, based on Endcord (https://github.com/Endcord/endcord-mobile). Licenses stay as they are:
`ios/` is OSL-3.0, `bundle/` is GPL-3.0. Keep this repository public so the source stays available to the people you give the app to.

## What is in here

| Folder | What it is |
|---|---|
| `ios/` | The tweak (Objective-C and Logos) that is injected into the Discord IPA, and Cncord's own native screens |
| `bundle/` | The interface that runs inside the app (TypeScript / React Native). Built, signed with your key and published by a workflow |
| `server/` | The license server (Cloudflare Worker + D1 database): keys, subscriptions, owner panel |
| `tools/` | `gen-bundle-key.mjs`, the key pair that signs the interface |
| `.github/workflows/` | `cncord-bundle.yml` (interface) and `ios.yml` (the IPA) |
| `docs/` | `CNCORD-SELLER-GUIDE.md`, `CNCORD-TEST-CHECKLIST.md` |

## What Cncord adds

- **Subscription keys**: a key adds 30 days, a new key adds 30 more on top, the key is linked to the device (moves 2 times).
- **Days stand still while the app can't open** (signing expired: exact; revoked certificate: up to 5 days; see the seller guide).
- **Native screens**: first screen with the app icon, welcome animation, About screen (must be accepted once), renew screen.
  Cards use iOS 26 Liquid Glass where it exists and a blur before that. Light and dark follow the system.
- **Reminders**: notifications 3 days and 1 day before the end, at the end, and 1 day before the app's signing ends.
- **Face ID lock** (Settings > Cncord > Privacy): Face ID, Touch ID or the passcode, whatever the phone has.
- **Settings > Cncord**: account and expiry, enter a new key, About, Developers, Buy a key / Support, and for the two owners the Subscribers panel.

## Devices and iOS versions

Built against the iOS 14.5 SDK, same as Endcord, and runs where Endcord runs (iOS 16 or newer, Discord 332 or newer).
Newer features are looked up at run time, so nothing is required of an older phone:

| Thing | Where it is not available | What happens instead |
|---|---|---|
| Liquid Glass | before iOS 26 | a blur card |
| Face ID | phones with Touch ID only or no biometrics | Touch ID, or the passcode; no passcode: the row is hidden and nothing locks |
| Dynamic Island, notch, home bar | - | all native screens use the safe areas, content scrolls when it doesn't fit |
| Reduce Motion | - | the welcome animation shows its final state and only the haptic stays |
| Haptics | iPad and others without a Taptic Engine | silently nothing |
| Notifications | when the user refuses them | no reminders; the app shows a notice on start when 3 days or fewer are left |

## Build the IPA (GitHub, no Mac needed)

First time only, see "One-time setup" below. Then, every time:

1. Actions > **Cncord bundle** > Run workflow (only when something in `bundle/` changed).
2. Actions > **iOS** > Run workflow. Leave the link empty. `extras` is `on` by default.
   **If a build ever fails**, run it again with `extras` set to `off`: the same app without the Face ID lock, glass look and haptics.
3. Download the artifact `ipa`, unzip it: `Cncord.ipa`. Install it with Sideloadly (or Feather, ESign, Scarlet, AltStore, SideStore).

### One-time setup

1. Install Git and Node.js LTS.
2. Create an empty **public** repository on GitHub and push this folder to it.
3. `node tools/gen-bundle-key.mjs` (before the first push): creates `bundle-signing-private.pem` (SECRET, back it up, never commit it)
   and updates `bundle/release-key.pub`.
4. GitHub > Settings > Secrets and variables > Actions > new secret `ENDCORD_RELEASE_KEY` = the whole content of the .pem file.
5. License server: see `server/README.md`. Put its address in `ios/license-url.txt` and its public key in `ios/license-key.pub`.

## What was tested (and what was not)

Tested in the build environment: the license server (61 automated scenarios), the interface (TypeScript typecheck, production build,
Hermes bytecode, release signing), workflow files (parse), project structure and references.
**Not tested here: compiling and running the iOS code** (needs macOS and Xcode). The first GitHub build is its first compile.
See `docs/CNCORD-TEST-CHECKLIST.md` for what to check on a device.
