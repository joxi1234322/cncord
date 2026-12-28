/*
 * Applying the native onboarding choices (ios/Sources/Onboarding.m) in the bundle.
 *
 * Native onboarding runs before the bundle is trusted, so it only saves choices: defaults
 * plus a mirror at Documents/pyoncord/cncord/onboarding.json, which is read here with
 * readFile("cncord/onboarding.json"). The exact keys native writes:
 *   { completed, userCompleted, page, version, shape,
 *     privacy: { trackerWall, silentTyping, faceID }, performance, performanceSuggested,
 *     language, fontSize, import: { pending, path }, loginVideo: { enabled }, updatedAt }
 * Face ID and the login video are native and already live; page, performanceSuggested and
 * updatedAt are native bookkeeping. Everything else is applied here, once per change:
 * the hash of the applied choices is kept in the CNCORD_TOOLS store, so a choice set
 * applies on the first boot that sees it and never again until it changes. The hash is
 * written before any version switch or reload, so neither can loop.
 *
 * Only a setup the user actually finished applies (completed && userCompleted): an
 * existing install is marked completed quietly by native code with default choices, and
 * those defaults must never overwrite a setup the user already had. In safe mode nothing
 * applies and nothing is marked, so the choices wait for the next normal start.
 *
 * A pending backup import replaces the setup choices (the import page says so): it is
 * restored instead of applying the rest, the imported file is removed so a later native
 * mirror of the still-pending defaults can't restore it twice, and pending is cleared in
 * onboarding.json. The other choices are marked applied at the same time, so they don't
 * land on top of the restored backup on the next boot.
 *
 * Fail-open throughout: any failure is logged and boot carries on. This is wired after
 * plugins start and never blocks Discord from opening.
 */

import { parseBackup, restoreBackup } from "@core/backup";
import { currentVersion, isVersionId, switchVersion, type VersionId } from "@core/versions";
import { disablePlugin, enablePlugin, isPluginEnabled, pluginSettings } from "@lib/addons/plugins";
import { fetchTheme, getCurrentTheme, selectTheme, themes } from "@lib/addons/themes";
import { BUILTIN_THEME_PREFIX } from "@lib/addons/themes/builtin";
import { fileExists, readFile, removeFile, writeFile } from "@lib/api/native/fs";
import { BundleUpdaterManager } from "@lib/api/native/modules";
import { settings } from "@lib/api/settings";
import { logger } from "@lib/utils/logger";

import { HEAVY_PLUGIN_IDS } from "./guards";
import { awaitCncordTools, cncordTools } from "./store";

export const ONBOARDING_FILE = "cncord/onboarding.json";
export const IMPORTED_BACKUP_FILE = "cncord/imported-backup.json";

/** The privacy toggles' plugins, as named in plugins/manifest.ts */
export const TRACKER_WALL_PLUGIN = "endcord.cncord-tracker-wall";
export const SILENT_TYPING_PLUGIN = "endcord.silent-typing";

export type OnboardingShape = "vault" | "prism";
export type OnboardingPerformance = "light" | "balanced" | "wow";
export type OnboardingLanguage = "auto" | "en" | "fr" | "es" | "tr" | "ru";
export type OnboardingFontSize = "s" | "m" | "l" | "xl";

/** Text-size scale per onboarding pick, for accessibility consumers of the stored pref */
export const FONT_SCALES: Record<OnboardingFontSize, number> = { s: 1, m: 1.15, l: 1.3, xl: 1.45 };

