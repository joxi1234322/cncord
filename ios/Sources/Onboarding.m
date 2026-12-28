// Cncord first-run onboarding and the login video.
//
// Why native, and why its own window: onboarding has to work before the JS bundle is trusted (a
// fresh install, a broken bundle, safe mode), and the login video has to play while Discord is
// still loading. Same pattern as the subscription screen (LicenseGate.m) and the Face ID lock
// (Extras.m): a constructor, an own UIWindow, no hooks. Window levels keep the order honest:
// onboarding +500, login video +900, subscription +1000, Face ID +3000. A key prompt or an unlock
// always lands on top of anything here, so neither screen can block logging in.
//
// Persisted contract (NSUserDefaults, standard defaults — the app process only):
//   cncord.onboarding.completed        BOOL   finished or skipped through once
//   cncord.onboarding.userCompleted    BOOL   finished by the user (not marked done quietly for an
//                                             existing install); the bundle only applies choices then
//   cncord.onboarding.page             int    page to resume on (0-based)
//   cncord.onboarding.version          string "normal" | "v1".."v5"   (JS applies the switch)
//   cncord.onboarding.shape            string "vault" | "prism"        (JS applies the look)
//   cncord.onboarding.privacy.trackerWall  BOOL (JS: endcord.no-track)
//   cncord.onboarding.privacy.silentTyping BOOL (JS: endcord.silent-typing)
//   cncord.onboarding.privacy.faceID   BOOL   mirror; the lock itself is cncord.faceid.enabled,
//                                             set through CNFaceIDSet so it applies immediately
//   cncord.onboarding.performance      string "light" | "balanced" | "wow"
//   cncord.onboarding.language         string "auto" | "en" | "fr" | "es" | "tr" | "ru"
//   cncord.onboarding.fontSize         string "s" | "m" | "l" | "xl"
//   cncord.onboarding.import.pending   BOOL   a backup file waits for the bundle to restore it
//   cncord.onboarding.import.path      string Documents-relative path of that file
//   cncord.loginVideo.enabled          BOOL   default NO (Discord normal first; user enables in Start Video)
// The same choices are mirrored to Documents/pyoncord/cncord/onboarding.json after every change,
// because that is what the bundle can already read (readFile("cncord/onboarding.json")). Native
// code cannot switch versions, enable plugins or set the bundle language — those reload JS — so
// the screens say "applies on restart" where that is the truth instead of pretending.
//
// Login/start video: user file in Documents if picked, else <app bundle>/cncord-login.mp4,
// sound ON unless muted in Start Video settings, tap to skip, hard cap 15s,
// Reduce Motion skips it, a missing or broken file falls back to a 0.6s black + icon splash.
// The file only reaches the bundle if the IPA workflow copies ios/Resources/cncord-login.mp4 in;
// see Onboarding.h.

#import <AVFoundation/AVFoundation.h>
#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

#import "CNTheme.h"
#import "Diagnostics.h" // CNSignedAppGroup
#import "Extras.h"      // CNGlassEffect, CNHaptic, CNFaceIDState/Set
#import "LicenseGate.h" // CNLicenseInfo
#import "Onboarding.h"
#import "Utils.h" // getDocumentsDirectory, getDeviceIdentifier, isAppExtension

#pragma mark - Persisted choices

static NSString *const kCompletedKey = @"cncord.onboarding.completed";
static NSString *const kUserCompletedKey = @"cncord.onboarding.userCompleted";
static NSString *const kPageKey = @"cncord.onboarding.page";
static NSString *const kVersionKey = @"cncord.onboarding.version";
static NSString *const kShapeKey = @"cncord.onboarding.shape";
static NSString *const kTrackerKey = @"cncord.onboarding.privacy.trackerWall";
static NSString *const kSilentTypingKey = @"cncord.onboarding.privacy.silentTyping";
static NSString *const kFaceIDMirrorKey = @"cncord.onboarding.privacy.faceID";
static NSString *const kPerformanceKey = @"cncord.onboarding.performance";
static NSString *const kLanguageKey = @"cncord.onboarding.language";
static NSString *const kFontSizeKey = @"cncord.onboarding.fontSize";
static NSString *const kImportPendingKey = @"cncord.onboarding.import.pending";
static NSString *const kImportPathKey = @"cncord.onboarding.import.path";
static NSString *const kLoginVideoKey = @"cncord.loginVideo.enabled";
static NSString *const kEpochKey = @"cncord.onboarding.epoch";
static NSString *const kStartMutedKey = @"cncord.startVideo.muted";
static const NSInteger kOnboardingEpoch = 2; // bump: show setup once again on this build

static NSUserDefaults *prefs(void) { return NSUserDefaults.standardUserDefaults; }

static NSString *prefString(NSString *key, NSString *fallback)
{
    NSString *value = [prefs() stringForKey:key];
    return value.length ? value : fallback;
}

/** The device's own suggestion, from RAM and Low Power Mode. A suggestion, never a lock. */
static NSString *suggestedPerformance(void)
{
    if (NSProcessInfo.processInfo.lowPowerModeEnabled) return @"light";
    double gigabytes = (double)NSProcessInfo.processInfo.physicalMemory / (1024.0 * 1024.0 * 1024.0);
    if (gigabytes < 3.5) return @"light";
    if (gigabytes < 5.5) return @"balanced";
    return @"wow";
}

NSString *CNStartVideoCustomPath(void);
NSDictionary *CNOnboardingPrefs(void)
{
    return @{
        @"completed" : @([prefs() boolForKey:kCompletedKey]),
        @"userCompleted" : @([prefs() boolForKey:kUserCompletedKey]),
        @"page" : @([prefs() integerForKey:kPageKey]),
        @"version" : prefString(kVersionKey, @"normal"),
        @"shape" : prefString(kShapeKey, @"vault"),
        @"privacy" : @{
            @"trackerWall" : @([prefs() boolForKey:kTrackerKey]),
            @"silentTyping" : @([prefs() boolForKey:kSilentTypingKey]),
            @"faceID" : @([prefs() boolForKey:kFaceIDMirrorKey]),
        },
        @"performance" : prefString(kPerformanceKey, suggestedPerformance()),
        @"performanceSuggested" : suggestedPerformance(),
        @"language" : prefString(kLanguageKey, @"auto"),
        @"fontSize" : prefString(kFontSizeKey, @"m"),
        @"import" : @{
            @"pending" : @([prefs() boolForKey:kImportPendingKey]),
            @"path" : prefString(kImportPathKey, @""),
        },
        @"loginVideo" : @{ @"enabled" : @([prefs() boolForKey:kLoginVideoKey]),
                          @"muted" : @([prefs() boolForKey:kStartMutedKey]),
                          @"custom" : @(CNStartVideoCustomPath() != nil) },
        @"updatedAt" : @((long long)[NSDate date].timeIntervalSince1970),
    };
}

/** Mirrors the choices where the JS bundle can read them. Best effort: defaults are the truth. */
static void mirrorPrefsToFile(void)
{
    @try {
        NSURL *folder = [[getDocumentsDirectory() URLByAppendingPathComponent:@"pyoncord"]
            URLByAppendingPathComponent:@"cncord"];
        [[NSFileManager defaultManager] createDirectoryAtURL:folder
                                 withIntermediateDirectories:YES
                                                  attributes:nil
                                                       error:nil];
        NSData *json = [NSJSONSerialization dataWithJSONObject:CNOnboardingPrefs()
                                                       options:NSJSONWritingPrettyPrinted
                                                         error:nil];
        if (json) [json writeToURL:[folder URLByAppendingPathComponent:@"onboarding.json"] atomically:YES];
    } @catch (NSException *exception) {
        // A mirror that fails must never take onboarding down with it
    }
}

static void setPref(id value, NSString *key)
{
    if (value) {
        [prefs() setObject:value forKey:key];
    } else {
        [prefs() removeObjectForKey:key];
    }
    mirrorPrefsToFile();
}

BOOL CNOnboardingCompleted(void) { return [prefs() boolForKey:kCompletedKey]; }

#pragma mark - Small building blocks

static UILabel *makeLabel(NSString *text, CGFloat size, UIFontWeight weight, UIColor *color)
{
    UILabel *label = [UILabel new];
    label.text = text;
    label.font = [UIFont systemFontOfSize:size weight:weight];
    label.textColor = color;
    label.numberOfLines = 0;
    label.translatesAutoresizingMaskIntoConstraints = NO;
    return label;
}

static UIImageView *makeIcon(NSString *symbol, CGFloat size)
{
    UIImageSymbolConfiguration *config =
        [UIImageSymbolConfiguration configurationWithPointSize:size weight:UIImageSymbolWeightSemibold];
    UIImageView *icon = [[UIImageView alloc] initWithImage:[UIImage systemImageNamed:symbol withConfiguration:config]];
    icon.tintColor = CNAccent();
    icon.contentMode = UIViewContentModeScaleAspectFit;
    icon.translatesAutoresizingMaskIntoConstraints = NO;
    [icon.widthAnchor constraintEqualToConstant:size + 10].active = YES;
    [icon.heightAnchor constraintEqualToConstant:size + 10].active = YES;
    return icon;
}

