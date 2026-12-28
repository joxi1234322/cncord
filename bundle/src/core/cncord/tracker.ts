/*
 * Which requests are telemetry, for the tracker wall. Matching is by host and path only: headers
 * and bodies are never read, kept or logged. Discord's own API, gateway, CDN and media hosts are
 * never matched — only the analytics/metrics endpoints Discord and common trackers upload to.
 * Pure logic; the fetch/XHR patch lives in the cncordTrackerWall plugin.
 */

export interface TrackerRule {
    /** Shown in the counter breakdown, e.g. "Discord analytics" */
    name: string;
    /** Host suffixes this rule covers; empty means any host (path-only rules) */
    hosts: readonly string[];
    /** Path pattern the request path must match */
    path: RegExp;
}

export const TRACKER_RULES: readonly TrackerRule[] = [
    // Discord's own analytics and metrics uploads (also covered inside Discord by NoTrack; the
    // wall catches what leaves through fetch/XHR from any code in the app)
    { name: "Discord analytics", hosts: ["discord.com", "discordapp.com"], path: /^\/(?:api\/(?:v\d+\/)?)?(?:science|metrics(?:\/v2)?)\/?$/ },
    // Sentry crash/error ingestion
    { name: "Sentry", hosts: ["sentry.io", "ingest.sentry.io"], path: /\/envelope\/?$|\/store\/?$/ },
    { name: "Google Analytics", hosts: ["google-analytics.com", "analytics.google.com"], path: /^\/(?:g\/)?collect/ },
    { name: "Amplitude", hosts: ["amplitude.com"], path: /^\/(?:2\/httpapi|batch|sdk)/ },
    { name: "Segment", hosts: ["segment.io", "segment.com"], path: /^\/(?:v1\/(?:track|identify|page|batch)|analytics\.js)/ },
    { name: "Mixpanel", hosts: ["mixpanel.com"], path: /^\/(?:track|engage|decide)/ },
    { name: "Facebook tracking", hosts: ["facebook.com", "facebook.net"], path: /^\/(?:tr\/?$|connect\/|plugins\/)/ },
    { name: "AppsFlyer", hosts: ["appsflyer.com"], path: /^\/(?:api\/|v\d+\/)/ },
    { name: "Adjust", hosts: ["adjust.com"], path: /^\/(?:event|session|sdk_click)/ },
];

const hostMatches = (host: string, suffix: string) => host === suffix || host.endsWith(`.${suffix}`);

/** The tracker rule a URL belongs to, or null when it isn't known telemetry */
export function matchTracker(rawUrl: unknown): TrackerRule | null {
    if (typeof rawUrl !== "string" || !rawUrl) return null;
    let url: URL;
    try {
        // Relative URLs are Discord API calls from inside the app
        url = new URL(rawUrl, "https://discord.com");
    } catch {
        return null;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    const host = url.hostname.toLowerCase();
    for (const rule of TRACKER_RULES) {
        if (rule.hosts.length && !rule.hosts.some(suffix => hostMatches(host, suffix))) continue;
        if (rule.path.test(url.pathname)) return rule;
    }
    return null;
}

export interface TrackerCounter {
    total: number;
    byName: Record<string, number>;
    since: number;
}

export const emptyTrackerCounter = (now = Date.now()): TrackerCounter => ({ total: 0, byName: {}, since: now });

const num = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0 ? Math.min(value as number, 10_000_000) : 0;

export function cleanTrackerCounter(raw: unknown, now = Date.now()): TrackerCounter {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyTrackerCounter(now);
    const record = raw as Record<string, unknown>;
    const byName: Record<string, number> = {};
    if (record.byName && typeof record.byName === "object" && !Array.isArray(record.byName)) {
        for (const [name, value] of Object.entries(record.byName as Record<string, unknown>).slice(0, 50)) {
            const n = num(value);
            if (n) byName[name.slice(0, 60)] = n;
        }
    }
    return {
        total: num(record.total),
        byName,
        since: typeof record.since === "number" && Number.isFinite(record.since) ? record.since : now,
    };
}

/** One more blocked request, as a new counter */
export function countBlocked(counter: TrackerCounter, ruleName: string): TrackerCounter {
    return {
        ...counter,
        total: counter.total + 1,
        byName: { ...counter.byName, [ruleName]: (counter.byName[ruleName] ?? 0) + 1 },
    };
}
