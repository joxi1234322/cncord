#import <AuthenticationServices/AuthenticationServices.h>
#import <Foundation/Foundation.h>
#import <ReplayKit/ReplayKit.h>
#import <Security/Security.h>
#import <UIKit/UIKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import <dlfcn.h>
#import <objc/runtime.h>

#import "BroadcastLink.h"
#import "Diagnostics.h"
#import "Logger.h"
#import "ScreenCapture27.h"
#import "Utils.h"

typedef struct __CMSDecoder *CMSDecoderRef;
extern CFTypeRef             SecCMSDecodeGetContent(CFDataRef message);
extern OSStatus              CMSDecoderCreate(CMSDecoderRef *cmsDecoder);
extern OSStatus              CMSDecoderUpdateMessage(CMSDecoderRef cmsDecoder, const void *content,
                                                     size_t contentLength);
extern OSStatus              CMSDecoderFinalizeMessage(CMSDecoderRef cmsDecoder);
extern OSStatus              CMSDecoderCopyContent(CMSDecoderRef cmsDecoder, CFDataRef *content);

#define DISCORD_BUNDLE_ID @"com.hammerandchisel.discord"
#define DISCORD_NAME      @"Discord"

typedef NS_ENUM(NSInteger, BundleIDError) {
    BundleIDErrorIcon,
    BundleIDErrorPasskey
};

static void showBundleIDError(BundleIDError error)
{
    NSString *message;
    NSString *title;

    switch (error)
    {
        case BundleIDErrorIcon:
            message = @"For this to work change the Bundle ID so that it matches your "
                      @"provisioning profile's App ID (excluding the Team ID prefix).";
            title   = @"Cannot Change Icon";
            break;
        case BundleIDErrorPasskey:
            message    = @"Passkeys are not supported when sideloading Discord. "
                         @"Please use a different login method.";
            title      = @"Cannot Use Passkey";
            break;
    }

    showErrorAlert(title, message, nil);
}

static NSString *queryAccessGroupID(void);

// Asked for on every use of the pasteboard; it can't change while Discord runs
static NSString *getAccessGroupID(void)
{
    static NSString *cached;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{ cached = queryAccessGroupID(); });
    return cached;
}

static NSString *queryAccessGroupID(void)
{
    NSDictionary *query = @{
        (__bridge NSString *) kSecClass : (__bridge NSString *) kSecClassGenericPassword,
        (__bridge NSString *) kSecAttrAccount : @"bundleSeedID",
        (__bridge NSString *) kSecAttrService : @"",
        (__bridge NSString *) kSecReturnAttributes : @YES
    };

    CFDictionaryRef result = NULL;
    OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef) query, (CFTypeRef *) &result);

    if (status == errSecItemNotFound)
    {
        status = SecItemAdd((__bridge CFDictionaryRef) query, (CFTypeRef *) &result);
    }

    if (status != errSecSuccess)
    {
        BunnyLog(@"Pasteboard access group: keychain answered %d; the pasteboard hook has no group to give",
                 (int)status);
        return nil;
    }

    NSString *accessGroup =
        [(__bridge NSDictionary *) result objectForKey:(__bridge NSString *) kSecAttrAccessGroup];
    if (result)
        CFRelease(result);

    return accessGroup;
}

/**
 * Whether code in Discord's app (not the system's) made the call the hook is in, from the hook's return address. The
 * App ID a sideloaded Discord is signed with is told to Discord's code only.
 */
static BOOL isSelfCall(void *returnAddress)
{
    Dl_info info = {0};
    if (!returnAddress || dladdr(returnAddress, &info) == 0 || !info.dli_fname)
        return NO;

    static const char *appPath;
    static size_t appPathLength;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        appPath       = strdup(NSBundle.mainBundle.bundlePath.fileSystemRepresentation);
        appPathLength = strlen(appPath);
    });
    return strncmp(info.dli_fname, appPath, appPathLength) == 0;
}

#define CALLED_FROM_DISCORD isSelfCall(__builtin_return_address(0))

typedef struct __SecTask *SecTaskRef;

