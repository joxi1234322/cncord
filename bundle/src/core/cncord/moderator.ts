/*
 * The moderator console's shared logic: which servers count as "you moderate here", what a
 * slowmode value may be, and the rate limit that keeps a double-tap from becoming a burst of
 * API calls. Pure; reading Discord's stores and calling its API live in the cncordModerator
 * plugin, always behind a human confirmation.
 */

/** Permission names that make someone a moderator of a server, as Discord names them */
export const MOD_PERMISSIONS = ["MANAGE_MESSAGES", "MANAGE_CHANNELS", "MODERATE_MEMBERS", "KICK_MEMBERS", "BAN_MEMBERS"] as const;

export interface GuildLike {
    id: string;
    name?: string;
    ownerId?: string;
}

/**
 * The servers the user moderates: theirs, or where `can(permission, guild)` says yes for any
 * moderator permission. `can` is Discord's PermissionStore, passed in so this stays testable.
 */
export function modGuilds<T extends GuildLike>(
    guilds: readonly T[],
    me: string | undefined,
    can: (permission: string, guild: T) => boolean,
): T[] {
    return guilds.filter(guild =>
        (!!me && guild.ownerId === me) || MOD_PERMISSIONS.some(permission => {
            try {
                return can(permission, guild);
            } catch {
                return false;
            }
        }));
}

/** Discord's slowmode bounds, in seconds */
export const SLOWMODE_CHOICES = [0, 5, 10, 30, 60, 120, 300, 600, 3600, 21600] as const;

export const isValidSlowmode = (seconds: unknown): seconds is number =>
    typeof seconds === "number" && Number.isInteger(seconds) && seconds >= 0 && seconds <= 21600;

/**
 * A small rate limiter for moderation actions: at most `max` actions in any `windowMs`, and at
 * least `gapMs` between two. Returns the new timestamps when allowed, or null when refused.
 */
export function takeRateSlot(
    stamps: readonly number[],
    now: number,
    { max = 10, windowMs = 60_000, gapMs = 2_000 } = {},
): number[] | null {
    const recent = stamps.filter(at => now - at < windowMs);
    if (recent.length >= max) return null;
    if (recent.length && now - Math.max(...recent) < gapMs) return null;
    return [...recent, now];
}
