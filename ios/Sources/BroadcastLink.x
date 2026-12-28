#import <CommonCrypto/CommonHMAC.h>
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#import <arpa/inet.h>
#import <errno.h>
#import <fcntl.h>
#import <netinet/in.h>
#import <netinet/tcp.h>
#import <objc/runtime.h>
#import <string.h>
#import <sys/socket.h>
#import <unistd.h>

#import "BroadcastLink.h"
#import "Diagnostics.h"
#import "Logger.h"
#import "Utils.h"

// Discord's screen share extension streams on its own and takes its orders from the app, over a Unix socket in their
// app group. Not every signer gives the two the same group, so they also meet on a loopback port. The port and the
// proofs each side gives come from the extension's signature files, which both can read and other apps can't. Each
// proof is over nonces both sides just picked, so one seen on the wire can't be played back on another connection: a
// process that listened on the port first learns nothing it could use to pass for the extension.
//
// Every failure here logs its own reason and records it for the diagnostics screen (Diagnostics.m): a renamed Discord
// class, a missing ivar, no signature files, every port taken and a wrong proof are different problems with different
// fixes, and none of them may fail silently again.

#define LINK_FIRST_PORT 49152
#define LINK_PORT_RANGE 16000
#define LINK_PORTS      8
#define LINK_TIMEOUT    2
#define LINK_NONCE      32
// The app may still be setting its voice engine up when the extension starts. A refused loopback connect comes back
// at once, so the window is the delays between attempts: 24 attempts is about 11.5 seconds of waiting for the app.
#define LINK_ATTEMPTS    24
#define LINK_RETRY_DELAY 500000

@protocol DCDBroadcastSocketServerDelegate
- (void)broadcastSocketServer:(id)server newConnection:(id)connection;
@end

@interface DCDBroadcastSocketConnection : NSObject
- (instancetype)initWithFd:(int)fd delegate:(id)delegate;
@end

@interface DCDBroadcastSocketServer : NSObject
@property (nonatomic, weak) id<DCDBroadcastSocketServerDelegate> delegate;
@end

@interface DCDSampleHandler : NSObject
- (void)finishBroadcastWithError:(NSError *)error;
@end

/** The key, once found; not finding it is looked into again on the next call, as the files may come later */
static NSData *linkKey(void)
{
    static NSData *key;
    static int loggedState; // 0 not logged, 1 found, 2 none: log each change once, not once per proof
    @synchronized([NSData class])
    {
        if (key) return key;
        NSBundle *main = NSBundle.mainBundle;
        NSString *extension = isAppExtension()
            ? main.bundlePath
            : [main.builtInPlugInsPath stringByAppendingPathComponent:@"BroadcastUpload.appex"];
        NSString *foundIn = nil;
        if (extension.length)
        {
            for (NSString *name in @[ @"embedded.mobileprovision", @"_CodeSignature/CodeResources" ])
            {
                NSData *file = [NSData dataWithContentsOfFile:[extension stringByAppendingPathComponent:name]];
                if (file.length)
                {
                    key = file;
                    foundIn = name;
                    break;
                }
            }
        }
        int state = key ? 1 : 2;
        if (state != loggedState)
        {
            loggedState = state;
            if (key)
                BunnyLog(@"Screen share link key: found in %@ (%lu bytes)", foundIn, (unsigned long)key.length);
            else if (!extension.length)
                BunnyLog(@"Screen share link key: none, the app has no PlugIns folder to look in");
            else
                BunnyLog(@"Screen share link key: none, no signature files in %@", extension);
        }
        return key;
    }
}

BOOL CNBroadcastLinkKeyFound(void)
{
    return linkKey() != nil;
}

static NSData *linkProof(const char *role)
{
    NSData *key = linkKey();
    if (!key) return nil;
    uint8_t proof[CC_SHA256_DIGEST_LENGTH];
    CCHmac(kCCHmacAlgSHA256, key.bytes, key.length, role, strlen(role), proof);
    return [NSData dataWithBytes:proof length:sizeof(proof)];
}

static uint16_t linkPort(void)
{
    uint8_t bytes[2] = {0, 0};
    [linkProof("port") getBytes:bytes length:sizeof(bytes)];
    return LINK_FIRST_PORT + ((bytes[0] << 8 | bytes[1]) % LINK_PORT_RANGE);
}

