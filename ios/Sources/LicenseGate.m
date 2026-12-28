// Cncord subscription gate.
//
// A full-screen window above the whole app asks for a key until the device holds a valid subscription.
//   - The key is sent to the license server (NOIRC_LICENSE_URL) together with an id of this device.
//   - The server answers with a token signed with its private key (ECDSA P-256). Only the matching public key
//     (NOIRC_LICENSE_KEY, built in) can verify it, so the token can't be made up on the phone.
//   - The token carries the end of the subscription (server clock) and the time it was issued. The app runs on it
//     for a few days without the server, then asks the server again (which also tells it about revoked keys).
//   - Both values are set by ios/license-url.txt and ios/license-key.pub. Without them this file compiles to nothing.
//
// Nothing about the user's Discord account is read or sent here: only the key, the subscription id and device ids.

#import <Foundation/Foundation.h>
#import <Security/Security.h>
#import <UIKit/UIKit.h>
#import <UserNotifications/UserNotifications.h>

#import "CNTheme.h"
#import "Extras.h"
#import "LicenseGate.h"
#import "Utils.h"

#if defined(NOIRC_LICENSE_URL) && defined(NOIRC_LICENSE_KEY)

static NSString *const kKeychainService = @"app.cncord.license";
static NSString *const kDeviceAccount = @"device-id";
static NSString *const kStateAccount = @"state";
static NSString *const kDefaultsPrefix = @"cncord.license.";

// How long the app keeps running without hearing from the server
static const NSTimeInterval kOfflineGrace = 3 * 24 * 3600;
// While the app is open, the server is asked again once the last answer is this old
static const NSTimeInterval kRefreshEvery = 6 * 3600;
// A clock set back by more than this makes the app ask the server before it trusts the time
static const NSTimeInterval kClockSlack = 3600;
// The About screen has to be accepted once; raise this to ask everybody again
static const NSInteger kTermsVersion = 1;
static NSString *const kTermsAccount = @"terms";

typedef NS_ENUM(NSInteger, GateKind) {
    GateOpen,       // a valid subscription
    GateNeedKey,    // nothing yet, or the server ended it
    GateExpired,    // the time ran out
    GateNeedCheck,  // has to ask the server before it can say
    GateRenew,      // the key screen opened from the settings, to add time
    GateWelcome,    // shown once a key worked
    GateAbout,      // how it works, until it was accepted
    GateAboutView,  // the same, opened from the settings just to read
};

static BOOL gKeepOpen; // the renew or the welcome screen is up: the checks leave it alone until it is closed
static void presentForState(void);
static void showGate(GateKind kind, NSString *message, BOOL isError);
static void hideGate(void);
static void showWelcome(void);
static void runCheck(void);
static void activateKey(NSString *key, void (^done)(NSString *errorMessage));

#pragma mark - Storage: the Keychain, with the app's own defaults as a fallback

static NSDictionary *keychainQuery(NSString *account)
{
    return @{
        (__bridge id) kSecClass : (__bridge id) kSecClassGenericPassword,
        (__bridge id) kSecAttrService : kKeychainService,
        (__bridge id) kSecAttrAccount : account,
    };
}

static NSData *storedData(NSString *account)
{
    NSMutableDictionary *query = [keychainQuery(account) mutableCopy];
    query[(__bridge id) kSecReturnData] = @YES;
    query[(__bridge id) kSecMatchLimit] = (__bridge id) kSecMatchLimitOne;
    CFTypeRef result = NULL;
    OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef) query, &result);
    if (status == errSecSuccess && result) return (__bridge_transfer NSData *) result;
    return [[NSUserDefaults standardUserDefaults] dataForKey:[kDefaultsPrefix stringByAppendingString:account]];
}

static void storeData(NSString *account, NSData *data)
{
    NSDictionary *base = keychainQuery(account);
    NSString *defaultsKey = [kDefaultsPrefix stringByAppendingString:account];
    NSUserDefaults *defaults = [NSUserDefaults standardUserDefaults];
    if (!data) {
        SecItemDelete((__bridge CFDictionaryRef) base);
        [defaults removeObjectForKey:defaultsKey];
        return;
    }
    NSDictionary *update = @{ (__bridge id) kSecValueData : data };
    OSStatus status = SecItemUpdate((__bridge CFDictionaryRef) base, (__bridge CFDictionaryRef) update);
    if (status == errSecItemNotFound) {
        NSMutableDictionary *add = [base mutableCopy];
        add[(__bridge id) kSecValueData] = data;
        add[(__bridge id) kSecAttrAccessible] = (__bridge id) kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly;
        status = SecItemAdd((__bridge CFDictionaryRef) add, NULL);
    }
    if (status == errSecSuccess) {
        [defaults removeObjectForKey:defaultsKey];
    } else {
        // The Keychain refused (some signing setups don't allow it): the app's own storage still keeps it
        [defaults setObject:data forKey:defaultsKey];
    }
}

static NSString *deviceId(void)
{
    static NSString *cached;
    if (cached) return cached;
    NSData *data = storedData(kDeviceAccount);
    NSString *value = data ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : nil;
    if (value.length < 8) {
        value = [[NSUUID UUID] UUIDString];
        storeData(kDeviceAccount, [value dataUsingEncoding:NSUTF8StringEncoding]);
    }
    cached = value;
    return cached;
}

static NSString *vendorId(void)
{
    return [[[UIDevice currentDevice] identifierForVendor] UUIDString];
}

static BOOL termsAccepted(void)
{
    NSData *data = storedData(kTermsAccount);
    NSString *text = data ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : nil;
    return text.integerValue >= kTermsVersion;
}

static void setTermsAccepted(void)
{
    storeData(kTermsAccount, [[@(kTermsVersion) stringValue] dataUsingEncoding:NSUTF8StringEncoding]);
}

// When the signing of this app ends, from its provisioning profile (nil when it has none). The server uses it to know
// when the app could no longer open, and keeps the subscription's days from running while it couldn't.
static NSNumber *signingEnds(void)
{
    static NSNumber *cached;
    static BOOL looked;
    if (looked) return cached;
    looked = YES;
    NSString *path = [[NSBundle mainBundle] pathForResource:@"embedded" ofType:@"mobileprovision"];
    NSData *data = path ? [NSData dataWithContentsOfFile:path] : nil;
    if (!data) return nil;
    // The file is a signed wrapper around a property list: the list is the text between these two markers
    NSRange whole = NSMakeRange(0, data.length);
    NSRange from = [data rangeOfData:[@"<?xml" dataUsingEncoding:NSASCIIStringEncoding] options:0 range:whole];
    NSRange to = [data rangeOfData:[@"</plist>" dataUsingEncoding:NSASCIIStringEncoding] options:0 range:whole];
    if (from.location == NSNotFound || to.location == NSNotFound || to.location < from.location) return nil;
    NSData *plistData = [data subdataWithRange:NSMakeRange(from.location, NSMaxRange(to) - from.location)];
    id plist = [NSPropertyListSerialization propertyListWithData:plistData options:NSPropertyListImmutable format:NULL error:nil];
    NSDate *date = [plist isKindOfClass:[NSDictionary class]] ? plist[@"ExpirationDate"] : nil;
    if ([date isKindOfClass:[NSDate class]]) cached = @((long long) [date timeIntervalSince1970]);
    return cached;
}

static NSDictionary *loadState(void)
{
    NSData *data = storedData(kStateAccount);
    id json = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    return [json isKindOfClass:[NSDictionary class]] ? json : @{};
}

static void saveState(NSDictionary *state)
{
    NSData *data = [NSJSONSerialization dataWithJSONObject:state options:0 error:nil];
    if (data) storeData(kStateAccount, data);
}

static NSTimeInterval nowSeconds(void)
{
    return [[NSDate date] timeIntervalSince1970];
}

#pragma mark - Token

static NSData *base64URLDecode(NSString *text)
{
    NSString *standard = [[text stringByReplacingOccurrencesOfString:@"-" withString:@"+"]
        stringByReplacingOccurrencesOfString:@"_" withString:@"/"];
    NSMutableString *padded = [standard mutableCopy];
    while (padded.length % 4 != 0) [padded appendString:@"="];
    return [[NSData alloc] initWithBase64EncodedString:padded options:0];
}

// An uncompressed P-256 point, the end of the SubjectPublicKeyInfo in license-key.pub, is what SecKey takes
static SecKeyRef copyLicenseKey(void)
{
    static const NSUInteger kPublicKeyLength = 65;
    NSData *encoded = [[NSData alloc] initWithBase64EncodedString:NOIRC_LICENSE_KEY options:0];
    if (encoded.length < kPublicKeyLength) return NULL;
    NSData *point = [encoded subdataWithRange:NSMakeRange(encoded.length - kPublicKeyLength, kPublicKeyLength)];
    NSDictionary *attributes = @{
        (__bridge id) kSecAttrKeyType : (__bridge id) kSecAttrKeyTypeECSECPrimeRandom,
        (__bridge id) kSecAttrKeyClass : (__bridge id) kSecAttrKeyClassPublic,
        (__bridge id) kSecAttrKeySizeInBits : @256,
    };
    return SecKeyCreateWithData((__bridge CFDataRef) point, (__bridge CFDictionaryRef) attributes, NULL);
}

