#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>

@class BunnySettingsViewController;

extern BOOL isJailbroken;

#ifdef __cplusplus
extern "C" {
#endif

BOOL        isSafeModeEnabled(void);
/** Plain Discord mode (/normal): the bundle, onboarding, Face ID lock, themes, fonts and caret all
 *  stay off and Discord opens as itself. Only this flag changes — settings and data are untouched,
 *  so /back cncord (or the shake recovery menu) restores Cncord exactly as it was. */
BOOL        CNPlainModeEnabled(void);
void        CNPlainModeSet(BOOL plain);
/** Watches the composer for "/back cncord" while plain (the bundle isn't loaded to run a command).
 *  Installed once from Tweak.xm; it does nothing outside plain mode. */
void        CNPlainModeInstallBackWatcher(void);
BOOL        restoreBundleFromBackup(void);
NSURL      *getDocumentsDirectory(void);
NSURL      *getPyoncordDirectory(void);
NSURL      *getBundleURL(void);
NSURL      *getBundleETagURL(void);
NSURL      *getBundleBackupURL(void);
UIColor    *hexToUIColor(id hex);
NSString   *getDeviceIdentifier(void);
UIViewController *topViewController(void);
void        showErrorAlert(NSString *title, NSString *message, void (^completion)(void));
void        reloadApp(UIViewController *viewController);
void        deletePlugins(void);
void        deleteThemes(void);
void        deleteAllData(UIViewController *presenter);
void        refetchBundle(UIViewController *presenter);
void        toggleSafeMode(void);
void        setCustomBundleURL(NSURL *url, UIViewController *presenter);
void        resetCustomBundleURL(UIViewController *presenter);
void        removeCachedBundle(void);
void        gracefulExit(UIViewController *presenter);
void        deletePluginsAndReload(UIViewController *presenter);
void        deleteThemesAndReload(UIViewController *presenter);
void        moveCachedBundleToBackup(void);
void        cleanupBundleBackup(void);
BOOL        isRNNewArchEnabled(void);
BOOL        isAppExtension(void);
BOOL        isHermesBytecode(NSData *data);
uint32_t    hermesBytecodeVersion(NSData *data);
BOOL        isSafeFileName(id name);
NSString   *fontFileExtension(NSString *url);
id          readJSONFile(NSURL *url);

#ifdef __cplusplus
}
#endif