static struct sockaddr_in loopbackAddress(uint16_t port)
{
    struct sockaddr_in address = {0};
    address.sin_len         = sizeof(address);
    address.sin_family      = AF_INET;
    address.sin_port        = htons(port);
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    return address;
}

/** How long a call on the socket may block; 0 lifts it */
static void setTimeout(int fd, int seconds)
{
    struct timeval timeout = {.tv_sec = seconds};
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout));
}

static void prepareSocket(int fd)
{
    int on = 1;
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, sizeof(on));
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &on, sizeof(on));
    setTimeout(fd, LINK_TIMEOUT);
}

/** All of it or none of it: a short send or an interrupted one is not a failure yet */
static BOOL sendAll(int fd, NSData *data)
{
    if (!data) return NO;
    const uint8_t *bytes = data.bytes;
    size_t sent = 0;
    while (sent < data.length)
    {
        ssize_t written = send(fd, bytes + sent, data.length - sent, 0);
        if (written < 0 && errno == EINTR) continue;
        if (written <= 0) return NO;
        sent += (size_t)written;
    }
    return YES;
}

static BOOL receiveExactly(int fd, uint8_t *buffer, size_t length)
{
    size_t received = 0;
    while (received < length)
    {
        ssize_t read = recv(fd, buffer + received, length - received, MSG_WAITALL);
        if (read < 0 && errno == EINTR) continue;
        if (read <= 0) return NO;
        received += (size_t)read;
    }
    return YES;
}

static NSData *randomNonce(void)
{
    uint8_t bytes[LINK_NONCE];
    if (SecRandomCopyBytes(kSecRandomDefault, sizeof(bytes), bytes) != errSecSuccess) arc4random_buf(bytes, sizeof(bytes));
    return [NSData dataWithBytes:bytes length:sizeof(bytes)];
}

/** The port the app listens on, which its proofs name */
static uint16_t listeningPort;

/**
 * HMAC(key, role || first || second || port): a proof of the key bound to this connection's two nonces and to the port
 * it is on. The port keeps a process that took a lower port from passing the two sides' messages through: what the app
 * proves for its own port, the extension checks against the one it dialled.
 */
static NSData *linkProofFor(const char *role, NSData *first, NSData *second, uint16_t port)
{
    NSData *key = linkKey();
    if (!key || !first || !second) return nil;
    uint8_t portBytes[2] = {(uint8_t)(port >> 8), (uint8_t)(port & 0xFF)};
    CCHmacContext context;
    CCHmacInit(&context, kCCHmacAlgSHA256, key.bytes, key.length);
    CCHmacUpdate(&context, role, strlen(role));
    CCHmacUpdate(&context, first.bytes, first.length);
    CCHmacUpdate(&context, second.bytes, second.length);
    CCHmacUpdate(&context, portBytes, sizeof(portBytes));
    uint8_t proof[CC_SHA256_DIGEST_LENGTH];
    CCHmacFinal(&context, proof);
    return [NSData dataWithBytes:proof length:sizeof(proof)];
}

// A handshake ends three ways, and they must not be told apart by a stale errno: 1 proved, 0 answered with the wrong
// proof (someone else holds the port, or the two sides derived different keys), -1 the socket itself failed and
// *errorOut says how.
#define HANDSHAKE_OK        1
#define HANDSHAKE_BAD_PROOF 0
#define HANDSHAKE_IO_ERROR  (-1)

/**
 * The extension's side of the handshake: its nonce goes first; the app answers with its own nonce and a proof over
 * both; then the extension proves itself over both. A listener without the key fails at its answer, before the
 * extension has said anything another connection could use.
 */