/** A tappable choice card: icon, title, one line of truth, checkmark when picked. */
@interface CNChoiceRow : UIControl
@property (nonatomic, copy) NSString *value;
@property (nonatomic, strong) UIImageView *check;
- (instancetype)initWithValue:(NSString *)value
                         icon:(NSString *)icon
                        title:(NSString *)title
                       detail:(NSString *)detail
                       radius:(CGFloat)radius;
- (void)setPicked:(BOOL)picked;
@end

@implementation CNChoiceRow

- (instancetype)initWithValue:(NSString *)value
                         icon:(NSString *)icon
                        title:(NSString *)title
                       detail:(NSString *)detail
                       radius:(CGFloat)radius
{
    self = [super initWithFrame:CGRectZero];
    if (!self) return nil;
    _value = [value copy];
    self.translatesAutoresizingMaskIntoConstraints = NO;
    self.backgroundColor = CNFill();
    self.layer.cornerRadius = radius;
    self.layer.cornerCurve = kCACornerCurveContinuous;
    self.layer.borderWidth = 1.5;
    self.layer.borderColor = UIColor.clearColor.CGColor;
    self.accessibilityTraits = UIAccessibilityTraitButton;

    UIImageView *iconView = makeIcon(icon, 20);
    UILabel *titleLabel = makeLabel(title, 16, UIFontWeightSemibold, CNText());
    titleLabel.numberOfLines = 1;
    UILabel *detailLabel = makeLabel(detail, 13, UIFontWeightRegular, CNTextDim());
    _check = makeIcon(@"checkmark.circle.fill", 18);
    _check.hidden = YES;

    UIStackView *words = [[UIStackView alloc] initWithArrangedSubviews:@[ titleLabel, detailLabel ]];
    words.axis = UILayoutConstraintAxisVertical;
    words.spacing = 2;
    words.translatesAutoresizingMaskIntoConstraints = NO;
    // Labels inside a UIControl must not swallow the tap
    for (UIView *view in @[ iconView, words, _check ]) view.userInteractionEnabled = NO;

    [self addSubview:iconView];
    [self addSubview:words];
    [self addSubview:_check];
    [NSLayoutConstraint activateConstraints:@[
        [iconView.leadingAnchor constraintEqualToAnchor:self.leadingAnchor constant:14],
        [iconView.centerYAnchor constraintEqualToAnchor:self.centerYAnchor],
        [words.leadingAnchor constraintEqualToAnchor:iconView.trailingAnchor constant:12],
        [words.topAnchor constraintEqualToAnchor:self.topAnchor constant:11],
        [words.bottomAnchor constraintEqualToAnchor:self.bottomAnchor constant:-11],
        [words.trailingAnchor constraintLessThanOrEqualToAnchor:_check.leadingAnchor constant:-8],
        [_check.trailingAnchor constraintEqualToAnchor:self.trailingAnchor constant:-14],
        [_check.centerYAnchor constraintEqualToAnchor:self.centerYAnchor],
    ]];
    return self;
}

- (void)setPicked:(BOOL)picked
{
    self.check.hidden = !picked;
    self.layer.borderColor = picked ? CNAccent().CGColor : UIColor.clearColor.CGColor;
    self.accessibilityTraits =
        UIAccessibilityTraitButton | (picked ? UIAccessibilityTraitSelected : 0);
}

@end

/** Icon + title + detail + switch, for the privacy page. */
@interface CNToggleRow : UIView
@property (nonatomic, strong) UISwitch *toggle;
- (instancetype)initWithIcon:(NSString *)icon title:(NSString *)title detail:(NSString *)detail;
@end

@implementation CNToggleRow

- (instancetype)initWithIcon:(NSString *)icon title:(NSString *)title detail:(NSString *)detail
{
    self = [super initWithFrame:CGRectZero];
    if (!self) return nil;
    self.translatesAutoresizingMaskIntoConstraints = NO;
    self.backgroundColor = CNFill();
    self.layer.cornerRadius = 16;
    self.layer.cornerCurve = kCACornerCurveContinuous;

    UIImageView *iconView = makeIcon(icon, 20);
    UILabel *titleLabel = makeLabel(title, 16, UIFontWeightSemibold, CNText());
    titleLabel.numberOfLines = 1;
    UILabel *detailLabel = makeLabel(detail, 13, UIFontWeightRegular, CNTextDim());
    UIStackView *words = [[UIStackView alloc] initWithArrangedSubviews:@[ titleLabel, detailLabel ]];
    words.axis = UILayoutConstraintAxisVertical;
    words.spacing = 2;
    words.translatesAutoresizingMaskIntoConstraints = NO;

    _toggle = [UISwitch new];
    _toggle.onTintColor = CNAccent();
    _toggle.translatesAutoresizingMaskIntoConstraints = NO;

    [self addSubview:iconView];
    [self addSubview:words];
    [self addSubview:_toggle];
    [NSLayoutConstraint activateConstraints:@[
        [iconView.leadingAnchor constraintEqualToAnchor:self.leadingAnchor constant:14],
        [iconView.centerYAnchor constraintEqualToAnchor:self.centerYAnchor],
        [words.leadingAnchor constraintEqualToAnchor:iconView.trailingAnchor constant:12],
        [words.topAnchor constraintEqualToAnchor:self.topAnchor constant:11],
        [words.bottomAnchor constraintEqualToAnchor:self.bottomAnchor constant:-11],
        [words.trailingAnchor constraintLessThanOrEqualToAnchor:_toggle.leadingAnchor constant:-10],
        [_toggle.trailingAnchor constraintEqualToAnchor:self.trailingAnchor constant:-14],
        [_toggle.centerYAnchor constraintEqualToAnchor:self.centerYAnchor],
    ]];
    return self;
}

@end

#pragma mark - The login video

static UIWindow *gVideoWindow;
static AVPlayer *gVideoPlayer;
static void (^gVideoDone)(void);
static BOOL gVideoFinished;

static UIWindowScene *cnActiveScene(void)
{
    UIWindowScene *fallback = nil;
    for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
        if (![scene isKindOfClass:[UIWindowScene class]]) continue;
        if (scene.activationState == UISceneActivationStateForegroundActive) return (UIWindowScene *)scene;
        if (!fallback) fallback = (UIWindowScene *)scene;
    }
    return fallback;
}

static void finishLoginVideo(void)
{
    if (gVideoFinished) return;
    gVideoFinished = YES;
    [gVideoPlayer pause];
    gVideoPlayer = nil;
    UIWindow *window = gVideoWindow;
    gVideoWindow = nil;
    void (^done)(void) = gVideoDone;
    gVideoDone = nil;
    if (window) {
        // A short fade, unless Reduce Motion asked for none of this
        NSTimeInterval fade = UIAccessibilityIsReduceMotionEnabled() ? 0 : 0.25;
        [UIView animateWithDuration:fade
            animations:^{ window.alpha = 0; }
            completion:^(BOOL finished) {
                window.hidden = YES;
                window.rootViewController = nil;
            }];
    }
    if (done) done();
}

@interface CNLoginVideoViewController : UIViewController
@property (nonatomic, strong) AVPlayerLayer *playerLayer;
@end

@implementation CNLoginVideoViewController