// The claims of a token the server really signed, or nil
static NSDictionary *verifiedClaims(NSString *token)
{
    NSArray<NSString *> *parts = [token componentsSeparatedByString:@"."];
    if (parts.count != 2) return nil;
    NSData *payload = base64URLDecode(parts[0]);
    NSData *signature = base64URLDecode(parts[1]);
    if (payload.length == 0 || signature.length == 0) return nil;

    SecKeyRef key = copyLicenseKey();
    if (!key) return nil;
    BOOL valid = SecKeyVerifySignature(key, kSecKeyAlgorithmECDSASignatureMessageX962SHA256,
                                       (__bridge CFDataRef) payload, (__bridge CFDataRef) signature, NULL);
    CFRelease(key);
    if (!valid) return nil;

    id json = [NSJSONSerialization JSONObjectWithData:payload options:0 error:nil];
    if (![json isKindOfClass:[NSDictionary class]]) return nil;
    NSDictionary *claims = json;
    if (![claims[@"sub"] isKindOfClass:[NSString class]] || ![claims[@"dev"] isKindOfClass:[NSString class]]) return nil;
    if (![claims[@"exp"] isKindOfClass:[NSNumber class]] || ![claims[@"iat"] isKindOfClass:[NSNumber class]]) return nil;
    return claims;
}

#pragma mark - State

static GateKind evaluate(NSDictionary **claimsOut, NSString **messageOut)
{
    NSDictionary *state = loadState();
    NSTimeInterval now = nowSeconds();
    NSString *token = [state[@"token"] isKindOfClass:[NSString class]] ? state[@"token"] : nil;
    NSDictionary *claims = token ? verifiedClaims(token) : nil;

    // The latest time this app has seen, to notice a clock that was turned back
    NSTimeInterval seen = [state[@"seen"] doubleValue];
    BOOL clockWentBack = seen > 0 && now < seen - kClockSlack;
    if (now > seen + 60) {
        NSMutableDictionary *updated = [state mutableCopy];
        updated[@"seen"] = @(now);
        saveState(updated);
    }

    if (!claims) {
        if (messageOut) *messageOut = [state[@"notice"] isKindOfClass:[NSString class]] ? state[@"notice"] : nil;
        return GateNeedKey;
    }
    if (claimsOut) *claimsOut = claims;
    // The end date held here may be out of date: the server keeps the days still while the app could not open. So the
    // server is asked before the app says the subscription ended.
    if ([claims[@"exp"] doubleValue] <= now) return GateNeedCheck;
    if (![claims[@"dev"] isEqualToString:deviceId()] || clockWentBack
        || now > [claims[@"iat"] doubleValue] + kOfflineGrace) return GateNeedCheck;
    return GateOpen;
}

#pragma mark - Reminders

// Notifications that tell the subscriber before it ends: 3 days and 1 day before, when it ends, and 1 day before the
// signing of the app ends (then the app stops opening, and the days wait). They are scheduled on the phone, so they come
// even when the app is closed. Pass nil to remove them.
static void scheduleReminders(NSDictionary *claims)
{
    UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
    [center removePendingNotificationRequestsWithIdentifiers:@[ @"cncord.end.3d", @"cncord.end.1d", @"cncord.end.0", @"cncord.sign.1d" ]];
    if (!claims) return;

    NSTimeInterval end = [claims[@"exp"] doubleValue];
    NSTimeInterval day = 24 * 3600;
    NSMutableArray<NSDictionary *> *plan = [NSMutableArray array];
    [plan addObject:@{ @"id" : @"cncord.end.3d", @"at" : @(end - 3 * day),
                       @"body" : @"Your Cncord subscription ends in 3 days. Add a new key in Settings > Cncord > Subscription." }];
    [plan addObject:@{ @"id" : @"cncord.end.1d", @"at" : @(end - day),
                       @"body" : @"Your Cncord subscription ends tomorrow. Add a new key in Settings > Cncord > Subscription." }];
    [plan addObject:@{ @"id" : @"cncord.end.0", @"at" : @(end),
                       @"body" : @"Your Cncord subscription has ended. Enter a new key to keep using it." }];
    NSNumber *signing = signingEnds();
    if (signing && signing.doubleValue < end) {
        [plan addObject:@{ @"id" : @"cncord.sign.1d", @"at" : @(signing.doubleValue - day),
                           @"body" : @"Cncord stops opening tomorrow because the signing of the app ends. Sign or install it again: your days wait for you." }];
    }

    void (^schedule)(void) = ^{
        NSTimeInterval now = nowSeconds();
        for (NSDictionary *item in plan) {
            NSTimeInterval wait = [item[@"at"] doubleValue] - now;
            if (wait < 60) continue;
            UNMutableNotificationContent *content = [UNMutableNotificationContent new];
            content.title = @"Cncord";
            content.body = item[@"body"];
            content.sound = [UNNotificationSound defaultSound];
            UNTimeIntervalNotificationTrigger *trigger = [UNTimeIntervalNotificationTrigger triggerWithTimeInterval:wait repeats:NO];
            [center addNotificationRequest:[UNNotificationRequest requestWithIdentifier:item[@"id"] content:content trigger:trigger]
                     withCompletionHandler:nil];
        }
    };
    [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
        if (settings.authorizationStatus == UNAuthorizationStatusAuthorized || settings.authorizationStatus == UNAuthorizationStatusProvisional) {
            schedule();
        } else if (settings.authorizationStatus == UNAuthorizationStatusNotDetermined) {
            [center requestAuthorizationWithOptions:(UNAuthorizationOptionAlert | UNAuthorizationOptionSound)
                                  completionHandler:^(BOOL granted, NSError *error) {
                if (granted) schedule();
            }];
        }
    }];
}

// What to do with a reply of the server. YES when it carried a valid token for this device
static BOOL storeTokenFromReply(NSDictionary *json)
{
    NSString *token = [json[@"token"] isKindOfClass:[NSString class]] ? json[@"token"] : nil;
    NSDictionary *claims = token ? verifiedClaims(token) : nil;
    if (!claims || ![claims[@"dev"] isEqualToString:deviceId()]) return NO;
    // The server's time counts as seen too: a phone clock behind it keeps asking the server
    saveState(@{ @"token" : token, @"seen" : @(MAX(nowSeconds(), [claims[@"iat"] doubleValue])) });
    scheduleReminders(claims);
    return YES;
}

#pragma mark - Server

static NSString *const kCantReach = @"Can't reach the server. Check your internet connection and try again.";

static void postJSON(NSString *path, NSDictionary *body, void (^done)(NSDictionary *json))
{
    NSURL *url = [NSURL URLWithString:[NOIRC_LICENSE_URL stringByAppendingString:path]];
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:url
                                                           cachePolicy:NSURLRequestReloadIgnoringLocalCacheData
                                                       timeoutInterval:15];
    request.HTTPMethod = @"POST";
    [request setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    request.HTTPBody = [NSJSONSerialization dataWithJSONObject:body options:0 error:nil];

    NSURLSession *session = [NSURLSession sessionWithConfiguration:[NSURLSessionConfiguration ephemeralSessionConfiguration]];
    NSURLSessionDataTask *task = [session dataTaskWithRequest:request
                                            completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        NSDictionary *json = nil;
        if (data.length > 0) {
            id parsed = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
            if ([parsed isKindOfClass:[NSDictionary class]]) json = parsed;
        }
        NSInteger status = [response isKindOfClass:[NSHTTPURLResponse class]] ? ((NSHTTPURLResponse *) response).statusCode : 0;
        // A server error or a page that isn't ours (a Wi-Fi login page, say) counts as not reaching the server
        if (error || status >= 500 || ![json[@"ok"] isKindOfClass:[NSNumber class]]) json = nil;
        dispatch_async(dispatch_get_main_queue(), ^{ done(json); });
    }];
    [task resume];
    [session finishTasksAndInvalidate];
}

static NSDictionary *deviceBody(NSDictionary *extra)
{
    NSMutableDictionary *body = [NSMutableDictionary dictionaryWithDictionary:extra];
    body[@"device"] = deviceId();
    body[@"vendor"] = vendorId() ?: (id) [NSNull null];
    NSNumber *ends = signingEnds();
    if (ends) body[@"signExp"] = ends;
    return body;
}

// done(nil) when the key worked, otherwise the text to show
static void activateKey(NSString *key, void (^done)(NSString *errorMessage))
{
    postJSON(@"/v1/activate", deviceBody(@{ @"key" : key }), ^(NSDictionary *json) {
        if (!json) { done(kCantReach); return; }
        if ([json[@"ok"] boolValue]) {
            done(storeTokenFromReply(json) ? nil : @"The server's answer couldn't be verified. Try again.");
            return;
        }
        NSString *message = [json[@"message"] isKindOfClass:[NSString class]] ? json[@"message"] : @"That didn't work. Try again.";
        done(message);
    });
}