static int clientHandshake(int fd, uint16_t port, int *errorOut)
{
    NSData *ours = randomNonce();
    if (!sendAll(fd, ours))
    {
        *errorOut = errno;
        return HANDSHAKE_IO_ERROR;
    }
    uint8_t answer[LINK_NONCE + CC_SHA256_DIGEST_LENGTH];
    if (!receiveExactly(fd, answer, sizeof(answer)))
    {
        *errorOut = errno;
        return HANDSHAKE_IO_ERROR;
    }
    NSData *theirs = [NSData dataWithBytes:answer length:LINK_NONCE];
    NSData *expected = linkProofFor("server", ours, theirs, port);
    if (!expected || timingsafe_bcmp(answer + LINK_NONCE, expected.bytes, CC_SHA256_DIGEST_LENGTH) != 0)
        return HANDSHAKE_BAD_PROOF;
    if (!sendAll(fd, linkProofFor("client", theirs, ours, port)))
    {
        *errorOut = errno;
        return HANDSHAKE_IO_ERROR;
    }
    return HANDSHAKE_OK;
}

/** The app's side of the same handshake */
static int serverHandshake(int fd, int *errorOut)
{
    uint8_t received[LINK_NONCE];
    if (!receiveExactly(fd, received, sizeof(received)))
    {
        *errorOut = errno;
        return HANDSHAKE_IO_ERROR;
    }
    NSData *theirs = [NSData dataWithBytes:received length:sizeof(received)];
    NSData *ours = randomNonce();
    NSData *proof = linkProofFor("server", theirs, ours, listeningPort);
    if (!proof) return HANDSHAKE_BAD_PROOF;
    NSMutableData *answer = [ours mutableCopy];
    [answer appendData:proof];
    if (!sendAll(fd, answer))
    {
        *errorOut = errno;
        return HANDSHAKE_IO_ERROR;
    }
    uint8_t theirProof[CC_SHA256_DIGEST_LENGTH];
    if (!receiveExactly(fd, theirProof, sizeof(theirProof)))
    {
        *errorOut = errno;
        return HANDSHAKE_IO_ERROR;
    }
    NSData *expected = linkProofFor("client", ours, theirs, listeningPort);
    return expected && timingsafe_bcmp(theirProof, expected.bytes, sizeof(theirProof)) == 0 ? HANDSHAKE_OK
                                                                                            : HANDSHAKE_BAD_PROOF;
}

/** Why the extension has no link: ReplayKit shows it, as the extension has nowhere else to say so */
static NSString *linkFailure;

/** The extension's end of the link, or -1 */
static int connectToApp(void)
{
    if (!linkKey())
    {
        linkFailure = @"no signature files to derive the link from";
        return -1;
    }

    uint16_t basePort = linkPort();
    NSString *lastFailure = nil;
    // A port that answered with the wrong proof is the diagnosis that matters; a later port's plain refusal (the
    // app simply isn't on that one) must not overwrite it
    NSString *proofFailure = nil;
    NSDate *startedAt = [NSDate date];
    for (int attempt = 0; attempt < LINK_ATTEMPTS; attempt++)
    {
        if (attempt) usleep(LINK_RETRY_DELAY);
        for (int i = 0; i < LINK_PORTS; i++)
        {
            uint16_t port = basePort + i;
            int fd = socket(AF_INET, SOCK_STREAM, 0);
            if (fd < 0)
            {
                lastFailure = [NSString stringWithFormat:@"socket: %s", strerror(errno)];
                break; // no socket to try the next port with either; the next attempt may have one
            }
            prepareSocket(fd);
            struct sockaddr_in address = loopbackAddress(port);
            if (connect(fd, (struct sockaddr *)&address, sizeof(address)) != 0)
            {
                lastFailure = [NSString stringWithFormat:@"port %d: %s", port, strerror(errno)];
            }
            else
            {
                int handshakeError = 0;
                int handshake = clientHandshake(fd, port, &handshakeError);
                if (handshake == HANDSHAKE_OK)
                {
                    setTimeout(fd, 0);
                    linkFailure = nil;
                    BunnyLog(@"Screen share link: connected on port %d, attempt %d of %d", port, attempt + 1,
                             LINK_ATTEMPTS);
                    return fd;
                }
                if (handshake == HANDSHAKE_BAD_PROOF)
                {
                    proofFailure = [NSString stringWithFormat:@"port %d answered without the right proof "
                                                               @"(another process holds it, or the app derived a "
                                                               @"different key)",
                                                              port];
                }
                else
                {
                    lastFailure = [NSString stringWithFormat:@"port %d handshake: %s", port,
                                                             strerror(handshakeError)];
                }
            }
            close(fd);
        }
    }
    linkFailure = proofFailure ?: lastFailure;
    BunnyLog(@"Screen share link: no connection after %d attempts over %.1f seconds: %@", LINK_ATTEMPTS,
             -[startedAt timeIntervalSinceNow], linkFailure);
    return -1;
}