export interface OnboardingPrefs {
    completed: boolean;
    /** Finished by the user, not marked done quietly for an existing install */
    userCompleted: boolean;
    /** Null when the file names no known version: that choice is left alone, not reset */
    version: VersionId | null;
    shape: OnboardingShape | null;
    trackerWall: boolean;
    silentTyping: boolean;
    performance: OnboardingPerformance | null;
    language: OnboardingLanguage | null;
    fontSize: OnboardingFontSize | null;
    importPending: boolean;
    importPath: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T | null =>
    typeof value === "string" && (allowed as readonly string[]).includes(value) ? value as T : null;

/** The onboarding file's choices, cleaned; null when the text isn't that file at all */
export function parseOnboarding(text: string): OnboardingPrefs | null {
    let raw: unknown;
    try {
        raw = JSON.parse(text);
    } catch {
        return null;
    }
    if (!isRecord(raw)) return null;
    const privacy = isRecord(raw.privacy) ? raw.privacy : {};
    const backup = isRecord(raw.import) ? raw.import : {};
    return {
        completed: raw.completed === true,
        userCompleted: raw.userCompleted === true,
        version: isVersionId(raw.version) ? raw.version : null,
        shape: oneOf(raw.shape, ["vault", "prism"] as const),
        trackerWall: privacy.trackerWall === true,
        silentTyping: privacy.silentTyping === true,
        performance: oneOf(raw.performance, ["light", "balanced", "wow"] as const),
        language: oneOf(raw.language, ["auto", "en", "fr", "es", "tr", "ru"] as const),
        fontSize: oneOf(raw.fontSize, ["s", "m", "l", "xl"] as const),
        importPending: backup.pending === true,
        importPath: typeof backup.path === "string" ? backup.path : "",
    };
}

/**
 * The hash that decides "already applied": the choices that change the app, in one order.
 * Import pending/path are left out on purpose — the import is settled by the backup file
 * being consumed, and native defaults may mirror pending=true again afterwards.
 */
export function onboardingHash(prefs: OnboardingPrefs): string {
    const canonical = JSON.stringify([
        prefs.version, prefs.shape, prefs.trackerWall, prefs.silentTyping,
        prefs.performance, prefs.language, prefs.fontSize,
    ]);
    // FNV-1a, the same hash the i18n tables use
    let h = 0x811c9dc5;
    for (let i = 0; i < canonical.length; i++) h = Math.imul(h ^ canonical.charCodeAt(i), 0x01000193);
    return (h >>> 0).toString(36);
}

export interface OnboardingPlan {
    /** Why nothing applies, when it doesn't */
    skip: "not-completed" | "safe-mode" | "already-applied" | null;
    /** A backup import is waiting: restore it instead of applying the other choices */
    importPending: boolean;
    switchTo: VersionId | null;
    themeId: string | null;
    /** Privacy plugins to turn on. A toggle left off never turns a plugin off: the user may
     *  have enabled it themselves in the plugin list since */
    enablePlugins: string[];
    /** Heavy plugins to turn off (performance "light"); balanced and wow turn nothing off */
    disablePlugins: string[];
    language: OnboardingLanguage | null;
    fontSize: OnboardingFontSize | null;
}

/** What applying these choices would do, given where the app is now. Pure. */
export function planOnboardingApply(
    prefs: OnboardingPrefs,
    now: { currentVersion: VersionId; appliedHash: string | null | undefined; safeMode: boolean; },
): OnboardingPlan {
    const idle: OnboardingPlan = {
        skip: null, importPending: false, switchTo: null, themeId: null,
        enablePlugins: [], disablePlugins: [], language: null, fontSize: null,
    };
    if (!prefs.completed || !prefs.userCompleted) return { ...idle, skip: "not-completed" };
    if (now.safeMode) return { ...idle, skip: "safe-mode" };
    // The import is checked before the hash: a backup picked in a re-run of setup has to
    // restore even when the other choices didn't change
    if (prefs.importPending) return { ...idle, importPending: true };
    if (now.appliedHash === onboardingHash(prefs)) return { ...idle, skip: "already-applied" };
    return {
        skip: null,
        importPending: false,
        switchTo: prefs.version && prefs.version !== now.currentVersion ? prefs.version : null,
        themeId: prefs.shape ? BUILTIN_THEME_PREFIX + prefs.shape : null,
        enablePlugins: [
            ...(prefs.trackerWall ? [TRACKER_WALL_PLUGIN] : []),
            ...(prefs.silentTyping ? [SILENT_TYPING_PLUGIN] : []),
        ],
        disablePlugins: prefs.performance === "light" ? [...HEAVY_PLUGIN_IDS] : [],
        language: prefs.language,
        fontSize: prefs.fontSize,
    };
}

/** Clears import.pending in the mirrored file, keeping every other key as native wrote it */
async function clearImportPending(text: string) {
    try {
        const raw = JSON.parse(text) as Record<string, unknown>;
        const backup = isRecord(raw.import) ? raw.import : {};
        raw.import = { ...backup, pending: false };
        await writeFile(ONBOARDING_FILE, JSON.stringify(raw, null, 2));
    } catch (e) {
        // The consumed backup file is the real guard against restoring twice; this is tidiness
        logger.warn("Couldn't clear the onboarding import flag", e);
    }
}

/**
 * Restores the backup onboarding imported:
 *   "restored" — done, the caller reloads
 *   "missing"  — pending in the defaults, but the file was already consumed (or never
 *                landed); the setup choices should apply as normal
 *   "invalid"  — the file isn't a backup; it is removed (a copy — the user's file is
 *                untouched) so it isn't retried on every boot, and the setup choices apply
 *   "failed"   — the restore itself broke part-way; the setup choices stay unapplied
 *                rather than landing on top of a half-restored state
 */
async function restoreImportedBackup(onboardingText: string): Promise<"restored" | "missing" | "invalid" | "failed"> {
    if (!await fileExists(IMPORTED_BACKUP_FILE).catch(() => false)) {
        await clearImportPending(onboardingText);
        return "missing";
    }
    let backup;
    try {
        backup = parseBackup(await readFile(IMPORTED_BACKUP_FILE));
    } catch (e) {
        logger.error("The file imported in onboarding isn't a Cncord backup; applying the setup choices instead", e);
        await removeFile(IMPORTED_BACKUP_FILE).catch(() => { });
        await clearImportPending(onboardingText);
        return "invalid";
    }
    try {
        await restoreBackup(backup);
    } catch (e) {
        logger.error("The backup imported in onboarding couldn't be restored", e);
        await removeFile(IMPORTED_BACKUP_FILE).catch(() => { });
        await clearImportPending(onboardingText);
        return "failed";
    }
    await removeFile(IMPORTED_BACKUP_FILE).catch(() => { });
    await clearImportPending(onboardingText);
    return "restored";
}

/**
 * Applies the native onboarding choices once per change. Never throws, never blocks boot:
 * wired fire-and-forget after plugins start. A version switch or a backup restore reloads
 * Discord at the end, which is what onboarding promised ("applies on restart").
 */
export async function applyOnboarding(): Promise<void> {
    try {
        if (!await fileExists(ONBOARDING_FILE).catch(() => false)) return;
        const text = await readFile(ONBOARDING_FILE);
        const prefs = parseOnboarding(text);
        if (!prefs) return;

        await awaitCncordTools();
        const now = {
            currentVersion: currentVersion(),
            appliedHash: cncordTools.onboardingAppliedHash,
            safeMode: settings.safeMode?.enabled === true,
        };
        let plan = planOnboardingApply(prefs, now);
        if (plan.skip) return;

        if (plan.importPending) {
            const outcome = await restoreImportedBackup(text);
            if (outcome === "restored" || outcome === "failed") {
                // Marked so the setup choices don't land on top of the restored (or
                // half-restored) backup next boot
                cncordTools.onboardingAppliedHash = onboardingHash(prefs);
                if (outcome === "restored") BundleUpdaterManager.reload();
                return;
            }
            // No backup to restore: the choices from this setup apply as normal
            plan = planOnboardingApply({ ...prefs, importPending: false }, now);
            if (plan.skip) return;
        }

        // Marked before the switch: a reload must never find these choices unapplied
        cncordTools.onboardingAppliedHash = onboardingHash(prefs);

        let switched = false;
        if (plan.switchTo) {
            try {
                switched = await switchVersion(plan.switchTo);
            } catch (e) {
                // The old version was put back by switchVersion; the rest still applies,
                // and the version can be switched by hand in Settings > Cncord > Versions
                logger.error(`Couldn't switch to ${plan.switchTo} from onboarding`, e);
            }
        }

        // After the switch, so these land in the version the user picked: its profile
        // theme and plugin flags were just applied, and the onboarding choices win over
        // the preset's. Plugin flags changed here are snapshotted into that version's
        // profile on the next switch away, like any change made in the plugin list.
        if (plan.language) settings.language = plan.language;
        if (plan.fontSize) cncordTools.onboardingFontSize = plan.fontSize;

        for (const id of plan.enablePlugins) {
            if (pluginSettings[id] == null || isPluginEnabled(id)) continue;
            // Not started live when a reload is coming: it starts with Discord instead
            await enablePlugin(id, !switched).catch(e => logger.error(`Couldn't turn on ${id} from onboarding`, e));
        }
        for (const id of plan.disablePlugins) {
            if (!isPluginEnabled(id)) continue;
            try {
                disablePlugin(id);
            } catch (e) {
                logger.error(`Couldn't turn off ${id} for light performance`, e);
            }
        }

        if (plan.themeId && getCurrentTheme()?.id !== plan.themeId) {
            try {
                if (!themes[plan.themeId]) await fetchTheme(plan.themeId);
                if (themes[plan.themeId]) await selectTheme(themes[plan.themeId]);
            } catch (e) {
                logger.error(`Couldn't select the ${prefs.shape} theme from onboarding`, e);
            }
        }

        logger.log("Applied the onboarding choices");
        if (switched) BundleUpdaterManager.reload();
    } catch (e) {
        logger.error("Couldn't apply the onboarding choices; Discord carries on as it was", e);
    }
}