// done(nil, NO) when the subscription is fine. definitive is YES when the server ended it (and the app forgot the token)
static void checkSubscription(void (^done)(NSString *errorMessage, BOOL definitive))
{
    NSDictionary *claims = nil;
    evaluate(&claims, NULL);
    NSString *sub = claims[@"sub"];
    if (!sub) { done(nil, NO); return; }

    postJSON(@"/v1/check", deviceBody(@{ @"sub" : sub }), ^(NSDictionary *json) {
        if (!json) { done(kCantReach, NO); return; }
        if ([json[@"ok"] boolValue]) {
            done(storeTokenFromReply(json) ? nil : @"The server's answer couldn't be verified. Try again.", NO);
            return;
        }
        NSString *error = [json[@"error"] isKindOfClass:[NSString class]] ? json[@"error"] : @"";
        NSString *message = [json[@"message"] isKindOfClass:[NSString class]] ? json[@"message"] : @"Your subscription isn't active.";
        if ([@[ @"expired", @"revoked", @"unknown", @"bound_elsewhere" ] containsObject:error]) {
            saveState(@{ @"notice" : message, @"seen" : @(nowSeconds()) });
            scheduleReminders(nil);
            done(message, YES);
            return;
        }
        done(message, NO);
    });
}

#pragma mark - The screens

// Shown in the About screen
static NSString *const kCncordVersion = @"1.1";

static NSArray<NSDictionary *> *aboutSections(void)
{
    return @[
        @{ @"symbol" : @"calendar", @"title" : @"Your subscription",
           @"bullets" : @[
               @"A key adds 30 days. Another key adds 30 more days on top of what you have left.",
               @"Your key is linked to your device. With a new phone, or after a reset, enter the same key there. It can move 2 times.",
               @"You get a reminder 3 days and 1 day before your subscription ends, and 1 day before the signing of the app ends.",
           ] },
        @{ @"symbol" : @"arrow.triangle.2.circlepath", @"title" : @"If the app stops opening",
           @"bullets" : @[
               @"When the signing of the app runs out (Sideloadly: every 7 days), your days stand still until you install the app again and enter your key. Then they continue.",
               @"If your certificate gets revoked (Scarlet, ESign, AltStore, SideStore, Feather), you get back up to 5 days automatically. Need more? Write to us with a screenshot.",
               @"If you delete the app yourself, your days keep counting.",
           ] },
        @{ @"symbol" : @"lock.shield", @"title" : @"What is stored",
           @"bullets" : @[
               @"Your key, an id of your device, your Discord username and id, and your subscription dates. This is how we run your subscription and tell users apart.",
               @"We never see your Discord password or your token.",
           ] },
        @{ @"symbol" : @"info.circle", @"title" : @"Good to know",
           @"bullets" : @[
               @"Cncord is a modified client for Discord. It is not made or approved by Discord, and using a modified client can put your account at risk. You use it at your own risk.",
               @"Based on Endcord.",
           ] },
    ];
}

// Discord palette for the gate screens (always dark, on black)
static UIColor *CNDiscordBlurple(void) { return [UIColor colorWithRed:0x58 / 255.0 green:0x65 / 255.0 blue:0xF2 / 255.0 alpha:1]; }
static UIColor *CNDiscordCard(void) { return [UIColor colorWithRed:0x2B / 255.0 green:0x2D / 255.0 blue:0x31 / 255.0 alpha:1]; }
static UIColor *CNDiscordPanel(void) { return [UIColor colorWithRed:0x1E / 255.0 green:0x1F / 255.0 blue:0x22 / 255.0 alpha:1]; }
static UIColor *CNDiscordBody(void) { return [UIColor colorWithRed:0xDB / 255.0 green:0xDE / 255.0 blue:0xE1 / 255.0 alpha:1]; }
static UIColor *CNDiscordMuted(void) { return [UIColor colorWithRed:0x94 / 255.0 green:0x9B / 255.0 blue:0xA4 / 255.0 alpha:1]; }

// One block of the About screen: a Discord-style grouped card, blurple badge, heading and its points
static UIView *aboutSectionView(NSDictionary *section)
{
    UIView *box = [UIView new];
    box.backgroundColor = CNDiscordCard();
    box.layer.cornerRadius = 16;
    box.layer.cornerCurve = kCACornerCurveContinuous;
    box.layer.borderWidth = 1;
    box.layer.borderColor = [UIColor colorWithWhite:1 alpha:0.06].CGColor;

    UIView *badge = [UIView new];
    badge.translatesAutoresizingMaskIntoConstraints = NO;
    badge.backgroundColor = CNDiscordBlurple();
    badge.layer.cornerRadius = 9;
    badge.layer.cornerCurve = kCACornerCurveContinuous;
    UIImageView *icon = [[UIImageView alloc] initWithImage:[UIImage systemImageNamed:section[@"symbol"]]];
    icon.translatesAutoresizingMaskIntoConstraints = NO;
    icon.tintColor = UIColor.whiteColor;
    icon.contentMode = UIViewContentModeScaleAspectFit;
    [badge addSubview:icon];

    UILabel *heading = [UILabel new];
    heading.translatesAutoresizingMaskIntoConstraints = NO;
    heading.text = section[@"title"];
    heading.font = [UIFont systemFontOfSize:16 weight:UIFontWeightBold];
    heading.textColor = UIColor.whiteColor;
    heading.numberOfLines = 0;

    NSMutableParagraphStyle *style = [NSMutableParagraphStyle new];
    style.paragraphSpacing = 8;
    style.lineSpacing = 3;
    style.headIndent = 12;
    NSMutableString *text = [NSMutableString string];
    for (NSString *bullet in section[@"bullets"]) {
        if (text.length > 0) [text appendString:@"\n"];
        [text appendFormat:@"\u2022 %@", bullet];
    }
    UILabel *body = [UILabel new];
    body.translatesAutoresizingMaskIntoConstraints = NO;
    body.numberOfLines = 0;
    body.attributedText = [[NSAttributedString alloc] initWithString:text
                                                          attributes:@{ NSFontAttributeName : [UIFont systemFontOfSize:14 weight:UIFontWeightRegular],
                                                                        NSForegroundColorAttributeName : CNDiscordBody(),
                                                                        NSParagraphStyleAttributeName : style }];
    [box addSubview:badge];
    [box addSubview:heading];
    [box addSubview:body];
    [NSLayoutConstraint activateConstraints:@[
        [badge.widthAnchor constraintEqualToConstant:30],
        [badge.heightAnchor constraintEqualToConstant:30],
        [badge.leadingAnchor constraintEqualToAnchor:box.leadingAnchor constant:14],
        [badge.topAnchor constraintEqualToAnchor:box.topAnchor constant:14],
        [icon.centerXAnchor constraintEqualToAnchor:badge.centerXAnchor],
        [icon.centerYAnchor constraintEqualToAnchor:badge.centerYAnchor],
        [icon.widthAnchor constraintEqualToConstant:18],
        [icon.heightAnchor constraintEqualToConstant:18],
        [heading.leadingAnchor constraintEqualToAnchor:badge.trailingAnchor constant:10],
        [heading.trailingAnchor constraintEqualToAnchor:box.trailingAnchor constant:-14],
        [heading.centerYAnchor constraintEqualToAnchor:badge.centerYAnchor],
        [body.topAnchor constraintEqualToAnchor:badge.bottomAnchor constant:10],
        [body.leadingAnchor constraintEqualToAnchor:box.leadingAnchor constant:14],
        [body.trailingAnchor constraintEqualToAnchor:box.trailingAnchor constant:-14],
        [body.bottomAnchor constraintEqualToAnchor:box.bottomAnchor constant:-14],
    ]];
    return box;
}

static UIImage *sparkImage(void)
{
    UIGraphicsImageRenderer *renderer = [[UIGraphicsImageRenderer alloc] initWithSize:CGSizeMake(12, 12)];
    return [renderer imageWithActions:^(UIGraphicsImageRendererContext *context) {
        [UIColor.whiteColor setFill];
        [[UIBezierPath bezierPathWithOvalInRect:CGRectMake(0, 0, 12, 12)] fill];
    }];
}

@interface CNGateViewController : UIViewController <UITextFieldDelegate>
@property (nonatomic, strong) UIScrollView *scroll;
@property (nonatomic, strong) UIImageView *iconView;
@property (nonatomic, strong) UIView *iconHolder;
@property (nonatomic, strong) UIView *badgeHolder;
@property (nonatomic, strong) UIView *badge;
@property (nonatomic, strong) UILabel *titleLabel;
@property (nonatomic, strong) UILabel *subtitleLabel;
@property (nonatomic, strong) UIView *devHolder;
@property (nonatomic, strong) UILabel *versionLabel;
@property (nonatomic, strong) UILabel *statusLabel;
@property (nonatomic, strong) UIStackView *aboutStack;
@property (nonatomic, strong) UITextField *field;
@property (nonatomic, strong) UIButton *activateButton;
@property (nonatomic, strong) UIButton *retryButton;
@property (nonatomic, strong) UIButton *continueButton;
@property (nonatomic, strong) UIButton *closeButton;
@property (nonatomic, strong) UIButton *acceptButton;
@property (nonatomic, strong) UIButton *openButton;
@property (nonatomic, strong) UIActivityIndicatorView *spinner;
@property (nonatomic, strong) UIView *cardView;
@property (nonatomic, strong) UIView *eyeLeft;
@property (nonatomic, strong) UIView *eyeRight;
@property (nonatomic, strong) NSTimer *blinkTimer;
@property (nonatomic, strong) NSTimer *reopenTimer;
@property (nonatomic, assign) BOOL eyesClosed;
@property (nonatomic, strong) CAGradientLayer *glowA;
@property (nonatomic, strong) CAGradientLayer *glowB;
@property (nonatomic, assign) GateKind kind;
@property (nonatomic, assign) BOOL busy;
- (void)showKind:(GateKind)kind message:(NSString *)message isError:(BOOL)isError;
- (void)setEyesClosed:(BOOL)closed animated:(BOOL)animated;
- (void)noteKeyTyping;
- (void)scheduleBlink;
- (void)animateEntranceForViews:(NSArray<UIView *> *)views;
@end

