/*
 * Cncord versions: each one remembers which plugins are on, and its own theme and font.
 * Switching saves the current choices, applies the target's and needs a reload.
 * A version used for the first time starts as a copy of the current one, with its own look on top.
 *
 * Switching is atomic as far as the phone allows (there is no rename or fsync to lean on):
 *   1. A pending-switch marker (cncord/pending-switch.json, beside the profiles) is written and
 *      awaited before anything visible changes. It carries both profiles, so boot can finish the
 *      switch or undo it without guessing. It is its own file, written directly, because the
 *      profile storage writes are debounced and its last-good copy is only refreshed now and then:
 *      a kill mid-switch could otherwise lose the marker while keeping the half-applied state.
 *   2. First-use copies of plugin settings are made. They sit in files only the target version
 *      reads, so a kill here changes nothing the current version sees.
 *   3. The target profile is applied (plugin on/off flags, theme, font): the visible part.
 *   4. Commit point: the profiles and `current` are written last, in one storage write, and flushed.
 *   5. The marker is cleared (a resolved tombstone is written first, then the file is removed, so a
 *      marker that can't be deleted still can't act twice).
 * On the next start reconcilePendingSwitch() runs before plugins load and before the store version
 * is set: marker + current === target means the commit landed, so the marker is just cleared;
 * marker + current !== target means it didn't, so the old profile is applied again and the marker
 * cleared. Either way the app boots into one whole version, never a mix.
 *
 * Recovery: the version that last came up properly (the boot guard's stable start, outside safe
 * mode) is kept as lastGood. If a later version crash-loops into safe mode, that version is marked
 * bad and the safe-mode notice offers going back to lastGood; the Versions page offers the same.
 *
 * What is per-version today: built-in plugin on/off flags, built-in plugin settings files
 * (versionStores.ts), theme and font. Repository ("Bunny") plugins keep their on/off flag per
 * version too (it lives in the same pluginSettings map), but their settings file
 * (plugins/storage/<id>.json, named in lib/addons/plugins/api.ts) and Vendetta plugins' settings
 * and on/off flags (VENDETTA_PLUGINS and a store named by the plugin's link, in
 * core/vendetta/plugins.ts) are still shared between versions. Making those per-version needs
 * those two files to name their stores through versionStores.ts (a suffix on the store name,
 * purge of every version's copy on removal, and the Vendetta enabled flag joining the profile);
 * until then copying their files here would be theatre, since nothing would read the copies.
 */

import { awaitStorage as awaitVendettaStorage, filePathFixer } from "@core/vendetta/storage";
import { pluginStoreName } from "@core/versionStores";
import { fonts, saveFont, selectFont } from "@lib/addons/fonts";
import { BUILTIN_FONTS } from "@lib/addons/fonts/builtin";
import { pluginSettings } from "@lib/addons/plugins";
import { fetchTheme, getCurrentTheme, selectTheme, themes, writeThemeToNative } from "@lib/addons/themes";
import { BUILTIN_THEME_PREFIX, isBuiltinTheme } from "@lib/addons/themes/builtin";
import { fileExists, readFile, removeFile, writeDocument, writeFile } from "@lib/api/native/fs";
import { NativeFileModule } from "@lib/api/native/modules";
import { awaitStorage, createStorage, flushStorages } from "@lib/api/storage";
import { logger } from "@lib/utils/logger";

export const VERSIONS = ["normal", "v1", "v2", "v3", "v4", "v5"] as const;
export type VersionId = typeof VERSIONS[number];

export const isVersionId = (value: unknown): value is VersionId =>
    typeof value === "string" && (VERSIONS as readonly string[]).includes(value);

/**
 * The look a version starts with, so each one differs from the first switch. Only built-in themes
 * and suggested fonts, so nothing has to be fetched from a link the user didn't choose; a font that
 * isn't installed yet is downloaded once during the switch, and if that fails the version simply
 * starts without it and tries again next time. Normal keeps the user's current look.
 *
 * The personalities follow what people ask mobile mods for (see RESEARCH-USERS.md): V1 PC-like
 * power with declutter, V2 dark and private, V3 maximum customization, V4 mobile quick
 * navigation, V5 a lab for experiments. V2 starts on VAULT, the true-black AMOLED theme, and V4
 * on PRISM, the glass-chrome theme; there is still no old-UI layout theme in the built-ins, and
 * no preset can rearrange Discord's screens. A version already in use keeps the theme in its
 * stored profile, so this only decides the first switch into V2 and V4.
 */
