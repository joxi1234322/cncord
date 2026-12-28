#import "Diagnostics.h"

#import "BroadcastLink.h"
#import "Extras.h"
#import "Logger.h"
#import "ScreenCapture27.h"
#import "Utils.h"

#import <objc/runtime.h>

// The diagnostics screen behind the recovery menu's last row, and the screen-share status it shows. Everything on it
// is read from the device at the moment it opens: versions from the bundles, the app group from the entitlements, the
// extension from PlugIns, the version profile from the file the bundle keeps. Nothing is guessed; what can't be read
// says so, because this screen exists to tell a signing problem from a Discord change from a broken link.

#pragma mark - Screen-share status, remembered for this screen

/** Where the status lives: the signed app group's defaults, shared with the extension, or this process's own */
static NSUserDefaults *statusDefaults(void)
{
    NSString *group = CNSignedAppGroup();
    NSUserDefaults *shared = group ? [[NSUserDefaults alloc] initWithSuiteName:group] : nil;
    return shared ?: NSUserDefaults.standardUserDefaults;
}

static NSString *statusKey(BOOL extensionSide, NSString *field)
{
    return [NSString stringWithFormat:@"cncord.broadcast.%@.%@", extensionSide ? @"extension" : @"app", field];
}

void CNRecordBroadcastStatus(NSString *event, NSString *detail)
{
    if (!event.length) return;
    // A stranger knocking on the loopback port must not turn into a defaults write per knock
    static NSString *lastRecorded;
    static NSDate *lastRecordedAt;
    @synchronized([NSUserDefaults class])
    {
        NSString *record = [NSString stringWithFormat:@"%@|%@", event, detail ?: @""];
        if ([record isEqualToString:lastRecorded] && -[lastRecordedAt timeIntervalSinceNow] < 5) return;
        lastRecorded = record;
        lastRecordedAt = [NSDate date];
    }
    NSUserDefaults *defaults = statusDefaults();
    BOOL extensionSide = isAppExtension();
    [defaults setObject:event forKey:statusKey(extensionSide, @"event")];
    [defaults setObject:detail ?: @"" forKey:statusKey(extensionSide, @"detail")];
    [defaults setObject:@([[NSDate date] timeIntervalSince1970]) forKey:statusKey(extensionSide, @"date")];
    // The extension can be killed right after a failed share; the record has to be out before that
    [defaults synchronize];
}

NSDictionary *CNBroadcastStatus(BOOL extensionSide)
{
    NSUserDefaults *defaults = statusDefaults();
    NSString *event = [defaults stringForKey:statusKey(extensionSide, @"event")];
    if (!event.length) return nil;
    NSNumber *date = [defaults objectForKey:statusKey(extensionSide, @"date")];
    return @{
        @"event" : event,
        @"detail" : [defaults stringForKey:statusKey(extensionSide, @"detail")] ?: @"",
        @"date" : [date isKindOfClass:NSNumber.class] ? [NSDate dateWithTimeIntervalSince1970:date.doubleValue]
                                                       : [NSDate distantPast],
    };
}

#pragma mark - Reading the device

static NSString *orNone(NSString *value)
{
    return value.length ? value : @"none";
}

static NSString *fileSize(NSString *path)
{
    if (!path.length) return @"not there";
    NSDictionary *attributes = [[NSFileManager defaultManager] attributesOfItemAtPath:path error:nil];
    NSNumber *size = attributes[NSFileSize];
    if (!size) return @"not there";
    return [NSString stringWithFormat:@"%@ (%@ bytes)",
                                      [NSByteCountFormatter stringFromByteCount:size.longLongValue
                                                                     countStyle:NSByteCountFormatterCountStyleFile],
                                      size];
}

static NSString *dateText(NSDate *date)
{
    if (!date || [date isEqualToDate:NSDate.distantPast]) return @"unknown";
    static NSDateFormatter *formatter;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        formatter = [NSDateFormatter new];
        formatter.dateStyle = NSDateFormatterMediumStyle;
        formatter.timeStyle = NSDateFormatterShortStyle;
    });
    return [formatter stringFromDate:date];
}

static NSString *statusText(BOOL extensionSide)
{
    NSDictionary *status = CNBroadcastStatus(extensionSide);
    if (!status) return @"nothing recorded yet";
    NSString *detail = status[@"detail"];
    return [NSString stringWithFormat:@"%@%@\n%@", status[@"event"],
                                      detail.length ? [NSString stringWithFormat:@" — %@", detail] : @"",
                                      dateText(status[@"date"])];
}

