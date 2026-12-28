#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>

// ScreenCaptureKit screen capture for iOS 27+, where ReplayKit broadcast is deprecated.
//
// This is the second of two stream paths, and it is deliberately not the default:
//
//   iOS 12-26 (and iOS 27 by default): Discord's BroadcastUpload.appex streams frames to the app over the
//   app-group Unix socket, or the BroadcastLink loopback when the signer gave no shared group. That path is
//   untouched by anything in here.
//
//   iOS 27+ (opt-in): this module presents SCContentSharingPicker, builds an SCStream from the filter the
//   user picks, and receives screen/audio/microphone sample buffers in the app process.
//
// What this module does NOT do, because the piece it needs does not exist in this codebase: it does not get
// frames to viewers. Discord's screen-share sink is DCDBroadcastSocketServer's delegate receiving a
// DCDBroadcastSocketConnection; the extension then speaks Discord's proprietary protocol over that socket.
// That protocol is not documented anywhere in this tree and is not guessed at here. No class in this codebase
// accepts a CMSampleBuffer for screen share (searched: the only sink is the socket connection), so until
// either (a) the socket protocol is reverse-engineered well enough to speak it from the app process, or
// (b) an in-process Discord voice/video sink that takes CMSampleBuffers is found, captured frames are
// counted, reported in Diagnostics, and handed to a registered sample handler if one exists — nothing more.
// The status dictionary says "captured-but-no-Discord-sink" out loud rather than implying viewers see it.
//
// Everything ScreenCaptureKit is resolved at runtime (dlopen + NSClassFromString + objc_msgSend): the build
// SDK is iPhoneOS 14.5, which has no ScreenCaptureKit headers, and linking the framework would break every
// older iOS. Nothing here may import it or reference its symbols at link time.
//
// The path is off unless the user default below is YES. While off, the broadcast picker behaves exactly as
// before; while on (and only on iOS 27+ with the classes present), a transparent overlay on
// RPSystemBroadcastPickerView takes the tap and presents the ScreenCaptureKit picker instead. Cancelling
// that picker returns to Discord's sheet, where the ReplayKit picker is still there underneath.

/** User default that turns the iOS 27 ScreenCaptureKit path on. Default NO: ReplayKit stays the path. */
#define CN_SCREEN_CAPTURE_27_ENABLED_KEY @"cncord.stream.sckit.enabled"

// Forward-declared so includers need no CoreMedia import (and this header links nothing).
typedef struct __CMSampleBuffer *CMSampleBufferRef;

/** SCStreamOutputType values, as documented for ScreenCaptureKit. */
typedef NS_ENUM(NSInteger, CNScreenCapture27OutputType) {
    CNScreenCapture27OutputTypeScreen = 0,
    CNScreenCapture27OutputTypeAudio = 1,
    CNScreenCapture27OutputTypeMicrophone = 2,
};

/**
 * A sink for captured buffers, registered with CNScreenCapture27SetSampleHandler. Called on the capture
 * queue; the buffer is only valid for the duration of the call (retain it with CFRetain to keep it). This is
 * the bridge-ready seam: whoever finds or builds a real Discord sink registers here, and frames start
 * reaching it without this module changing. No handler is registered by default, and none exists in the tree.
 */
typedef void (*CNScreenCapture27SampleHandler)(CMSampleBufferRef sampleBuffer,
                                               CNScreenCapture27OutputType type, void *context);

@interface CNScreenCapture27 : NSObject

/** The one capture session. The picker observer and stream delegate have to outlive the stream. */
+ (instancetype)shared;

/**
 * Whether the ScreenCaptureKit path could run here at all: iOS 27+, not in an extension, the framework
 * loads, SCContentSharingPicker/SCStream/SCStreamConfiguration exist, and the picker does not report itself
 * unavailable. Says nothing about the entitlement or the Info.plist keys; status reports those separately,
 * because a signer stripping them is a different failure with a different fix.
 */
+ (BOOL)available;

/** Whether the user default above has the path turned on. Independent of availability. */
+ (BOOL)enabled;

/**
 * Presents the content-sharing picker. Returns NO without presenting when unavailable or already
 * presenting/capturing; the reason is in status (state/lastError) and the log. Main thread only in effect:
 * calls from elsewhere are moved to the main queue and still return YES if they were accepted.
 */
- (BOOL)start;

/** Stops the stream if one is running. Safe to call when idle. Counts and last error stay for Diagnostics. */
- (void)stop;

/**
 * Everything Diagnostics shows, read live: @{iosVersion, available, enabled, pickerAvailable (NSNumber or
 * NSNull when the class doesn't say), state, lastEvent, outputs, videoFrames, audioBuffers, microphoneBuffers, lastFrameSize
 * (@"1920x1080" or NSNull), lastFrameAt (NSDate or NSNull), startedAt (NSDate or NSNull), lastError
 * (NSString or NSNull), lastErrorCode (NSNumber or NSNull), entitlement (@"present"/@"missing"/@"unknown"),
 * usageDescriptionPresent, backgroundModes (NSArray of the modes the plist has), sink (@"none" or
 * @"handler-registered"), verdict}. The verdict is one honest sentence for the screen.
 */
- (NSDictionary *)status;

@end

#ifdef __cplusplus
extern "C" {
#endif

BOOL CNScreenCapture27Available(void);
BOOL CNScreenCapture27Enabled(void);
void CNScreenCapture27SetEnabled(BOOL enabled);
BOOL CNScreenCapture27Start(void);
void CNScreenCapture27Stop(void);
NSDictionary *CNScreenCapture27Status(void);

/** Registers (or with NULL, clears) the sample-buffer sink described above. */
void CNScreenCapture27SetSampleHandler(CNScreenCapture27SampleHandler handler, void *context);

/**
 * Called from the RPSystemBroadcastPickerView hook (Sideloading.x) when the picker joins a window. Installs
 * the tap overlay only when the path is enabled and available; otherwise does nothing and the picker is
 * exactly Discord's. Safe to call repeatedly on the same view.
 */
void CNInstallScreenCapture27Overlay(UIView *pickerView);

#ifdef __cplusplus
}
#endif
