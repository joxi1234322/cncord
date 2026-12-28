#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>

#ifdef __cplusplus
extern "C" {
#endif

/**
 * The app group this install was signed with (Sideloading.x reads it from the entitlements), or nil when the signer
 * gave none. In the app and in its extensions.
 */
NSString *CNSignedAppGroup(void);

/**
 * Remembers the latest screen-share event of this process ("connected", "refused: wrong proof", ...) with the time it
 * happened, for the diagnostics screen. Kept in the signed app group's defaults when there is one, so the extension's
 * events reach the app; without a group each process only ever sees its own, which the screen says out loud.
 */
void CNRecordBroadcastStatus(NSString *event, NSString *detail);

/** The latest recorded event of one side, as @{event, detail, date}, or nil when none was recorded (or none can reach us) */
NSDictionary *CNBroadcastStatus(BOOL extensionSide);

/**
 * How this copy of the app was signed, for the bundle's cncord.signing.info loader method
 * (bundle/src/core/cncord/signing.ts): @{tier?, daysLeft?, appGroup, team?}. Read from the
 * embedded provisioning profile the way the diagnostics screen reads it; a field the profile
 * doesn't settle is left out rather than guessed (no profile = no tier, since an App Store
 * install and a signer that embeds none look the same from here).
 */
NSDictionary *CNSigningInfo(void);

/**
 * The battery reading for the bundle's cncord.battery.info loader method:
 * @{level? (0..1), charging?}. Fields iOS won't report are left out.
 */
NSDictionary *CNBatteryInfo(void);

/** The diagnostics screen pushed from the recovery menu (Settings.m) */
UIViewController *CNDiagnosticsViewController(void);

#ifdef __cplusplus
}
#endif
