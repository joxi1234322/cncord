// Cncord extras: a lock with Face ID, the glass look of Cncord's own screens on iOS 26, and haptics.
//
// Built only with NOIRC_EXTRAS=1 (the default). Everything here fails quietly: a missing class, a phone without Face ID or
// a passcode, a refused prompt all mean "do nothing", and the lock never keeps anybody out when it can't ask.

#import <Foundation/Foundation.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <UIKit/UIKit.h>

#import "CNTheme.h"
#import "Extras.h"
#import "Utils.h"

#if defined(NOIRC_EXTRAS) && NOIRC_EXTRAS

static NSString *const kFaceIDKey = @"cncord.faceid.enabled";
// Back in the app after this long away asks again
static const NSTimeInterval kRelockAfter = 30;

#pragma mark - Glass and haptics

static NSString *const kGlassKey = @"cncord.liquidGlass.enabled";
BOOL CNLiquidGlassSupported(void)
{
    // Runtime detection, not device guessing: the class exists only on iOS 26+.
    return NSClassFromString(@"UIGlassEffect") != nil;
}
NSDictionary *CNLiquidGlassState(void)
{
    BOOL supported = CNLiquidGlassSupported();
    id pref = [NSUserDefaults.standardUserDefaults objectForKey:kGlassKey];
    // OFF until the user turns it on: no saved choice means off, not on.
    return @{ @"supported" : @(supported),
              @"enabled" : @(supported && [pref boolValue]),
              @"ios" : UIDevice.currentDevice.systemVersion ?: @"" };
}
void CNLiquidGlassSet(BOOL on)
{
    if (!CNLiquidGlassSupported()) return; // never pretend on unsupported iPhones
    BOOL wasOn = [CNLiquidGlassState()[@"enabled"] boolValue];
    [NSUserDefaults.standardUserDefaults setBool:on forKey:kGlassKey];
    // Synchronized because the restart below exits the process; the choice must survive it.
    [NSUserDefaults.standardUserDefaults synchronize];
    if (wasOn == on) return; // already in that state: no pointless restart
    // Restart so every Cncord card is rebuilt with the new effect instead of a mix of glass and
    // blur. Honest scope: this glasses Cncord's own native screens (the cards that use
    // CNGlassEffect — subscription, onboarding, Face ID). Discord's React Native UI is not
    // native views and is not glassed by this; nothing here can change that.
    // A short delay lets the switch animate and the bridge answer before the app closes.
    dispatch_async(dispatch_get_main_queue(), ^{
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.8 * NSEC_PER_SEC)),
                       dispatch_get_main_queue(), ^{ reloadApp(nil); });
    });
}

UIVisualEffect *CNGlassEffect(void)
{
    Class glass = [CNLiquidGlassState()[@"enabled"] boolValue] ? NSClassFromString(@"UIGlassEffect") : nil;
    if (glass) {
        id effect = [[glass alloc] init];
        if ([effect isKindOfClass:[UIVisualEffect class]]) return effect;
    }
    return [UIBlurEffect effectWithStyle:UIBlurEffectStyleSystemUltraThinMaterialDark];
}

void CNHaptic(CNHapticKind kind)
{
    dispatch_async(dispatch_get_main_queue(), ^{
        switch (kind) {
            case CNHapticTap:
                [[[UIImpactFeedbackGenerator alloc] initWithStyle:UIImpactFeedbackStyleLight] impactOccurred];
                break;
            case CNHapticSelect:
                [[UISelectionFeedbackGenerator new] selectionChanged];
                break;
            case CNHapticSuccess:
                [[UINotificationFeedbackGenerator new] notificationOccurred:UINotificationFeedbackTypeSuccess];
                break;
            case CNHapticError:
                [[UINotificationFeedbackGenerator new] notificationOccurred:UINotificationFeedbackTypeError];
                break;
        }
    });
}

#pragma mark - The Face ID lock

static UIWindow *gLockWindow;
static UILabel *gLockStatus;
static NSDate *gBackgroundAt;
static BOOL gFirstActivation = YES;
static BOOL gAuthenticating;

static BOOL lockEnabled(void)
{
    return [[NSUserDefaults standardUserDefaults] boolForKey:kFaceIDKey];
}

// Face ID or Touch ID, with the passcode as the way out. NO when the phone has none of them.
static BOOL canAuthenticate(void)
{
    return [[LAContext new] canEvaluatePolicy:LAPolicyDeviceOwnerAuthentication error:NULL];
}

// What unlocks this phone, for the words on the screens: Face ID, Touch ID, or only the passcode
static NSString *unlockMethod(void)
{
    LAContext *context = [LAContext new];
    [context canEvaluatePolicy:LAPolicyDeviceOwnerAuthentication error:NULL]; // fills in biometryType
    switch (context.biometryType) {
        case LABiometryTypeFaceID: return @"Face ID";
        case LABiometryTypeTouchID: return @"Touch ID";
        default: return @"Passcode";
    }
}

