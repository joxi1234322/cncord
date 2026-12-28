#import "ScreenCapture27.h"

#import "Diagnostics.h"
#import "Logger.h"
#import "Utils.h"

#import <dlfcn.h>
#import <objc/message.h>
#import <objc/runtime.h>
#import <stdatomic.h>

// The iOS 27 ScreenCaptureKit path. See ScreenCapture27.h for the design and for what is missing before
// frames can reach viewers (Discord's broadcast socket protocol, or an in-process CMSampleBuffer sink;
// neither exists in this tree, and neither is faked here).
//
// Every ScreenCaptureKit class, selector and enum value below is resolved or assumed at runtime, never
// linked: the build SDK is iPhoneOS 14.5. The selectors and values are the documented ScreenCaptureKit ones
// (the framework is the same one macOS has had since 12.3, brought to iOS in 27):
//
//   SCContentSharingPicker: +sharedPicker (or +shared), +isAvailable, -addObserver:, -setConfiguration:,
//       -setIsActive:, -present
//   SCContentSharingPickerConfiguration: -setAllowedPickerModes: (single display = 1 << 3)
//   observer: -contentSharingPicker:didUpdateWithFilter:forStream:,
//       -contentSharingPickerStartDidFailWithError:, -contentSharingPicker:didCancelForStream:
//   SCStream: -initWithFilter:configuration:delegate:, -addStreamOutput:type:sampleHandlerQueue:error:,
//       -startCaptureWithCompletionHandler:, -stopCaptureWithCompletionHandler:
//   SCStreamConfiguration: width, height, minimumFrameInterval, queueDepth, showsCursor, capturesAudio,
//       captureMicrophone
//   output: -stream:didOutputSampleBuffer:ofType: with type 0 screen, 1 audio, 2 microphone
//   delegate: -stream:didStopWithError:
//   errors: SCStreamErrorDomain, -3803 is missingEntitlements
//
// Because none of that can be checked against an iOS 27 SDK here, every call is guarded by
// respondsToSelector and @try/@catch, a missing piece lands in status.lastError with its name, and the
// ReplayKit path is never touched unless the opt-in default is on. If a selector was renamed on iOS 27 the
// failure is a readable diagnostics line, not a crash and not a silently broken share button.

#define CN_SCKIT_FRAMEWORK "/System/Library/Frameworks/ScreenCaptureKit.framework/ScreenCaptureKit"
#define CN_SCKIT_ENTITLEMENT @"com.apple.developer.screen-recording"
// SCContentSharingPickerModeSingleDisplay
#define CN_SCKIT_PICKER_MODE_SINGLE_DISPLAY (1 << 3)
// SCStreamErrorMissingEntitlements
#define CN_SCKIT_ERROR_MISSING_ENTITLEMENTS (-3803)
#define CN_SCKIT_OVERLAY_TAG 0x434E27 // "CN'"

typedef struct {
    int64_t value;
    int32_t timescale;
    uint32_t flags; // CMTimeFlags; 1 = kCMTimeFlags_Valid
    int64_t epoch;
} CNCMTime;

#pragma mark - Runtime resolution

static void *loadFramework(const char *path)
{
    // dlopen caches by path, so calling this on every availability check is cheap after the first
    void *handle = dlopen(path, RTLD_LAZY | RTLD_LOCAL);
    if (!handle)
    {
        static BOOL logged;
        if (!logged)
        {
            logged = YES;
            BunnyLog(@"ScreenCaptureKit: %s did not load (%s); the iOS 27 path is unavailable here", path,
                     dlerror() ?: "no reason given");
        }
    }
    return handle;
}

static Class sckitClass(NSString *name)
{
    loadFramework(CN_SCKIT_FRAMEWORK);
    return NSClassFromString(name);
}

/** The size of a video buffer, through CoreMedia/CoreVideo looked up at runtime like everything else here */
static BOOL sampleBufferSize(CMSampleBufferRef buffer, long *width, long *height)
{
    typedef void *(*GetImageBuffer)(CMSampleBufferRef);
    typedef size_t (*GetDimension)(void *);
    static GetImageBuffer getImageBuffer;
    static GetDimension getWidth, getHeight;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        loadFramework("/System/Library/Frameworks/CoreMedia.framework/CoreMedia");
        loadFramework("/System/Library/Frameworks/CoreVideo.framework/CoreVideo");
        getImageBuffer = (GetImageBuffer)dlsym(RTLD_DEFAULT, "CMSampleBufferGetImageBuffer");
        getWidth = (GetDimension)dlsym(RTLD_DEFAULT, "CVPixelBufferGetWidth");
        getHeight = (GetDimension)dlsym(RTLD_DEFAULT, "CVPixelBufferGetHeight");
    });
    if (!buffer || !getImageBuffer || !getWidth || !getHeight) return NO;
    void *image = getImageBuffer(buffer);
    if (!image) return NO;
    *width = (long)getWidth(image);
    *height = (long)getHeight(image);
    return *width > 0 && *height > 0;
}