/** Why the app has no loopback listener, for the log and the diagnostics screen */
static NSString *listenFailure;

static int listenOnLoopback(void)
{
    if (!linkKey())
    {
        listenFailure = @"no signature files to derive the link from";
        return -1;
    }

    uint16_t basePort = linkPort();
    for (int i = 0; i < LINK_PORTS; i++)
    {
        uint16_t port = basePort + i;
        int fd = socket(AF_INET, SOCK_STREAM, 0);
        if (fd < 0)
        {
            listenFailure = [NSString stringWithFormat:@"socket: %s", strerror(errno)];
            BunnyLog(@"Screen share link: cannot listen, %@", listenFailure);
            return -1;
        }
        int on = 1;
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &on, sizeof(on));
        struct sockaddr_in address = loopbackAddress(port);
        if (bind(fd, (struct sockaddr *)&address, sizeof(address)) == 0 && listen(fd, 4) == 0
            && fcntl(fd, F_SETFL, O_NONBLOCK) == 0)
        {
            listeningPort = port;
            listenFailure = nil;
            return fd;
        }
        BunnyLog(@"Screen share link: port %d cannot be listened on: %s", port, strerror(errno));
        listenFailure = [NSString stringWithFormat:@"all %d candidate ports from %d are taken or refused "
                                                   @"(last: %s)",
                                                   LINK_PORTS, basePort, strerror(errno)];
        close(fd);
    }
    return -1;
}

/** An object ivar of Discord's, by name; nil and a log line naming it when this Discord doesn't have it */
static id ivarOf(id object, const char *name)
{
    if (!object) return nil;
    Ivar ivar = class_getInstanceVariable(object_getClass(object), name);
    if (!ivar)
    {
        BunnyLog(@"Screen share link: %@ has no %s ivar in this Discord; the link cannot use it",
                 NSStringFromClass(object_getClass(object)), name);
        return nil;
    }
    // Read the pointer at the ivar's offset: _queue is a dispatch queue, whose type encoding is not always an
    // object encoding, and object_getIvar is only promised for object ivars
    void *value = *(void **)((char *)(__bridge void *)object + ivar_getOffset(ivar));
    return (__bridge id)value;
}

/** What -[DCDBroadcastSocketServer _acceptConnections] does with a socket */
static void addConnection(DCDBroadcastSocketServer *server, int fd)
{
    id connection = [[objc_getClass("DCDBroadcastSocketConnection") alloc] initWithFd:fd delegate:server];
    if (!connection)
    {
        BunnyLog(@"Screen share link: DCDBroadcastSocketConnection initWithFd:delegate: gave nil; closing");
        CNRecordBroadcastStatus(@"connection dropped", @"Discord's connection object could not be created");
        close(fd);
        return;
    }
    id connections = ivarOf(server, "_connections");
    if ([connections isKindOfClass:NSMutableArray.class])
    {
        [(NSMutableArray *)connections addObject:connection];
    }
    else
    {
        BunnyLog(@"Screen share link: _connections is %@, not a mutable array; the connection is handed to the "
                 @"delegate unkept",
                 connections ? NSStringFromClass(object_getClass(connections)) : @"nil");
    }
    id<DCDBroadcastSocketServerDelegate> delegate = server.delegate;
    if ([(id)delegate respondsToSelector:@selector(broadcastSocketServer:newConnection:)])
    {
        [delegate broadcastSocketServer:server newConnection:connection];
        BunnyLog(@"Screen share link: extension connected and handed to Discord");
        CNRecordBroadcastStatus(@"connected", @"extension reached the app over the loopback link");
    }
    else
    {
        BunnyLog(@"Screen share link: the server's delegate %@ does not take new connections; the extension is "
                 @"connected to nobody",
                 delegate ? NSStringFromClass(object_getClass(delegate)) : @"(nil)");
        CNRecordBroadcastStatus(@"connection dropped", @"Discord's server delegate does not take new connections");
    }
}