const STARTING_LOOKS: Partial<Record<VersionId, { theme: string; font: string; }>> = {
    v1: { theme: "midnight", font: "Barlow" },
    v2: { theme: "vault", font: "Atkinson Hyperlegible" },
    v3: { theme: "forest", font: "Poppins" },
    v4: { theme: "prism", font: "Fira Sans" },
    v5: { theme: "neon", font: "VT323" },
};

/**
 * The plugins a version turns on the first time, after the project it is modelled on. Every ID is
 * a built-in plugin from plugins/manifest.ts. The user's own enabled plugins stay on: a preset
 * adds its personality, it never turns the user's choices off.
 */
const STARTING_PLUGINS: Partial<Record<VersionId, string[]>> = {
    // V1, Vencord spirit: the desktop power tools, message logger, declutter
    v1: ["endcord.message-logger", "endcord.silent-typing", "endcord.show-hidden-channels", "endcord.permissions-viewer", "endcord.clear-urls", "endcord.view-icons", "endcord.view-raw", "endcord.reveal-all-spoilers", "endcord.platform-indicators", "endcord.call-timer", "endcord.read-all-notifications", "endcord.volume-booster", "endcord.declutter", "endcord.hide-chat-buttons", "endcord.fake-nitro"],
    // V2, Nightcord spirit: anti-delete/anti-nickname, privacy, stream safety
    v2: ["endcord.anti-delete-message", "endcord.anti-move-deco", "endcord.anti-nickname", "endcord.event-logs", "endcord.export-dm", "endcord.realtime-timestamps", "endcord.smooth-type", "endcord.stream-proof", "endcord.cancel-friend-request", "endcord.no-dm-while-streaming", "endcord.no-track", "endcord.secret-guard", "endcord.privacy-curtain", "endcord.blur-nsfw", "endcord.hide-endcord"],
    // V3, Equicord spirit: customization and profile cosmetics on top of the logger
    v3: ["endcord.message-logger-enhanced", "endcord.show-roles-in-chat", "endcord.toast-notifications", "endcord.theme-library", "endcord.recent-dm-switcher", "endcord.friendship-ranks", "endcord.voice-stats", "endcord.url-highlighter", "endcord.timezones", "endcord.scheduled-messages", "endcord.quoter", "endcord.custom-profile", "endcord.fake-profile-themes", "endcord.decor", "endcord.usrbg"],
    // V4, Unbound spirit: mobile-first quick navigation
    v4: ["endcord.pin-dms", "endcord.jump-to", "endcord.recent-channel-switcher", "endcord.quick-theme-switcher", "endcord.character-counter", "endcord.better-commands", "endcord.hide-servers", "endcord.favorite-emoji-first", "endcord.better-gif-load", "endcord.message-translate"],
    // V5, the lab: experiments and toys, expect rough edges
    v5: ["endcord.experiments", "endcord.discord-dev-banner", "endcord.startup-timings", "endcord.custom-rpc", "endcord.oneko", "endcord.click-sparkles", "endcord.auto-vaporwave", "endcord.snowfall", "endcord.husk", "endcord.animalese"],
};

export interface VersionProfile {
    plugins: Record<string, boolean>;
    theme: string | null;
    font: string | null;
}

interface VersionStorage {
    current?: VersionId;
    profiles?: Partial<Record<VersionId, VersionProfile>>;
    /** The version that last came up properly outside safe mode: where recovery goes back to */
    lastGood?: VersionId;
    lastGoodAt?: number;
    /** Versions that crash-looped into safe mode, by when; cleared when one comes up properly */
    bad?: Partial<Record<VersionId, number>>;
}

export const versionStorage = createStorage<VersionStorage>("cncord/version-profiles.json");

/**
 * The storages a switch or reconcile reads, loaded. Themes and fonts are Vendetta storages with
 * their own await: the other one resolves immediately for them, which would read them empty.
 */
async function awaitVersionStores() {
    await awaitStorage(versionStorage, pluginSettings);
    await awaitVendettaStorage(themes, fonts);
}

export const versionName = (id: VersionId) => id === "normal" ? "Cncord Normal" : `Cncord ${id.toUpperCase()}`;

export const currentVersion = (): VersionId =>
    isVersionId(versionStorage.current) ? versionStorage.current : "normal";