/**
 * Whether this install was signed with the screen-recording entitlement, read from our own entitlements the
 * way Sideloading.x reads the app group. @"present", @"missing", or @"unknown" when they can't be read at
 * all. A signer may strip it; when it does, capture fails with -3803 and this row is how Diagnostics tells
 * that apart from a picker or stream problem. Cached: entitlements do not change while the process runs.
 */
static NSString *screenRecordingEntitlement(void)
{
    static NSString *result;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        typedef struct __SecTask *SecTaskRef;
        SecTaskRef (*create)(CFAllocatorRef) =
            (SecTaskRef (*)(CFAllocatorRef))dlsym(RTLD_DEFAULT, "SecTaskCreateFromSelf");
        CFTypeRef (*copyValue)(SecTaskRef, CFStringRef, CFErrorRef *) =
            (CFTypeRef (*)(SecTaskRef, CFStringRef, CFErrorRef *))dlsym(RTLD_DEFAULT,
                                                                        "SecTaskCopyValueForEntitlement");
        if (!create || !copyValue)
        {
            result = @"unknown";
            return;
        }
        SecTaskRef task = create(kCFAllocatorDefault);
        if (!task)
        {
            result = @"unknown";
            return;
        }
        CFTypeRef raw = copyValue(task, (__bridge CFStringRef)CN_SCKIT_ENTITLEMENT, NULL);
        id value = raw ? CFBridgingRelease(raw) : nil;
        CFRelease(task);
        result = [value respondsToSelector:@selector(boolValue)] && [value boolValue] ? @"present" : @"missing";
        BunnyLog(@"ScreenCaptureKit: %@ entitlement %@", CN_SCKIT_ENTITLEMENT, result);
    });
    return result;
}

static NSString *describeError(NSError *error)
{
    if (!error) return nil;
    NSString *text = [NSString stringWithFormat:@"%@ %ld: %@", error.domain, (long)error.code,
                                                error.localizedDescription ?: @"no description"];
    if (error.code == CN_SCKIT_ERROR_MISSING_ENTITLEMENTS)
        text = [text stringByAppendingFormat:
                         @" — the %@ entitlement is not in this install's signature (the signer stripped it, "
                         @"or it was never granted); ScreenCaptureKit capture cannot start without it",
                         CN_SCKIT_ENTITLEMENT];
    return text;
}

#pragma mark - The session

@interface CNScreenCapture27 ()
@property (nonatomic, strong) id picker;  // SCContentSharingPicker, runtime-resolved
@property (nonatomic, strong) id stream;  // SCStream, runtime-resolved
@property (nonatomic, strong) dispatch_queue_t captureQueue;
@property (nonatomic, copy) NSString *state; // idle, presenting-picker, starting-stream, capturing, stopping, stopped, failed
@property (nonatomic, copy) NSString *lastEvent;
@property (nonatomic, copy) NSString *lastError;
@property (nonatomic, strong) NSNumber *lastErrorCode;
@property (nonatomic, strong) NSDate *startedAt;
@property (nonatomic, strong) NSDate *lastFrameAt;
@property (nonatomic, copy) NSString *outputs; // e.g. @"screen, audio" — what addStreamOutput accepted
@property (nonatomic) BOOL observerAdded;
@property (nonatomic) BOOL configurationApplied;
@property (nonatomic) BOOL retriedWithoutConfiguration;
- (void)setSampleHandler:(CNScreenCapture27SampleHandler)handler context:(void *)context;
- (void)overlayTapped:(id)sender;
@end

@implementation CNScreenCapture27 {
    _Atomic uint64_t _videoFrames;
    _Atomic uint64_t _audioBuffers;
    _Atomic uint64_t _microphoneBuffers;
    _Atomic long _lastFrameWidth;
    _Atomic long _lastFrameHeight;
    CNScreenCapture27SampleHandler _sampleHandler;
    void *_sampleHandlerContext;
}

+ (instancetype)shared
{
    static CNScreenCapture27 *shared;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{ shared = [CNScreenCapture27 new]; });
    return shared;
}

- (instancetype)init
{
    self = [super init];
    if (self)
    {
        _state = @"idle";
        _captureQueue = dispatch_queue_create("app.cncord.screencapture27", DISPATCH_QUEUE_SERIAL);
    }
    return self;
}

+ (BOOL)enabled
{
    return [NSUserDefaults.standardUserDefaults boolForKey:CN_SCREEN_CAPTURE_27_ENABLED_KEY];
}

+ (BOOL)available
{
    if (isAppExtension()) return NO; // capture lives in the app; the extension keeps the ReplayKit job
    NSOperatingSystemVersion version = NSProcessInfo.processInfo.operatingSystemVersion;
    if (version.majorVersion < 27) return NO;
    Class pickerClass = sckitClass(@"SCContentSharingPicker");
    if (!pickerClass || !sckitClass(@"SCStream") || !sckitClass(@"SCStreamConfiguration")) return NO;
    NSNumber *pickerAvailable = [self pickerAvailable];
    return !pickerAvailable || pickerAvailable.boolValue;
}