- (void)viewDidLoad
{
    [super viewDidLoad];
    self.view.backgroundColor = UIColor.blackColor;

    // The static identity, always underneath: if the video is missing or fails, this is what shows
    UIImage *icon = CNAppIcon() ?: [UIImage systemImageNamed:@"play.rectangle.fill"];
    UIImageView *iconView = [[UIImageView alloc] initWithImage:icon];
    iconView.tintColor = UIColor.whiteColor;
    iconView.contentMode = UIViewContentModeScaleAspectFill;
    iconView.clipsToBounds = YES;
    iconView.layer.cornerRadius = 22;
    iconView.layer.cornerCurve = kCACornerCurveContinuous;
    iconView.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:iconView];
    [NSLayoutConstraint activateConstraints:@[
        [iconView.widthAnchor constraintEqualToConstant:92],
        [iconView.heightAnchor constraintEqualToConstant:92],
        [iconView.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [iconView.centerYAnchor constraintEqualToAnchor:self.view.centerYAnchor],
    ]];

    UILabel *hint = makeLabel(@"Tap to skip", 13, UIFontWeightMedium, [UIColor colorWithWhite:1 alpha:0.55]);
    hint.textAlignment = NSTextAlignmentCenter;
    [self.view addSubview:hint];
    [NSLayoutConstraint activateConstraints:@[
        [hint.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [hint.bottomAnchor constraintEqualToAnchor:self.view.safeAreaLayoutGuide.bottomAnchor constant:-26],
    ]];

    UITapGestureRecognizer *tap =
        [[UITapGestureRecognizer alloc] initWithTarget:self action:@selector(tapped)];
    [self.view addGestureRecognizer:tap];
}

- (void)tapped { finishLoginVideo(); }

- (void)viewDidLayoutSubviews
{
    [super viewDidLayoutSubviews];
    self.playerLayer.frame = self.view.bounds;
}

@end

static void cnLoginVideoShow(BOOL force, void (^done)(void))
{
    dispatch_async(dispatch_get_main_queue(), ^{
        if (gVideoWindow || isAppExtension()) {
            if (done) done();
            return;
        }
        BOOL enabled = force || [prefs() boolForKey:kLoginVideoKey]; // OFF by default
        if (!enabled) {
            if (done) done();
            return;
        }

        gVideoFinished = NO;
        gVideoDone = [done copy];

        UIWindowScene *scene = cnActiveScene();
        gVideoWindow = scene ? [[UIWindow alloc] initWithWindowScene:scene]
                             : [[UIWindow alloc] initWithFrame:UIScreen.mainScreen.bounds];
        gVideoWindow.windowLevel = UIWindowLevelAlert + 900; // under the key screen and Face ID
        gVideoWindow.backgroundColor = UIColor.blackColor;
        CNLoginVideoViewController *controller = [CNLoginVideoViewController new];
        gVideoWindow.rootViewController = controller;
        gVideoWindow.hidden = NO;
        // Deliberately not makeKeyAndVisible: Discord keeps the keyboard and first responder

        NSString *path = CNStartVideoCustomPath()
            ?: [NSBundle.mainBundle.bundlePath stringByAppendingPathComponent:@"cncord-login.mp4"];
        BOOL haveVideo = [[NSFileManager defaultManager] fileExistsAtPath:path];
        if (!haveVideo || UIAccessibilityIsReduceMotionEnabled()) {
            // Static splash only, and only briefly: it must never feel like a loading screen
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.6 * NSEC_PER_SEC)),
                           dispatch_get_main_queue(), ^{ finishLoginVideo(); });
            return;
        }

        AVPlayerItem *item = [AVPlayerItem playerItemWithURL:[NSURL fileURLWithPath:path]];
        gVideoPlayer = [AVPlayer playerWithPlayerItem:item];
        gVideoPlayer.muted = [prefs() boolForKey:kStartMutedKey]; gVideoPlayer.volume = 1.0;
        gVideoPlayer.actionAtItemEnd = AVPlayerActionAtItemEndPause;

        AVPlayerLayer *layer = [AVPlayerLayer playerLayerWithPlayer:gVideoPlayer];
        layer.videoGravity = AVLayerVideoGravityResizeAspect; // 854x480 letterboxed on black, uncropped
        layer.backgroundColor = UIColor.blackColor.CGColor;
        layer.frame = controller.view.bounds;
        controller.playerLayer = layer;
        // Above the icon, below the hint label (the last subview)
        [controller.view.layer insertSublayer:layer atIndex:1];

        [[NSNotificationCenter defaultCenter] addObserverForName:AVPlayerItemDidPlayToEndTimeNotification
                                                          object:item
                                                           queue:[NSOperationQueue mainQueue]
                                                      usingBlock:^(NSNotification *note) {
                                                          finishLoginVideo();
                                                      }];
        [[NSNotificationCenter defaultCenter] addObserverForName:AVPlayerItemFailedToPlayToEndTimeNotification
                                                          object:item
                                                           queue:[NSOperationQueue mainQueue]
                                                      usingBlock:^(NSNotification *note) {
                                                          finishLoginVideo();
                                                      }];
        [[NSNotificationCenter defaultCenter] addObserverForName:UIApplicationDidEnterBackgroundNotification
                                                          object:nil
                                                           queue:[NSOperationQueue mainQueue]
                                                      usingBlock:^(NSNotification *note) {
                                                          finishLoginVideo();
                                                      }];
        // Hard cap whatever the file claims to be
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(15 * NSEC_PER_SEC)),
                       dispatch_get_main_queue(), ^{ finishLoginVideo(); });
        [gVideoPlayer play];
    });
}

void CNLoginVideoShow(void (^done)(void)) { cnLoginVideoShow(NO, done); }

#pragma mark - Signing truth (read, never guessed)

/** The provisioning profile's plist, the way Diagnostics.m reads it. Nil when there is none. */
static NSDictionary *cnProfilePlist(void)
{
    NSString *path = [NSBundle.mainBundle.bundlePath stringByAppendingPathComponent:@"embedded.mobileprovision"];
    NSData *data = [NSData dataWithContentsOfFile:path];
    if (!data) return nil;
    NSRange whole = NSMakeRange(0, data.length);
    NSRange from = [data rangeOfData:[@"<?xml" dataUsingEncoding:NSASCIIStringEncoding] options:0 range:whole];
    NSRange to = [data rangeOfData:[@"</plist>" dataUsingEncoding:NSASCIIStringEncoding] options:0 range:whole];
    if (from.location == NSNotFound || to.location == NSNotFound || to.location < from.location) return nil;
    NSData *plistData = [data subdataWithRange:NSMakeRange(from.location, NSMaxRange(to) - from.location)];
    id plist = [NSPropertyListSerialization propertyListWithData:plistData
                                                         options:NSPropertyListImmutable
                                                          format:NULL
                                                           error:nil];
    return [plist isKindOfClass:NSDictionary.class] ? plist : nil;
}

static NSString *cnSigningSummary(void)
{
    NSDictionary *profile = cnProfilePlist();
    NSString *group = CNSignedAppGroup();
    NSMutableString *text = [NSMutableString string];
    NSDate *expiry = [profile[@"ExpirationDate"] isKindOfClass:NSDate.class] ? profile[@"ExpirationDate"] : nil;
    if (expiry) {
        NSDateFormatter *formatter = [NSDateFormatter new];
        formatter.dateStyle = NSDateFormatterMediumStyle;
        formatter.timeStyle = NSDateFormatterShortStyle;
        long days = (long)ceil([expiry timeIntervalSinceNow] / 86400.0);
        [text appendFormat:@"This install is signed until %@ (%ld %@ left). When that date passes the app stops "
                           @"opening until you re-sign it; re-signing keeps your data, deleting the app does not.\n\n",
                           [formatter stringFromDate:expiry], MAX(days, 0L), days == 1 ? @"day" : @"days"];
    } else if (profile) {
        [text appendString:@"A provisioning profile is in the app but its expiry could not be read, so no date is "
                           @"shown rather than a guessed one. Re-signing replaces it.\n\n"];
    } else {
        [text appendString:@"No provisioning profile is in this app, so the signing expiry cannot be read here. "
                           @"Free signing usually lasts 7 days, a paid developer account a year; your signer "
                           @"decides.\n\n"];
    }
    NSDictionary *entitlements =
        [profile[@"Entitlements"] isKindOfClass:NSDictionary.class] ? profile[@"Entitlements"] : @{};
    [text appendFormat:@"App group: %@. Push entitlement: %@.",
                       group.length ? @"shared with the screen-share extension"
                                    : @"none signed, so the extension shares nothing with the app",
                       [entitlements[@"aps-environment"] isKindOfClass:NSString.class]
                           ? entitlements[@"aps-environment"]
                           : @"not granted (free signing does not grant it)"];
    NSDictionary *license = CNLicenseInfo();
    if ([license[@"state"] isEqualToString:@"active"]) {
        [text appendFormat:@"\n\nYour Cncord subscription is active, %@ days left.", license[@"daysLeft"]];
    }
    return text;
}

#pragma mark - Onboarding

typedef NS_ENUM(NSInteger, CNPage) {
    CNPageWelcome = 0,
    CNPageVersion,
    CNPageShape,
    CNPagePlugins,
    CNPagePrivacy,
    CNPagePerformance,
    CNPageLanguage,
    CNPageImport,
    CNPageHonesty,
    CNPageSummary,
    CNPageCount,
};

static UIWindow *gOnboardingWindow;

@interface CNOnboardingViewController : UIViewController <UIDocumentPickerDelegate>
@property (nonatomic) NSInteger page;
@property (nonatomic, strong) UIScrollView *scroll;
@property (nonatomic, strong) UIStackView *stack;
@property (nonatomic, strong) UIProgressView *progress;
@property (nonatomic, strong) UILabel *pageLabel;
@property (nonatomic, strong) UIButton *backButton;
@property (nonatomic, strong) UIButton *skipButton;
@property (nonatomic, strong) UIButton *nextButton;
@property (nonatomic, strong) NSMutableArray<CNChoiceRow *> *choiceRows;
@property (nonatomic, copy) NSString *choiceKey; // the defaults key the current rows write
- (instancetype)initWithPage:(NSInteger)page;
@end

@implementation CNOnboardingViewController

- (instancetype)initWithPage:(NSInteger)page
{
    self = [super init];
    if (self) _page = MIN(MAX(page, 0), CNPageCount - 1);
    return self;
}