static void acceptOnLoopback(DCDBroadcastSocketServer *server, int listener, dispatch_source_t source)
{
    dispatch_queue_t queue = ivarOf(server, "_queue");
    int fd;
    if (!queue)
    {
        // Without Discord's queue there is nowhere safe to hand a connection to; refuse rather than crash on a
        // nil queue or hand it over from the wrong one
        BunnyLog(@"Screen share link: no _queue to accept on; refusing loopback connections");
        while ((fd = accept(listener, NULL, NULL)) >= 0) close(fd);
        return;
    }

    while ((fd = accept(listener, NULL, NULL)) >= 0)
    {
        // Not on Discord's queue: whoever connects decides how long the proof takes
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) & ~O_NONBLOCK);
            prepareSocket(fd);
            int handshakeError = 0;
            int handshake = serverHandshake(fd, &handshakeError);
            if (handshake != HANDSHAKE_OK)
            {
                if (handshake == HANDSHAKE_BAD_PROOF)
                {
                    BunnyLog(@"Refused a screen share connection without the right proof");
                    CNRecordBroadcastStatus(@"refused a connection", @"wrong proof (not the extension, or a "
                                                                     @"different key)");
                }
                else
                {
                    BunnyLog(@"Screen share connection ended during the handshake: %s", strerror(handshakeError));
                    CNRecordBroadcastStatus(@"connection ended in handshake",
                                            [NSString stringWithUTF8String:strerror(handshakeError)]);
                }
                close(fd);
                return;
            }
            setTimeout(fd, 0);
            dispatch_async(queue, ^{
                if (dispatch_source_testcancel(source)) close(fd);
                else addConnection(server, fd);
            });
        });
    }
    if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR)
        BunnyLog(@"Screen share link: accept failed: %s", strerror(errno));
}

static dispatch_source_t listenerSource;
static __weak id listenerOwner;

static void stopLoopbackFor(id owner)
{
    if (!listenerSource) return;
    if (owner && listenerOwner && owner != listenerOwner)
    {
        // A server Discord already replaced stopping must not take the current listener down with it
        BunnyLog(@"Screen share link: an old server stopped; the current listener stays");
        return;
    }
    dispatch_source_cancel(listenerSource);
    listenerSource = nil;
    listenerOwner = nil;
    listeningPort = 0;
}

static BOOL startLoopback(DCDBroadcastSocketServer *server)
{
    stopLoopbackFor(nil);
    dispatch_queue_t queue = ivarOf(server, "_queue");
    if (!queue)
    {
        listenFailure = @"DCDBroadcastSocketServer has no _queue ivar in this Discord";
        BunnyLog(@"Screen share link: cannot listen, %@", listenFailure);
        CNRecordBroadcastStatus(@"not listening", listenFailure);
        return NO;
    }
    int listener = listenOnLoopback();
    if (listener < 0)
    {
        BunnyLog(@"The screen share link has no port: %@", listenFailure);
        CNRecordBroadcastStatus(@"not listening", listenFailure);
        return NO;
    }

    dispatch_source_t source = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, listener, 0, queue);
    __weak DCDBroadcastSocketServer *weakServer = server;
    dispatch_source_set_event_handler(source, ^{
        DCDBroadcastSocketServer *strongServer = weakServer;
        if (strongServer) acceptOnLoopback(strongServer, listener, source);
        else BunnyLog(@"Screen share link: the server is gone but its listener fired; ignoring");
    });
    dispatch_source_set_cancel_handler(source, ^{ close(listener); });
    dispatch_resume(source);
    listenerSource = source;
    listenerOwner = server;
    BunnyLog(@"Screen share link: listening on loopback port %d", listeningPort);
    CNRecordBroadcastStatus(@"listening",
                            [NSString stringWithFormat:@"loopback port %d, waiting for the extension", listeningPort]);
    return YES;
}

// The two ends are hooked separately: each process installs the end it has. Requiring both classes in both
// processes meant one renamed (or simply unlinked) class silently killed the other side's hook too.
%group BroadcastLinkServer

%hook DCDBroadcastSocketServer
- (BOOL)startWithError:(NSError **)error
{
    BOOL started = %orig;
    BOOL loopback = startLoopback(self);
    if (loopback && error && *error) *error = nil; // it started, by the loopback if not by the group socket
    if (!started && !loopback)
        BunnyLog(@"Screen share server did not start either way: %@",
                 (error && *error) ? (*error).localizedDescription : @"no error given");
    return loopback || started;
}