/** @YES/@NO when SCContentSharingPicker says, nil when this build of it has no isAvailable to ask */
+ (NSNumber *)pickerAvailable
{
    Class pickerClass = sckitClass(@"SCContentSharingPicker");
    if (!pickerClass || ![pickerClass respondsToSelector:@selector(isAvailable)]) return nil;
    @try
    {
        BOOL available = ((BOOL (*)(id, SEL))objc_msgSend)(pickerClass, @selector(isAvailable));
        return @(available);
    }
    @catch (NSException *exception)
    {
        BunnyLog(@"ScreenCaptureKit: +[SCContentSharingPicker isAvailable] threw %@ (%@)", exception.name,
                 exception.reason);
        return nil;
    }
}

#pragma mark State bookkeeping (call with @synchronized(self) held, or accept a benign race on a log line)

- (void)recordEvent:(NSString *)event detail:(NSString *)detail
{
    @synchronized(self)
    {
        self.lastEvent = detail.length ? [NSString stringWithFormat:@"%@ — %@", event, detail] : event;
    }
    BunnyLog(@"ScreenCaptureKit: %@%@", event, detail.length ? [NSString stringWithFormat:@" (%@)", detail] : @"");
    CNRecordBroadcastStatus([@"sckit " stringByAppendingString:event], detail);
}

- (void)failWithError:(NSError *)error event:(NSString *)event
{
    if (!error)
    {
        [self failWithReason:@"failed with no error given" event:event];
        return;
    }
    @synchronized(self)
    {
        self.state = @"failed";
        self.lastError = describeError(error);
        self.lastErrorCode = @(error.code);
        self.stream = nil;
    }
    [self recordEvent:event detail:describeError(error)];
}

- (void)failWithReason:(NSString *)reason event:(NSString *)event
{
    @synchronized(self)
    {
        self.state = @"failed";
        self.lastError = reason;
        self.lastErrorCode = nil;
        self.stream = nil;
    }
    [self recordEvent:event detail:reason];
}

#pragma mark Start: the picker

- (BOOL)start
{
    if (!NSThread.isMainThread)
    {
        // The picker is UI; accept the call and present from the main queue
        dispatch_async(dispatch_get_main_queue(), ^{ [self start]; });
        return YES;
    }
    @synchronized(self)
    {
        if ([self.state isEqualToString:@"presenting-picker"] || [self.state isEqualToString:@"starting-stream"] ||
            [self.state isEqualToString:@"capturing"])
        {
            BunnyLog(@"ScreenCaptureKit: start ignored, already %@", self.state);
            return NO;
        }
    }
    if (![CNScreenCapture27 available])
    {
        NSOperatingSystemVersion version = NSProcessInfo.processInfo.operatingSystemVersion;
        NSString *reason = version.majorVersion < 27
            ? [NSString stringWithFormat:@"iOS %ld has no ScreenCaptureKit capture; it needs iOS 27+",
                                         (long)version.majorVersion]
            : @"ScreenCaptureKit classes are missing or the picker reports itself unavailable on this iOS";
        @synchronized(self)
        {
            self.lastError = reason;
            self.lastErrorCode = nil;
        }
        [self recordEvent:@"not started" detail:reason];
        return NO;
    }

    Class pickerClass = sckitClass(@"SCContentSharingPicker");
    id picker = nil;
    @try
    {
        if ([pickerClass respondsToSelector:@selector(sharedPicker)])
            picker = ((id (*)(id, SEL))objc_msgSend)(pickerClass, @selector(sharedPicker));
        else if ([pickerClass respondsToSelector:@selector(shared)])
            picker = ((id (*)(id, SEL))objc_msgSend)(pickerClass, @selector(shared));
    }
    @catch (NSException *exception)
    {
        [self failWithReason:[NSString stringWithFormat:@"getting the shared picker threw %@ (%@)", exception.name,
                                                        exception.reason]
                       event:@"picker failed"];
        return NO;
    }
    if (!picker)
    {
        [self failWithReason:@"SCContentSharingPicker has neither +sharedPicker nor +shared in this iOS"
                       event:@"picker failed"];
        return NO;
    }
    if (![picker respondsToSelector:@selector(present)] || ![picker respondsToSelector:@selector(addObserver:)])
    {
        [self failWithReason:@"SCContentSharingPicker does not answer present/addObserver: in this iOS"
                       event:@"picker failed"];
        return NO;
    }

    @synchronized(self)
    {
        self.picker = picker;
        self.state = @"presenting-picker";
        self.lastError = nil;
        self.lastErrorCode = nil;
        self.retriedWithoutConfiguration = NO;
    }
    [self presentPicker];
    return YES;
}