- (void)viewDidLoad
{
    [super viewDidLoad];
    self.view.backgroundColor = CNScreenBackground();
    self.choiceRows = [NSMutableArray array];

    // One glass/blur card behind everything (CNGlassEffect is Liquid Glass on iOS 26, a blur
    // before it, nil in a build without extras). One effect view total, never a stack of them.
    UIVisualEffect *effect = CNGlassEffect();
    if (effect) {
        UIVisualEffectView *card = [[UIVisualEffectView alloc] initWithEffect:effect];
        card.translatesAutoresizingMaskIntoConstraints = NO;
        card.layer.cornerRadius = 28;
        card.layer.cornerCurve = kCACornerCurveContinuous;
        card.clipsToBounds = YES;
        [self.view addSubview:card];
        [NSLayoutConstraint activateConstraints:@[
            [card.topAnchor constraintEqualToAnchor:self.view.safeAreaLayoutGuide.topAnchor constant:12],
            [card.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor constant:12],
            [card.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor constant:-12],
            [card.bottomAnchor constraintEqualToAnchor:self.view.safeAreaLayoutGuide.bottomAnchor constant:-12],
        ]];
    }

    self.progress = [[UIProgressView alloc] initWithProgressViewStyle:UIProgressViewStyleDefault];
    self.progress.progressTintColor = CNAccent();
    self.progress.trackTintColor = CNFill();
    self.progress.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:self.progress];

    self.pageLabel = makeLabel(@"", 13, UIFontWeightMedium, CNTextDim());
    [self.view addSubview:self.pageLabel];

    UIButton *info = [UIButton buttonWithType:UIButtonTypeSystem];
    [info setImage:[UIImage systemImageNamed:@"info.circle"] forState:UIControlStateNormal];
    info.tintColor = CNTextDim();
    info.accessibilityLabel = @"About this screen";
    info.translatesAutoresizingMaskIntoConstraints = NO;
    [info addTarget:self action:@selector(infoTapped) forControlEvents:UIControlEventTouchUpInside];
    [self.view addSubview:info];

    self.scroll = [UIScrollView new];
    self.scroll.translatesAutoresizingMaskIntoConstraints = NO;
    self.scroll.alwaysBounceVertical = NO;
    [self.view addSubview:self.scroll];

    self.stack = [[UIStackView alloc] initWithArrangedSubviews:@[]];
    self.stack.axis = UILayoutConstraintAxisVertical;
    self.stack.spacing = 12;
    self.stack.translatesAutoresizingMaskIntoConstraints = NO;
    [self.scroll addSubview:self.stack];

    self.backButton = [self footerButton:@"Back" filled:NO action:@selector(backTapped)];
    self.skipButton = [self footerButton:@"Skip" filled:NO action:@selector(skipTapped)];
    self.nextButton = [self footerButton:@"Next" filled:YES action:@selector(nextTapped)];
    UIStackView *footer = [[UIStackView alloc]
        initWithArrangedSubviews:@[ self.backButton, self.skipButton, self.nextButton ]];
    footer.axis = UILayoutConstraintAxisHorizontal;
    footer.spacing = 10;
    footer.distribution = UIStackViewDistributionFillEqually;
    footer.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:footer];

    UILayoutGuide *safe = self.view.safeAreaLayoutGuide;
    [NSLayoutConstraint activateConstraints:@[
        [self.progress.topAnchor constraintEqualToAnchor:safe.topAnchor constant:26],
        [self.progress.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor constant:28],
        [self.progress.trailingAnchor constraintEqualToAnchor:info.leadingAnchor constant:-14],
        [info.centerYAnchor constraintEqualToAnchor:self.progress.centerYAnchor],
        [info.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor constant:-24],
        [info.widthAnchor constraintEqualToConstant:32],
        [info.heightAnchor constraintEqualToConstant:32],
        [self.pageLabel.topAnchor constraintEqualToAnchor:self.progress.bottomAnchor constant:8],
        [self.pageLabel.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor constant:28],
        [self.scroll.topAnchor constraintEqualToAnchor:self.pageLabel.bottomAnchor constant:10],
        [self.scroll.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor constant:24],
        [self.scroll.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor constant:-24],
        [self.scroll.bottomAnchor constraintEqualToAnchor:footer.topAnchor constant:-14],
        [self.stack.topAnchor constraintEqualToAnchor:self.scroll.contentLayoutGuide.topAnchor constant:6],
        [self.stack.leadingAnchor constraintEqualToAnchor:self.scroll.contentLayoutGuide.leadingAnchor],
        [self.stack.trailingAnchor constraintEqualToAnchor:self.scroll.contentLayoutGuide.trailingAnchor],
        [self.stack.bottomAnchor constraintEqualToAnchor:self.scroll.contentLayoutGuide.bottomAnchor constant:-6],
        [self.stack.widthAnchor constraintEqualToAnchor:self.scroll.frameLayoutGuide.widthAnchor],
        [footer.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor constant:24],
        [footer.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor constant:-24],
        [footer.bottomAnchor constraintEqualToAnchor:safe.bottomAnchor constant:-22],
        [footer.heightAnchor constraintEqualToConstant:52],
    ]];

    [self showPage:self.page];
}

- (UIButton *)footerButton:(NSString *)title filled:(BOOL)filled action:(SEL)action
{
    UIButton *button = [UIButton buttonWithType:UIButtonTypeSystem];
    [button setTitle:title forState:UIControlStateNormal];
    [button setTitleColor:filled ? UIColor.whiteColor : CNText() forState:UIControlStateNormal];
    button.titleLabel.font = [UIFont systemFontOfSize:16 weight:UIFontWeightSemibold];
    button.backgroundColor = filled ? CNAccent() : CNFill();
    button.layer.cornerRadius = 14;
    button.layer.cornerCurve = kCACornerCurveContinuous;
    [button addTarget:self action:action forControlEvents:UIControlEventTouchUpInside];
    return button;
}

#pragma mark Page scaffolding

- (void)addHeader:(NSString *)symbol title:(NSString *)title body:(NSString *)body
{
    UIImageView *icon = makeIcon(symbol, 34);
    UIView *holder = [UIView new];
    holder.translatesAutoresizingMaskIntoConstraints = NO;
    [holder addSubview:icon];
    [NSLayoutConstraint activateConstraints:@[
        [icon.leadingAnchor constraintEqualToAnchor:holder.leadingAnchor],
        [icon.topAnchor constraintEqualToAnchor:holder.topAnchor],
        [icon.bottomAnchor constraintEqualToAnchor:holder.bottomAnchor],
    ]];
    [self.stack addArrangedSubview:holder];
    [self.stack addArrangedSubview:makeLabel(title, 27, UIFontWeightBold, CNText())];
    if (body.length) [self.stack addArrangedSubview:makeLabel(body, 15, UIFontWeightRegular, CNTextDim())];
}

- (void)addNote:(NSString *)symbol text:(NSString *)text
{
    UIView *row = [UIView new];
    row.translatesAutoresizingMaskIntoConstraints = NO;
    row.backgroundColor = CNFill();
    row.layer.cornerRadius = 14;
    row.layer.cornerCurve = kCACornerCurveContinuous;
    UIImageView *icon = makeIcon(symbol, 16);
    UILabel *label = makeLabel(text, 13, UIFontWeightRegular, CNTextDim());
    [row addSubview:icon];
    [row addSubview:label];
    [NSLayoutConstraint activateConstraints:@[
        [icon.leadingAnchor constraintEqualToAnchor:row.leadingAnchor constant:12],
        [icon.topAnchor constraintEqualToAnchor:row.topAnchor constant:12],
        [label.leadingAnchor constraintEqualToAnchor:icon.trailingAnchor constant:10],
        [label.topAnchor constraintEqualToAnchor:row.topAnchor constant:11],
        [label.bottomAnchor constraintEqualToAnchor:row.bottomAnchor constant:-11],
        [label.trailingAnchor constraintEqualToAnchor:row.trailingAnchor constant:-12],
    ]];
    [self.stack addArrangedSubview:row];
}

/** Choice rows writing one defaults key; the picked one is restored from what is saved. */
- (void)addChoices:(NSArray<NSDictionary *> *)choices key:(NSString *)key fallback:(NSString *)fallback radius:(CGFloat)radius
{
    self.choiceKey = key;
    [self.choiceRows removeAllObjects];
    NSString *current = prefString(key, fallback);
    for (NSDictionary *choice in choices) {
        CNChoiceRow *row = [[CNChoiceRow alloc] initWithValue:choice[@"value"]
                                                         icon:choice[@"icon"]
                                                        title:choice[@"title"]
                                                       detail:choice[@"detail"]
                                                       radius:radius];
        [row setPicked:[choice[@"value"] isEqualToString:current]];
        [row addTarget:self action:@selector(choiceTapped:) forControlEvents:UIControlEventTouchUpInside];
        [self.choiceRows addObject:row];
        [self.stack addArrangedSubview:row];
    }
}