/** The app group the app and its extensions were signed with: a signer names it after its own App ID, if it gives one */
NSString *CNSignedAppGroup(void)
{
    static NSString *group;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        // Security has SecTask on iOS too, but the SDK only declares it for macOS
        SecTaskRef (*create)(CFAllocatorRef) = (SecTaskRef(*)(CFAllocatorRef))dlsym(RTLD_DEFAULT, "SecTaskCreateFromSelf");
        CFTypeRef (*copyValue)(SecTaskRef, CFStringRef, CFErrorRef *) =
            (CFTypeRef(*)(SecTaskRef, CFStringRef, CFErrorRef *))dlsym(RTLD_DEFAULT, "SecTaskCopyValueForEntitlement");
        if (!create || !copyValue)
        {
            BunnyLog(@"Signed with app group none: SecTaskCreateFromSelf/SecTaskCopyValueForEntitlement not found "
                     @"(%s/%s), so the entitlements cannot be read",
                     create ? "found" : "missing", copyValue ? "found" : "missing");
            return;
        }
        SecTaskRef task = create(kCFAllocatorDefault);
        if (!task)
        {
            BunnyLog(@"Signed with app group none: SecTaskCreateFromSelf gave no task");
            return;
        }
        CFTypeRef raw = copyValue(task, CFSTR("com.apple.security.application-groups"), NULL);
        id groups = raw ? CFBridgingRelease(raw) : nil;
        CFRelease(task);
        if (![groups isKindOfClass:NSArray.class])
        {
            BunnyLog(@"Signed with app group none: no com.apple.security.application-groups entitlement (%@)",
                     groups ? NSStringFromClass(object_getClass(groups)) : @"absent");
            return;
        }
        // App and extension must pick the SAME group even if the signer lists them in a
        // different order in each process (Sideloadly free does rename/reorder): sort, then
        // prefer a Discord-named group. Picking groups[0] could split app and extension.
        NSMutableArray<NSString *> *usable = [NSMutableArray array];
        for (id name in groups)
            if ([name isKindOfClass:NSString.class] && [name length]) [usable addObject:name];
        [usable sortUsingSelector:@selector(compare:)];
        for (NSString *name in usable)
            if ([name.lowercaseString containsString:@"discord"]) { group = name; break; }
        if (!group) group = usable.firstObject;
        if (group)
            BunnyLog(@"Signed with app group %@ (%lu entitled)", group, (unsigned long)[groups count]);
        else
            BunnyLog(@"Signed with app group none: the entitlement lists no usable group (%lu entries)",
                     (unsigned long)[groups count]);
    });
    return group;
}

/** What Discord kept in the folder that stood in for its app group, before there was a signed one, moves to it */
static void moveStandInAppGroup(NSFileManager *fileManager, NSURL *shared)
{
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        NSURL *standIn = [getDocumentsDirectory() URLByAppendingPathComponent:@"AppGroup"];
        NSArray<NSURL *> *items = [fileManager contentsOfDirectoryAtURL:standIn
                                             includingPropertiesForKeys:nil
                                                                options:0
                                                                  error:nil];
        NSUInteger moved = 0, failed = 0;
        for (NSURL *item in items)
        {
            NSURL *target = [shared URLByAppendingPathComponent:item.lastPathComponent];
            if ([fileManager fileExistsAtPath:target.path]) continue;
            NSError *error = nil;
            if ([fileManager moveItemAtURL:item toURL:target error:&error]) moved++;
            else
            {
                failed++;
                BunnyLog(@"App group: could not move %@ from the stand-in folder: %@", item.lastPathComponent,
                         error.localizedDescription);
            }
        }
        if (moved || failed)
            BunnyLog(@"App group: moved %lu stand-in item(s) into the signed group, %lu failed",
                     (unsigned long)moved, (unsigned long)failed);
    });
}

// In the app and in its extensions
%group AppGroup

%hook NSFileManager
- (NSURL *)containerURLForSecurityApplicationGroupIdentifier:(NSString *)groupIdentifier
{
    // A sideloaded Discord isn't in Discord's app group. The group it was signed with stands in for it, which its
    // extensions share too: the screen share extension sends the screen to the app through it.
    NSString *signedGroup = CNSignedAppGroup();
    NSURL *shared = signedGroup ? %orig(signedGroup) : nil;
    if (shared)
    {
        static dispatch_once_t loggedShared;
        dispatch_once(&loggedShared, ^{
            BunnyLog(@"App group: using the signed group container %@", shared.path);
        });
        moveStandInAppGroup(self, shared);
        return shared;
    }

    // Without one, a folder of the app's own, which has to exist to be written to. It is not shared with the
    // extension (each process has its own), which is why the loopback link exists.
    NSURL *appGroup = [getDocumentsDirectory() URLByAppendingPathComponent:@"AppGroup"];
    NSError *error = nil;
    if (![self createDirectoryAtURL:appGroup withIntermediateDirectories:YES attributes:nil error:&error]
        && ![self fileExistsAtPath:appGroup.path])
    {
        static dispatch_once_t loggedCreateFailure;
        dispatch_once(&loggedCreateFailure, ^{
            BunnyLog(@"App group: the stand-in folder %@ could not be created: %@", appGroup.path,
                     error.localizedDescription);
        });
    }
    static dispatch_once_t loggedStandIn;
    dispatch_once(&loggedStandIn, ^{
        BunnyLog(@"App group: %@; using the stand-in folder %@ (not shared with the extension)",
                 signedGroup ? @"the system gave no container for the signed group" : @"no signed group",
                 appGroup.path);
    });
    return appGroup;
}
%end