/** Observer, full-display configuration, active, present. Also the retry path, without the configuration. */
- (void)presentPicker
{
    id picker;
    BOOL withConfiguration;
    @synchronized(self)
    {
        picker = self.picker;
        withConfiguration = !self.retriedWithoutConfiguration;
    }
    @try
    {
        if (!self.observerAdded)
        {
            ((void (*)(id, SEL, id))objc_msgSend)(picker, @selector(addObserver:), self);
            self.observerAdded = YES;
        }
        if ([picker respondsToSelector:@selector(setConfiguration:)])
        {
            id configuration = nil;
            Class configurationClass = withConfiguration ? sckitClass(@"SCContentSharingPickerConfiguration") : nil;
            if (configurationClass && [configurationClass instancesRespondToSelector:@selector(setAllowedPickerModes:)])
            {
                configuration = [configurationClass new];
                ((void (*)(id, SEL, NSUInteger))objc_msgSend)(configuration, @selector(setAllowedPickerModes:),
                                                              (NSUInteger)CN_SCKIT_PICKER_MODE_SINGLE_DISPLAY);
            }
            ((void (*)(id, SEL, id))objc_msgSend)(picker, @selector(setConfiguration:), configuration);
            @synchronized(self) { self.configurationApplied = configuration != nil; }
        }
        if ([picker respondsToSelector:@selector(setIsActive:)])
            ((void (*)(id, SEL, BOOL))objc_msgSend)(picker, @selector(setIsActive:), YES);
        ((void (*)(id, SEL))objc_msgSend)(picker, @selector(present));
    }
    @catch (NSException *exception)
    {
        [self failWithReason:[NSString stringWithFormat:@"presenting the picker threw %@ (%@)", exception.name,
                                                        exception.reason]
                       event:@"picker failed"];
        return;
    }
    [self recordEvent:@"picker presented"
               detail:self.configurationApplied ? @"full display" : @"default picker configuration"];
}

#pragma mark Picker observer (SCContentSharingPickerObserver, by selector name only)

- (void)contentSharingPicker:(id)picker didUpdateWithFilter:(id)filter forStream:(id)stream
{
    [self beginStreamWithFilter:filter];
}

- (void)contentSharingPicker:(id)picker didUpdateWithFilter:(id)filter
{
    [self beginStreamWithFilter:filter];
}

- (void)contentSharingPickerStartDidFailWithError:(NSError *)error
{
    BOOL retry;
    @synchronized(self)
    {
        retry = self.configurationApplied && !self.retriedWithoutConfiguration;
        if (retry)
        {
            // The full-display mode value is the one assumed constant in the picker setup; if the picker
            // refused to start with it, one retry with the system default configuration tells that apart
            // from a real failure (entitlement, no display) instead of giving up on a guess.
            self.retriedWithoutConfiguration = YES;
            self.state = @"presenting-picker";
        }
    }
    if (retry)
    {
        [self recordEvent:@"picker start failed, retrying without configuration" detail:describeError(error)];
        dispatch_async(dispatch_get_main_queue(), ^{ [self presentPicker]; });
        return;
    }
    [self failWithError:error event:@"picker start failed"];
}

- (void)contentSharingPicker:(id)picker didCancelForStream:(id)stream
{
    [self pickerCancelled];
}

- (void)contentSharingPickerDidCancel:(id)picker
{
    [self pickerCancelled];
}

- (void)pickerCancelled
{
    @synchronized(self)
    {
        if ([self.state isEqualToString:@"presenting-picker"]) self.state = @"idle";
        self.lastError = nil;
        self.lastErrorCode = nil;
    }
    [self setPickerActive:NO];
    // Cancelling is not a failure: Discord's sheet is still up with the ReplayKit picker in it
    [self recordEvent:@"picker cancelled" detail:@"the ReplayKit picker is still there to use instead"];
}

- (void)setPickerActive:(BOOL)active
{
    id picker;
    @synchronized(self) { picker = self.picker; }
    if ([picker respondsToSelector:@selector(setIsActive:)])
    {
        @try
        {
            ((void (*)(id, SEL, BOOL))objc_msgSend)(picker, @selector(setIsActive:), active);
        }
        @catch (NSException *exception)
        {
            BunnyLog(@"ScreenCaptureKit: setIsActive:%d threw %@ (%@)", active, exception.name, exception.reason);
        }
    }
}

#pragma mark The stream