@implementation CNGateViewController

- (UILabel *)labelWithSize:(CGFloat)size weight:(UIFontWeight)weight color:(UIColor *)color
{
    UILabel *label = [UILabel new];
    label.font = [UIFont systemFontOfSize:size weight:weight];
    label.textColor = color;
    label.textAlignment = NSTextAlignmentCenter;
    label.numberOfLines = 0;
    return label;
}

- (UIButton *)buttonWithTitle:(NSString *)title filled:(BOOL)filled action:(SEL)action
{
    UIButton *button = [UIButton buttonWithType:UIButtonTypeSystem];
    [button setTitle:title forState:UIControlStateNormal];
    button.titleLabel.font = [UIFont systemFontOfSize:17 weight:UIFontWeightSemibold];
    if (filled) {
        [button setTitleColor:UIColor.whiteColor forState:UIControlStateNormal];
        button.backgroundColor = CNDiscordBlurple();
        button.layer.cornerRadius = 14;
        button.layer.cornerCurve = kCACornerCurveContinuous;
        [button.heightAnchor constraintEqualToConstant:52].active = YES;
    }
    [button addTarget:self action:action forControlEvents:UIControlEventTouchUpInside];
    return button;
}

- (UIView *)makeEye
{
    UIView *eye = [UIView new];
    eye.translatesAutoresizingMaskIntoConstraints = NO;
    eye.backgroundColor = UIColor.whiteColor;
    eye.layer.cornerRadius = 7;
    eye.layer.cornerCurve = kCACornerCurveContinuous;
    eye.layer.shadowColor = UIColor.blackColor.CGColor;
    eye.layer.shadowOpacity = 0.35;
    eye.layer.shadowRadius = 2;
    eye.layer.shadowOffset = CGSizeMake(0, 1);
    eye.userInteractionEnabled = NO;
    eye.accessibilityElementsHidden = YES;
    UIView *pupil = [UIView new];
    pupil.translatesAutoresizingMaskIntoConstraints = NO;
    pupil.backgroundColor = [UIColor colorWithRed:0x11 / 255.0 green:0x12 / 255.0 blue:0x14 / 255.0 alpha:1];
    pupil.layer.cornerRadius = 3;
    pupil.userInteractionEnabled = NO;
    [eye addSubview:pupil];
    [NSLayoutConstraint activateConstraints:@[
        [eye.widthAnchor constraintEqualToConstant:14],
        [eye.heightAnchor constraintEqualToConstant:17],
        [pupil.widthAnchor constraintEqualToConstant:6],
        [pupil.heightAnchor constraintEqualToConstant:6],
        [pupil.centerXAnchor constraintEqualToAnchor:eye.centerXAnchor],
        [pupil.centerYAnchor constraintEqualToAnchor:eye.centerYAnchor constant:1],
    ]];
    return eye;
}