- (void)stop
{
    stopLoopbackFor(self);
    %orig;
}
%end

%end

%group BroadcastLinkClient

%hook DCDBroadcastSocketConnection
+ (id)connectToPath:(NSString *)path delegate:(id)delegate
{
    id connection = %orig;
    if (connection)
    {
        // The app-group socket worked. Clear any earlier failure, or the next broadcast would be finished with a
        // stale error despite this connection (BroadcastFailure below)
        linkFailure = nil;
        BunnyLog(@"Screen share link: connected over the app-group socket (%@)", path.lastPathComponent);
        CNRecordBroadcastStatus(@"connected", @"over the app-group socket");
        return connection;
    }

    BunnyLog(@"Screen share link: the app-group socket (%@) failed; trying the loopback link",
             path.lastPathComponent);
    int fd = connectToApp();
    if (fd < 0)
    {
        BunnyLog(@"Screen share link: the app didn't answer (%@)", linkFailure);
        CNRecordBroadcastStatus(@"could not reach the app", linkFailure);
        return nil;
    }
    connection = [[self alloc] initWithFd:fd delegate:delegate];
    if (!connection)
    {
        close(fd);
        linkFailure = @"Discord's connection object could not be created for the loopback link";
        BunnyLog(@"Screen share link: %@", linkFailure);
        CNRecordBroadcastStatus(@"could not reach the app", linkFailure);
        return nil;
    }
    CNRecordBroadcastStatus(@"connected", @"over the loopback link");
    return connection;
}
%end

%end

// Discord gives up on a failed connection in its init, where ReplayKit doesn't listen: the phone would go on sharing
%group BroadcastFailure

%hook DCDSampleHandler
- (void)broadcastStartedWithSetupInfo:(NSDictionary *)setupInfo
{
    linkFailure = nil; // this broadcast's failure, not the last one's
    %orig;
    if (!linkFailure) return;

    NSString *reason = [NSString stringWithFormat:@"Cncord couldn't reach the app (%@)", linkFailure];
    BunnyLog(@"Screen share broadcast finished with error: %@", reason);
    CNRecordBroadcastStatus(@"broadcast failed", reason);
    [self finishBroadcastWithError:[NSError errorWithDomain:@"com.endcord.broadcast" code:1
                                                   userInfo:@{NSLocalizedDescriptionKey : reason}]];
}
%end

%end

void initBroadcastLink(void)
{
    BOOL extension = isAppExtension();
    BOOL server = objc_getClass("DCDBroadcastSocketServer") != nil;
    BOOL connection = objc_getClass("DCDBroadcastSocketConnection") != nil;
    BOOL handler = objc_getClass("DCDSampleHandler") != nil;

    if (server)
    {
        %init(BroadcastLinkServer);
        BunnyLog(@"Screen share link: DCDBroadcastSocketServer hook installed (%@)",
                 extension ? @"extension" : @"app");
    }
    else
    {
        BunnyLog(@"Screen share link: DCDBroadcastSocketServer %@ in the %@",
                 extension ? @"not present (expected: the server lives in the app)"
                           : @"MISSING; the app cannot listen for the extension in this Discord",
                 extension ? @"extension" : @"app");
    }
    if (connection)
    {
        %init(BroadcastLinkClient);
        BunnyLog(@"Screen share link: DCDBroadcastSocketConnection hook installed (%@)",
                 extension ? @"extension" : @"app");
    }
    else
    {
        BunnyLog(@"Screen share link: DCDBroadcastSocketConnection MISSING in the %@; no loopback fallback there",
                 extension ? @"extension" : @"app");
    }
    if (handler)
    {
        %init(BroadcastFailure);
        BunnyLog(@"Screen share link: DCDSampleHandler hook installed (%@)", extension ? @"extension" : @"app");
    }
    else
    {
        BunnyLog(@"Screen share link: DCDSampleHandler %@ in the %@",
                 extension ? @"MISSING; a failed share will not say why in this Discord"
                           : @"not present (expected: it lives in the extension)",
                 extension ? @"extension" : @"app");
    }
}