/** The version recovery would go back to, or null when there is none or it is the one already on */
export function lastGoodVersion(): VersionId | null {
    const lastGood = versionStorage.lastGood;
    return isVersionId(lastGood) && lastGood !== currentVersion() ? lastGood : null;
}

export const isVersionBad = (id: VersionId) => typeof versionStorage.bad?.[id] === "number";

/** A profile in the shape everything reads, whatever a hand-edited or damaged file held */
export function cleanProfile(value: unknown): VersionProfile | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const raw = value as Record<string, unknown>;
    const plugins: Record<string, boolean> = {};
    if (raw.plugins && typeof raw.plugins === "object" && !Array.isArray(raw.plugins)) {
        for (const [id, on] of Object.entries(raw.plugins as Record<string, unknown>).slice(0, 2000)) {
            if (typeof on === "boolean" && id.length > 0 && id.length < 200) plugins[id] = on;
        }
    }
    const name = (v: unknown) => typeof v === "string" && v.length > 0 && v.length <= 500 ? v : null;
    return { plugins, theme: name(raw.theme), font: name(raw.font) };
}

/** The stored profiles, cleaned; a damaged entry is dropped rather than applied */
export function storedProfiles(): Partial<Record<VersionId, VersionProfile>> {
    const profiles: Partial<Record<VersionId, VersionProfile>> = {};
    for (const id of VERSIONS) {
        const profile = cleanProfile(versionStorage.profiles?.[id]);
        if (profile) profiles[id] = profile;
    }
    return profiles;
}

/** The choices in effect right now, as a profile */
export function profileSnapshot(): VersionProfile {
    return {
        plugins: Object.fromEntries(Object.entries(pluginSettings).map(([id, s]) => [id, s?.enabled === true])),
        theme: getCurrentTheme()?.id ?? null,
        font: fonts.__selected ?? null,
    };
}

/** The profile a version starts with the first time: the current choices, its look, its plugins on */
function startingProfile(target: VersionId, now: VersionProfile): VersionProfile {
    const look = STARTING_LOOKS[target];
    return {
        plugins: { ...now.plugins, ...Object.fromEntries((STARTING_PLUGINS[target] ?? []).map(id => [id, true])) },
        theme: look ? BUILTIN_THEME_PREFIX + look.theme : now.theme,
        font: look ? look.font : now.font,
    };
}

/**
 * Applies a profile's plugin flags, theme and font. Plugins added since the profile was saved keep
 * their current state; a theme or font removed since then falls back to none.
 *
 * earlyBoot is for reconcile, before Discord's stores exist: the theme is written to its store and
 * to the file the loader reads, but not pushed into Discord's colors (that needs stores that
 * aren't up yet), so the corrected theme shows from the next start. Plugin flags, the part that
 * can crash-loop, are correct immediately.
 */
async function applyProfile(profile: VersionProfile, { earlyBoot = false, installFont = false } = {}) {
    for (const [id, enabled] of Object.entries(profile.plugins)) {
        const plugin = pluginSettings[id];
        if (plugin) plugin.enabled = enabled;
    }

    // Built-in themes are made by the app itself, so a missing one can be added again without a download
    if (profile.theme && !themes[profile.theme] && isBuiltinTheme(profile.theme)) await fetchTheme(profile.theme);
    const theme = profile.theme ? themes[profile.theme] ?? null : null;
    if (earlyBoot) {
        for (const id of Object.keys(themes)) themes[id].selected = id === theme?.id;
        await writeThemeToNative(theme ?? {});
    } else {
        await selectTheme(theme);
    }

    // A preset font that isn't installed yet is downloaded once, during a switch the user asked
    // for; never during boot reconcile, and a failure just leaves the version without it for now
    if (profile.font && !(profile.font in fonts) && installFont) {
        const builtin = BUILTIN_FONTS.find(f => f.definition.name === profile.font);
        if (builtin) {
            try {
                await saveFont({ ...builtin.definition, main: { ...builtin.definition.main } });
            } catch (e) {
                logger.error(`Couldn't download the ${profile.font} font for this version`, e);
            }
        }
    }
    await selectFont(profile.font && profile.font in fonts ? profile.font : null);
}