- (void)viewDidLoad
{
    [super viewDidLoad];
    self.overrideUserInterfaceStyle = UIUserInterfaceStyleDark; // dynamic colours + glass resolve dark
    self.view.backgroundColor = UIColor.blackColor;

    // A scroll view: small phones, landscape and the keyboard all just scroll, nothing is cut off
    self.scroll = [UIScrollView new];
    self.scroll.translatesAutoresizingMaskIntoConstraints = NO;
    self.scroll.contentInsetAdjustmentBehavior = UIScrollViewContentInsetAdjustmentAlways; // the notch, Dynamic Island, home bar
    self.scroll.alwaysBounceVertical = NO;
    self.scroll.showsVerticalScrollIndicator = NO;
    self.scroll.keyboardDismissMode = UIScrollViewKeyboardDismissModeInteractive;
    [self.view addSubview:self.scroll];
    UIView *content = [UIView new];
    content.translatesAutoresizingMaskIntoConstraints = NO;
    [self.scroll addSubview:content];
    NSLayoutConstraint *settle = [content.heightAnchor constraintEqualToAnchor:self.scroll.safeAreaLayoutGuide.heightAnchor];
    settle.priority = 250; // as short as the screen allows; the card pushes it longer when it needs the room
    [NSLayoutConstraint activateConstraints:@[
        settle,
        [self.scroll.topAnchor constraintEqualToAnchor:self.view.topAnchor],
        [self.scroll.bottomAnchor constraintEqualToAnchor:self.view.bottomAnchor],
        [self.scroll.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
        [self.scroll.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
        [content.topAnchor constraintEqualToAnchor:self.scroll.contentLayoutGuide.topAnchor],
        [content.bottomAnchor constraintEqualToAnchor:self.scroll.contentLayoutGuide.bottomAnchor],
        [content.leadingAnchor constraintEqualToAnchor:self.scroll.contentLayoutGuide.leadingAnchor],
        [content.trailingAnchor constraintEqualToAnchor:self.scroll.contentLayoutGuide.trailingAnchor],
        [content.widthAnchor constraintEqualToAnchor:self.scroll.frameLayoutGuide.widthAnchor],
        [content.heightAnchor constraintGreaterThanOrEqualToAnchor:self.scroll.safeAreaLayoutGuide.heightAnchor],
    ]];

    // The card: iOS 26 glass (a blur before it) on a build with the extras, a plain card without
    self.glowA = [self glowWithColor:CNDiscordBlurple()];
    self.glowB = [self glowWithColor:[UIColor colorWithRed:0.75 green:0.30 blue:0.70 alpha:1]];
    [self.view.layer insertSublayer:self.glowB atIndex:0];
    [self.view.layer insertSublayer:self.glowA atIndex:0];
    UIVisualEffect *effect = CNGlassEffect();
    UIView *card;
    UIView *cardContent;
    if (effect) {
        UIVisualEffectView *glass = [[UIVisualEffectView alloc] initWithEffect:effect];
        card = glass;
        cardContent = glass.contentView;
        card.backgroundColor = [CNDiscordPanel() colorWithAlphaComponent:0.72];
    } else {
        card = [UIView new];
        card.backgroundColor = CNDiscordPanel();
        cardContent = card;
    }
    self.cardView = card;
    card.layer.borderWidth = 1;
    card.layer.borderColor = [UIColor colorWithWhite:1 alpha:0.08].CGColor;
    card.translatesAutoresizingMaskIntoConstraints = NO;
    card.layer.cornerRadius = 30;
    card.layer.cornerCurve = kCACornerCurveContinuous;
    card.clipsToBounds = YES;
    [content addSubview:card];
    NSLayoutConstraint *cardWidth = [card.widthAnchor constraintEqualToAnchor:content.widthAnchor constant:-40];
    cardWidth.priority = 999;
    NSLayoutConstraint *cardCenter = [card.centerYAnchor constraintEqualToAnchor:content.centerYAnchor];
    cardCenter.priority = 999;
    [NSLayoutConstraint activateConstraints:@[
        [card.centerXAnchor constraintEqualToAnchor:content.centerXAnchor],
        cardCenter,
        cardWidth,
        [card.widthAnchor constraintLessThanOrEqualToConstant:440], // an iPad doesn't get a stretched card
        [card.topAnchor constraintGreaterThanOrEqualToAnchor:content.topAnchor constant:20],
        [card.bottomAnchor constraintLessThanOrEqualToAnchor:content.bottomAnchor constant:-20],
    ]];

    // The home screen icon, or the animated check mark of the welcome screen in its place
    self.iconView = [[UIImageView alloc] initWithImage:CNAppIcon() ?: [UIImage systemImageNamed:@"lock.shield.fill"]];
    self.iconView.tintColor = CNDiscordBlurple();
    self.iconView.contentMode = UIViewContentModeScaleAspectFill;
    self.iconView.clipsToBounds = YES;
    self.iconView.layer.cornerRadius = 18;
    self.iconView.layer.cornerCurve = kCACornerCurveContinuous;
    UIView *iconHolder = [UIView new];
    self.iconHolder = iconHolder;
    self.iconView.translatesAutoresizingMaskIntoConstraints = NO;
    [iconHolder addSubview:self.iconView];
    [NSLayoutConstraint activateConstraints:@[
        [self.iconView.widthAnchor constraintEqualToConstant:76],
        [self.iconView.heightAnchor constraintEqualToConstant:76],
        [self.iconView.centerXAnchor constraintEqualToAnchor:iconHolder.centerXAnchor],
        [self.iconView.topAnchor constraintEqualToAnchor:iconHolder.topAnchor],
        [self.iconView.bottomAnchor constraintEqualToAnchor:iconHolder.bottomAnchor],
    ]];
    // Eyes on the logo: they close while a key is typed (privacy) and look again when typing stops.
    // Overlay views on iconHolder (iconView clips to its rounded corners); closed = scaleY squashed to a line.
    self.eyeLeft = [self makeEye];
    self.eyeRight = [self makeEye];
    [iconHolder addSubview:self.eyeLeft];
    [iconHolder addSubview:self.eyeRight];
    [NSLayoutConstraint activateConstraints:@[
        [self.eyeLeft.centerXAnchor constraintEqualToAnchor:self.iconView.centerXAnchor constant:-15],
        [self.eyeRight.centerXAnchor constraintEqualToAnchor:self.iconView.centerXAnchor constant:15],
        [self.eyeLeft.centerYAnchor constraintEqualToAnchor:self.iconView.topAnchor constant:32],
        [self.eyeRight.centerYAnchor constraintEqualToAnchor:self.iconView.topAnchor constant:32],
    ]];
    self.badgeHolder = [UIView new];
    self.badge = [UIView new];
    self.badge.translatesAutoresizingMaskIntoConstraints = NO;
    [self.badgeHolder addSubview:self.badge];
    [NSLayoutConstraint activateConstraints:@[
        [self.badgeHolder.heightAnchor constraintEqualToConstant:100],
        [self.badge.widthAnchor constraintEqualToConstant:100],
        [self.badge.heightAnchor constraintEqualToConstant:100],
        [self.badge.centerXAnchor constraintEqualToAnchor:self.badgeHolder.centerXAnchor],
        [self.badge.centerYAnchor constraintEqualToAnchor:self.badgeHolder.centerYAnchor],
    ]];

    self.titleLabel = [self labelWithSize:32 weight:UIFontWeightBold color:UIColor.whiteColor];
    self.titleLabel.text = @"Cncord";
    self.subtitleLabel = [self labelWithSize:16 weight:UIFontWeightRegular color:CNDiscordBody()];
    self.subtitleLabel.text = @"Enter your key to get your subscription";

    // "Dev: Cfno X Noir" as a small pill
    UILabel *devText = [self labelWithSize:12 weight:UIFontWeightSemibold color:CNDiscordBody()];
    devText.text = @"Dev: Cfno X Noir";
    devText.translatesAutoresizingMaskIntoConstraints = NO;
    UIView *pill = [UIView new];
    pill.translatesAutoresizingMaskIntoConstraints = NO;
    pill.backgroundColor = CNDiscordCard();
    pill.layer.cornerRadius = 13;
    pill.layer.cornerCurve = kCACornerCurveContinuous;
    [pill addSubview:devText];
    self.devHolder = [UIView new];
    [self.devHolder addSubview:pill];
    [NSLayoutConstraint activateConstraints:@[
        [devText.leadingAnchor constraintEqualToAnchor:pill.leadingAnchor constant:12],
        [devText.trailingAnchor constraintEqualToAnchor:pill.trailingAnchor constant:-12],
        [devText.topAnchor constraintEqualToAnchor:pill.topAnchor constant:6],
        [devText.bottomAnchor constraintEqualToAnchor:pill.bottomAnchor constant:-6],
        [pill.centerXAnchor constraintEqualToAnchor:self.devHolder.centerXAnchor],
        [pill.topAnchor constraintEqualToAnchor:self.devHolder.topAnchor],
        [pill.bottomAnchor constraintEqualToAnchor:self.devHolder.bottomAnchor],
    ]];

    NSString *discordVersion = [[NSBundle mainBundle] objectForInfoDictionaryKey:@"CFBundleShortVersionString"] ?: @"?";
    self.versionLabel = [self labelWithSize:12 weight:UIFontWeightRegular color:CNDiscordMuted()];
    self.versionLabel.text = [NSString stringWithFormat:@"Version %@ \u00B7 Discord %@", kCncordVersion, discordVersion];

    self.aboutStack = [UIStackView new];
    self.aboutStack.axis = UILayoutConstraintAxisVertical;
    self.aboutStack.spacing = 10;
    for (NSDictionary *section in aboutSections()) [self.aboutStack addArrangedSubview:aboutSectionView(section)];

    self.field = [UITextField new];
    self.field.backgroundColor = [UIColor colorWithRed:0x11 / 255.0 green:0x12 / 255.0 blue:0x14 / 255.0 alpha:1];
    self.field.textColor = UIColor.whiteColor;
    self.field.tintColor = CNDiscordBlurple();
    self.field.keyboardAppearance = UIKeyboardAppearanceDark;
    self.field.layer.borderWidth = 1;
    self.field.layer.borderColor = [UIColor colorWithWhite:1 alpha:0.08].CGColor;
    [self.field addTarget:self action:@selector(fieldEditingChanged) forControlEvents:UIControlEventEditingChanged];
    self.field.font = [UIFont monospacedSystemFontOfSize:18 weight:UIFontWeightMedium];
    self.field.textAlignment = NSTextAlignmentCenter;
    self.field.attributedPlaceholder = [[NSAttributedString alloc]
        initWithString:@"XXXXX-XXXXX-XXXXX-XXXXX"
            attributes:@{ NSForegroundColorAttributeName : CNDiscordMuted() }];
    self.field.autocapitalizationType = UITextAutocapitalizationTypeAllCharacters;
    self.field.autocorrectionType = UITextAutocorrectionTypeNo;
    self.field.spellCheckingType = UITextSpellCheckingTypeNo;
    self.field.keyboardType = UIKeyboardTypeASCIICapable;
    self.field.clearButtonMode = UITextFieldViewModeWhileEditing;
    self.field.returnKeyType = UIReturnKeyDone;
    self.field.layer.cornerRadius = 14;
    self.field.layer.cornerCurve = kCACornerCurveContinuous;
    self.field.delegate = self;
    UIImageView *keyIcon = [[UIImageView alloc] initWithImage:[UIImage systemImageNamed:@"key.fill"]];
    keyIcon.tintColor = CNDiscordMuted();
    keyIcon.contentMode = UIViewContentModeScaleAspectFit;
    keyIcon.frame = CGRectMake(16, 0, 18, 52);
    UIView *keyPad = [[UIView alloc] initWithFrame:CGRectMake(0, 0, 42, 52)];
    [keyPad addSubview:keyIcon];
    self.field.leftView = keyPad;
    self.field.leftViewMode = UITextFieldViewModeAlways;
    [self.field.heightAnchor constraintEqualToConstant:52].active = YES;

    self.activateButton = [self buttonWithTitle:@"Activate" filled:YES action:@selector(activateTapped)];
    self.retryButton = [self buttonWithTitle:@"Retry" filled:YES action:@selector(retryTapped)];
    self.continueButton = [self buttonWithTitle:@"Continue" filled:YES action:@selector(continueTapped)];
    self.openButton = [self buttonWithTitle:@"Open" filled:YES action:@selector(openTapped)];
    self.closeButton = [self buttonWithTitle:@"Close" filled:NO action:@selector(closeTapped)];
    [self.closeButton setTitleColor:CNDiscordMuted() forState:UIControlStateNormal];

    // "Accepted all this": a check box, and Open stays dim until it is ticked
    self.acceptButton = [self buttonWithTitle:@"  Accepted all this" filled:NO action:@selector(acceptTapped)];
    [self.acceptButton setTitleColor:UIColor.whiteColor forState:UIControlStateNormal];
    [self.acceptButton setImage:[UIImage systemImageNamed:@"square"] forState:UIControlStateNormal];
    [self.acceptButton setImage:[UIImage systemImageNamed:@"checkmark.square.fill"] forState:UIControlStateSelected];
    self.acceptButton.tintColor = CNDiscordBlurple();
    self.acceptButton.backgroundColor = CNDiscordCard();
    self.acceptButton.layer.cornerRadius = 14;
    self.acceptButton.layer.cornerCurve = kCACornerCurveContinuous;
    self.acceptButton.contentHorizontalAlignment = UIControlContentHorizontalAlignmentLeft;
    self.acceptButton.contentEdgeInsets = UIEdgeInsetsMake(0, 16, 0, 16);
    [self.acceptButton.heightAnchor constraintEqualToConstant:52].active = YES;

    self.statusLabel = [self labelWithSize:14 weight:UIFontWeightRegular color:CNDiscordBody()];

    self.spinner = [[UIActivityIndicatorView alloc] initWithActivityIndicatorStyle:UIActivityIndicatorViewStyleMedium];
    self.spinner.color = UIColor.whiteColor;
    self.spinner.hidesWhenStopped = YES;

    UIStackView *stack = [[UIStackView alloc] initWithArrangedSubviews:@[
        iconHolder, self.badgeHolder, self.titleLabel, self.subtitleLabel, self.devHolder, self.versionLabel, self.aboutStack,
        self.field, self.activateButton, self.retryButton, self.continueButton, self.acceptButton, self.openButton, self.closeButton,
        self.spinner, self.statusLabel,
    ]];
    stack.axis = UILayoutConstraintAxisVertical;
    stack.spacing = 14;
    [stack setCustomSpacing:6 afterView:self.titleLabel];
    [stack setCustomSpacing:10 afterView:self.subtitleLabel];
    [stack setCustomSpacing:8 afterView:self.devHolder];
    [stack setCustomSpacing:20 afterView:self.versionLabel];
    stack.translatesAutoresizingMaskIntoConstraints = NO;
    [cardContent addSubview:stack];
    [NSLayoutConstraint activateConstraints:@[
        [stack.topAnchor constraintEqualToAnchor:cardContent.topAnchor constant:30],
        [stack.bottomAnchor constraintEqualToAnchor:cardContent.bottomAnchor constant:-26],
        [stack.leadingAnchor constraintEqualToAnchor:cardContent.leadingAnchor constant:22],
        [stack.trailingAnchor constraintEqualToAnchor:cardContent.trailingAnchor constant:-22],
    ]];
    self.badgeHolder.hidden = YES;

    UITapGestureRecognizer *tap = [[UITapGestureRecognizer alloc] initWithTarget:self action:@selector(dismissKeyboard)];
    tap.cancelsTouchesInView = NO;
    [self.view addGestureRecognizer:tap];
    [[NSNotificationCenter defaultCenter] addObserver:self
                                             selector:@selector(keyboardChanged:)
                                                 name:UIKeyboardWillChangeFrameNotification
                                               object:nil];
    [self showKind:self.kind message:nil isError:NO];
}

- (CAGradientLayer *)glowWithColor:(UIColor *)color
{
    CAGradientLayer *glow = [CAGradientLayer layer];
    glow.type = kCAGradientLayerRadial;
    glow.colors = @[ (id) [color colorWithAlphaComponent:0.45].CGColor, (id) [color colorWithAlphaComponent:0].CGColor ];
    glow.startPoint = CGPointMake(0.5, 0.5);
    glow.endPoint = CGPointMake(1, 1);
    return glow;
}

- (void)viewDidLayoutSubviews
{
    [super viewDidLayoutSubviews];
    CGFloat width = self.view.bounds.size.width;
    CGFloat height = self.view.bounds.size.height;
    CGFloat size = MAX(width, height) * 0.9;
    self.glowA.frame = CGRectMake(-size * 0.35, -size * 0.25, size, size);
    self.glowB.frame = CGRectMake(width - size * 0.65, height - size * 0.75, size, size);
}

- (void)viewDidAppear:(BOOL)animated
{
    [super viewDidAppear:animated];
    if (UIAccessibilityIsReduceMotionEnabled() || !self.cardView) return;
    self.cardView.alpha = 0;
    self.cardView.transform = CGAffineTransformMakeTranslation(0, 18);
    [UIView animateWithDuration:0.5 delay:0 usingSpringWithDamping:0.85 initialSpringVelocity:0.4
                        options:UIViewAnimationOptionAllowUserInteraction
                     animations:^{
        self.cardView.alpha = 1;
        self.cardView.transform = CGAffineTransformIdentity;
    } completion:nil];
    // First appearance (showKind ran in viewDidLoad with no kind change): stagger what is on screen
    if (!self.aboutStack.hidden) {
        [self animateEntranceForViews:self.aboutStack.arrangedSubviews];
    } else if (!self.field.hidden) {
        [self animateEntranceForViews:@[ self.iconHolder, self.titleLabel, self.subtitleLabel, self.field, self.activateButton ]];
    }
}

- (void)dismissKeyboard
{
    [self.view endEditing:YES];
}

- (void)dealloc
{
    [_blinkTimer invalidate];
    [_reopenTimer invalidate];
    [[NSNotificationCenter defaultCenter] removeObserver:self];
}

// The keyboard pushes the content up: the scroll view gets room for it and the button stays in view
- (void)keyboardChanged:(NSNotification *)note
{
    CGRect end = [note.userInfo[UIKeyboardFrameEndUserInfoKey] CGRectValue];
    CGRect local = [self.view convertRect:end fromView:nil];
    CGFloat overlap = MAX(0, CGRectGetMaxY(self.view.bounds) - local.origin.y);
    UIEdgeInsets inset = self.scroll.contentInset;
    inset.bottom = overlap;
    self.scroll.contentInset = inset;
    self.scroll.scrollIndicatorInsets = inset;
    if (overlap > 0 && !self.activateButton.hidden) {
        dispatch_async(dispatch_get_main_queue(), ^{
            [self.scroll scrollRectToVisible:[self.scroll convertRect:self.activateButton.bounds fromView:self.activateButton] animated:YES];
        });
    }
}

- (void)showKind:(GateKind)kind message:(NSString *)message isError:(BOOL)isError
{
    GateKind before = self.kind;
    self.kind = kind;
    if (!self.isViewLoaded) return; // viewDidLoad shows it with the kind set above
    BOOL checking = kind == GateNeedCheck;
    BOOL welcome = kind == GateWelcome;
    BOOL renew = kind == GateRenew;
    BOOL mustAccept = kind == GateAbout;
    BOOL justReading = kind == GateAboutView;
    BOOL keyMode = !(checking || welcome || mustAccept || justReading);

    if (welcome) {
        self.titleLabel.text = @"Welcome to Cncord";
        self.subtitleLabel.text = @"Your subscription is active";
    } else if (mustAccept || justReading) {
        self.titleLabel.text = @"About Cncord";
        self.subtitleLabel.text = mustAccept ? @"Read this before you open the app" : @"How Cncord works";
    } else {
        self.titleLabel.text = @"Cncord";
        if (checking) {
            self.subtitleLabel.text = @"Checking your subscription";
        } else if (renew) {
            self.subtitleLabel.text = @"Enter a new key to add a month on top of your time";
        } else {
            self.subtitleLabel.text = @"Enter your key to get your subscription";
        }
    }
    self.iconHolder.hidden = welcome;
    self.badgeHolder.hidden = !welcome;
    self.versionLabel.hidden = !(mustAccept || justReading);
    self.aboutStack.hidden = !(mustAccept || justReading);
    self.field.hidden = !keyMode;
    self.activateButton.hidden = !keyMode;
    self.retryButton.hidden = !(checking && isError);
    self.continueButton.hidden = !welcome;
    self.acceptButton.hidden = !mustAccept;
    self.openButton.hidden = !mustAccept;
    self.closeButton.hidden = !(renew || justReading);
    if (mustAccept && before != GateAbout) {
        self.acceptButton.selected = NO;
        self.openButton.enabled = NO;
        self.openButton.alpha = 0.4;
        [self.scroll setContentOffset:CGPointMake(0, -self.scroll.adjustedContentInset.top) animated:NO];
    }
    if (checking && !isError) [self.spinner startAnimating]; else if (!self.busy) [self.spinner stopAnimating];
    self.statusLabel.text = message;
    self.statusLabel.hidden = message.length == 0;
    self.statusLabel.textAlignment = welcome ? NSTextAlignmentLeft : NSTextAlignmentCenter;
    self.statusLabel.textColor = isError ? CNError() : CNDiscordBody();
    // Eyes only on the key screens; any kind change resets them open and stops pending timers
    if (before != kind) {
        [self.reopenTimer invalidate];
        self.reopenTimer = nil;
        [self.blinkTimer invalidate];
        self.blinkTimer = nil;
        [self setEyesClosed:NO animated:NO];
    }
    self.eyeLeft.hidden = !keyMode;
    self.eyeRight.hidden = !keyMode;
    if (keyMode && !self.blinkTimer && !self.eyesClosed) [self scheduleBlink];
    if (before != kind && (mustAccept || justReading)) {
        [self animateEntranceForViews:self.aboutStack.arrangedSubviews];
    } else if (before != kind && keyMode) {
        [self animateEntranceForViews:@[ self.iconHolder, self.titleLabel, self.subtitleLabel, self.field, self.activateButton ]];
    }
    if (welcome && before != GateWelcome) [self playWelcomeAnimation];
}

// Staggered fade/rise entrance; Reduce Motion = simply there
- (void)animateEntranceForViews:(NSArray<UIView *> *)views
{
    if (UIAccessibilityIsReduceMotionEnabled()) {
        for (UIView *view in views) { view.alpha = 1; view.transform = CGAffineTransformIdentity; }
        return;
    }
    NSUInteger index = 0;
    for (UIView *view in views) {
        if (view.hidden) continue;
        view.alpha = 0;
        view.transform = CGAffineTransformMakeTranslation(0, 12);
        NSTimeInterval delay = index * 0.07;
        index++;
        [UIView animateWithDuration:0.45 delay:delay options:UIViewAnimationOptionCurveEaseOut | UIViewAnimationOptionAllowUserInteraction
                         animations:^{
            view.alpha = 1;
            view.transform = CGAffineTransformIdentity;
        } completion:nil];
    }
}

#pragma mark - Logo eyes (close while typing the key)

- (void)setEyesClosed:(BOOL)closed animated:(BOOL)animated
{
    self.eyesClosed = closed;
    CGAffineTransform transform = closed ? CGAffineTransformMakeScale(1, 0.08) : CGAffineTransformIdentity;
    if (!animated || UIAccessibilityIsReduceMotionEnabled()) {
        self.eyeLeft.transform = transform;
        self.eyeRight.transform = transform;
        return;
    }
    [UIView animateWithDuration:closed ? 0.14 : 0.22 delay:0
                        options:UIViewAnimationOptionCurveEaseInOut | UIViewAnimationOptionBeginFromCurrentState
                     animations:^{
        self.eyeLeft.transform = transform;
        self.eyeRight.transform = transform;
    } completion:nil];
}

// Typing (or tapping the key box): eyes shut at once, and look again ~1.2s after the last keystroke
- (void)noteKeyTyping
{
    if (self.eyeLeft.hidden) return;
    [self.blinkTimer invalidate];
    self.blinkTimer = nil;
    [self setEyesClosed:YES animated:YES];
    [self.reopenTimer invalidate];
    __weak CNGateViewController *weakSelf = self;
    self.reopenTimer = [NSTimer scheduledTimerWithTimeInterval:1.2 repeats:NO block:^(NSTimer *timer) {
        CNGateViewController *strongSelf = weakSelf;
        if (!strongSelf) return;
        strongSelf.reopenTimer = nil;
        [strongSelf setEyesClosed:NO animated:YES];
        [strongSelf scheduleBlink];
    }];
}

- (void)scheduleBlink
{
    [self.blinkTimer invalidate];
    self.blinkTimer = nil;
    if (self.eyeLeft.hidden || self.eyesClosed || UIAccessibilityIsReduceMotionEnabled()) return;
    NSTimeInterval wait = 2.4 + (NSTimeInterval) arc4random_uniform(2100) / 1000.0; // 2.4-4.5s
    __weak CNGateViewController *weakSelf = self;
    self.blinkTimer = [NSTimer scheduledTimerWithTimeInterval:wait repeats:NO block:^(NSTimer *timer) {
        CNGateViewController *strongSelf = weakSelf;
        if (!strongSelf) return;
        strongSelf.blinkTimer = nil;
        if (strongSelf.eyeLeft.hidden || strongSelf.eyesClosed) return;
        [UIView animateWithDuration:0.07 delay:0 options:UIViewAnimationOptionCurveEaseIn animations:^{
            strongSelf.eyeLeft.transform = CGAffineTransformMakeScale(1, 0.08);
            strongSelf.eyeRight.transform = CGAffineTransformMakeScale(1, 0.08);
        } completion:^(BOOL finished) {
            if (strongSelf.eyesClosed) return; // typing took over mid-blink
            [UIView animateWithDuration:0.12 delay:0 options:UIViewAnimationOptionCurveEaseOut animations:^{
                strongSelf.eyeLeft.transform = CGAffineTransformIdentity;
                strongSelf.eyeRight.transform = CGAffineTransformIdentity;
            } completion:^(BOOL done) {
                [strongSelf scheduleBlink];
            }];
        }];
    }];
}

- (void)fieldEditingChanged
{
    [self noteKeyTyping];
}

// The ring draws itself, then the check mark, with a ripple and a burst of sparks, and the texts come in after it.
// With Reduce Motion on it is simply there, and only the haptic stays.
- (void)playWelcomeAnimation
{
    BOOL still = UIAccessibilityIsReduceMotionEnabled();
    UIColor *accent = CNDiscordBlurple();
    for (CALayer *layer in [self.badge.layer.sublayers copy]) [layer removeFromSuperlayer];
    CGPoint center = CGPointMake(50, 50);
    CFTimeInterval now = CACurrentMediaTime();

    CAShapeLayer *ring = [CAShapeLayer layer];
    ring.frame = CGRectMake(0, 0, 100, 100);
    ring.path = [UIBezierPath bezierPathWithArcCenter:center radius:44 startAngle:-M_PI_2 endAngle:M_PI * 1.5 clockwise:YES].CGPath;
    ring.fillColor = UIColor.clearColor.CGColor;
    ring.strokeColor = accent.CGColor;
    ring.lineWidth = 5;
    ring.lineCap = kCALineCapRound;
    [self.badge.layer addSublayer:ring];

    UIBezierPath *tick = [UIBezierPath bezierPath];
    [tick moveToPoint:CGPointMake(30, 52)];
    [tick addLineToPoint:CGPointMake(44, 66)];
    [tick addLineToPoint:CGPointMake(71, 36)];
    CAShapeLayer *check = [CAShapeLayer layer];
    check.frame = CGRectMake(0, 0, 100, 100);
    check.path = tick.CGPath;
    check.fillColor = UIColor.clearColor.CGColor;
    check.strokeColor = accent.CGColor;
    check.lineWidth = 6;
    check.lineCap = kCALineCapRound;
    check.lineJoin = kCALineJoinRound;
    [self.badge.layer addSublayer:check];

    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t) ((still ? 0.1 : 0.5) * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        CNHaptic(CNHapticSuccess);
    });
    if (still) return;

    self.badge.transform = CGAffineTransformMakeScale(0.8, 0.8);
    [UIView animateWithDuration:0.7 delay:0.1 usingSpringWithDamping:0.5 initialSpringVelocity:0.8 options:0
                     animations:^{ self.badge.transform = CGAffineTransformIdentity; } completion:nil];
    CAShapeLayer *ripple = [CAShapeLayer layer];
    ripple.frame = CGRectMake(0, 0, 100, 100);
    ripple.path = [UIBezierPath bezierPathWithArcCenter:center radius:44 startAngle:0 endAngle:M_PI * 2 clockwise:YES].CGPath;
    ripple.fillColor = UIColor.clearColor.CGColor;
    ripple.strokeColor = accent.CGColor;
    ripple.lineWidth = 2;
    ripple.opacity = 0;
    [self.badge.layer insertSublayer:ripple atIndex:0];
    CABasicAnimation *grow = [CABasicAnimation animationWithKeyPath:@"transform.scale"];
    grow.fromValue = @1.0;
    grow.toValue = @1.7;
    CABasicAnimation *fade = [CABasicAnimation animationWithKeyPath:@"opacity"];
    fade.fromValue = @0.7;
    fade.toValue = @0.0;
    CAAnimationGroup *pulse = [CAAnimationGroup animation];
    pulse.animations = @[ grow, fade ];
    pulse.duration = 1.3;
    pulse.repeatCount = 3;
    pulse.beginTime = now + 0.6;
    pulse.fillMode = kCAFillModeBackwards;
    [ripple addAnimation:pulse forKey:@"pulse"];

    CABasicAnimation *drawRing = [CABasicAnimation animationWithKeyPath:@"strokeEnd"];
    drawRing.fromValue = @0.0;
    drawRing.toValue = @1.0;
    drawRing.duration = 0.6;
    drawRing.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseInEaseOut];
    [ring addAnimation:drawRing forKey:@"draw"];
    CABasicAnimation *drawCheck = [CABasicAnimation animationWithKeyPath:@"strokeEnd"];
    drawCheck.fromValue = @0.0;
    drawCheck.toValue = @1.0;
    drawCheck.duration = 0.35;
    drawCheck.beginTime = now + 0.5;
    drawCheck.fillMode = kCAFillModeBackwards;
    drawCheck.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseOut];
    [check addAnimation:drawCheck forKey:@"draw"];

    CAEmitterCell *spark = [CAEmitterCell emitterCell];
    spark.contents = (__bridge id) sparkImage().CGImage;
    spark.birthRate = 60;
    spark.lifetime = 1.1;
    spark.velocity = 130;
    spark.velocityRange = 50;
    spark.emissionRange = M_PI * 2;
    spark.scale = 0.5;
    spark.scaleRange = 0.3;
    spark.alphaSpeed = -0.9;
    spark.color = accent.CGColor;
    CAEmitterLayer *burst = [CAEmitterLayer layer];
    burst.emitterPosition = center;
    burst.emitterShape = kCAEmitterLayerPoint;
    burst.emitterCells = @[ spark ];
    burst.birthRate = 0;
    [self.badge.layer addSublayer:burst];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t) (0.55 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{ burst.birthRate = 1; });
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t) (0.70 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{ burst.birthRate = 0; });

    self.titleLabel.alpha = 0;
    self.titleLabel.transform = CGAffineTransformMakeScale(0.7, 0.7);
    [UIView animateWithDuration:0.8 delay:0.2 usingSpringWithDamping:0.55 initialSpringVelocity:0.8 options:0
                     animations:^{
        self.titleLabel.alpha = 1;
        self.titleLabel.transform = CGAffineTransformIdentity;
    } completion:nil];
    NSArray<UIView *> *later = @[ self.subtitleLabel, self.statusLabel, self.continueButton ];
    NSArray<NSNumber *> *delays = @[ @0.5, @0.9, @1.2 ];
    for (NSUInteger i = 0; i < later.count; i++) {
        later[i].alpha = 0;
        [UIView animateWithDuration:0.5 delay:delays[i].doubleValue options:0 animations:^{ later[i].alpha = 1; } completion:nil];
    }
}

