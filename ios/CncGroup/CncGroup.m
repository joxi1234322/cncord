// CncGroup: remaps Discord's original App Group to the group this install was
// actually signed with, in BOTH the app and BroadcastUpload.appex, before main.
// Sideloading renames the group; without this the extension and app look in
// different containers and screen sharing fails silently.
// Tiny on purpose: remap + proof files only. No UIKit, no Discord classes.
#import <Foundation/Foundation.h>
#import <objc/runtime.h>
#import <dlfcn.h>

static NSArray<NSString *> *G; // signed groups, sorted
static id (*oURL)(id, SEL, NSString *);
static id (*oDef)(id, SEL, NSString *);

static BOOL Ext(void) {
  return [NSBundle.mainBundle.bundlePath hasSuffix:@".appex"];
}

typedef struct __SecTask *SecTaskRef;

// Groups from the live signature (works in app and extension alike).
static NSArray<NSString *> *GroupsFromEntitlements(void) {
  SecTaskRef (*create)(CFAllocatorRef) =
      (SecTaskRef(*)(CFAllocatorRef))dlsym(RTLD_DEFAULT, "SecTaskCreateFromSelf");
  CFTypeRef (*copyValue)(SecTaskRef, CFStringRef, CFErrorRef *) =
      (CFTypeRef(*)(SecTaskRef, CFStringRef, CFErrorRef *))dlsym(
          RTLD_DEFAULT, "SecTaskCopyValueForEntitlement");
  if (!create || !copyValue) return @[];
  SecTaskRef task = create(kCFAllocatorDefault);
  if (!task) return @[];
  CFTypeRef raw = copyValue(task, CFSTR("com.apple.security.application-groups"), NULL);
  id groups = raw ? CFBridgingRelease(raw) : nil;
  CFRelease(task);
  if (![groups isKindOfClass:NSArray.class]) return @[];
  NSMutableArray<NSString *> *usable = [NSMutableArray array];
  for (id name in groups)
    if ([name isKindOfClass:NSString.class] && [name length]) [usable addObject:name];
  return [usable sortedArrayUsingSelector:@selector(compare:)];
}

// Fallback: embedded.mobileprovision (app usually has one; extension may not).
static NSArray<NSString *> *GroupsFromProfile(void) {
  NSString *p = [NSBundle.mainBundle pathForResource:@"embedded" ofType:@"mobileprovision"];
  NSData *d = p ? [NSData dataWithContentsOfFile:p] : nil;
  if (!d) return @[];
  NSString *s = [[[NSString alloc] initWithData:d encoding:NSISOLatin1StringEncoding] autorelease];
  NSRange a = [s rangeOfString:@"<?xml"], b = [s rangeOfString:@"</plist>"];
  if (a.location == NSNotFound || b.location == NSNotFound) return @[];
  NSData *x = [[s substringWithRange:NSMakeRange(a.location, NSMaxRange(b) - a.location)]
      dataUsingEncoding:NSISOLatin1StringEncoding];
  NSDictionary *l = [NSPropertyListSerialization propertyListWithData:x options:0 format:NULL error:NULL];
  NSArray *g = l[@"Entitlements"][@"com.apple.security.application-groups"];
  if (![g isKindOfClass:NSArray.class]) return @[];
  return [g sortedArrayUsingSelector:@selector(compare:)];
}

// Deterministic pick, same in both processes: requested if signed, else a
// Discord-named signed group, else first sorted.
static NSString *Map(NSString *w) {
  if (!w.length || ![w hasPrefix:@"group."] || !G.count || [G containsObject:w]) return w;
  for (NSString *g in G)
    if ([g.lowercaseString containsString:@"discord"]) return g;
  return G.firstObject;
}

static void Mark(NSURL *u, NSString *name, NSString *text) {
  if (!u) return;
  [[NSString stringWithFormat:@"%@ %@", NSDate.date, text]
      writeToURL:[u URLByAppendingPathComponent:name]
      atomically:YES encoding:NSUTF8StringEncoding error:NULL];
}

static id nURL(id s, SEL c, NSString *n) {
  NSString *m = Map(n);
  NSURL *u = oURL(s, c, m);
  NSLog(@"CNC ext=%d want=%@ got=%@ ok=%d", Ext(), n, m, u != nil);
  Mark(u, Ext() ? @"ext.txt" : @"app.txt",
       [NSString stringWithFormat:@"%@ -> %@", n, m]);
  return u;
}

static id nDef(id s, SEL c, NSString *n) {
  NSString *m = Map(n);
  NSLog(@"CNC ext=%d suite want=%@ got=%@", Ext(), n, m);
  return oDef(s, c, m);
}

__attribute__((constructor)) static void Init(void) {
  @autoreleasepool {
    G = [GroupsFromEntitlements() retain];
    if (!G.count) G = [GroupsFromProfile() retain];
    SEL su = @selector(containerURLForSecurityApplicationGroupIdentifier:);
    oURL = (void *)method_setImplementation(
        class_getInstanceMethod(NSFileManager.class, su), (IMP)nURL);
    oDef = (void *)method_setImplementation(
        class_getInstanceMethod(NSUserDefaults.class, @selector(initWithSuiteName:)), (IMP)nDef);
    NSLog(@"CNC loaded ext=%d groups=%@", Ext(), G);
    for (NSString *g in G)
      Mark(oURL(NSFileManager.defaultManager, su, g),
           Ext() ? @"loaded-ext.txt" : @"loaded-app.txt", g);
  }
}
