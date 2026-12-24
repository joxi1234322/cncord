// The look of Cncord's own screens: one palette that follows light and dark, and the app icon.
// Shared by the subscription screens (Sources/LicenseGate.m) and the Face ID lock (Sources/Extras.m).

#import <UIKit/UIKit.h>

static inline UIColor *CNDynamic(UIColor *dark, UIColor *light)
{
    return [UIColor colorWithDynamicProvider:^UIColor *(UITraitCollection *traits) {
        return traits.userInterfaceStyle == UIUserInterfaceStyleDark ? dark : light;
    }];
}

static inline UIColor *CNAccent(void)
{
    return [UIColor colorWithRed:0.35 green:0.40 blue:0.95 alpha:1];
}

static inline UIColor *CNScreenBackground(void)
{
    return CNDynamic([UIColor colorWithRed:0.043 green:0.043 blue:0.063 alpha:1], [UIColor colorWithRed:0.945 green:0.948 blue:0.970 alpha:1]);
}

static inline UIColor *CNCardFill(void)
{
    return CNDynamic([UIColor colorWithRed:0.10 green:0.10 blue:0.14 alpha:1], UIColor.whiteColor);
}

static inline UIColor *CNText(void)
{
    return CNDynamic(UIColor.whiteColor, [UIColor colorWithWhite:0.08 alpha:1]);
}

static inline UIColor *CNTextDim(void)
{
    return CNDynamic([UIColor colorWithWhite:1 alpha:0.62], [UIColor colorWithWhite:0 alpha:0.58]);
}

static inline UIColor *CNTextFaint(void)
{
    return CNDynamic([UIColor colorWithWhite:1 alpha:0.40], [UIColor colorWithWhite:0 alpha:0.40]);
}

static inline UIColor *CNFill(void)
{
    return CNDynamic([UIColor colorWithWhite:1 alpha:0.08], [UIColor colorWithWhite:0 alpha:0.05]);
}

static inline UIColor *CNError(void)
{
    return CNDynamic([UIColor colorWithRed:1 green:0.45 blue:0.45 alpha:1], [UIColor colorWithRed:0.82 green:0.14 blue:0.18 alpha:1]);
}

/** The icon this app has on the home screen (nil when it can't be found) */
static inline UIImage *CNAppIcon(void)
{
    NSDictionary *icons = [[NSBundle mainBundle] infoDictionary][@"CFBundleIcons"];
    NSArray *files = icons[@"CFBundlePrimaryIcon"][@"CFBundleIconFiles"];
    NSString *name = [files isKindOfClass:[NSArray class]] ? files.lastObject : nil;
    return name ? [UIImage imageNamed:name] : nil;
}