/** A version used for the first time gets a copy of the current plugin settings, which it then changes on its own */
async function copyPluginSettings(from: VersionId, to: VersionId) {
    const documents = NativeFileModule.getConstants().DocumentsDirPath;
    await Promise.all(Object.keys(pluginSettings).map(async id => {
        const source = `${documents}/vd_mmkv/${pluginStoreName(id, from)}`;
        if (!await NativeFileModule.fileExists(source)) return;
        const text = await NativeFileModule.readFile(source, "utf8");
        const target = `vd_mmkv/${pluginStoreName(id, to)}`;
        await writeDocument(filePathFixer(target), text);
        // And its last good copy, so a damaged target file can't bring back an older state
        await writeDocument(filePathFixer(`${target}.bak`), text).catch(() => { });
    }));
}

// ---- The pending-switch marker --------------------------------------------------------------------

const MARKER = "cncord/pending-switch.json";

export interface PendingSwitch {
    from: VersionId;
    to: VersionId;
    at: number;
    /** The target had no profile yet: its plugin settings were copied, and a rollback must not keep a half copy as its start */
    firstUse: boolean;
    fromProfile: VersionProfile;
    toProfile: VersionProfile;
}

/** The marker in the shape reconcile trusts, or null for a resolved, damaged or foreign file */
export function cleanPendingSwitch(value: unknown): PendingSwitch | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const raw = value as Record<string, unknown>;
    if (raw.resolved === true || !isVersionId(raw.from) || !isVersionId(raw.to) || raw.from === raw.to) return null;
    const fromProfile = cleanProfile(raw.fromProfile);
    const toProfile = cleanProfile(raw.toProfile);
    if (!fromProfile || !toProfile) return null;
    return {
        from: raw.from,
        to: raw.to,
        at: typeof raw.at === "number" && Number.isFinite(raw.at) ? raw.at : 0,
        firstUse: raw.firstUse === true,
        fromProfile,
        toProfile,
    };
}

/**
 * Writes the marker before a switch (or a backup restore) applies anything. The same text goes to
 * its .bak beside it, since a kill in the middle of the write can leave the marker itself torn.
 */
export async function writePendingSwitch(marker: PendingSwitch) {
    const text = JSON.stringify(marker);
    await writeFile(MARKER, text);
    await writeFile(`${MARKER}.bak`, text).catch(() => { });
}

async function readPendingSwitch(): Promise<PendingSwitch | null> {
    for (const path of [MARKER, `${MARKER}.bak`]) {
        try {
            if (!await fileExists(path)) continue;
            const raw = JSON.parse(await readFile(path));
            // A resolved tombstone is the end of it: its copy beside it says the same
            if (raw?.resolved === true) return null;
            const marker = cleanPendingSwitch(raw);
            if (marker) return marker;
        } catch {
            // Torn or unreadable: the copy beside it gets its chance
        }
    }
    return null;
}

/**
 * Clears the marker. The resolved tombstone is written first: if removing the file then fails, the
 * marker that is left behind is one reconcile ignores, instead of one that would undo a switch
 * that already happened (or revert changes made since a failed one).
 */
export async function clearPendingSwitch() {
    const tombstone = JSON.stringify({ resolved: true, at: Date.now() });
    await writeFile(MARKER, tombstone).catch(() => { });
    await writeFile(`${MARKER}.bak`, tombstone).catch(() => { });
    await removeFile(MARKER).catch(() => { });
    await removeFile(`${MARKER}.bak`).catch(() => { });
}

export type ReconcileResult =
    | { action: "none"; }
    | { action: "completed" | "rolled-back"; from: VersionId; to: VersionId; };

/**
 * Settles a switch a kill interrupted, at boot, before the store version is set or any plugin
 * loads. Deterministic: the commit point is `current` in the profiles file, so a marker whose
 * target is current completed and is only cleared (nothing is re-applied: the user may have
 * changed that version since), and any other marker rolls back to the profile it came from.
 * A failure here never stops Discord from starting; the marker stays for the next start.
 */