- (id)streamConfigurationForFilter:(id)filter
{
    Class configurationClass = sckitClass(@"SCStreamConfiguration");
    id configuration = [configurationClass new];
    if (!configuration) return nil;

    // The picked content's size in points, at the screen's scale, capped at 1080p on the long edge and
    // made even (encoders want even dimensions). contentRect is the documented SCContentFilter property;
    // the screen's bounds stand in when the filter doesn't answer it.
    CGSize points = CGSizeZero;
    if ([filter respondsToSelector:@selector(contentRect)])
    {
        @try
        {
            points = ((CGRect (*)(id, SEL))objc_msgSend)(filter, @selector(contentRect)).size;
        }
        @catch (NSException *exception)
        {
            BunnyLog(@"ScreenCaptureKit: filter contentRect threw %@ (%@)", exception.name, exception.reason);
        }
    }
    if (points.width < 2 || points.height < 2) points = UIScreen.mainScreen.bounds.size;
    CGFloat scale = UIScreen.mainScreen.scale ?: 1;
    CGFloat width = points.width * scale, height = points.height * scale;
    CGFloat longest = MAX(width, height);
    if (longest > 1920)
    {
        width = width * 1920 / longest;
        height = height * 1920 / longest;
    }
    long pixelWidth = MAX(2, (long)llround(width) & ~1L);
    long pixelHeight = MAX(2, (long)llround(height) & ~1L);

    @try
    {
        if ([configuration respondsToSelector:@selector(setWidth:)])
            ((void (*)(id, SEL, NSInteger))objc_msgSend)(configuration, @selector(setWidth:), pixelWidth);
        if ([configuration respondsToSelector:@selector(setHeight:)])
            ((void (*)(id, SEL, NSInteger))objc_msgSend)(configuration, @selector(setHeight:), pixelHeight);
        if ([configuration respondsToSelector:@selector(setMinimumFrameInterval:)])
        {
            CNCMTime interval = {1, 30, 1, 0}; // 30 fps: what Discord screen share runs at, and kind to the battery
            ((void (*)(id, SEL, CNCMTime))objc_msgSend)(configuration, @selector(setMinimumFrameInterval:),
                                                        interval);
        }
        if ([configuration respondsToSelector:@selector(setQueueDepth:)])
            ((void (*)(id, SEL, NSInteger))objc_msgSend)(configuration, @selector(setQueueDepth:), 5);
        if ([configuration respondsToSelector:@selector(setShowsCursor:)])
            ((void (*)(id, SEL, BOOL))objc_msgSend)(configuration, @selector(setShowsCursor:), YES);
        // Audio and microphone are asked for so their outputs below can exist; a configuration that
        // doesn't know these setters simply captures screen only, and the outputs say so in status.
        if ([configuration respondsToSelector:@selector(setCapturesAudio:)])
            ((void (*)(id, SEL, BOOL))objc_msgSend)(configuration, @selector(setCapturesAudio:), YES);
        if ([configuration respondsToSelector:@selector(setCaptureMicrophone:)])
            ((void (*)(id, SEL, BOOL))objc_msgSend)(configuration, @selector(setCaptureMicrophone:), YES);
    }
    @catch (NSException *exception)
    {
        BunnyLog(@"ScreenCaptureKit: configuring the stream threw %@ (%@); continuing with what took",
                 exception.name, exception.reason);
    }
    BunnyLog(@"ScreenCaptureKit: stream configured at %ldx%ld", pixelWidth, pixelHeight);
    return configuration;
}