%end

%group Broadcast

%hook RPSystemBroadcastPickerView
- (void)setPreferredExtension:(NSString *)preferredExtension
{
    // Discord names its screen share extension after the bundle ID it's told, which is Discord's: that would pick the
    // App Store Discord's extension when it's installed too, or none
    NSString *real = (__bridge NSString *)CFBundleGetIdentifier(CFBundleGetMainBundle());
    if ([preferredExtension hasPrefix:DISCORD_BUNDLE_ID] && real.length && ![real isEqualToString:DISCORD_BUNDLE_ID])
    {
        // The signer's ID for it is in its Info.plist; NSBundle would tell this code Discord's
        NSString *plist = [NSBundle.mainBundle.builtInPlugInsPath
            stringByAppendingPathComponent:@"BroadcastUpload.appex/Info.plist"];
        NSDictionary *info = plist.length ? [NSDictionary dictionaryWithContentsOfFile:plist] : nil;
        NSString *signedID = [info[@"CFBundleIdentifier"] isKindOfClass:NSString.class]
            ? info[@"CFBundleIdentifier"]
            : nil;
        NSString *rewritten = signedID
            ?: [real stringByAppendingString:[preferredExtension substringFromIndex:DISCORD_BUNDLE_ID.length]];
        static NSString *lastRewrite;
        NSString *rewrite = [NSString stringWithFormat:@"%@ -> %@", preferredExtension, rewritten];
        if (![rewrite isEqualToString:lastRewrite])
        {
            lastRewrite = rewrite;
            BunnyLog(@"Broadcast picker: %@ (%@)", rewrite,
                     signedID ? @"the extension's signed ID from its Info.plist"
                              : (info ? @"no CFBundleIdentifier in the extension's Info.plist; built from the app ID"
                                      : @"the extension's Info.plist could not be read; built from the app ID"));
            CNRecordBroadcastStatus(@"picker pointed at this install's extension", rewrite);
        }
        preferredExtension = rewritten;
    }
    %orig(preferredExtension);
}

- (void)didMoveToWindow
{
    %orig;
    // iOS 27 ScreenCaptureKit path (ScreenCapture27.m), off unless cncord.stream.sckit.enabled is on: only
    // then, and only where ScreenCaptureKit capture exists, does a transparent overlay take this picker's
    // tap and present the system content-sharing picker instead. With the default off this installs
    // nothing and the ReplayKit picker above is exactly Discord's, as on every older iOS. The overlay is
    // installed on presentation rather than presenting the SCKit picker automatically here: Discord is
    // still animating its own sheet in at this point, and the user keeps the choice — cancelling the
    // SCKit picker returns to this picker, still working underneath.
    CNInstallScreenCapture27Overlay(self);
}
%end

%end

%group Sideloading

%hook NSBundle
- (NSString *)bundleIdentifier
{
    return CALLED_FROM_DISCORD ? DISCORD_BUNDLE_ID : %orig;
}

- (NSDictionary *)infoDictionary
{
    if (!CALLED_FROM_DISCORD)
        return %orig;

    NSDictionary *origResult = %orig;
    NSMutableDictionary *info = [origResult mutableCopy];

    info[@"CFBundleIdentifier"]  = DISCORD_BUNDLE_ID;
    info[@"CFBundleDisplayName"] = DISCORD_NAME;
    info[@"CFBundleName"]        = DISCORD_NAME;
    return info;
}

- (id)objectForInfoDictionaryKey:(NSString *)key
{
    if (!CALLED_FROM_DISCORD)
        return %orig;

    if ([key isEqualToString:@"CFBundleIdentifier"])
        return DISCORD_BUNDLE_ID;
    if ([key isEqualToString:@"CFBundleDisplayName"] || [key isEqualToString:@"CFBundleName"])
        return DISCORD_NAME;
    return %orig;
}
%end

