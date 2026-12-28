// Cncord first-run onboarding and the login video (Sources/Onboarding.m).
//
// Both live in their own window under the subscription screen (UIWindowLevelAlert + 1000) and the
// Face ID lock (+ 3000), so neither can ever block a key prompt or an unlock. The video window is
// + 900, onboarding + 500.
//
// Choices are persisted twice, on purpose:
//   - NSUserDefaults keys (the cncord.onboarding.* keys documented in Onboarding.m), for native code
//   - Documents/pyoncord/cncord/onboarding.json, which the JS bundle can read with its existing
//     readFile("cncord/onboarding.json") (lib/api/native/fs.ts prefixes Documents/pyoncord/)
//
// The login video is loaded from the app bundle root: <Discord.app>/cncord-login.mp4. Nothing in
// the Theos build puts it there (a tweak .deb only carries the dylib into the IPA); the IPA job in
// .github/workflows/ios.yml has to copy ios/Resources/cncord-login.mp4 into the .app before it
// re-zips. Until it does, the overlay falls back to a short static black + icon splash.

#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>

#ifdef __cplusplus
extern "C" {
#endif

/** Shows onboarding. restart=YES starts at the first page (the recovery-menu entry); NO resumes
 *  where the user left off. Safe to call when it is already up (does nothing). */
void CNOnboardingShow(BOOL restart);

/** YES once onboarding was finished or skipped to the end at least once. */
BOOL CNOnboardingCompleted(void);

/** Every persisted choice as one dictionary (same shape as onboarding.json), for a future
 *  cncord.onboarding.get loader method in Tweak.xm. */
NSDictionary *CNOnboardingPrefs(void);

/** Plays the login video overlay once per process, then runs done (on the main queue).
 *  done also runs when the video is skipped, missing, or Reduce Motion is on. */
void CNLoginVideoShow(void (^done)(void));

/** Start Video settings sheet: pick own MP4/sound, mute toggle, reset, preview. */
void CNStartVideoSettingsShow(void);

#ifdef __cplusplus
}
#endif