- (void)setBusy:(BOOL)busy
{
    _busy = busy;
    self.activateButton.enabled = !busy;
    self.activateButton.alpha = busy ? 0.6 : 1;
    [self.activateButton setTitle:busy ? @"Please wait..." : @"Activate" forState:UIControlStateNormal];
    if (busy) [self.spinner startAnimating]; else [self.spinner stopAnimating];
}

- (void)activateTapped
{
    if (self.busy) return;
    CNHaptic(CNHapticTap);
    [self.view endEditing:YES];
    NSString *key = [self.field.text stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (key.length == 0) {
        [self showKind:self.kind message:@"Type your key first." isError:YES];
        return;
    }
    self.busy = YES;
    [self showKind:self.kind message:nil isError:NO];
    __weak CNGateViewController *weakSelf = self;
    activateKey(key, ^(NSString *errorMessage) {
        CNGateViewController *strongSelf = weakSelf;
        if (!errorMessage) {
            strongSelf.busy = NO;
            showWelcome(); // a valid subscription now
            return;
        }
        strongSelf.busy = NO;
        CNHaptic(CNHapticError);
        [strongSelf showKind:strongSelf.kind message:errorMessage isError:YES];
    });
}

// After the welcome comes the About screen, until it was accepted once
- (void)continueTapped
{
    if (!termsAccepted()) {
        showGate(GateAbout, nil, NO);
        return;
    }
    gKeepOpen = NO;
    presentForState();
}

- (void)acceptTapped
{
    CNHaptic(CNHapticSelect);
    self.acceptButton.selected = !self.acceptButton.selected;
    self.openButton.enabled = self.acceptButton.selected;
    self.openButton.alpha = self.acceptButton.selected ? 1 : 0.4;
}

- (void)openTapped
{
    if (!self.acceptButton.selected) return;
    CNHaptic(CNHapticTap);
    setTermsAccepted();
    gKeepOpen = NO;
    presentForState(); // a valid subscription: this closes the screen
}

- (void)closeTapped
{
    gKeepOpen = NO;
    hideGate();
}

- (void)retryTapped
{
    [self showKind:GateNeedCheck message:nil isError:NO];
    runCheck();
}

- (void)textFieldDidBeginEditing:(UITextField *)textField
{
    textField.layer.borderColor = CNDiscordBlurple().CGColor;
    textField.layer.borderWidth = 1.5;
    [self noteKeyTyping]; // reacts instantly on tapping the key box
}

- (void)textFieldDidEndEditing:(UITextField *)textField
{
    textField.layer.borderColor = [UIColor colorWithWhite:1 alpha:0.08].CGColor;
    textField.layer.borderWidth = 1;
    [self.reopenTimer invalidate];
    self.reopenTimer = nil;
    [self setEyesClosed:NO animated:YES];
    [self scheduleBlink];
}

- (BOOL)textField:(UITextField *)textField shouldChangeCharactersInRange:(NSRange)range replacementString:(NSString *)string
{
    [self noteKeyTyping];
    return YES;
}

- (BOOL)textFieldShouldReturn:(UITextField *)textField
{
    [self activateTapped];
    return NO;
}

@end

#pragma mark - The window

static UIWindow *gGateWindow;
static CNGateViewController *gGateController;
static NSTimer *gTimer;
static BOOL gCheckInFlight;

static UIWindowScene *activeWindowScene(void)
{
    UIWindowScene *fallback = nil;
    for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
        if (![scene isKindOfClass:[UIWindowScene class]]) continue;
        if (scene.activationState == UISceneActivationStateForegroundActive) return (UIWindowScene *) scene;
        if (!fallback) fallback = (UIWindowScene *) scene;
    }
    return fallback;
}