NSDictionary *CNFaceIDState(void)
{
    BOOL available = canAuthenticate();
    return @{ @"available" : @(available), @"enabled" : @(available && lockEnabled()), @"method" : unlockMethod() };
}

// done(success, unusable). unusable: the phone can't ask at all, so the lock must not hold anybody back
static void authenticate(void (^done)(BOOL success, BOOL unusable))
{
    LAContext *context = [LAContext new];
    [context evaluatePolicy:LAPolicyDeviceOwnerAuthentication
            localizedReason:@"Unlock Cncord"
                      reply:^(BOOL success, NSError *error) {
        BOOL unusable = !success && (error.code == LAErrorPasscodeNotSet || error.code == LAErrorBiometryNotAvailable
                                     || error.code == LAErrorBiometryNotEnrolled);
        dispatch_async(dispatch_get_main_queue(), ^{ done(success, unusable); });
    }];
}

void CNFaceIDSet(BOOL on)
{
    NSUserDefaults *defaults = [NSUserDefaults standardUserDefaults];
    if (!on) {
        [defaults setBool:NO forKey:kFaceIDKey];
        return;
    }
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!canAuthenticate()) return;
        authenticate(^(BOOL success, BOOL unusable) {
            if (success) [defaults setBool:YES forKey:kFaceIDKey];
        });
    });
}

static void hideLock(void)
{
    UIWindow *window = gLockWindow;
    gLockWindow = nil;
    gLockStatus = nil;
    window.hidden = YES;
    window.rootViewController = nil;
}

static void tryUnlock(void)
{
    if (gAuthenticating) return;
    gAuthenticating = YES;
    authenticate(^(BOOL success, BOOL unusable) {
        gAuthenticating = NO;
        if (success) {
            CNHaptic(CNHapticSuccess);
            hideLock();
        } else if (unusable) {
            [[NSUserDefaults standardUserDefaults] setBool:NO forKey:kFaceIDKey]; // never lock somebody out
            hideLock();
        } else {
            gLockStatus.text = @"Not unlocked. Tap Unlock to try again.";
        }
    });
}

@interface CNLockViewController : UIViewController
@end

@implementation CNLockViewController