- (void)beginStreamWithFilter:(id)filter
{
    if (!filter)
    {
        [self failWithReason:@"the picker handed over no content filter" event:@"stream failed"];
        return;
    }
    // A new pick while capturing replaces the stream; counts keep running for the session
    [self stopStreamKeepingState:NO];

    Class streamClass = sckitClass(@"SCStream");
    id configuration = [self streamConfigurationForFilter:filter];
    id stream = nil;
    @try
    {
        if ([streamClass instancesRespondToSelector:@selector(initWithFilter:configuration:delegate:)])
            stream = ((id (*)(id, SEL, id, id, id))objc_msgSend)([streamClass alloc],
                                                                  @selector(initWithFilter:configuration:delegate:),
                                                                  filter, configuration, self);
    }
    @catch (NSException *exception)
    {
        [self failWithReason:[NSString stringWithFormat:@"creating SCStream threw %@ (%@)", exception.name,
                                                        exception.reason]
                       event:@"stream failed"];
        return;
    }
    if (!stream)
    {
        [self failWithReason:@"SCStream initWithFilter:configuration:delegate: is missing or gave nil"
                       event:@"stream failed"];
        return;
    }

    // Screen output is the point; audio/microphone failing to attach is reported, not fatal
    NSMutableArray<NSString *> *outputs = [NSMutableArray array];
    struct {
        NSInteger type;
        NSString *name;
        BOOL required;
    } wanted[] = {
        {CNScreenCapture27OutputTypeScreen, @"screen", YES},
        {CNScreenCapture27OutputTypeAudio, @"audio", NO},
        {CNScreenCapture27OutputTypeMicrophone, @"microphone", NO},
    };
    for (NSUInteger i = 0; i < sizeof(wanted) / sizeof(wanted[0]); i++)
    {
        NSError *error = nil;
        BOOL added = NO;
        @try
        {
            if ([stream respondsToSelector:@selector(addStreamOutput:type:sampleHandlerQueue:error:)])
                added = ((BOOL (*)(id, SEL, id, NSInteger, dispatch_queue_t, NSError **))objc_msgSend)(
                    stream, @selector(addStreamOutput:type:sampleHandlerQueue:error:), self, wanted[i].type,
                    self.captureQueue, &error);
            else
                error = [NSError errorWithDomain:@"app.cncord.screencapture27"
                                            code:1
                                        userInfo:@{NSLocalizedDescriptionKey :
                                                       @"SCStream has no addStreamOutput:type:sampleHandlerQueue:error:"}];
        }
        @catch (NSException *exception)
        {
            error = [NSError errorWithDomain:@"app.cncord.screencapture27"
                                        code:2
                                    userInfo:@{NSLocalizedDescriptionKey :
                                                   [NSString stringWithFormat:@"addStreamOutput threw %@ (%@)",
                                                                              exception.name, exception.reason]}];
        }
        if (added)
        {
            [outputs addObject:wanted[i].name];
        }
        else if (wanted[i].required)
        {
            [self failWithError:error ?: [NSError errorWithDomain:@"app.cncord.screencapture27" code:3 userInfo:nil]
                          event:@"stream failed"];
            return;
        }
        else
        {
            BunnyLog(@"ScreenCaptureKit: %@ output did not attach (%@); capturing without it", wanted[i].name,
                     describeError(error));
        }
    }

    @synchronized(self)
    {
        self.stream = stream;
        self.outputs = [outputs componentsJoinedByString:@", "];
        self.state = @"starting-stream";
        self.lastError = nil;
        self.lastErrorCode = nil;
    }

    void (^started)(NSError *) = ^(NSError *error) {
        @synchronized(self)
        {
            if (self.stream != stream) return; // a newer pick replaced this stream while it started
        }
        if (error)
        {
            [self failWithError:error event:@"capture failed to start"];
            return;
        }
        @synchronized(self)
        {
            self.state = @"capturing";
            self.startedAt = [NSDate date];
        }
        BOOL sink = NO;
        @synchronized(self) { sink = self->_sampleHandler != NULL; }
        [self recordEvent:@"capturing"
                   detail:sink ? @"frames go to the registered sample handler"
                               : @"captured-but-no-Discord-sink: frames are counted, viewers see nothing yet"];
    };
    @try
    {
        if ([stream respondsToSelector:@selector(startCaptureWithCompletionHandler:)])
            ((void (*)(id, SEL, void (^)(NSError *)))objc_msgSend)(
                stream, @selector(startCaptureWithCompletionHandler:), started);
        else if ([stream respondsToSelector:@selector(startCapture)])
        {
            ((void (*)(id, SEL))objc_msgSend)(stream, @selector(startCapture));
            started(nil);
        }
        else
        {
            [self failWithReason:@"SCStream has neither startCaptureWithCompletionHandler: nor startCapture"
                           event:@"stream failed"];
        }
    }
    @catch (NSException *exception)
    {
        [self failWithReason:[NSString stringWithFormat:@"starting capture threw %@ (%@)", exception.name,
                                                        exception.reason]
                       event:@"stream failed"];
    }
}

- (void)stop
{
    [self stopStreamKeepingState:YES];
    [self setPickerActive:NO];
}

- (void)stopStreamKeepingState:(BOOL)reportState
{
    id stream;
    @synchronized(self)
    {
        stream = self.stream;
        self.stream = nil;
        if (stream && reportState) self.state = @"stopping";
    }
    if (!stream)
    {
        if (reportState)
            @synchronized(self)
            {
                if (![self.state isEqualToString:@"failed"]) self.state = @"stopped";
            }
        return;
    }
    void (^stopped)(NSError *) = ^(NSError *error) {
        @synchronized(self)
        {
            if (self.stream && self.stream != stream) return; // superseded; the new stream owns the state
        }
        if (reportState)
        {
            @synchronized(self)
            {
                self.state = error ? @"failed" : @"stopped";
                if (error)
                {
                    self.lastError = describeError(error);
                    self.lastErrorCode = @(error.code);
                }
            }
            [self recordEvent:error ? @"stop failed" : @"stopped"
                       detail:error ? describeError(error)
                                    : [NSString stringWithFormat:@"%llu video frames captured",
                                                                 (unsigned long long)atomic_load(&self->_videoFrames)]];
        }
    };
    @try
    {
        if ([stream respondsToSelector:@selector(stopCaptureWithCompletionHandler:)])
            ((void (*)(id, SEL, void (^)(NSError *)))objc_msgSend)(
                stream, @selector(stopCaptureWithCompletionHandler:), stopped);
        else if ([stream respondsToSelector:@selector(stopCapture)])
        {
            ((void (*)(id, SEL))objc_msgSend)(stream, @selector(stopCapture));
            stopped(nil);
        }
        else
        {
            stopped(nil); // releasing our reference is all that is left to do
        }
    }
    @catch (NSException *exception)
    {
        BunnyLog(@"ScreenCaptureKit: stopping capture threw %@ (%@)", exception.name, exception.reason);
        stopped(nil);
    }
}