/** The bundle the tweak saved, where Tweak.xm keeps it (Caches/pyoncord), read without creating anything */
static NSURL *savedBundleURL(void)
{
    NSURL *caches = [[NSFileManager defaultManager] URLsForDirectory:NSCachesDirectory
                                                           inDomains:NSUserDomainMask].lastObject;
    return [[caches URLByAppendingPathComponent:@"pyoncord"] URLByAppendingPathComponent:@"bundle.js"];
}

static NSArray<NSArray<NSString *> *> *appRows(void)
{
    NSBundle *main = NSBundle.mainBundle;
    NSString *discordVersion = [main objectForInfoDictionaryKey:@"CFBundleShortVersionString"];
    NSString *discordBuild = [main objectForInfoDictionaryKey:@"CFBundleVersion"];
    // The bundle ID it was signed with; NSBundle is told Discord's own (Sideloading.x)
    NSString *signedID = (__bridge NSString *)CFBundleGetIdentifier(CFBundleGetMainBundle());
    UIDevice *device = UIDevice.currentDevice;

    NSURL *bundle = savedBundleURL();
    NSDictionary *bundleAttributes =
        [[NSFileManager defaultManager] attributesOfItemAtPath:bundle.path error:nil];
    NSString *bundleText;
    if (!bundleAttributes)
    {
        bundleText = @"no saved bundle on disk";
    }
    else
    {
        NSFileHandle *handle = [NSFileHandle fileHandleForReadingAtPath:bundle.path];
        NSData *head = [handle readDataOfLength:12];
        [handle closeFile];
        uint32_t bytecode = hermesBytecodeVersion(head);
        bundleText = [NSString stringWithFormat:@"%@, %@, saved %@",
                                                fileSize(bundle.path),
                                                bytecode ? [NSString stringWithFormat:@"Hermes bytecode %u", bytecode]
                                                         : @"plain JavaScript",
                                                dateText(bundleAttributes[NSFileModificationDate])];
    }
    NSString *source = [NSString stringWithContentsOfURL:[bundle.URLByDeletingLastPathComponent
                                                             URLByAppendingPathComponent:@"etag.txt"]
                                                encoding:NSUTF8StringEncoding
                                                   error:nil];
    source = [source componentsSeparatedByString:@"\n"].firstObject;
    id sequence = [NSUserDefaults.standardUserDefaults objectForKey:@"EndcordReleaseSequence"];
    BOOL manifest = [[NSFileManager defaultManager]
        fileExistsAtPath:[[bundle.URLByDeletingLastPathComponent
                             URLByAppendingPathComponent:@"endcord-release.json"] path]];

    return @[
        @[ @"Discord version", [NSString stringWithFormat:@"%@ (%@)", orNone(discordVersion), orNone(discordBuild)] ],
        @[ @"Signed bundle ID", orNone(signedID) ],
        @[ @"Cncord tweak version", PACKAGE_VERSION ],
        @[ @"Saved bundle", bundleText ],
        @[ @"Bundle source", orNone(source) ],
        @[ @"Accepted release sequence",
           [sequence isKindOfClass:NSNumber.class] ? [sequence stringValue] : @"none (no signed release accepted)" ],
        @[ @"Signed release manifest saved", manifest ? @"yes" : @"no" ],
        @[ @"iOS", [NSString stringWithFormat:@"%@ %@", device.systemName, device.systemVersion] ],
        @[ @"Device", [NSString stringWithFormat:@"%@ (%@)", device.model, getDeviceIdentifier()] ],
        @[ @"Safe mode", isSafeModeEnabled() ? @"on" : @"off" ],
        @[ @"Jailbroken", isJailbroken ? @"yes" : @"no" ],
    ];
}

/**
 * The version profile the bundle keeps (cncord/version-profiles.json under its storage root, Documents/pyoncord).
 * Display only: switching versions rewrites plugin settings and reloads the JS bundle, which only the bundle can do,
 * so the native side shows the current version and leaves the switch to Discord's Cncord settings.
 */