static void showGate(GateKind kind, NSString *message, BOOL isError)
{
    if (!gGateWindow) {
        UIWindowScene *scene = activeWindowScene();
        gGateController = [CNGateViewController new];
        gGateController.kind = kind;
        gGateWindow = scene ? [[UIWindow alloc] initWithWindowScene:scene] : [[UIWindow alloc] initWithFrame:UIScreen.mainScreen.bounds];
        gGateWindow.overrideUserInterfaceStyle = UIUserInterfaceStyleDark;
        gGateWindow.backgroundColor = UIColor.blackColor;
        gGateWindow.windowLevel = UIWindowLevelAlert + 1000;
        gGateWindow.rootViewController = gGateController;
        gGateWindow.hidden = NO;
        [gGateWindow makeKeyAndVisible];
    }
    [gGateController showKind:kind message:message isError:isError];
}

static void hideGate(void)
{
    if (!gGateWindow) return;
    UIWindow *window = gGateWindow;
    gGateWindow = nil;
    gGateController = nil;
    window.hidden = YES;
    window.rootViewController = nil;
    // Give the key back to the app's own window
    for (UIWindow *other in window.windowScene.windows) {
        if (other != window && !other.hidden) {
            [other makeKeyWindow];
            break;
        }
    }
}

#pragma mark - Putting it together