- (void)choiceTapped:(CNChoiceRow *)row
{
    CNHaptic(CNHapticSelect);
    setPref(row.value, self.choiceKey);
    for (CNChoiceRow *other in self.choiceRows) [other setPicked:other == row];
    // The shape page's preview follows the pick
    if (self.page == CNPageShape) [self showPage:self.page];
}

#pragma mark Pages

- (void)showPage:(NSInteger)page
{
    self.page = MIN(MAX(page, 0), CNPageCount - 1);
    setPref(@(self.page), kPageKey); // resume here if the app is killed mid-setup
    for (UIView *view in self.stack.arrangedSubviews.copy) {
        [self.stack removeArrangedSubview:view];
        [view removeFromSuperview];
    }
    [self.choiceRows removeAllObjects];
    self.choiceKey = nil;
    [self.scroll setContentOffset:CGPointZero animated:NO];

    self.progress.progress = (float)(self.page + 1) / (float)CNPageCount;
    self.pageLabel.text =
        [NSString stringWithFormat:@"Step %ld of %ld", (long)self.page + 1, (long)CNPageCount];
    self.backButton.hidden = self.page == CNPageWelcome;
    self.skipButton.hidden = self.page == CNPageSummary;
    [self.nextButton setTitle:self.page == CNPageSummary ? @"Enter Cncord" : @"Next"
                     forState:UIControlStateNormal];

    switch ((CNPage)self.page) {
        case CNPageWelcome: [self pageWelcome]; break;
        case CNPageVersion: [self pageVersion]; break;
        case CNPageShape: [self pageShape]; break;
        case CNPagePlugins: [self pagePlugins]; break;
        case CNPagePrivacy: [self pagePrivacy]; break;
        case CNPagePerformance: [self pagePerformance]; break;
        case CNPageLanguage: [self pageLanguage]; break;
        case CNPageImport: [self pageImport]; break;
        case CNPageHonesty: [self pageHonesty]; break;
        case CNPageSummary: [self pageSummary]; break;
        case CNPageCount: break;
    }
}

- (void)pageWelcome
{
    UIImage *icon = CNAppIcon();
    if (icon) {
        UIImageView *iconView = [[UIImageView alloc] initWithImage:icon];
        iconView.contentMode = UIViewContentModeScaleAspectFill;
        iconView.clipsToBounds = YES;
        iconView.layer.cornerRadius = 20;
        iconView.layer.cornerCurve = kCACornerCurveContinuous;
        iconView.translatesAutoresizingMaskIntoConstraints = NO;
        UIView *holder = [UIView new];
        holder.translatesAutoresizingMaskIntoConstraints = NO;
        [holder addSubview:iconView];
        [NSLayoutConstraint activateConstraints:@[
            [iconView.widthAnchor constraintEqualToConstant:84],
            [iconView.heightAnchor constraintEqualToConstant:84],
            [iconView.leadingAnchor constraintEqualToAnchor:holder.leadingAnchor],
            [iconView.topAnchor constraintEqualToAnchor:holder.topAnchor],
            [iconView.bottomAnchor constraintEqualToAnchor:holder.bottomAnchor],
        ]];
        [self.stack addArrangedSubview:holder];
    }
    [self.stack addArrangedSubview:makeLabel(@"Welcome to Cncord", 30, UIFontWeightBold, CNText())];
    [self.stack addArrangedSubview:makeLabel(
        (@"Discord, rebuilt your way: versions, plugins, themes and privacy controls on top of the app you "
        @"already know.\n\nThis setup takes a minute. Every choice saves as you tap it, Skip keeps the "
        @"sensible defaults, and you can run it again any time from the recovery menu (shake the phone)."),
        15, UIFontWeightRegular, CNTextDim())];
    [self addNote:@"bolt.fill"
             text:@"Nothing here locks you in. Versions, plugins and every toggle can be changed later in "
                  @"Settings > Cncord."];
}

- (void)pageVersion
{
    [self addHeader:@"square.stack.3d.up.fill"
              title:@"Pick your version"
               body:@"Each version keeps its own plugins, theme and font. Switching later takes one tap and a "
                    @"restart; nothing is lost."];
    [self addChoices:@[
        @{@"value" : @"normal", @"icon" : @"circle.fill", @"title" : @"Normal",
          @"detail" : @"Clean Cncord, your current look, no preset."},
        @{@"value" : @"v1", @"icon" : @"desktopcomputer", @"title" : @"V1 — Power",
          @"detail" : @"PC-style tools: logger, hidden channels, declutter."},
        @{@"value" : @"v2", @"icon" : @"eye.slash.fill", @"title" : @"V2 — Private",
          @"detail" : @"Anti-delete, tracker wall, stream-safe, dark."},
        @{@"value" : @"v3", @"icon" : @"paintbrush.fill", @"title" : @"V3 — Custom",
          @"detail" : @"Themes, fonts and profile cosmetics, maximum."},
        @{@"value" : @"v4", @"icon" : @"hand.tap.fill", @"title" : @"V4 — Quick",
          @"detail" : @"Mobile-first: pinned DMs, jump-to, fast navigation."},
        @{@"value" : @"v5", @"icon" : @"wand.and.stars", @"title" : @"V5 — Lab",
          @"detail" : @"Experiments and toys. Expect rough edges."},
    ] key:kVersionKey fallback:@"normal" radius:16];
    [self addNote:@"arrow.triangle.2.circlepath"
             text:@"A preset only adds its plugins the first time; it never turns off choices you made."];
}

- (UIView *)mockCard:(NSString *)title detail:(NSString *)detail radius:(CGFloat)radius accent:(BOOL)accent
{
    UIView *card = [UIView new];
    card.translatesAutoresizingMaskIntoConstraints = NO;
    card.backgroundColor = CNCardFill();
    card.layer.cornerRadius = radius;
    card.layer.cornerCurve = kCACornerCurveContinuous;
    card.layer.borderWidth = accent ? 1.5 : 0.5;
    card.layer.borderColor = (accent ? CNAccent() : CNFill()).CGColor;
    UILabel *titleLabel = makeLabel(title, 14, UIFontWeightSemibold, CNText());
    UILabel *detailLabel = makeLabel(detail, 12, UIFontWeightRegular, CNTextDim());
    UIStackView *words = [[UIStackView alloc] initWithArrangedSubviews:@[ titleLabel, detailLabel ]];
    words.axis = UILayoutConstraintAxisVertical;
    words.spacing = 3;
    words.translatesAutoresizingMaskIntoConstraints = NO;
    [card addSubview:words];
    [NSLayoutConstraint activateConstraints:@[
        [words.topAnchor constraintEqualToAnchor:card.topAnchor constant:12],
        [words.bottomAnchor constraintEqualToAnchor:card.bottomAnchor constant:-12],
        [words.leadingAnchor constraintEqualToAnchor:card.leadingAnchor constant:14],
        [words.trailingAnchor constraintEqualToAnchor:card.trailingAnchor constant:-14],
    ]];
    return card;
}

- (void)pageShape
{
    [self addHeader:@"diamond.fill"
              title:@"Choose a shape"
               body:@"The shape of Cncord's own cards, menus and buttons. Same features either way."];
    [self addChoices:@[
        @{@"value" : @"vault", @"icon" : @"lock.fill", @"title" : @"VAULT",
          @"detail" : @"Squared, solid, heavy. Calm and serious."},
        @{@"value" : @"prism", @"icon" : @"diamond.fill", @"title" : @"PRISM",
          @"detail" : @"Rounded glass with an accent edge. Light and bright."},
    ] key:kShapeKey fallback:@"vault" radius:16];

    BOOL prism = [prefString(kShapeKey, @"vault") isEqualToString:@"prism"];
    [self.stack addArrangedSubview:makeLabel(@"Before / after", 15, UIFontWeightSemibold, CNText())];
    [self.stack addArrangedSubview:[self mockCard:@"Before — plain Discord"
                                            detail:@"Default cards, default corners, no accent."
                                            radius:8 accent:NO]];
    [self.stack addArrangedSubview:[self mockCard:prism ? @"After — PRISM" : @"After — VAULT"
                                            detail:prism ? @"Rounded glass cards with a lit edge."
                                                         : @"Squared solid cards, quiet and heavy."
                                            radius:prism ? 22 : 6 accent:YES]];
}

- (void)pagePlugins
{
    [self addHeader:@"puzzlepiece.fill"
              title:@"Plugins, explained"
               body:@"Plugins are small features you switch on and off: a message logger, silent typing, "
                    @"fake Nitro, hundreds more."];
    [self addNote:@"gearshape.fill"
             text:@"Find them in Discord under Settings > Cncord > Plugins. Each one has its own settings "
                  @"page; tap its name."];
    [self addNote:@"square.stack.3d.up.fill"
             text:@"Plugins are per version: V2 can run the privacy set while Normal stays clean. Switching "
                  @"versions swaps the whole set."];
    [self addNote:@"shield.fill"
             text:@"If a plugin ever breaks the app, shake the phone for the recovery menu and turn on Safe "
                  @"Mode. Your settings survive."];
    [self addNote:@"exclamationmark.triangle.fill"
             text:@"Plugins change how Discord behaves on your account. Anything that automates actions can "
                  @"risk the account; the plugin page says so when it applies."];
}