- (void)viewDidLoad
{
    [super viewDidLoad];
    self.view.backgroundColor = CNScreenBackground(); // follows light and dark

    UIImageView *icon = [[UIImageView alloc] initWithImage:CNAppIcon() ?: [UIImage systemImageNamed:@"lock.shield.fill"]];
    icon.tintColor = CNAccent();
    icon.contentMode = UIViewContentModeScaleAspectFill;
    icon.clipsToBounds = YES;
    icon.layer.cornerRadius = 18;
    icon.layer.cornerCurve = kCACornerCurveContinuous;
    icon.translatesAutoresizingMaskIntoConstraints = NO;
    UIView *iconHolder = [UIView new];
    [iconHolder addSubview:icon];
    [NSLayoutConstraint activateConstraints:@[
        [icon.widthAnchor constraintEqualToConstant:76],
        [icon.heightAnchor constraintEqualToConstant:76],
        [icon.centerXAnchor constraintEqualToAnchor:iconHolder.centerXAnchor],
        [icon.topAnchor constraintEqualToAnchor:iconHolder.topAnchor],
        [icon.bottomAnchor constraintEqualToAnchor:iconHolder.bottomAnchor],
    ]];

    UILabel *title = [UILabel new];
    title.text = @"Cncord is locked";
    title.font = [UIFont systemFontOfSize:26 weight:UIFontWeightBold];
    title.textColor = CNText();
    title.textAlignment = NSTextAlignmentCenter;

    gLockStatus = [UILabel new];
    gLockStatus.text = [NSString stringWithFormat:@"Unlock with %@", [unlockMethod() isEqualToString:@"Passcode"] ? @"your passcode" : unlockMethod()];
    gLockStatus.font = [UIFont systemFontOfSize:15 weight:UIFontWeightRegular];
    gLockStatus.textColor = CNTextDim();
    gLockStatus.textAlignment = NSTextAlignmentCenter;
    gLockStatus.numberOfLines = 0;

    UIButton *button = [UIButton buttonWithType:UIButtonTypeSystem];
    [button setTitle:@"Unlock" forState:UIControlStateNormal];
    [button setTitleColor:UIColor.whiteColor forState:UIControlStateNormal];
    button.titleLabel.font = [UIFont systemFontOfSize:17 weight:UIFontWeightSemibold];
    button.backgroundColor = CNAccent();
    button.layer.cornerRadius = 14;
    button.layer.cornerCurve = kCACornerCurveContinuous;
    [button.heightAnchor constraintEqualToConstant:52].active = YES;
    [button addTarget:self action:@selector(unlockTapped) forControlEvents:UIControlEventTouchUpInside];

    UIStackView *stack = [[UIStackView alloc] initWithArrangedSubviews:@[ iconHolder, title, gLockStatus, button ]];
    stack.axis = UILayoutConstraintAxisVertical;
    stack.spacing = 14;
    [stack setCustomSpacing:24 afterView:gLockStatus];
    stack.translatesAutoresizingMaskIntoConstraints = NO;

    // The same card as the subscription screens: glass on iOS 26, a blur before it
    UIVisualEffectView *card = [[UIVisualEffectView alloc] initWithEffect:CNGlassEffect()];
    card.translatesAutoresizingMaskIntoConstraints = NO;
    card.layer.cornerRadius = 30;
    card.layer.cornerCurve = kCACornerCurveContinuous;
    card.clipsToBounds = YES;
    [self.view addSubview:card];
    [card.contentView addSubview:stack];
    NSLayoutConstraint *wide = [card.widthAnchor constraintEqualToAnchor:self.view.widthAnchor constant:-48];
    wide.priority = 999;
    [NSLayoutConstraint activateConstraints:@[
        [card.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [card.centerYAnchor constraintEqualToAnchor:self.view.centerYAnchor],
        wide,
        [card.widthAnchor constraintLessThanOrEqualToConstant:380],
        [stack.topAnchor constraintEqualToAnchor:card.contentView.topAnchor constant:30],
        [stack.bottomAnchor constraintEqualToAnchor:card.contentView.bottomAnchor constant:-26],
        [stack.leadingAnchor constraintEqualToAnchor:card.contentView.leadingAnchor constant:22],
        [stack.trailingAnchor constraintEqualToAnchor:card.contentView.trailingAnchor constant:-22],
    ]];
}

- (void)unlockTapped
{
    CNHaptic(CNHapticTap);
    tryUnlock();
}

@end

static void showLock(void)
{
    if (gLockWindow || CNPlainModeEnabled()) return; // plain Discord: nothing of Cncord shows
    UIWindowScene *scene = nil;
    for (UIScene *candidate in UIApplication.sharedApplication.connectedScenes) {
        if (![candidate isKindOfClass:[UIWindowScene class]]) continue;
        if (!scene || candidate.activationState == UISceneActivationStateForegroundActive) scene = (UIWindowScene *) candidate;
    }
    gLockWindow = scene ? [[UIWindow alloc] initWithWindowScene:scene] : [[UIWindow alloc] initWithFrame:UIScreen.mainScreen.bounds];
    gLockWindow.windowLevel = UIWindowLevelAlert + 3000; // above the subscription screen too
    gLockWindow.rootViewController = [CNLockViewController new];
    gLockWindow.hidden = NO;
    [gLockWindow makeKeyAndVisible];
    tryUnlock();
}

static BOOL awayLongEnough(void)
{
    return gBackgroundAt && -[gBackgroundAt timeIntervalSinceNow] > kRelockAfter;
}

__attribute__((constructor)) static void cncordExtrasInit(void)
{
    if (isAppExtension()) return; // the extensions have no screen to lock
    if (CNPlainModeEnabled()) return; // /normal: no Face ID lock over plain Discord

    NSNotificationCenter *center = [NSNotificationCenter defaultCenter];
    NSOperationQueue *main = [NSOperationQueue mainQueue];
    [center addObserverForName:UIApplicationDidEnterBackgroundNotification object:nil queue:main usingBlock:^(NSNotification *note) {
        gBackgroundAt = [NSDate date];
    }];
    // Coming back: lock before the app shows, when it was away for a while
    [center addObserverForName:UIApplicationWillEnterForegroundNotification object:nil queue:main usingBlock:^(NSNotification *note) {
        if (lockEnabled() && canAuthenticate() && awayLongEnough()) showLock();
    }];
    // The first time after a start
    [center addObserverForName:UIApplicationDidBecomeActiveNotification object:nil queue:main usingBlock:^(NSNotification *note) {
        BOOL first = gFirstActivation;
        gFirstActivation = NO;
        if (first && lockEnabled() && canAuthenticate()) showLock();
    }];
}

#else

// A build without the extras
UIVisualEffect *CNGlassEffect(void) { return nil; }
BOOL CNLiquidGlassSupported(void) { return NO; }
NSDictionary *CNLiquidGlassState(void) { return @{ @"supported" : @NO, @"enabled" : @NO, @"ios" : @"" }; }
void CNLiquidGlassSet(BOOL on) {}
void CNHaptic(CNHapticKind kind) {}
NSDictionary *CNFaceIDState(void) { return @{ @"available" : @NO, @"enabled" : @NO, @"method" : @"" }; }
void CNFaceIDSet(BOOL on) {}

#endif