%hook UIPasteboard
- (NSString *)_accessGroup
{
    return getAccessGroupID();
}
%end

%hook UIApplication
- (void)setAlternateIconName:(NSString *)iconName completionHandler:(void (^)(NSError *))completion
{
    void (^wrappedCompletion)(NSError *) = ^(NSError *error) {
        if (error)
        {
            showBundleIDError(BundleIDErrorIcon);
        }

        if (completion)
        {
            completion(error);
        }
    };

    %orig(iconName, wrappedCompletion);
}
%end

// https://github.com/khanhduytran0/LiveContainer/blob/main/TweakLoader/DocumentPicker.m
%hook UIDocumentPickerViewController

- (instancetype)initForOpeningContentTypes:(NSArray<UTType *> *)contentTypes asCopy:(BOOL)asCopy
{
    BOOL shouldMultiselect = NO;
    if ([contentTypes count] == 1 && contentTypes[0] == UTTypeFolder)
    {
        shouldMultiselect = YES;
    }

    NSArray<UTType *> *contentTypesNew = @[ UTTypeItem, UTTypeFolder ];

    UIDocumentPickerViewController *ans = %orig(contentTypesNew, YES);
    if (shouldMultiselect)
    {
        [ans setAllowsMultipleSelection:YES];
    }
    return ans;
}

- (instancetype)initWithDocumentTypes:(NSArray<UTType *> *)contentTypes inMode:(NSUInteger)mode
{
    return [self initForOpeningContentTypes:contentTypes asCopy:(mode == 1 ? NO : YES)];
}

- (void)setAllowsMultipleSelection:(BOOL)allowsMultipleSelection
{
    if ([self allowsMultipleSelection])
    {
        return;
    }
    %orig(YES);
}

%end

%hook UIDocumentBrowserViewController

- (instancetype)initForOpeningContentTypes:(NSArray<UTType *> *)contentTypes
{
    NSArray<UTType *> *contentTypesNew = @[ UTTypeItem, UTTypeFolder ];
    return %orig(contentTypesNew);
}

%end

%hook NSURL

- (BOOL)startAccessingSecurityScopedResource
{
    %orig;
    return YES;
}

%end

// Passkeys need the app's associated domains, which a sideloaded app isn't signed with. Discord is told the request
// was canceled, so its login screen carries on, instead of waiting for an answer that never comes.
%hook ASAuthorizationController

- (void)performRequests
{
    showBundleIDError(BundleIDErrorPasskey);

    id<ASAuthorizationControllerDelegate> delegate = self.delegate;
    if ([delegate respondsToSelector:@selector(authorizationController:didCompleteWithError:)])
    {
        NSError *canceled = [NSError errorWithDomain:ASAuthorizationErrorDomain
                                                code:ASAuthorizationErrorCanceled
                                            userInfo:nil];
        dispatch_async(dispatch_get_main_queue(), ^{
            [delegate authorizationController:self didCompleteWithError:canceled];
        });
    }
}

%end

%end

%ctor
{
    BOOL isAppStoreApp = [[NSFileManager defaultManager]
        fileExistsAtPath:[[NSBundle mainBundle] appStoreReceiptURL].path];
    if (isAppStoreApp)
    {
        BunnyLog(@"Sideloading hooks not installed: this is an App Store install");
        return;
    }

    BunnyLog(@"Sideloading hooks installing in the %@", isAppExtension() ? @"extension" : @"app");
    // App-group remap lives in CncGroup.dylib (ios/CncGroup), loaded by load
    // command in app + BroadcastUpload before main. The old AppGroup hook here
    // is NOT initialised: two remaps would fight. CNSignedAppGroup() stays for
    // Diagnostics/logging only.
    BunnyLog(@"App group remap: CncGroup.dylib (old hook not installed)");
    (void)CNSignedAppGroup(); // logs the signed group (or why there is none) once, at load
    initBroadcastLink();
    if (isAppExtension()) return;
    %init(Sideloading);
    BunnyLog(@"Sideloading hooks installed (bundle ID, pasteboard, icons, document picker, passkeys)");
    if (objc_getClass("RPSystemBroadcastPickerView"))
    {
        %init(Broadcast);
        BunnyLog(@"Broadcast picker hook installed");
    }
    else
    {
        BunnyLog(@"Broadcast picker hook NOT installed: RPSystemBroadcastPickerView MISSING in this Discord; "
                 @"the picker may choose another install's extension");
    }
}
