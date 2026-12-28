// Cncord extras (Sources/Extras.m): a Face ID lock, the glass look on iOS 26, and haptics.
// All of it is optional: a build made with NOIRC_EXTRAS=0 has none of it, and these functions do nothing.

#import <UIKit/UIKit.h>

typedef NS_ENUM(NSInteger, CNHapticKind) {
    CNHapticTap,      // a light tap, for pressing a button
    CNHapticSelect,   // a tick, for ticking a box
    CNHapticSuccess,
    CNHapticError,
};

#ifdef __cplusplus
extern "C" {
#endif

/** Liquid Glass: supported only when this iOS really has UIGlassEffect (iOS 26+).
 *  OFF by default until the user turns it on. Changing it persists the choice and restarts
 *  the app so Cncord's own native cards (CNGlassEffect) all rebuild with the new effect;
 *  Discord's React Native UI itself is not glassed. Unsupported iOS: Set is a no-op. */
BOOL CNLiquidGlassSupported(void);
NSDictionary *CNLiquidGlassState(void); // {supported, enabled, ios}
void CNLiquidGlassSet(BOOL on);

/** The iOS 26 glass effect when this iOS has it, otherwise a blur. nil in a build without the extras. */
UIVisualEffect *CNGlassEffect(void);

void CNHaptic(CNHapticKind kind);

/** { available: Face ID, Touch ID or a passcode can unlock, enabled: the lock is on } */
NSDictionary *CNFaceIDState(void);

/** Turning it on asks Face ID once first, to prove it works before it can lock anybody out */
void CNFaceIDSet(BOOL on);

#ifdef __cplusplus
}
#endif