- (void)pagePrivacy
{
    [self addHeader:@"hand.raised.fill"
              title:@"Privacy"
               body:@"Three switches. Face ID applies now; the other two turn their plugins on at restart."];

    CNToggleRow *tracker = [[CNToggleRow alloc] initWithIcon:@"antenna.radiowaves.left.and.right"
                                                       title:@"Tracker wall"
                                                      detail:@"Blocks Discord's analytics and tracking calls."];
    tracker.toggle.on = [prefs() boolForKey:kTrackerKey];
    [tracker.toggle addTarget:self action:@selector(trackerChanged:) forControlEvents:UIControlEventValueChanged];
    [self.stack addArrangedSubview:tracker];

    CNToggleRow *silent = [[CNToggleRow alloc] initWithIcon:@"keyboard"
                                                      title:@"Silent typing"
                                                     detail:@"Others never see \"is typing…\" from you."];
    silent.toggle.on = [prefs() boolForKey:kSilentTypingKey];
    [silent.toggle addTarget:self action:@selector(silentChanged:) forControlEvents:UIControlEventValueChanged];
    [self.stack addArrangedSubview:silent];

    NSDictionary *faceID = CNFaceIDState();
    BOOL available = [faceID[@"available"] boolValue];
    NSString *method = [faceID[@"method"] length] ? faceID[@"method"] : @"Face ID";
    CNToggleRow *lock = [[CNToggleRow alloc]
        initWithIcon:@"faceid"
               title:[NSString stringWithFormat:@"%@ lock", method]
              detail:available ? @"Asks before Cncord opens, after 30 seconds away."
                               : @"Not available on this phone (no biometrics or passcode set)."];
    lock.toggle.on = [faceID[@"enabled"] boolValue];
    lock.toggle.enabled = available;
    [lock.toggle addTarget:self action:@selector(faceIDChanged:) forControlEvents:UIControlEventValueChanged];
    [self.stack addArrangedSubview:lock];
    setPref(@(lock.toggle.on), kFaceIDMirrorKey);
}

- (void)trackerChanged:(UISwitch *)toggle
{
    CNHaptic(CNHapticSelect);
    setPref(@(toggle.on), kTrackerKey);
}

- (void)silentChanged:(UISwitch *)toggle
{
    CNHaptic(CNHapticSelect);
    setPref(@(toggle.on), kSilentTypingKey);
}

- (void)faceIDChanged:(UISwitch *)toggle
{
    CNHaptic(CNHapticSelect);
    // CNFaceIDSet proves it works once before it can lock anybody out; the mirror follows intent
    CNFaceIDSet(toggle.on);
    setPref(@(toggle.on), kFaceIDMirrorKey);
}

- (void)pagePerformance
{
    double gigabytes = (double)NSProcessInfo.processInfo.physicalMemory / (1024.0 * 1024.0 * 1024.0);
    NSString *suggested = suggestedPerformance();
    [self addHeader:@"gauge"
              title:@"Performance"
               body:[NSString stringWithFormat:
                        @"Your %@ has about %.0f GB of memory%@. Suggested for it: %@.",
                        getDeviceIdentifier() ?: @"phone", gigabytes,
                        NSProcessInfo.processInfo.lowPowerModeEnabled ? @" and Low Power Mode is on" : @"",
                        suggested.capitalizedString]];
    [self addChoices:@[
        @{@"value" : @"light", @"icon" : @"leaf.fill", @"title" : @"Light",
          @"detail" : @"Least battery and memory. Effects off, fastest."},
        @{@"value" : @"balanced", @"icon" : @"scalemass.fill", @"title" : @"Balanced",
          @"detail" : @"The everyday middle: smooth, not hungry."},
        @{@"value" : @"wow", @"icon" : @"sparkles", @"title" : @"Wow",
          @"detail" : @"Every effect on. Costs battery and memory."},
    ] key:kPerformanceKey fallback:suggested radius:16];
}

- (void)pageLanguage
{
    [self addHeader:@"globe"
              title:@"Language & text size"
               body:@"Cncord's own menus. Discord's language stays whatever you set in Discord."];
    [self addChoices:@[
        @{@"value" : @"auto", @"icon" : @"iphone", @"title" : @"Automatic", @"detail" : @"Follow the phone."},
        @{@"value" : @"en", @"icon" : @"textformat", @"title" : @"English", @"detail" : @""},
        @{@"value" : @"fr", @"icon" : @"textformat", @"title" : @"Français", @"detail" : @""},
        @{@"value" : @"es", @"icon" : @"textformat", @"title" : @"Español", @"detail" : @""},
        @{@"value" : @"tr", @"icon" : @"textformat", @"title" : @"Türkçe", @"detail" : @""},
        @{@"value" : @"ru", @"icon" : @"textformat", @"title" : @"Русский", @"detail" : @""},
    ] key:kLanguageKey fallback:@"auto" radius:14];

    [self.stack addArrangedSubview:makeLabel(@"Text size", 15, UIFontWeightSemibold, CNText())];
    UISegmentedControl *sizes =
        [[UISegmentedControl alloc] initWithItems:@[ @"Small", @"Medium", @"Large", @"Extra large" ]];
    NSArray<NSString *> *values = @[ @"s", @"m", @"l", @"xl" ];
    NSUInteger index = [values indexOfObject:prefString(kFontSizeKey, @"m")];
    sizes.selectedSegmentIndex = index == NSNotFound ? 1 : (NSInteger)index;
    sizes.translatesAutoresizingMaskIntoConstraints = NO;
    [sizes addTarget:self action:@selector(fontSizeChanged:) forControlEvents:UIControlEventValueChanged];
    [self.stack addArrangedSubview:sizes];
    // A live sample at roughly the picked size
    CGFloat sampleSize = [(@[ @13, @15, @17, @20 ][(NSUInteger)sizes.selectedSegmentIndex]) floatValue];
    [self.stack addArrangedSubview:makeLabel(@"The quick brown fox jumps over the lazy dog.",
                                             sampleSize, UIFontWeightRegular, CNTextDim())];
}

- (void)fontSizeChanged:(UISegmentedControl *)sizes
{
    CNHaptic(CNHapticSelect);
    setPref(@[ @"s", @"m", @"l", @"xl" ][(NSUInteger)sizes.selectedSegmentIndex], kFontSizeKey);
    [self showPage:self.page]; // refresh the sample size
}

- (void)pageImport
{
    [self addHeader:@"square.and.arrow.down.fill"
              title:@"Bring your settings"
               body:@"Coming from another phone or a reinstall? Import a Cncord backup file and your versions, "
                    @"plugins, theme and language come with it."];
    BOOL pending = [prefs() boolForKey:kImportPendingKey];
    [self addNote:pending ? @"checkmark.circle.fill" : @"doc.fill"
             text:pending ? @"A backup is saved and will be restored when Cncord restarts. Secrets like API "
                            @"keys are never in a backup."
                          : @"Pick the .json backup you exported from Settings > Cncord > Backup. It is restored "
                            @"on the next restart, replacing the choices from this setup."];
    UIButton *pick = [self footerButton:pending ? @"Pick a different backup" : @"Import a backup file"
                                 filled:NO action:@selector(importTapped)];
    [pick.heightAnchor constraintEqualToConstant:52].active = YES;
    [self.stack addArrangedSubview:pick];
    [self addNote:@"arrow.right.circle.fill" text:@"No backup? Just tap Next. You can import later."];
}

- (void)importTapped
{
    // JSON only: that is what the bundle's backup export writes
    UIDocumentPickerViewController *picker =
        [[UIDocumentPickerViewController alloc] initForOpeningContentTypes:@[ UTTypeJSON ] asCopy:YES];
    picker.delegate = self;
    picker.allowsMultipleSelection = NO;
    [self presentViewController:picker animated:YES completion:nil];
}

- (void)documentPicker:(UIDocumentPickerViewController *)picker didPickDocumentsAtURLs:(NSArray<NSURL *> *)urls
{
    NSURL *source = urls.firstObject;
    if (!source) return;
    // Copy it where the bundle reads from; restoring is the bundle's job (it owns the format and
    // its safety checks), so native code never applies a stranger's file by itself
    NSURL *folder = [[getDocumentsDirectory() URLByAppendingPathComponent:@"pyoncord"]
        URLByAppendingPathComponent:@"cncord"];
    [[NSFileManager defaultManager] createDirectoryAtURL:folder
                             withIntermediateDirectories:YES attributes:nil error:nil];
    NSURL *destination = [folder URLByAppendingPathComponent:@"imported-backup.json"];
    [[NSFileManager defaultManager] removeItemAtURL:destination error:nil];
    NSError *error = nil;
    if ([[NSFileManager defaultManager] copyItemAtURL:source toURL:destination error:&error]) {
        setPref(@YES, kImportPendingKey);
        setPref(@"pyoncord/cncord/imported-backup.json", kImportPathKey);
        CNHaptic(CNHapticSuccess);
    } else {
        UIAlertController *alert =
            [UIAlertController alertControllerWithTitle:@"Could not import"
                                                message:error.localizedDescription ?: @"The file could not be copied."
                                         preferredStyle:UIAlertControllerStyleAlert];
        [alert addAction:[UIAlertAction actionWithTitle:@"OK" style:UIAlertActionStyleDefault handler:nil]];
        [self presentViewController:alert animated:YES completion:nil];
    }
    [self showPage:self.page];
}