export async function reconcilePendingSwitch(): Promise<ReconcileResult> {
    let marker: PendingSwitch | null;
    try {
        marker = await readPendingSwitch();
    } catch (e) {
        logger.error("Couldn't read the pending version switch", e);
        return { action: "none" };
    }
    if (!marker) return { action: "none" };

    try {
        await awaitVersionStores();
        const current = currentVersion();
        const profiles = storedProfiles();
        // Whichever way it settles, both profiles are on record: a rollback after a backup restore
        // may land on a version the restored profiles don't have
        profiles[marker.from] ??= marker.fromProfile;
        if (current === marker.to) {
            profiles[marker.to] ??= marker.toProfile;
            versionStorage.profiles = profiles;
            await flushStorages();
            await clearPendingSwitch();
            logger.log(`Finished the interrupted switch to ${versionName(marker.to)}`);
            return { action: "completed", from: marker.from, to: marker.to };
        }

        // The commit never landed, so the old version is still the current one; what was applied
        // of the target (plugin flags, theme, font) is put back. A first-use target keeps no
        // profile, so its next switch copies plugin settings again instead of trusting a half copy
        if (marker.firstUse) delete profiles[marker.to];
        versionStorage.profiles = profiles;
        versionStorage.current = marker.from;
        await applyProfile(marker.fromProfile, { earlyBoot: true });
        await flushStorages();
        await clearPendingSwitch();
        logger.log(`Rolled back the interrupted switch to ${versionName(marker.to)}; still on ${versionName(marker.from)}`);
        return { action: "rolled-back", from: marker.from, to: marker.to };
    } catch (e) {
        logger.error("Couldn't settle the interrupted version switch; it will be tried again next start", e);
        return { action: "none" };
    }
}

// ---- Switching and recovery -----------------------------------------------------------------------

/**
 * Switches to a version; the caller reloads. Resolves false when already on it. On failure the old
 * profile is applied again before the error is thrown, and if even that fails the marker is left
 * for reconcile on the next start.
 */
export async function switchVersion(target: VersionId): Promise<boolean> {
    await awaitVersionStores();
    const from = currentVersion();
    if (target === from) return false;

    const profiles = storedProfiles();
    const now = profileSnapshot();
    // In safe mode no theme is selected, which says nothing about the version's theme: keep the stored one
    now.theme ??= profiles[from]?.theme ?? null;
    now.font ??= profiles[from]?.font ?? null;
    const firstUse = !profiles[target] && target !== "normal";
    const next = profiles[target] ?? startingProfile(target, now);

    await writePendingSwitch({ from, to: target, at: Date.now(), firstUse, fromProfile: now, toProfile: next });
    try {
        if (firstUse) {
            await flushStorages();
            await copyPluginSettings(from, target);
        }
        await applyProfile(next, { installFont: true });

        // Commit point, written last: profiles and current in one write, flushed before the marker goes
        versionStorage.profiles = { ...profiles, [from]: now, [target]: next };
        versionStorage.current = target;
        await flushStorages();
    } catch (e) {
        try {
            await applyProfile(now);
            versionStorage.profiles = { ...profiles, [from]: now };
            versionStorage.current = from;
            await flushStorages();
            await clearPendingSwitch();
        } catch (rollbackError) {
            logger.error("Couldn't undo the failed version switch; the next start will", rollbackError);
        }
        throw e;
    }
    await clearPendingSwitch();
    return true;
}

/**
 * This start came up properly, outside safe mode (the boot guard decides when): the current
 * version is the one recovery goes back to, and it is no longer marked bad.
 */
export function markCurrentVersionGood() {
    const current = currentVersion();
    const changed = versionStorage.lastGood !== current || isVersionBad(current);
    versionStorage.lastGood = current;
    versionStorage.lastGoodAt = Date.now();
    if (versionStorage.bad?.[current] !== undefined) {
        const bad = { ...versionStorage.bad };
        delete bad[current];
        versionStorage.bad = bad;
    }
    // Backgrounding is one of the ways a start counts as good, and the app may be killed right
    // after: don't leave this in the debounce
    if (changed) flushStorages().catch(e => logger.error("Couldn't record the last good version", e));
}

/** The current version crash-looped into safe mode: remember it, so the UI can say so */
export function markCurrentVersionBad() {
    const current = currentVersion();
    if (isVersionBad(current)) return;
    versionStorage.bad = { ...versionStorage.bad, [current]: Date.now() };
    flushStorages().catch(e => logger.error("Couldn't mark the version that crash-looped", e));
}

/**
 * Goes back to the last version that came up properly; the caller reloads. The bad version's
 * profile is kept as it was, so it can be fixed and tried again. Resolves false when there is
 * nowhere to go back to.
 */
export async function revertToLastGoodVersion(): Promise<boolean> {
    const target = lastGoodVersion();
    if (!target) return false;
    return switchVersion(target);
}