static NSArray<NSArray<NSString *> *> *versionRows(NSString **footer)
{
    NSURL *documents = getDocumentsDirectory();
    NSArray<NSString *> *candidates = @[
        @"pyoncord/cncord/version-profiles.json",
        @"cncord/version-profiles.json",
        @"pyoncord/version-profiles.json",
    ];
    for (NSString *candidate in candidates)
    {
        NSURL *url = [documents URLByAppendingPathComponent:candidate];
        if (![[NSFileManager defaultManager] fileExistsAtPath:url.path]) continue;
        id profile = readJSONFile(url);
        if (![profile isKindOfClass:NSDictionary.class])
        {
            *footer = @"The profile file is there but isn't readable JSON; the bundle will treat it as no profiles.";
            return @[ @[ @"Version profile file", [NSString stringWithFormat:@"Documents/%@ (unreadable)", candidate] ] ];
        }
        NSString *current = [profile[@"current"] isKindOfClass:NSString.class] ? profile[@"current"] : nil;
        NSDictionary *profiles = [profile[@"profiles"] isKindOfClass:NSDictionary.class] ? profile[@"profiles"] : nil;
        NSArray<NSString *> *names = [profiles.allKeys sortedArrayUsingSelector:@selector(compare:)];
        *footer = @"Display only. Switching versions happens in Discord's Cncord settings, where the bundle can "
                  @"snapshot plugin settings and reload itself.";
        return @[
            @[ @"Current Cncord version", orNone(current) ],
            @[ @"Saved version profiles", names.count ? [names componentsJoinedByString:@", "] : @"none yet" ],
            @[ @"Version profile file", [NSString stringWithFormat:@"Documents/%@", candidate] ],
        ];
    }
    *footer = @"No version profile file in the app container yet: the bundle writes it the first time a version is "
              @"switched in Discord's Cncord settings. Until then the current version is Normal. Display only; the "
              @"native side cannot switch versions, as that reloads the JS bundle.";
    return @[
        @[ @"Current Cncord version", @"not recorded (no profile file)" ],
        @[ @"Looked in", [candidates componentsJoinedByString:@"\n"] ],
    ];
}

static NSArray<NSArray<NSString *> *> *appGroupRows(NSString **footer)
{
    NSString *group = CNSignedAppGroup();
    NSURL *standIn = [getDocumentsDirectory() URLByAppendingPathComponent:@"AppGroup"];
    BOOL standInThere = [[NSFileManager defaultManager] fileExistsAtPath:standIn.path];
    NSString *container;
    if (group)
    {
        NSURL *shared = [[NSFileManager defaultManager] containerURLForSecurityApplicationGroupIdentifier:group];
        container = shared.path ?: @"the system gave no container for the signed group; the stand-in folder is used";
    }
    else
    {
        container = @"none shared; the stand-in folder below is what the app-group hook returns";
    }
    *footer = group ? @"App and screen-share extension share this container, so Discord's own Unix socket can work "
                      @"and the extension's status below reaches this screen."
                    : @"Without a signed app group nothing is shared with the extension: screen sharing rides on the "
                      @"loopback link, and the extension's status cannot reach this screen.";
    // CncGroup proof files, read from the shared container: loaded-ext.txt
    // existing here proves the extension ran CncGroup and shares this group.
    NSURL *sharedURL = group ? [[NSFileManager defaultManager]
                                    containerURLForSecurityApplicationGroupIdentifier:group]
                             : nil;
    NSMutableArray<NSArray<NSString *> *> *rows = [NSMutableArray arrayWithArray:@[
        @[ @"Signed app group", orNone(group) ],
        @[ @"Shared container", container ],
        @[ @"Stand-in folder",
           [NSString stringWithFormat:@"%@%@", standIn.path, standInThere ? @"" : @" (not created yet)"] ],
    ]];
    for (NSString *name in @[ @"loaded-app.txt", @"loaded-ext.txt", @"app.txt", @"ext.txt" ])
    {
        NSString *body = sharedURL ? [NSString stringWithContentsOfURL:[sharedURL URLByAppendingPathComponent:name]
                                                               encoding:NSUTF8StringEncoding
                                                                  error:nil]
                                   : nil;
        [rows addObject:@[ [NSString stringWithFormat:@"CncGroup %@", name],
                           body.length ? body : @"missing" ]];
    }
    return rows;
}

/**
 * A provisioning profile's property list, read the way LicenseGate.m reads the app's: the file is a signed wrapper
 * around the list, and the list is the text between the two markers. Nil when there is no profile (App Store
 * installs, some signers) or it can't be read; the screen says which.
 */
