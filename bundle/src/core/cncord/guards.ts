/*
 * The life guards' shared logic: sleep quiet hours, the heavy plugins battery/travel mode calm
 * down, and accessibility preferences. Pure; the overlay and plugin toggling live in the
 * cncordLifeGuards plugin.
 */

/** Plugins that cost battery, data or motion; every ID is a built-in plugin (a test checks) */
export const HEAVY_PLUGIN_IDS: readonly string[] = [
    "endcord.snowfall",
    "endcord.oneko",
    "endcord.click-sparkles",
    "endcord.always-animate",
    "endcord.auto-vaporwave",
    "endcord.animalese",
];

/** Plugins travel mode turns on to save data (media hidden until tapped, GIFs loaded gently) */
export const TRAVEL_PLUGIN_IDS: readonly string[] = [
    "endcord.hide-media",
    "endcord.better-gif-load",
    "endcord.declutter",
];

/** The heavy plugins that are on right now: what battery guard would turn off, and later restore */
export const heavyPluginsOn = (isEnabled: (id: string) => boolean): string[] =>
    HEAVY_PLUGIN_IDS.filter(isEnabled);

/** Minutes since midnight for an "HH:MM" setting, or null when it isn't one */
export function parseClock(value: unknown): number | null {
    if (typeof value !== "string") return null;
    const match = value.trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!match) return null;
    const hours = Number(match[1]), minutes = Number(match[2]);
    if (hours > 23 || minutes > 59) return null;
    return hours * 60 + minutes;
}

/** Whether `minutes` (since midnight) falls in the quiet window, which may wrap past midnight */
export function inQuietHours(minutes: number, start: number | null, end: number | null): boolean {
    if (start == null || end == null || start === end) return false;
    return start < end
        ? minutes >= start && minutes < end
        : minutes >= start || minutes < end;
}

export const minutesNow = (date = new Date()) => date.getHours() * 60 + date.getMinutes();

export interface AccessibilityPrefs {
    /** Cap on how far the phone's font-size setting may grow text: 1 to 1.6 */
    maxFontScale: number;
    /** Turn animation-heavy plugins off */
    reducedMotion: boolean;
    /** Wear the high-contrast Mono theme while on */
    highContrast: boolean;
}

export const cleanAccessibilityPrefs = (raw: Partial<AccessibilityPrefs> | undefined): AccessibilityPrefs => ({
    maxFontScale: typeof raw?.maxFontScale === "number" && Number.isFinite(raw.maxFontScale)
        ? Math.min(1.6, Math.max(1, raw.maxFontScale))
        : 1.3,
    reducedMotion: raw?.reducedMotion === true,
    highContrast: raw?.highContrast === true,
});

/** Battery reading from the native side, when it provides one; level is 0..1 */
export interface BatteryInfo {
    level?: number;
    charging?: boolean;
}

/** Whether the battery is low enough for the guard, from a native reading; null = not known */
export function batteryIsLow(info: BatteryInfo | null | undefined, threshold = 0.2): boolean | null {
    if (!info || typeof info.level !== "number" || !Number.isFinite(info.level)) return null;
    if (info.charging) return false;
    return info.level <= threshold;
}
