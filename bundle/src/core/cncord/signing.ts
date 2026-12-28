/*
 * The signing detector: how this copy of the app was signed, from what the native loader reports
 * (callLoaderMethod "cncord.signing.info", when the loader provides it). JavaScript cannot read
 * the provisioning profile itself, so without a native answer the tier is honestly "unknown" —
 * never guessed from the bundle, the version or anything else. Pure logic; reading the native
 * answer lives in runtime.ts.
 */

export type SigningTier = "unknown" | "free-personal" | "paid-developer" | "enterprise" | "app-store" | "testflight";

/** What the native side may report; every field is optional because older loaders report less */
export interface SigningInfo {
    /** "free" | "paid" | "enterprise" | "appstore" | "testflight", as the loader names it */
    tier?: string;
    /** Days until the provisioning profile expires, when known */
    daysLeft?: number;
    /** Whether the app-group entitlement survived signing (streaming needs it) */
    appGroup?: boolean;
    /** The team name on the profile, when the loader shares it */
    team?: string;
}

export interface SigningReport {
    tier: SigningTier;
    daysLeft: number | null;
    appGroup: boolean | null;
    team: string | null;
    /** True when the tier came from the native side rather than being unknown */
    known: boolean;
}

const TIERS: Record<string, SigningTier> = {
    free: "free-personal",
    "free-personal": "free-personal",
    personal: "free-personal",
    paid: "paid-developer",
    "paid-developer": "paid-developer",
    developer: "paid-developer",
    enterprise: "enterprise",
    appstore: "app-store",
    "app-store": "app-store",
    testflight: "testflight",
};

/** A signing report from whatever the native side said (or didn't) */
export function classifySigning(info: SigningInfo | null | undefined): SigningReport {
    const tier = info && typeof info.tier === "string" ? TIERS[info.tier.toLowerCase().trim()] : undefined;
    return {
        tier: tier ?? "unknown",
        daysLeft: info && typeof info.daysLeft === "number" && Number.isFinite(info.daysLeft)
            ? Math.max(0, Math.floor(info.daysLeft))
            : null,
        appGroup: info && typeof info.appGroup === "boolean" ? info.appGroup : null,
        team: info && typeof info.team === "string" && info.team.trim() ? info.team.trim().slice(0, 80) : null,
        known: !!tier,
    };
}

/**
 * Whether streaming can work under this signing, as far as the report says: it needs the
 * app-group entitlement, so a report that says the entitlement is gone means no; anything else
 * is "not proven either way" (null), never a promise.
 */
export function streamingOutlook(report: SigningReport): boolean | null {
    if (report.appGroup === false) return false;
    return null;
}
