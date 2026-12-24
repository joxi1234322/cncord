// The subscription screen (Sources/LicenseGate.m) as the settings page of the interface sees it

#import <Foundation/Foundation.h>

#ifdef __cplusplus
extern "C" {
#endif

/** The subscription: { state: active | expired | none | disabled, exp: unix seconds, daysLeft } */
NSDictionary *CNLicenseInfo(void);

/** What the interface needs to talk to the license server: { url, sub, device, vendor }, or nil without a subscription */
NSDictionary *CNLicenseAuth(void);

/** Opens the About screen over the app, to read */
void CNLicenseShowAbout(void);

/** Opens the key screen over the app, to add time with a new key while the subscription still runs */
void CNLicenseShowRenew(void);

#ifdef __cplusplus
}
#endif