static NSDictionary *profilePlist(NSString *path)
{
    NSData *data = path.length ? [NSData dataWithContentsOfFile:path] : nil;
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

static NSDate *profileExpiry(NSDictionary *profile)
{
    NSDate *date = profile[@"ExpirationDate"];
    return [date isKindOfClass:NSDate.class] ? date : nil;
}

/** "3 days, 4 hours left", "expired 2 days ago": the 7-day free-signing clock, in words */
static NSString *expiryText(NSDate *expiry)
{
    if (!expiry) return @"no expiration date in the profile";
    NSTimeInterval left = [expiry timeIntervalSinceNow];
    BOOL expired = left < 0;
    NSTimeInterval span = fabs(left);
    long days = (long)(span / 86400);
    long hours = (long)((span - days * 86400) / 3600);
    NSString *amount = days ? [NSString stringWithFormat:@"%ld day%@, %ld hour%@", days, days == 1 ? @"" : @"s",
                                                          hours, hours == 1 ? @"" : @"s"]
                            : [NSString stringWithFormat:@"%ld hour%@", hours, hours == 1 ? @"" : @"s"];
    NSString *warning = !expired && left < 48 * 3600 ? @" — re-sign soon, or the app stops opening" : @"";
    return [NSString stringWithFormat:@"%@ (%@%@)%@", dateText(expiry), expired ? @"expired " : @"",
                                      expired ? [amount stringByAppendingString:@" ago"]
                                              : [amount stringByAppendingString:@" left"],
                                      warning];
}

static NSString *appProfilePath(void)
{
    return [NSBundle.mainBundle.bundlePath stringByAppendingPathComponent:@"embedded.mobileprovision"];
}

static NSArray<NSArray<NSString *> *> *signingRows(NSString **footer)
{
    NSString *path = appProfilePath();
    BOOL there = [[NSFileManager defaultManager] fileExistsAtPath:path];
    NSDictionary *profile = profilePlist(path);
    NSString *appex = [NSBundle.mainBundle.builtInPlugInsPath stringByAppendingPathComponent:@"BroadcastUpload.appex"];
    NSDictionary *extensionProfile = profilePlist([appex stringByAppendingPathComponent:@"embedded.mobileprovision"]);
    if (!profile)
    {
        *footer = there ? @"The profile is in the app but its property list couldn't be read, so no expiry can be "
                          @"shown. Re-signing replaces it."
                        : @"No provisioning profile in the app: either an App Store install (which doesn't expire) or a "
                          @"signer that embeds none, in which case the expiry is whatever the signer set and can't "
                          @"be read here.";
        return @[
            @[ @"Signing expires", there ? @"profile unreadable" : @"no embedded.mobileprovision in the app" ],
            @[ @"Extension signing expires",
               extensionProfile ? expiryText(profileExpiry(extensionProfile)) : @"no readable extension profile" ],
        ];
    }
    NSDictionary *entitlements = [profile[@"Entitlements"] isKindOfClass:NSDictionary.class]
        ? profile[@"Entitlements"]
        : @{};
    NSDate *created = [profile[@"CreationDate"] isKindOfClass:NSDate.class] ? profile[@"CreationDate"] : nil;
    *footer = @"Free signing lasts 7 days, a paid developer account a year. When this date passes the app stops "
              @"opening until it is re-signed; re-signing keeps the app's data, deleting the app does not. Push "
              @"notifications need the aps-environment entitlement, which free signing doesn't grant.";
    return @[
        @[ @"Signing expires", expiryText(profileExpiry(profile)) ],
        @[ @"Extension signing expires",
           extensionProfile ? expiryText(profileExpiry(extensionProfile)) : @"no readable extension profile" ],
        @[ @"Profile created", created ? dateText(created) : @"not in the profile" ],
        @[ @"Profile name", @"Cncord" ],
        @[ @"Owners", @"Noir · Cfno" ],
        @[ @"Entitled app ID",
           orNone([entitlements[@"application-identifier"] isKindOfClass:NSString.class]
                      ? entitlements[@"application-identifier"]
                      : nil) ],
        @[ @"Push entitlement (aps-environment)",
           orNone([entitlements[@"aps-environment"] isKindOfClass:NSString.class] ? entitlements[@"aps-environment"]
                                                                                    : nil) ],
        @[ @"Development signing (get-task-allow)",
           [entitlements[@"get-task-allow"] isKindOfClass:NSNumber.class]
               ? ([entitlements[@"get-task-allow"] boolValue] ? @"yes" : @"no")
               : @"not in the profile" ],
    ];
}

#pragma mark - Signing and battery, for the bundle

NSDictionary *CNSigningInfo(void)
{
    NSMutableDictionary *info = [NSMutableDictionary dictionary];
    info[@"appGroup"] = @(CNSignedAppGroup() != nil);

    NSDictionary *profile = profilePlist(appProfilePath());
    if (!profile) return info;

    // Never expose the signer/team name (personal data); owners are Noir and Cfno.
    info[@"team"] = @"Noir · Cfno";

    NSDate *expiry = profileExpiry(profile);
    if (expiry)
    {
        long days = (long)ceil([expiry timeIntervalSinceNow] / 86400.0);
        info[@"daysLeft"] = @(MAX(days, 0L));
    }

    // The tier, only where the profile settles it. Enterprise profiles provision every
    // device; development and ad hoc profiles list theirs. Between free and paid, the
    // profile's own lifetime is the tell: a free personal team gets 7 days, a paid
    // developer account a year. Anything else (a store profile, a signer that rewrote
    // the dates) stays unknown rather than guessed.
    NSDictionary *entitlements = [profile[@"Entitlements"] isKindOfClass:NSDictionary.class]
        ? profile[@"Entitlements"]
        : @{};
    NSDate *created = [profile[@"CreationDate"] isKindOfClass:NSDate.class] ? profile[@"CreationDate"] : nil;
    if ([profile[@"ProvisionsAllDevices"] boolValue])
    {
        info[@"tier"] = @"enterprise";
    }
    else if ([profile[@"ProvisionedDevices"] isKindOfClass:NSArray.class] && created && expiry)
    {
        NSTimeInterval lifetime = [expiry timeIntervalSinceDate:created];
        info[@"tier"] = lifetime <= 10 * 86400 ? @"free" : @"paid";
    }
    else if ([entitlements[@"get-task-allow"] boolValue] && created && expiry)
    {
        NSTimeInterval lifetime = [expiry timeIntervalSinceDate:created];
        info[@"tier"] = lifetime <= 10 * 86400 ? @"free" : @"paid";
    }
    return info;
}

NSDictionary *CNBatteryInfo(void)
{
    // UIDevice is main-thread state; the loader bridge calls handlers off it
    if (!NSThread.isMainThread)
    {
        __block NSDictionary *info;
        dispatch_sync(dispatch_get_main_queue(), ^{ info = CNBatteryInfo(); });
        return info;
    }
    UIDevice *device = UIDevice.currentDevice;
    // Left on once asked: the first read right after enabling can still report no level,
    // and the guard that asks polls. The system tracks the battery either way.
    device.batteryMonitoringEnabled = YES;
    NSMutableDictionary *info = [NSMutableDictionary dictionary];
    float level = device.batteryLevel;
    if (level >= 0) info[@"level"] = @(level);
    switch (device.batteryState)
    {
        case UIDeviceBatteryStateCharging:
        case UIDeviceBatteryStateFull:
            info[@"charging"] = @YES;
            break;
        case UIDeviceBatteryStateUnplugged:
            info[@"charging"] = @NO;
            break;
        case UIDeviceBatteryStateUnknown:
            break;
    }
    return info;
}

static NSArray<NSArray<NSString *> *> *broadcastRows(NSString **footer)
{
    NSString *appex = [NSBundle.mainBundle.builtInPlugInsPath stringByAppendingPathComponent:@"BroadcastUpload.appex"];
    BOOL appexThere = appex.length && [[NSFileManager defaultManager] fileExistsAtPath:appex];
    NSDictionary *info = appexThere
        ? [NSDictionary dictionaryWithContentsOfFile:[appex stringByAppendingPathComponent:@"Info.plist"]]
        : nil;
    NSString *provision = [appex stringByAppendingPathComponent:@"embedded.mobileprovision"];
    NSString *codeResources = [appex stringByAppendingPathComponent:@"_CodeSignature/CodeResources"];

    NSString *serverClass = objc_getClass("DCDBroadcastSocketServer") ? @"present" : @"MISSING in the app";
    NSString *connectionClass = objc_getClass("DCDBroadcastSocketConnection") ? @"present" : @"MISSING";
    NSString *handlerClass = objc_getClass("DCDSampleHandler")
        ? @"present"
        : @"not in the app process (it lives in the extension; only its absence there is a problem)";
    NSString *pickerClass = objc_getClass("RPSystemBroadcastPickerView") ? @"present" : @"MISSING in the app";

    *footer = @"A missing Discord class means this Discord renamed it and the hook for it never installed; the log "
              @"says which. Tap a row to copy it, or Copy for the whole report.";
    NSString *verdict;
    if (!appexThere) verdict = @"No broadcast extension in this install: re-install the full IPA (not dylib-only).";
    else if (!CNSignedAppGroup() && !CNBroadcastLinkKeyFound())
        verdict = @"Signer stripped the app group and no loopback key: streaming cannot reach the app. Re-sign keeping extensions/app group.";
    else if (!CNSignedAppGroup())
        verdict = @"No signed app group (common with free signing): streaming must use the loopback link below. If the extension event says could not reach the app, the app was not listening in time.";
    else verdict = @"App group present. Streaming still needs a real test: another account must see live screen + audio.";
    verdict = [@"ReplayKit extension path: " stringByAppendingString:verdict];
    return @[
        @[ @"Streaming verdict", verdict ],
        @[ @"BroadcastUpload.appex", appexThere ? appex : @"not in this install (PlugIns/BroadcastUpload.appex missing)" ],
        @[ @"Extension bundle ID", orNone([info[@"CFBundleIdentifier"] isKindOfClass:NSString.class]
                                               ? info[@"CFBundleIdentifier"]
                                               : nil) ],
        @[ @"Extension version", orNone([info[@"CFBundleShortVersionString"] isKindOfClass:NSString.class]
                                            ? info[@"CFBundleShortVersionString"]
                                            : nil) ],
        @[ @"embedded.mobileprovision", fileSize(provision) ],
        @[ @"_CodeSignature/CodeResources", fileSize(codeResources) ],
        @[ @"Loopback link key", CNBroadcastLinkKeyFound() ? @"found (derived from the signature files above)"
                                                            : @"none (no signature files to derive it from)" ],
        @[ @"Last app-side link event", statusText(NO) ],
        @[ @"Last extension-side link event", statusText(YES) ],
        @[ @"DCDBroadcastSocketServer", serverClass ],
        @[ @"DCDBroadcastSocketConnection", connectionClass ],
        @[ @"DCDSampleHandler", handlerClass ],
        @[ @"RPSystemBroadcastPickerView", pickerClass ],
    ];
}

/**
 * The iOS 27 ScreenCaptureKit path (ScreenCapture27.m), beside the ReplayKit extension path above. Both
 * verdicts are shown because they fail for different reasons: the extension path on signing/app-group, this
 * one on iOS version, the screen-recording entitlement, and — until Discord's broadcast socket protocol or
 * an in-process sample-buffer sink is found — on having nowhere to send the frames it captures.
 */
static NSArray<NSArray<NSString *> *> *screenCapture27Rows(NSString **footer)
{
    NSDictionary *status = CNScreenCapture27Status();
    id pickerAvailable = status[@"pickerAvailable"];
    id lastError = status[@"lastError"];
    id lastEvent = status[@"lastEvent"];
    id outputs = status[@"outputs"];
    id frameSize = status[@"lastFrameSize"];
    id lastFrameAt = status[@"lastFrameAt"];
    id startedAt = status[@"startedAt"];
    NSMutableArray<NSString *> *modes = [NSMutableArray array];
    for (id mode in status[@"backgroundModes"])
        if ([mode isKindOfClass:NSString.class]) [modes addObject:mode];
    BOOL modesReady = [modes containsObject:@"screen-capture"] && [modes containsObject:@"audio"];

    *footer = @"Off by default (cncord.stream.sckit.enabled): with it off, Discord's broadcast picker is "
              @"untouched on every iOS. On iOS 27+ with it on, tapping that picker presents the "
              @"ScreenCaptureKit picker instead, and cancelling returns to the ReplayKit picker. Captured "
              @"frames are counted here; they reach viewers only once a Discord sink exists (see verdict).";
    return @[
        @[ @"ScreenCaptureKit verdict", status[@"verdict"] ],
        @[ @"iOS version", status[@"iosVersion"] ],
        @[ @"ScreenCaptureKit available",
           [status[@"available"] boolValue] ? @"yes (iOS 27+, classes present, picker available)"
                                             : @"no (needs iOS 27+ and the ScreenCaptureKit classes)" ],
        @[ @"Picker isAvailable",
           [pickerAvailable isKindOfClass:NSNumber.class]
               ? ([pickerAvailable boolValue] ? @"yes" : @"NO — the system says the picker cannot be used here")
               : @"not reported by this iOS" ],
        @[ @"Path enabled (cncord.stream.sckit.enabled)",
           [status[@"enabled"] boolValue] ? @"YES — picker taps present the ScreenCaptureKit picker"
                                           : @"no (default; ReplayKit picker untouched)" ],
        @[ @"State", status[@"state"] ],
        @[ @"Last event", [lastEvent isKindOfClass:NSString.class] ? lastEvent : @"nothing yet" ],
        @[ @"Frames captured",
           [NSString stringWithFormat:@"%@ video, %@ audio buffers, %@ microphone buffers", status[@"videoFrames"],
                                      status[@"audioBuffers"], status[@"microphoneBuffers"]] ],
        @[ @"Outputs attached", [outputs isKindOfClass:NSString.class] ? outputs : @"none yet" ],
        @[ @"Last frame",
           [frameSize isKindOfClass:NSString.class]
               ? [NSString stringWithFormat:@"%@, %@", frameSize,
                                            [lastFrameAt isKindOfClass:NSDate.class] ? dateText(lastFrameAt)
                                                                                      : @"time unknown"]
               : @"no frame captured yet" ],
        @[ @"Capture started",
           [startedAt isKindOfClass:NSDate.class] ? dateText(startedAt) : @"not started in this process" ],
        @[ @"Last error", [lastError isKindOfClass:NSString.class] ? lastError : @"none" ],
        @[ @"com.apple.developer.screen-recording entitlement",
           [status[@"entitlement"] isEqualToString:@"present"]
               ? @"present in this signature"
               : ([status[@"entitlement"] isEqualToString:@"missing"]
                      ? @"MISSING — stripped by the signer or never granted; capture fails with -3803"
                      : @"could not be read from this signature") ],
        @[ @"NSScreenCaptureUsageDescription",
           [status[@"usageDescriptionPresent"] boolValue]
               ? @"present in Info.plist"
               : @"MISSING from Info.plist (ios/scripts/patch-info-plist.cjs adds it at build time)" ],
        @[ @"UIBackgroundModes",
           [NSString stringWithFormat:@"%@%@",
                                      modes.count ? [modes componentsJoinedByString:@", "] : @"none",
                                      modesReady ? @"" : @" — needs screen-capture and audio for this path"] ],
        @[ @"Discord frame sink",
           [status[@"sink"] isEqualToString:@"handler-registered"]
               ? @"a sample handler is registered; frames go to it"
               : @"none — captured-but-no-Discord-sink (no class here takes CMSampleBuffers for screen share; "
                 @"Discord's broadcast socket protocol is unknown)" ],
    ];
}

/** The two things people open this screen for, before the detail: can it share, and when does signing end */
static NSArray<NSArray<NSString *> *> *glanceRows(void)
{
    NSString *appex = [NSBundle.mainBundle.builtInPlugInsPath stringByAppendingPathComponent:@"BroadcastUpload.appex"];
    BOOL appexThere = appex.length && [[NSFileManager defaultManager] fileExistsAtPath:appex];
    NSDictionary *profile = profilePlist(appProfilePath());
    NSString *share = [NSString stringWithFormat:@"extension %@, loopback key %@, app group %@",
                                                 appexThere ? @"present" : @"MISSING",
                                                 CNBroadcastLinkKeyFound() ? @"found" : @"none",
                                                 CNSignedAppGroup() ?: @"none (loopback link carries the share)"];
    NSDictionary *sckit = CNScreenCapture27Status();
    NSString *sckitShare = [NSString stringWithFormat:@"%@, %@, state %@, %@ video frames (see ScreenCaptureKit "
                                                      @"section; frames have no Discord sink yet)",
                                                      [sckit[@"available"] boolValue] ? @"available" : @"unavailable",
                                                      [sckit[@"enabled"] boolValue] ? @"ENABLED" : @"off (default)",
                                                      sckit[@"state"], sckit[@"videoFrames"]];
    return @[
        @[ @"Owners", @"Noir · Cfno" ],
        @[ @"Screen sharing", share ],
        @[ @"Screen sharing (iOS 27 ScreenCaptureKit)", sckitShare ],
        @[ @"Last share event (extension)", statusText(YES) ],
        @[ @"Last share event (app)", statusText(NO) ],
        @[ @"Signing expires", profile ? expiryText(profileExpiry(profile))
                                        : @"no readable provisioning profile (see Signing below)" ],
    ];
}

#pragma mark - The screen

@interface CNDiagnosticsVC : UIViewController <UITableViewDelegate, UITableViewDataSource>
@property (nonatomic, strong) UITableView *tableView;
@property (nonatomic, strong) NSArray<NSDictionary *> *sections;
@end

@implementation CNDiagnosticsVC

- (void)viewDidLoad
{
    [super viewDidLoad];
    self.title = @"Diagnostics";
    self.view.backgroundColor = UIColor.systemGroupedBackgroundColor;
    self.navigationItem.rightBarButtonItem =
        [[UIBarButtonItem alloc] initWithTitle:@"Copy"
                                         style:UIBarButtonItemStylePlain
                                        target:self
                                        action:@selector(copyReport)];

    self.tableView = [[UITableView alloc] initWithFrame:self.view.bounds style:UITableViewStyleInsetGrouped];
    self.tableView.translatesAutoresizingMaskIntoConstraints = NO;
    self.tableView.delegate = self;
    self.tableView.dataSource = self;
    [self.view addSubview:self.tableView];
    [NSLayoutConstraint activateConstraints:@[
        [self.tableView.topAnchor constraintEqualToAnchor:self.view.safeAreaLayoutGuide.topAnchor],
        [self.tableView.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
        [self.tableView.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
        [self.tableView.bottomAnchor constraintEqualToAnchor:self.view.bottomAnchor],
    ]];
}

- (void)viewWillAppear:(BOOL)animated
{
    [super viewWillAppear:animated];
    // Read fresh every time it opens: a share attempt since the last look is the point of the screen
    NSString *versionFooter, *groupFooter, *broadcastFooter, *signingFooter, *screenCaptureFooter;
    NSArray *versions = versionRows(&versionFooter);
    NSArray *groups = appGroupRows(&groupFooter);
    NSArray *broadcast = broadcastRows(&broadcastFooter);
    NSArray *screenCapture = screenCapture27Rows(&screenCaptureFooter);
    NSArray *signing = signingRows(&signingFooter);
    self.sections = @[
        @{@"title" : @"At a glance", @"rows" : glanceRows()},
        @{@"title" : @"Screen sharing", @"rows" : broadcast, @"footer" : broadcastFooter ?: @""},
        @{@"title" : @"Screen sharing (iOS 27 ScreenCaptureKit)",
          @"rows" : screenCapture,
          @"footer" : screenCaptureFooter ?: @""},
        @{@"title" : @"Signing", @"rows" : signing, @"footer" : signingFooter ?: @""},
        @{@"title" : @"App", @"rows" : appRows()},
        @{@"title" : @"Cncord version", @"rows" : versions, @"footer" : versionFooter ?: @""},
        @{@"title" : @"App group", @"rows" : groups, @"footer" : groupFooter ?: @""},
    ];
    [self.tableView reloadData];
}

- (NSString *)reportText
{
    NSMutableString *report = [NSMutableString stringWithFormat:@"Cncord diagnostics (%@)\n", dateText([NSDate date])];
    for (NSDictionary *section in self.sections)
    {
        [report appendFormat:@"\n%@\n", section[@"title"]];
        for (NSArray<NSString *> *row in section[@"rows"])
            [report appendFormat:@"- %@: %@\n", row[0], row[1]];
    }
    return report;
}

- (void)copyReport
{
    UIPasteboard.generalPasteboard.string = [self reportText];
    CNHaptic(CNHapticSuccess);
    self.navigationItem.rightBarButtonItem.title = @"Copied";
    __weak CNDiagnosticsVC *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.5 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        weakSelf.navigationItem.rightBarButtonItem.title = @"Copy";
    });
}

- (NSInteger)numberOfSectionsInTableView:(UITableView *)tableView
{
    return (NSInteger)self.sections.count;
}

- (NSInteger)tableView:(UITableView *)tableView numberOfRowsInSection:(NSInteger)section
{
    return (NSInteger)[self.sections[(NSUInteger)section][@"rows"] count];
}

- (NSString *)tableView:(UITableView *)tableView titleForHeaderInSection:(NSInteger)section
{
    return self.sections[(NSUInteger)section][@"title"];
}

- (NSString *)tableView:(UITableView *)tableView titleForFooterInSection:(NSInteger)section
{
    return self.sections[(NSUInteger)section][@"footer"];
}

- (UITableViewCell *)tableView:(UITableView *)tableView cellForRowAtIndexPath:(NSIndexPath *)indexPath
{
    UITableViewCell *cell = [tableView dequeueReusableCellWithIdentifier:@"Diagnostic"];
    if (!cell)
        cell = [[UITableViewCell alloc] initWithStyle:UITableViewCellStyleDefault reuseIdentifier:@"Diagnostic"];
    NSArray<NSString *> *row = self.sections[(NSUInteger)indexPath.section][@"rows"][(NSUInteger)indexPath.row];

    UIListContentConfiguration *content = [UIListContentConfiguration valueCellConfiguration];
    content.text = row[0];
    content.secondaryText = row[1];
    content.prefersSideBySideTextAndSecondaryText = NO;
    content.textProperties.numberOfLines = 0;
    content.secondaryTextProperties.numberOfLines = 0;
    cell.contentConfiguration = content;
    cell.selectionStyle = UITableViewCellSelectionStyleDefault;
    return cell;
}

- (void)tableView:(UITableView *)tableView didSelectRowAtIndexPath:(NSIndexPath *)indexPath
{
    [tableView deselectRowAtIndexPath:indexPath animated:YES];
    NSArray<NSString *> *row = self.sections[(NSUInteger)indexPath.section][@"rows"][(NSUInteger)indexPath.row];
    UIPasteboard.generalPasteboard.string = [NSString stringWithFormat:@"%@: %@", row[0], row[1]];
    CNHaptic(CNHapticSelect);
}

@end

UIViewController *CNDiagnosticsViewController(void)
{
    return [CNDiagnosticsVC new];
}