static void backgroundRefresh(void)
{
    if (gCheckInFlight) return;
    gCheckInFlight = YES;
    checkSubscription(^(NSString *errorMessage, BOOL definitive) {
        gCheckInFlight = NO;
        if (definitive) presentForState();
    });
}

static void runCheck(void)
{
    if (gCheckInFlight) return;
    gCheckInFlight = YES;
    checkSubscription(^(NSString *errorMessage, BOOL definitive) {
        gCheckInFlight = NO;
        if (!errorMessage || definitive) {
            presentForState();
        } else {
            showGate(GateNeedCheck, errorMessage, YES);
        }
    });
}

static void presentForState(void)
{
    if (CNPlainModeEnabled()) return; // /normal: plain Discord, nothing of Cncord visible (Utils.m)
    if (gKeepOpen) return;
    NSDictionary *claims = nil;
    NSString *message = nil;
    switch (evaluate(&claims, &message)) {
        case GateOpen:
            if (!termsAccepted()) {
                gKeepOpen = YES;
                showGate(GateAbout, nil, NO); // an active subscription that never saw the About screen
                break;
            }
            hideGate();
            if (nowSeconds() - [claims[@"iat"] doubleValue] > kRefreshEvery) backgroundRefresh();
            break;
        case GateNeedKey:
            showGate(GateNeedKey, message, message.length > 0);
            break;
        case GateExpired:
            showGate(GateExpired, @"Your subscription has expired. Enter a new key to continue.", YES);
            break;
        case GateNeedCheck:
            showGate(GateNeedCheck, nil, NO);
            runCheck();
            break;
        case GateRenew:
        case GateWelcome:
        case GateAbout:
        case GateAboutView:
            break; // only ever shown on purpose, never what the state asks for
    }
}

// The screen shown once a key worked
static void showWelcome(void)
{
    NSDictionary *claims = nil;
    (void) evaluate(&claims, NULL);
    NSTimeInterval end = [claims[@"exp"] doubleValue];
    NSInteger days = MAX(0, (NSInteger) ceil((end - nowSeconds()) / 86400.0));
    NSDateFormatter *formatter = [NSDateFormatter new];
    formatter.dateStyle = NSDateFormatterMediumStyle;
    formatter.timeStyle = NSDateFormatterNoStyle;
    NSString *date = [formatter stringFromDate:[NSDate dateWithTimeIntervalSince1970:end]];
    NSString *text = [NSString stringWithFormat:
        @"Active until %@ (%ld %@).\n\n"
        @"\u2022 Your plugins and themes: Settings > Cncord\n"
        @"\u2022 Add time any time: Settings > Cncord > Subscription\n"
        @"\u2022 A new key or help: Settings > Cncord > Buy a key / Support",
        date, (long) days, days == 1 ? @"day left" : @"days left"];
    gKeepOpen = YES;
    showGate(GateWelcome, text, NO);
}

NSDictionary *CNLicenseInfo(void)
{
    NSDictionary *claims = nil;
    (void) evaluate(&claims, NULL);
    if (!claims) return @{ @"state" : @"none" };
    NSTimeInterval end = [claims[@"exp"] doubleValue];
    NSTimeInterval now = nowSeconds();
    BOOL active = end > now;
    return @{
        @"state" : active ? @"active" : @"expired",
        @"exp" : @((long long) end),
        @"daysLeft" : @(active ? (long long) ceil((end - now) / 86400.0) : 0LL),
    };
}

NSDictionary *CNLicenseAuth(void)
{
    NSDictionary *claims = nil;
    (void) evaluate(&claims, NULL);
    NSString *sub = claims[@"sub"];
    if (!sub) return nil;
    return @{ @"url" : NOIRC_LICENSE_URL, @"sub" : sub, @"device" : deviceId(), @"vendor" : (vendorId() ?: (id) [NSNull null]) };
}

void CNLicenseShowAbout(void)
{
    dispatch_async(dispatch_get_main_queue(), ^{
        if (gGateWindow) return; // a screen is up already
        gKeepOpen = YES;
        showGate(GateAboutView, nil, NO);
    });
}

void CNLicenseShowRenew(void)
{
    dispatch_async(dispatch_get_main_queue(), ^{
        if (gGateWindow) return; // a key screen is up already
        NSDictionary *info = CNLicenseInfo();
        NSString *message = nil;
        if ([info[@"state"] isEqualToString:@"active"]) {
            NSInteger days = [info[@"daysLeft"] integerValue];
            message = [NSString stringWithFormat:@"Your subscription has %ld %@ left. A new key adds a month on top.",
                                                 (long) days, days == 1 ? @"day" : @"days"];
        }
        gKeepOpen = YES;
        showGate(GateRenew, message, NO);
    });
}

__attribute__((constructor)) static void cncordLicenseInit(void)
{
    if (isAppExtension()) return; // the share and screen-broadcast extensions have no screen of their own to lock

    [[NSNotificationCenter defaultCenter] addObserverForName:UIApplicationDidBecomeActiveNotification
                                                      object:nil
                                                       queue:[NSOperationQueue mainQueue]
                                                  usingBlock:^(NSNotification *note) {
        presentForState();
        NSDictionary *active = nil;
        if (!CNPlainModeEnabled() && evaluate(&active, NULL) == GateOpen) scheduleReminders(active); // again on every launch: a pause may have moved the end
        if (!gTimer) {
            // While the app is open: the subscription may run out, or be ended, without the app being left
            gTimer = [NSTimer scheduledTimerWithTimeInterval:30 repeats:YES block:^(NSTimer *timer) {
                if (!gGateWindow) presentForState();
            }];
        }
    }];
}

#else

// A build without the subscription screen
NSDictionary *CNLicenseInfo(void) { return @{ @"state" : @"disabled" }; }
NSDictionary *CNLicenseAuth(void) { return nil; }
void CNLicenseShowAbout(void) {}
void CNLicenseShowRenew(void) {}

#endif