#pragma mark Stream output and delegate (by selector name only)

- (void)stream:(id)stream didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer ofType:(NSInteger)type
{
    switch (type)
    {
        case CNScreenCapture27OutputTypeScreen:
        {
            uint64_t frames = atomic_fetch_add(&_videoFrames, 1) + 1;
            long width = 0, height = 0;
            if (sampleBufferSize(sampleBuffer, &width, &height))
            {
                atomic_store(&_lastFrameWidth, width);
                atomic_store(&_lastFrameHeight, height);
            }
            if (frames == 1)
                [self recordEvent:@"first frame captured"
                           detail:width ? [NSString stringWithFormat:@"%ldx%ld", width, height]
                                        : @"size unreadable"];
            // A date per frame is waste; Diagnostics only needs "recently"
            if (frames % 30 == 1)
                @synchronized(self) { self.lastFrameAt = [NSDate date]; }
            break;
        }
        case CNScreenCapture27OutputTypeAudio:
            atomic_fetch_add(&_audioBuffers, 1);
            break;
        case CNScreenCapture27OutputTypeMicrophone:
            atomic_fetch_add(&_microphoneBuffers, 1);
            break;
        default:
            break;
    }

    CNScreenCapture27SampleHandler handler;
    void *context;
    @synchronized(self)
    {
        handler = _sampleHandler;
        context = _sampleHandlerContext;
    }
    if (handler) handler(sampleBuffer, (CNScreenCapture27OutputType)type, context);
}

- (void)stream:(id)stream didStopWithError:(NSError *)error
{
    @synchronized(self)
    {
        if (self.stream && self.stream != stream) return; // an old stream stopping late
        self.stream = nil;
    }
    if (error)
        [self failWithError:error event:@"capture stopped with error"];
    else
    {
        @synchronized(self) { self.state = @"stopped"; }
        [self recordEvent:@"capture stopped" detail:nil];
    }
}

#pragma mark Sink registration

- (void)setSampleHandler:(CNScreenCapture27SampleHandler)handler context:(void *)context
{
    @synchronized(self)
    {
        _sampleHandler = handler;
        _sampleHandlerContext = context;
    }
    BunnyLog(@"ScreenCaptureKit: sample handler %@", handler ? @"registered (frames have a sink now)"
                                                             : @"cleared (captured-but-no-Discord-sink again)");
}

#pragma mark Status

- (NSDictionary *)status
{
    NSOperatingSystemVersion version = NSProcessInfo.processInfo.operatingSystemVersion;
    BOOL available = [CNScreenCapture27 available];
    BOOL enabled = [CNScreenCapture27 enabled];
    uint64_t frames = atomic_load(&_videoFrames);
    long width = atomic_load(&_lastFrameWidth), height = atomic_load(&_lastFrameHeight);

    NSString *state, *lastEvent, *lastError, *outputs;
    NSNumber *lastErrorCode;
    NSDate *startedAt, *lastFrameAt;
    BOOL sink;
    @synchronized(self)
    {
        state = self.state;
        lastEvent = self.lastEvent;
        lastError = self.lastError;
        lastErrorCode = self.lastErrorCode;
        startedAt = self.startedAt;
        lastFrameAt = self.lastFrameAt;
        outputs = self.outputs;
        sink = _sampleHandler != NULL;
    }

    NSDictionary *info = NSBundle.mainBundle.infoDictionary;
    NSString *usage = info[@"NSScreenCaptureUsageDescription"];
    NSArray *modes = [info[@"UIBackgroundModes"] isKindOfClass:NSArray.class] ? info[@"UIBackgroundModes"] : @[];
    NSString *entitlement = screenRecordingEntitlement();

    NSString *verdict;
    if (version.majorVersion < 27)
        verdict = [NSString stringWithFormat:@"iOS %ld: ScreenCaptureKit capture needs iOS 27+. The "
                                             @"BroadcastUpload extension path above is the stream path here.",
                                             (long)version.majorVersion];
    else if (!available)
        verdict = @"iOS 27+, but ScreenCaptureKit is not usable in this install (classes missing or picker "
                  @"unavailable). The ReplayKit extension path above is the fallback.";
    else if ([state isEqualToString:@"capturing"] && frames > 0 && !sink)
        verdict = [NSString stringWithFormat:
                               @"Capturing %llu frames in the app, but captured-but-no-Discord-sink: no class "
                               @"here takes CMSampleBuffers for screen share and Discord's broadcast socket "
                               @"protocol is unknown, so viewers see nothing from this path yet.",
                               (unsigned long long)frames];
    else if ([state isEqualToString:@"capturing"])
        verdict = sink ? @"Capturing, and frames go to the registered sample handler."
                       : @"Capturing; waiting for the first frame.";
    else if (lastErrorCode.integerValue == CN_SCKIT_ERROR_MISSING_ENTITLEMENTS ||
             [entitlement isEqualToString:@"missing"])
        verdict = [NSString stringWithFormat:
                               @"The %@ entitlement is missing from this signature, so capture will fail with "
                               @"-3803. The signer has to grant and keep it; until then the ReplayKit path "
                               @"above is the one that can work.",
                               CN_SCKIT_ENTITLEMENT];
    else if (!enabled)
        verdict = @"Available but off (default). The ReplayKit picker is untouched. Turn on "
                  @"cncord.stream.sckit.enabled to test capture; frames still have no Discord sink.";
    else
        verdict = @"Enabled and available. Tapping Discord's broadcast picker presents the ScreenCaptureKit "
                  @"picker instead; cancelling returns to the ReplayKit picker.";

    return @{
        @"iosVersion" : [NSString stringWithFormat:@"%ld.%ld.%ld", (long)version.majorVersion,
                                                   (long)version.minorVersion, (long)version.patchVersion],
        @"available" : @(available),
        @"enabled" : @(enabled),
        @"pickerAvailable" : [CNScreenCapture27 pickerAvailable] ?: (id)NSNull.null,
        @"state" : state ?: @"idle",
        @"lastEvent" : lastEvent ?: (id)NSNull.null,
        @"videoFrames" : @(frames),
        @"audioBuffers" : @(atomic_load(&_audioBuffers)),
        @"microphoneBuffers" : @(atomic_load(&_microphoneBuffers)),
        @"outputs" : outputs ?: (id)NSNull.null,
        @"lastFrameSize" : width > 0 ? [NSString stringWithFormat:@"%ldx%ld", width, height] : (id)NSNull.null,
        @"lastFrameAt" : lastFrameAt ?: (id)NSNull.null,
        @"startedAt" : startedAt ?: (id)NSNull.null,
        @"lastError" : lastError ?: (id)NSNull.null,
        @"lastErrorCode" : lastErrorCode ?: (id)NSNull.null,
        @"entitlement" : entitlement,
        @"usageDescriptionPresent" : @((BOOL)([usage isKindOfClass:NSString.class] && usage.length > 0)),
        @"backgroundModes" : modes,
        @"sink" : sink ? @"handler-registered" : @"none",
        @"verdict" : verdict,
    };
}