- (void)pageHonesty
{
    [self addHeader:@"checkmark.shield.fill"
              title:@"The honest part"
               body:@"Two things nobody should discover by surprise."];
    [self addNote:@"signature" text:cnSigningSummary()];
    [self addNote:@"video.fill"
             text:@"Screen sharing: it depends on how this install was signed. With a shared app group it can "
                  @"work; without one it rides a fallback link and may fail. It is not promised working on "
                  @"every install — Diagnostics (shake > Diagnostics) shows what yours has. Voice and camera "
                  @"calls are Discord's own and unaffected."];
}

- (NSString *)summaryLine:(NSString *)label value:(NSString *)value
{
    return [NSString stringWithFormat:@"%@: %@", label, value];
}

- (void)pageSummary
{
    [self addHeader:@"flag.fill"
              title:@"Ready"
               body:@"Here is what you picked. Version, shape, privacy plugins, language and text size apply "
                    @"when Cncord restarts; Face ID is already live."];
    NSDictionary *all = CNOnboardingPrefs();
    NSDictionary *privacy = all[@"privacy"];
    NSArray<NSString *> *lines = @[
        [self summaryLine:@"Version" value:[all[@"version"] isEqualToString:@"normal"]
                                               ? @"Normal"
                                               : [all[@"version"] uppercaseString]],
        [self summaryLine:@"Shape" value:[all[@"shape"] uppercaseString]],
        [self summaryLine:@"Tracker wall" value:[privacy[@"trackerWall"] boolValue] ? @"on" : @"off"],
        [self summaryLine:@"Silent typing" value:[privacy[@"silentTyping"] boolValue] ? @"on" : @"off"],
        [self summaryLine:@"Face ID lock" value:[privacy[@"faceID"] boolValue] ? @"on" : @"off"],
        [self summaryLine:@"Performance" value:[all[@"performance"] capitalizedString]],
        [self summaryLine:@"Language" value:all[@"language"]],
        [self summaryLine:@"Text size" value:[all[@"fontSize"] uppercaseString]],
        [self summaryLine:@"Backup import"
                    value:[all[@"import"][@"pending"] boolValue] ? @"restores on restart" : @"none"],
    ];
    for (NSString *line in lines) {
        [self.stack addArrangedSubview:makeLabel(line, 15, UIFontWeightRegular, CNText())];
    }
    [self addNote:@"arrow.triangle.2.circlepath"
             text:@"Change any of it later in Settings > Cncord, or shake the phone and run this setup again "
                  @"from the recovery menu."];
}

#pragma mark Navigation

- (void)backTapped
{
    CNHaptic(CNHapticTap);
    [self showPage:self.page - 1];
}

- (void)skipTapped
{
    CNHaptic(CNHapticTap);
    // Smart skip: everything not answered keeps its default, and the summary shows what that means
    // instead of silently finishing. From the summary there is no Skip at all.
    [self showPage:CNPageSummary];
}

- (void)nextTapped
{
    CNHaptic(CNHapticTap);
    if (self.page < CNPageSummary) {
        [self showPage:self.page + 1];
        return;
    }
    setPref(@YES, kUserCompletedKey);
    setPref(@YES, kCompletedKey);
    setPref(@(kOnboardingEpoch), kEpochKey);
    setPref(@0, kPageKey);
    UIWindow *window = gOnboardingWindow;
    gOnboardingWindow = nil;
    for (UIWindow *other in window.windowScene.windows) {
        if (other != window && !other.hidden) { [other makeKeyWindow]; break; }
    }
    NSTimeInterval fade = UIAccessibilityIsReduceMotionEnabled() ? 0 : 0.25;
    [UIView animateWithDuration:fade
        animations:^{ window.alpha = 0; }
        completion:^(BOOL finished) {
            window.hidden = YES;
            window.rootViewController = nil;
        }];
}

- (void)infoTapped
{
    NSArray<NSString *> *help = @[
        @"This setup only saves choices on this phone. Nothing is sent anywhere, and skipping is always safe.",
        (@"A version is a saved set of plugins, theme and font. Normal is the clean start; V1–V5 are presets "
        @"modelled on the desktop mods. You can switch any time in Settings > Cncord > Versions."),
        (@"VAULT and PRISM are two looks for Cncord's own screens. The preview is a mock of the card style, "
        @"not a screenshot; the real screens follow the same corners and edges."),
        (@"Plugins run inside Discord on your account. Built-in ones are listed with what they do; anything "
        @"that could risk the account says so on its page."),
        (@"Tracker wall and silent typing are plugins, so they switch on at the next restart. The Face ID "
        @"lock is native and applies as soon as you prove it works once."),
        (@"Performance trades effects for battery and memory. The suggestion comes from this phone's memory "
        @"and Low Power Mode; picking another is fine."),
        (@"Language covers Cncord's menus in the five languages it is translated into. Text size scales "
        @"Cncord's own text; Discord's follows iOS Dynamic Type."),
        (@"A backup holds settings, versions, plugins, theme and language — never passwords or API keys. "
        @"The file is checked by Cncord before anything is restored."),
        (@"Signing decides how long this install opens and whether screen sharing can work. Diagnostics in "
        @"the recovery menu (shake) shows the full picture for your install."),
        (@"Entering Cncord closes this setup. Choices that need a restart apply then; nothing here needs a "
        @"second confirmation."),
    ];
    UIAlertController *alert =
        [UIAlertController alertControllerWithTitle:@"About this screen"
                                            message:help[(NSUInteger)self.page]
                                     preferredStyle:UIAlertControllerStyleAlert];
    [alert addAction:[UIAlertAction actionWithTitle:@"Got it" style:UIAlertActionStyleDefault handler:nil]];
    [self presentViewController:alert animated:YES completion:nil];
}

@end

void CNOnboardingShow(BOOL restart)
{
    dispatch_async(dispatch_get_main_queue(), ^{
        if (gOnboardingWindow || isAppExtension()) return;
        if (restart) setPref(@NO, kUserCompletedKey);
        NSInteger page = restart ? 0 : [prefs() integerForKey:kPageKey];
        UIWindowScene *scene = cnActiveScene();
        gOnboardingWindow = scene ? [[UIWindow alloc] initWithWindowScene:scene]
                                  : [[UIWindow alloc] initWithFrame:UIScreen.mainScreen.bounds];
        gOnboardingWindow.windowLevel = UIWindowLevelAlert + 500; // under video, key screen, Face ID
        gOnboardingWindow.rootViewController = [[CNOnboardingViewController alloc] initWithPage:page];
        gOnboardingWindow.hidden = NO;
        // Key only when nothing more important is up: stealing it from the subscription screen
        // would take its keyboard away. Its own alerts still present without the key.
        BOOL higherWindowUp = NO;
        for (UIWindow *other in gOnboardingWindow.windowScene.windows) {
            if (other != gOnboardingWindow && !other.hidden &&
                other.windowLevel > gOnboardingWindow.windowLevel) higherWindowUp = YES;
        }
        if (!higherWindowUp) [gOnboardingWindow makeKeyAndVisible];
    });
}


#pragma mark - Start Video settings (user's own MP4 / sound)

static NSString *cnStartVideoFile(void)
{
    return [getDocumentsDirectory().path stringByAppendingPathComponent:@"cncord-start-media"];
}
NSString *CNStartVideoCustomPath(void)
{
    NSString *path = cnStartVideoFile();
    return [[NSFileManager defaultManager] fileExistsAtPath:path] ? path : nil;
}

// Single instance, always: pressing Start Video again while its sheet (or the file picker it
// opened) is up must do nothing, never stack a second sheet on the first. Each flag is set
// before presenting and cleared on every way out — every action, Cancel, an outside tap that
// dismisses the popover (the presentation delegate below), picking a file, and cancelling the
// picker — so the sheet can always be opened again afterwards.
static BOOL gStartVideoSheetUp;
static BOOL gStartVideoPickerUp;
// Bumped per presentation, so a safety check for one sheet/picker can never clear the flag
// of a newer one opened in the meantime
static NSUInteger gStartVideoSheetGeneration;
static NSUInteger gStartVideoPickerGeneration;

@interface CNStartVideoDismissGuard : NSObject <UIAdaptivePresentationControllerDelegate,
                                                 UIPopoverPresentationControllerDelegate>