#pragma mark Picker overlay

- (void)overlayTapped:(id)sender
{
    [self recordEvent:@"broadcast picker tap taken by ScreenCaptureKit"
               detail:@"cncord.stream.sckit.enabled is on"];
    [self start];
}

@end

#pragma mark - C interface

BOOL CNScreenCapture27Available(void)
{
    return [CNScreenCapture27 available];
}

BOOL CNScreenCapture27Enabled(void)
{
    return [CNScreenCapture27 enabled];
}

void CNScreenCapture27SetEnabled(BOOL enabled)
{
    [NSUserDefaults.standardUserDefaults setBool:enabled forKey:CN_SCREEN_CAPTURE_27_ENABLED_KEY];
    BunnyLog(@"ScreenCaptureKit: path turned %@", enabled ? @"ON (picker taps present the SCKit picker on iOS 27+)"
                                                         : @"off (ReplayKit picker untouched)");
    if (!enabled) [CNScreenCapture27.shared stop];
}

BOOL CNScreenCapture27Start(void)
{
    return [CNScreenCapture27.shared start];
}

void CNScreenCapture27Stop(void)
{
    [CNScreenCapture27.shared stop];
}

NSDictionary *CNScreenCapture27Status(void)
{
    return [CNScreenCapture27.shared status];
}

void CNScreenCapture27SetSampleHandler(CNScreenCapture27SampleHandler handler, void *context)
{
    [CNScreenCapture27.shared setSampleHandler:handler context:context];
}

void CNInstallScreenCapture27Overlay(UIView *pickerView)
{
    if (!pickerView) return;
    UIView *existing = [pickerView viewWithTag:CN_SCKIT_OVERLAY_TAG];
    if (!CNScreenCapture27Enabled() || !CNScreenCapture27Available() || !pickerView.window)
    {
        // Off (the default), unavailable, or leaving the window: the picker is exactly Discord's
        [existing removeFromSuperview];
        return;
    }
    if (existing) return;
    UIButton *overlay = [UIButton buttonWithType:UIButtonTypeCustom];
    overlay.tag = CN_SCKIT_OVERLAY_TAG;
    overlay.frame = pickerView.bounds;
    overlay.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    overlay.backgroundColor = UIColor.clearColor;
    overlay.accessibilityLabel = @"Share screen with ScreenCaptureKit (Cncord test path)";
    [overlay addTarget:CNScreenCapture27.shared
                  action:@selector(overlayTapped:)
        forControlEvents:UIControlEventTouchUpInside];
    [pickerView addSubview:overlay];
    BunnyLog(@"ScreenCaptureKit: tap overlay installed on the broadcast picker (enabled + iOS 27+)");
}