@end
@implementation CNStartVideoDismissGuard
- (void)presentationControllerDidDismiss:(UIPresentationController *)presentationController
{
    gStartVideoSheetUp = NO;
}
- (void)popoverPresentationControllerDidDismissPopover:(UIPopoverPresentationController *)popover
{
    gStartVideoSheetUp = NO;
}
@end
static CNStartVideoDismissGuard *gStartVideoDismissGuard;

@interface CNStartVideoPicker : NSObject <UIDocumentPickerDelegate>
@end
@implementation CNStartVideoPicker
- (void)documentPicker:(UIDocumentPickerViewController *)picker didPickDocumentsAtURLs:(NSArray<NSURL *> *)urls
{
    gStartVideoPickerUp = NO;
    NSURL *url = urls.firstObject;
    if (!url) return;
    BOOL scoped = [url startAccessingSecurityScopedResource];
    NSData *data = [NSData dataWithContentsOfURL:url];
    if (scoped) [url stopAccessingSecurityScopedResource];
    // 50 MB cap: a start clip must never bloat the app or slow launch
    if (!data.length || data.length > 50 * 1024 * 1024) return;
    [data writeToFile:cnStartVideoFile() atomically:YES];
    setPref(@YES, kLoginVideoKey);
    mirrorPrefsToFile();
}
- (void)documentPickerWasCancelled:(UIDocumentPickerViewController *)picker
{
    gStartVideoPickerUp = NO;
}
@end
static CNStartVideoPicker *gStartPicker;

void CNStartVideoSettingsShow(void)
{
    dispatch_async(dispatch_get_main_queue(), ^{
        if (gStartVideoSheetUp || gStartVideoPickerUp) return; // already up: never stack a second
        UIViewController *top = topViewController();
        // topViewController() walks to the presented end of the chain, so if that end is an
        // alert or a picker (this sheet included, however it got there) or is mid-presentation,
        // presenting from it is exactly how sheets used to stack. Wait for a clean presenter.
        if (!top || top.presentedViewController || top.isBeingPresented || top.isBeingDismissed ||
            [top isKindOfClass:UIAlertController.class] ||
            [top isKindOfClass:UIDocumentPickerViewController.class]) return;
        BOOL muted = [prefs() boolForKey:kStartMutedKey];
        BOOL enabled = [prefs() boolForKey:kLoginVideoKey];
        BOOL custom = CNStartVideoCustomPath() != nil;
        UIAlertController *sheet = [UIAlertController
            alertControllerWithTitle:@"Start Video"
                             message:!enabled ? @"Off: Discord opens normally. Turn it on only if you want a start video."
                                              : (custom ? @"Your own file plays when Cncord starts. Tap it to skip."
                                                        : @"The Cncord video plays when the app starts. Pick your own MP4 or sound file to replace it.")
                      preferredStyle:UIAlertControllerStyleActionSheet];
        [sheet addAction:[UIAlertAction actionWithTitle:enabled ? @"Start video: ON — turn off" : @"Start video: OFF — turn on"
                                                  style:UIAlertActionStyleDefault
                                                handler:^(UIAlertAction *a) {
            gStartVideoSheetUp = NO;
            setPref(@(!enabled), kLoginVideoKey);
            mirrorPrefsToFile();
        }]];
        [sheet addAction:[UIAlertAction actionWithTitle:@"Choose my MP4 / sound…"
                                                  style:UIAlertActionStyleDefault
                                                handler:^(UIAlertAction *a) {
            gStartVideoSheetUp = NO;
            if (gStartVideoPickerUp) return; // one picker at a time, same rule as the sheet
            gStartVideoPickerUp = YES;
            gStartPicker = [CNStartVideoPicker new];
            NSArray<UTType *> *types = @[ UTTypeMovie, UTTypeAudio, UTTypeMPEG4Movie, UTTypeMP3 ];
            UIDocumentPickerViewController *picker =
                [[UIDocumentPickerViewController alloc] initForOpeningContentTypes:types asCopy:YES];
            picker.delegate = gStartPicker;
            picker.allowsMultipleSelection = NO;
            NSUInteger generation = ++gStartVideoPickerGeneration;
            [top presentViewController:picker animated:YES completion:nil];
            // If the presentation silently failed (presenter mid-dismissal), don't leave the
            // flag stuck and Start Video dead until the next restart
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.0 * NSEC_PER_SEC)),
                           dispatch_get_main_queue(), ^{
                if (generation == gStartVideoPickerGeneration && gStartVideoPickerUp &&
                    !picker.presentingViewController) gStartVideoPickerUp = NO;
            });
        }]];
        [sheet addAction:[UIAlertAction actionWithTitle:muted ? @"Sound: OFF — turn on" : @"Sound: ON — mute"
                                                  style:UIAlertActionStyleDefault
                                                handler:^(UIAlertAction *a) {
            gStartVideoSheetUp = NO;
            setPref(@(!muted), kStartMutedKey);
        }]];
        if (custom) {
            [sheet addAction:[UIAlertAction actionWithTitle:@"Reset to Cncord video"
                                                      style:UIAlertActionStyleDestructive
                                                    handler:^(UIAlertAction *a) {
                gStartVideoSheetUp = NO;
                [[NSFileManager defaultManager] removeItemAtPath:cnStartVideoFile() error:nil];
                mirrorPrefsToFile();
            }]];
        }
        [sheet addAction:[UIAlertAction actionWithTitle:@"Preview now"
                                                  style:UIAlertActionStyleDefault
                                                handler:^(UIAlertAction *a) {
            gStartVideoSheetUp = NO;
            cnLoginVideoShow(YES, nil);
        }]];
        [sheet addAction:[UIAlertAction actionWithTitle:@"Done"
                                                  style:UIAlertActionStyleCancel
                                                handler:^(UIAlertAction *a) { gStartVideoSheetUp = NO; }]];
        sheet.popoverPresentationController.sourceView = top.view;
        sheet.popoverPresentationController.sourceRect = CGRectMake(CGRectGetMidX(top.view.bounds), CGRectGetMidY(top.view.bounds), 1, 1);
        // An outside tap on the popover (iPad) dismisses without any action running; the
        // delegate clears the flag then, so the sheet is never stuck "up" invisibly.
        if (!gStartVideoDismissGuard) gStartVideoDismissGuard = [CNStartVideoDismissGuard new];
        sheet.presentationController.delegate = gStartVideoDismissGuard;
        sheet.popoverPresentationController.delegate = gStartVideoDismissGuard;
        gStartVideoSheetUp = YES; // before presenting: a fast second press lands on the guard
        NSUInteger generation = ++gStartVideoSheetGeneration;
        [top presentViewController:sheet animated:YES completion:nil];
        // Same stuck-flag safety as the picker, if the presentation silently failed
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.0 * NSEC_PER_SEC)),
                       dispatch_get_main_queue(), ^{
            if (generation == gStartVideoSheetGeneration && gStartVideoSheetUp &&
                !sheet.presentingViewController) gStartVideoSheetUp = NO;
        });
    });
}

#pragma mark - First run

/** An install that already switched versions is not a first run: mark setup done quietly and let
 *  the recovery menu offer it. A genuinely fresh install has no profile file yet. */
static BOOL existingInstall(void)
{
    NSURL *profile = [[[getDocumentsDirectory() URLByAppendingPathComponent:@"pyoncord"]
        URLByAppendingPathComponent:@"cncord"] URLByAppendingPathComponent:@"version-profiles.json"];
    return [[NSFileManager defaultManager] fileExistsAtPath:profile.path];
}

__attribute__((constructor)) static void cncordOnboardingInit(void)
{
    if (isAppExtension()) return; // extensions have no screen to set up
    if (CNPlainModeEnabled()) return; // /normal: no login video, no onboarding over plain Discord
    static BOOL firstActivation = YES;
    [[NSNotificationCenter defaultCenter] addObserverForName:UIApplicationDidBecomeActiveNotification
                                                      object:nil
                                                       queue:[NSOperationQueue mainQueue]
                                                  usingBlock:^(NSNotification *note) {
        if (!firstActivation) return;
        firstActivation = NO;
        // Identity first, then setup. Both sit under the subscription and Face ID windows, so a
        // locked or unlicensed install still meets those first.
        CNLoginVideoShow(^{
            BOOL epochCurrent = [prefs() integerForKey:kEpochKey] >= kOnboardingEpoch;
            if (epochCurrent && CNOnboardingCompleted()) return;
            if (epochCurrent && existingInstall()) {
                // Completed quietly, with default choices nobody picked: userCompleted
                // stays NO, so the bundle never applies those defaults over their setup
                setPref(@YES, kCompletedKey);
                return;
            }
            // A breath for Discord's own first screen to land under the setup
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.4 * NSEC_PER_SEC)),
                           dispatch_get_main_queue(), ^{ CNOnboardingShow(NO); });
        });
    }];
}
