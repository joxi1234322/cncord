/*
 * Endcord for Android
 * Copyright (c) 2026 rootpoi and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Backs up Endcord's settings to a file the user keeps, and restores them, like Endcord PC's settings export.
 *
 * A backup only carries what is safe to take from a file someone else made: the language, which plugins are on and
 * their settings, what the user made with plugins (profiles, notes, collections...) and the addresses of their
 * themes and fonts. Developer settings stay out (DevTools on start or the eval command would let whoever made the file
 * run code in the app), and so do plugins from repositories, which are code, and the logs plugins keep.
 *
 * Format v2 also carries every Cncord version: all profiles, which version is current, and each
 * other version's plugin settings (the current version's are the top-level ones, as in v1, so a
 * v1 reader still gets the active setup and the file doesn't carry it twice). Restoring writes the
 * profiles and the per-version settings, applies the backup's current version last, and the caller
 * reloads. v1 files restore as before, into the version that is on. Repository and Vendetta plugin
 * settings stay out in both formats: they are code-adjacent, and there is no list of which of their
 * settings are secrets to leave behind.
 */

import { LANGUAGES, t } from "@core/i18n";
import { pluginStoreName } from "@core/versionStores";
import { awaitStorage as awaitVendettaStorage, filePathFixer } from "@core/vendetta/storage";
import {
    cleanProfile, clearPendingSwitch, currentVersion, isVersionId, profileSnapshot, storedProfiles,
    VERSIONS, type VersionId, type VersionProfile, versionStorage, writePendingSwitch,
} from "@core/versions";
import { fonts, installFont, saveFont, selectFont } from "@lib/addons/fonts";
import { BUILTIN_FONTS } from "@lib/addons/fonts/builtin";
import { corePluginInstances, pluginSettings } from "@lib/addons/plugins";
import { fetchTheme, getCurrentTheme, selectTheme, themes } from "@lib/addons/themes";
import { isBuiltinTheme } from "@lib/addons/themes/builtin";
import { writeDocument } from "@lib/api/native/fs";
import { NativeFileModule } from "@lib/api/native/modules";
import { settings } from "@lib/api/settings";
import { awaitStorage, flushStorages } from "@lib/api/storage";
import { isSafeObject } from "@lib/utils/safeJson";
import { manifest } from "@plugins/manifest";
import { version } from "bunny-build-info";

const FORMAT = "endcord-settings";
const VERSION = 2;
/** Larger than any backup Endcord makes; a bigger file isn't one */
export const MAX_BACKUP_SIZE = 8 * 1024 * 1024;

/** The general settings a backup carries */
const SETTINGS_KEYS = ["language", "enableDiscordDeveloperSettings"] as const;

/**
 * Plugin settings a backup never carries, and that restoring one leaves as they are: secrets (API keys, passwords),
 * which a shared backup would give away, and the address ChatGPT sends its key to, which a backup someone else made
 * could point elsewhere
 */
const PRIVATE_SETTING = /^(api_?key|password|token|secret|base_?url)$/i;

/** Also those a plugin marks sensitive, as on Endcord PC */
const isPrivate = (pluginId: string, key: string) => PRIVATE_SETTING.test(key) || !!manifest.find(p => p.id === pluginId)?.sensitive?.includes(key);

const withoutPrivate = (pluginId: string, store: JsonObject): JsonObject =>
    Object.fromEntries(Object.entries(store).filter(([key]) => !isPrivate(pluginId, key)));
const onlyPrivate = (pluginId: string, store: JsonObject | undefined): JsonObject =>
    Object.fromEntries(Object.entries(store ?? {}).filter(([key]) => isPrivate(pluginId, key)));

/** Storages of what the user made with plugins; the logs and caches plugins keep for themselves aren't in backups */
const DATA_STORES = [
    "ENDCORD_BOOKMARKS", "ENDCORD_CHANNEL_NOTES", "ENDCORD_CUSTOM_PROFILE", "ENDCORD_CUSTOM_SOUNDS",
    "ENDCORD_FAKE_CONNECTIONS", "ENDCORD_FAKE_DMS", "ENDCORD_FAVORITE_MEDIA", "ENDCORD_FRIEND_NICKNAMES",
    "ENDCORD_FRIEND_TAGS", "ENDCORD_GIF_COLLECTIONS", "ENDCORD_MESSAGE_TAGS", "ENDCORD_MESSAGE_VAULT", "ENDCORD_PINS",
    "ENDCORD_PROFILE_SETS", "ENDCORD_STATUS_PRESETS", "ENDCORD_TEXT_REPLACE_RULES",
];

type Json = null | boolean | number | string | Json[] | { [key: string]: Json; };
type JsonObject = { [key: string]: Json; };

export interface Backup {
    format: typeof FORMAT;
    version: number;
    /** The Endcord version that made it */
    endcord: string;
    createdAt: string;
    settings: Partial<Record<typeof SETTINGS_KEYS[number], Json>>;
    /** Built-in plugins by ID, and whether each is on */
    plugins: Record<string, boolean>;
    /** Endcord plugins' settings by plugin ID */
    pluginSettings: Record<string, JsonObject>;
    /** What the user made with plugins, by storage */
    data: Record<string, JsonObject>;
    themes: { urls: string[]; selected: string | null; };
    fonts: { urls: string[]; selected: string | null; };
    /** Every Cncord version (format v2; absent in v1). The current version's plugin settings are the top-level ones */
    versions?: {
        current: VersionId;
        profiles: Partial<Record<VersionId, VersionProfile>>;
        /** Plugin settings by version, then plugin ID. A version missing here keeps the settings it has on this phone */
        pluginSettings: Partial<Record<VersionId, Record<string, JsonObject>>>;
    };
}

const storePath = (name: string) => `vd_mmkv/${name}`;

async function readStore(name: string): Promise<JsonObject | undefined> {
    const path = `${NativeFileModule.getConstants().DocumentsDirPath}/${storePath(name)}`;
    if (!await NativeFileModule.fileExists(path)) return undefined;
    try {
        const data = JSON.parse(await NativeFileModule.readFile(path, "utf8"));
        return isPlainObject(data) ? data : undefined;
    } catch {
        return undefined;
    }
}

async function writeStore(name: string, data: JsonObject) {
    const text = JSON.stringify(data);
    // Where Endcord's storages write it, which on iOS isn't the same path as where they read it from
    await writeDocument(filePathFixer(storePath(name)), text);
    // And its last good copy, which would otherwise bring back what was there before the restore if the file got damaged
    await writeDocument(filePathFixer(`${storePath(name)}.bak`), text).catch(() => { });
}

function isPlainObject(value: unknown): value is JsonObject {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}


// Not with URL, which React Native only partly implements
const isHttps = (url: unknown): url is string => typeof url === "string" && /^https:\/\/\S+$/i.test(url);

/** A picture a profile may point at: one Discord serves, or one picked on this phone */
const PROFILE_PICTURE = /^(?:data:image\/|https:\/\/(?:cdn\.discordapp\.com|media\.discordapp\.net)\/)/i;

/**
 * Drops the avatar and banner of a CustomProfile store that don't point at Discord or at a picture on this phone. A
 * backup is someone else's file, and your own profile's avatar is loaded from wherever it names: a link to a stranger's
 * server would tell them your address every time Discord drew your profile
 */
function cleanProfilePictures(store: JsonObject): JsonObject {
    const clean = (profile: unknown): void => {
        if (!isPlainObject(profile)) return;
        for (const key of ["avatar", "banner"] as const) {
            if (typeof profile[key] === "string" && !PROFILE_PICTURE.test(profile[key] as string)) delete profile[key];
        }
    };
    const copy = JSON.parse(JSON.stringify(store)) as JsonObject;
    for (const profile of Object.values(isPlainObject(copy.accounts) ? copy.accounts : {})) clean(profile);
    for (const list of Object.values(isPlainObject(copy.presets) ? copy.presets : {})) {
        for (const preset of Array.isArray(list) ? list : []) clean(isPlainObject(preset) ? preset.data : undefined);
    }
    return copy;
}

/**
 * Endcord's settings as the text of a backup file. Without data, only the settings: what the snapshots on the phone
 * keep, since what people made with plugins can be large and isn't what a bad setting breaks
 */
export async function createBackup({ withData = true }: { withData?: boolean; } = {}): Promise<string> {
    await awaitStorage(pluginSettings, versionStorage);
    await awaitVendettaStorage(themes, fonts, settings);

    const plugins: Record<string, boolean> = {};
    for (const id of corePluginInstances.keys()) plugins[id] = Boolean(pluginSettings[id]?.enabled);

    // One version's plugin settings, without the secrets a backup never carries. The current
    // version's are the top-level ones; the others ride in the versions block
    const settingsOf = async (forVersion: VersionId): Promise<Record<string, JsonObject>> => {
        const stores: Record<string, JsonObject> = {};
        await Promise.all(manifest.filter(p => p.hasSettings).map(async p => {
            const store = await readStore(pluginStoreName(p.id, forVersion));
            const shared = store && withoutPrivate(p.id, store);
            if (shared && Object.keys(shared).length) stores[p.id] = shared;
        }));
        return stores;
    };
    const pluginStores = await settingsOf(currentVersion());

    const data: Record<string, JsonObject> = {};
    if (withData) await Promise.all(DATA_STORES.map(async name => {
        const store = await readStore(name);
        if (store && Object.keys(store).length) data[name] = store;
    }));

    // Every version's profile. The current one's is what's in effect now, not the copy from when
    // it was switched to; only built-in plugins are named, as in the top-level list
    const current = currentVersion();
    const profiles = storedProfiles();
    const live = profileSnapshot();
    live.theme ??= profiles[current]?.theme ?? null;
    live.font ??= profiles[current]?.font ?? null;
    profiles[current] = live;
    for (const id of VERSIONS) {
        const profile = profiles[id];
        if (profile) profile.plugins = Object.fromEntries(Object.entries(profile.plugins).filter(([pluginId]) => corePluginInstances.has(pluginId)));
    }

    // The other versions' plugin settings are data like the rest: a settings-only snapshot keeps
    // the profiles (small, and what a bad switch breaks) but not six copies of every setting
    const versionSettings: NonNullable<Backup["versions"]>["pluginSettings"] = {};
    if (withData) await Promise.all(VERSIONS.filter(id => id !== current && profiles[id]).map(async id => {
        const stores = await settingsOf(id);
        if (Object.keys(stores).length) versionSettings[id] = stores;
    }));

    const installedFonts = Object.entries(fonts).filter(([name]) => name !== "__selected") as [string, any][];
    const selectedFont = installedFonts.find(([name]) => name === fonts.__selected)?.[1]?.source;

    // A version's theme that is a link is carried even when it isn't installed right now: the
    // profile names it, and the link is the theme's address
    const themeUrls = [...new Set([
        ...Object.keys(themes).filter(isHttps),
        ...Object.values(profiles).map(profile => profile?.theme).filter(isHttps),
    ])];

    const backup: Backup = {
        format: FORMAT,
        version: VERSION,
        endcord: version,
        createdAt: new Date().toISOString(),
        settings: Object.fromEntries(SETTINGS_KEYS.filter(k => settings[k] !== undefined).map(k => [k, settings[k] as Json])),
        plugins,
        pluginSettings: pluginStores,
        data,
        themes: {
            urls: themeUrls,
            selected: getCurrentTheme()?.id ?? null,
        },
        fonts: {
            urls: installedFonts.map(([, font]) => font?.source).filter(isHttps),
            selected: isHttps(selectedFont) ? selectedFont : null,
        },
        versions: { current, profiles, pluginSettings: versionSettings },
    };
    return JSON.stringify(backup, null, 2);
}

/** The backup in a file's text, keeping only what Endcord takes from backups; throws, with a message to show, when it isn't one */
export function parseBackup(text: string): Backup {
    let parsed: any;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new Error(t("This file isn't an Endcord backup"));
    }
    if (!isPlainObject(parsed) || parsed.format !== FORMAT || typeof parsed.version !== "number") {
        throw new Error(t("This file isn't an Endcord backup"));
    }
    if (parsed.version > VERSION) throw new Error(t("This backup is from a newer Endcord. Update Endcord, then try again."));
    if (!isSafeObject(parsed)) throw new Error(t("This backup is damaged and can't be restored"));

    const object = (value: unknown): JsonObject => isPlainObject(value) ? value : {};
    const raw = object(parsed.settings);
    const backupSettings: Backup["settings"] = {};
    if (raw.language === "auto" || LANGUAGES.some(l => l.code === raw.language)) backupSettings.language = raw.language;
    if (typeof raw.enableDiscordDeveloperSettings === "boolean") backupSettings.enableDiscordDeveloperSettings = raw.enableDiscordDeveloperSettings;

    const plugins = Object.fromEntries(Object.entries(object(parsed.plugins))
        .filter(([id, on]) => corePluginInstances.has(id) && typeof on === "boolean")) as Record<string, boolean>;
    const pluginStores = Object.fromEntries(Object.entries(object(parsed.pluginSettings))
        .filter(([id, store]) => manifest.some(p => p.id === id) && isPlainObject(store))
        .map(([id, store]) => [id, withoutPrivate(id, store as JsonObject)])) as Record<string, JsonObject>;
    const data = Object.fromEntries(Object.entries(object(parsed.data))
        .filter(([name, store]) => DATA_STORES.includes(name) && isPlainObject(store))) as Record<string, JsonObject>;

    const addons = (value: unknown): Backup["themes"] => {
        const list = object(value);
        const urls = [...new Set(Array.isArray(list.urls) ? list.urls.filter(isHttps) : [])].slice(0, 200);
        return { urls, selected: typeof list.selected === "string" && urls.includes(list.selected) ? list.selected : null };
    };
    const backupThemes = addons(parsed.themes);
    // A built-in theme is selected by its ID, not by a link: it needs no download to come back
    if (isBuiltinTheme(object(parsed.themes).selected)) backupThemes.selected = object(parsed.themes).selected as string;
    const backupFonts = addons(parsed.fonts);

    // The versions block (v2), kept to what a backup may name: known versions, built-in plugins,
    // a theme that is a link or a built-in, a font name that could be a font's, and no secrets.
    // A block that doesn't hold together is dropped whole, and the backup restores as a v1 one
    let versions: Backup["versions"];
    const rawVersions = object(parsed.versions);
    if (isVersionId(rawVersions.current)) {
        const rawProfiles = object(rawVersions.profiles);
        const profiles: NonNullable<Backup["versions"]>["profiles"] = {};
        for (const id of VERSIONS) {
            const profile = cleanProfile(rawProfiles[id]);
            if (!profile) continue;
            profiles[id] = {
                plugins: Object.fromEntries(Object.entries(profile.plugins).filter(([pluginId]) => corePluginInstances.has(pluginId))),
                theme: profile.theme && (isHttps(profile.theme) || isBuiltinTheme(profile.theme)) ? profile.theme : null,
                font: profile.font && profile.font.length <= 100 && !/[/\\]/.test(profile.font) && !profile.font.startsWith("__") ? profile.font : null,
            };
        }
        // The current version's profile is the top-level setup; a file without it still means that
        profiles[rawVersions.current] ??= { plugins, theme: backupThemes.selected, font: null };

        const rawSettings = object(rawVersions.pluginSettings);
        const versionSettings: NonNullable<Backup["versions"]>["pluginSettings"] = {};
        for (const id of VERSIONS) {
            const stores = Object.fromEntries(Object.entries(object(rawSettings[id]))
                .filter(([pluginId, store]) => manifest.some(p => p.id === pluginId) && isPlainObject(store))
                .map(([pluginId, store]) => [pluginId, withoutPrivate(pluginId, store as JsonObject)])) as Record<string, JsonObject>;
            if (Object.keys(stores).length) versionSettings[id] = stores;
        }
        versions = { current: rawVersions.current, profiles, pluginSettings: versionSettings };
        // A version's theme link is installed on restore even when the file's theme list left it out
        for (const profile of Object.values(profiles)) {
            if (profile?.theme && isHttps(profile.theme) && !backupThemes.urls.includes(profile.theme)) {
                backupThemes.urls.push(profile.theme);
            }
        }
        backupThemes.urls = backupThemes.urls.slice(0, 200);
    }

    return {
        format: FORMAT,
        version: parsed.version,
        endcord: typeof parsed.endcord === "string" ? parsed.endcord : "?",
        createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
        settings: backupSettings,
        plugins,
        pluginSettings: pluginStores,
        data,
        themes: backupThemes,
        fonts: backupFonts,
        versions,
    };
}

/**
 * Replaces Endcord's settings with a backup's. Discord should reload right after: plugins that are running hold their
 * settings in memory until then. Resolves to how many themes and fonts couldn't be installed again.
 *
 * A v2 backup's versions are written first (profiles, each version's plugin settings), then its
 * current version is applied, with `current` itself written last. When that version isn't the one
 * on, the pending-switch marker goes down before anything is applied, so a kill mid-restore rolls
 * the applied profile back on the next start like an interrupted switch. The per-version setting
 * files already written by then aren't undone by that rollback; the snapshot taken before a
 * restore is the way back from those.
 */
export async function restoreBackup(backup: Backup): Promise<number> {
    await awaitStorage(pluginSettings, versionStorage);
    await awaitVendettaStorage(themes, fonts, settings);

    const fromVersion = currentVersion();
    const targetVersion = backup.versions?.current ?? fromVersion;
    const targetProfile = backup.versions?.profiles[targetVersion];
    let markerWritten = false;
    if (backup.versions && targetProfile && targetVersion !== fromVersion) {
        const fromProfile = profileSnapshot();
        fromProfile.theme ??= storedProfiles()[fromVersion]?.theme ?? null;
        fromProfile.font ??= storedProfiles()[fromVersion]?.font ?? null;
        await writePendingSwitch({
            from: fromVersion, to: targetVersion, at: Date.now(), firstUse: false,
            fromProfile, toProfile: targetProfile,
        });
        markerWritten = true;
    }

    let failed = 0;
    try {
        for (const key of SETTINGS_KEYS) {
            if (key in backup.settings) (settings as any)[key] = backup.settings[key];
        }
        for (const [id, enabled] of Object.entries(backup.plugins)) {
            pluginSettings[id] = { ...pluginSettings[id], enabled };
        }

        // Each version's plugin settings into that version's files, keeping the secrets already
        // there; the top-level ones are the target version's. A version the backup has no settings
        // for keeps the ones on this phone. The versions go first, so a file that also carries the
        // target version in the block can't race the top-level write to the same file
        const writePluginStores = (stores: Record<string, JsonObject>, forVersion: VersionId) =>
            Promise.all(Object.entries(stores).map(async ([id, store]) => {
                const name = pluginStoreName(id, forVersion);
                await writeStore(name, { ...store, ...onlyPrivate(id, await readStore(name)) });
            }));
        for (const id of VERSIONS) {
            const stores = backup.versions?.pluginSettings[id];
            if (stores) await writePluginStores(stores, id);
        }
        await Promise.all([
            writePluginStores(backup.pluginSettings, targetVersion),
            ...Object.entries(backup.data).map(([name, store]) =>
                writeStore(name, name === "ENDCORD_CUSTOM_PROFILE" ? cleanProfilePictures(store) : store)),
        ]);
        // A profile that came with a backup is whoever made the file's: it isn't posted for everyone to see until it's
        // saved again in the editor on this phone, which is what lets CustomProfile share it
        if ("ENDCORD_CUSTOM_PROFILE" in backup.data) await writeStore("ENDCORD_CUSTOM_PROFILE_PUBLISHED", { accounts: {} });

        const installedFonts = Object.entries(fonts).filter(([name]) => name !== "__selected") as [string, any][];
        const installed = await Promise.allSettled([
            ...backup.themes.urls.map(url => fetchTheme(url, url === backup.themes.selected)),
            ...backup.fonts.urls.map(async url => {
                // A font already here stays as it is, only selected if the backup had it selected
                const name = installedFonts.find(([, font]) => font?.source === url)?.[0];
                if (name === undefined) return installFont(url, url === backup.fonts.selected);
                if (url === backup.fonts.selected) await selectFont(name);
            }),
        ]);
        failed = installed.filter(r => r.status === "rejected").length;
        if (backup.themes.selected === null) await selectTheme(null);
        else if (isBuiltinTheme(backup.themes.selected) && !themes[backup.themes.selected]) {
            await fetchTheme(backup.themes.selected, true).catch(() => failed++);
        }
        if (backup.fonts.selected === null && fonts.__selected) await selectFont(null);

        if (backup.versions && targetProfile) {
            // The backup's current version, applied whole: its plugin flags, theme and font win
            // over the top-level copies, which say the same thing in a file Endcord made
            for (const [id, enabled] of Object.entries(targetProfile.plugins)) {
                if (pluginSettings[id]) pluginSettings[id].enabled = enabled;
            }
            if (targetProfile.theme && !themes[targetProfile.theme] && isBuiltinTheme(targetProfile.theme)) {
                await fetchTheme(targetProfile.theme).catch(() => failed++);
            }
            await selectTheme(targetProfile.theme ? themes[targetProfile.theme] ?? null : null);
            if (targetProfile.font && !(targetProfile.font in fonts)) {
                const builtin = BUILTIN_FONTS.find(f => f.definition.name === targetProfile.font);
                if (builtin) await saveFont({ ...builtin.definition, main: { ...builtin.definition.main } }).catch(() => failed++);
            }
            if (targetProfile.font && targetProfile.font in fonts) await selectFont(targetProfile.font);
            else if (targetProfile.font === null && fonts.__selected) await selectFont(null);

            versionStorage.profiles = backup.versions.profiles;
            // Nothing restored has come up properly on this phone yet, so there is no last good
            // version to go back to until the next stable start records one
            versionStorage.lastGood = undefined;
            versionStorage.lastGoodAt = undefined;
            versionStorage.bad = undefined;
            // Written last: until here the version that was on is still the current one
            versionStorage.current = targetVersion;
        } else {
            // A v1 backup lands in the version that is on; its profile is brought up to date, so
            // going back to this version later means the restored setup, not the one before it
            const profiles = storedProfiles();
            profiles[fromVersion] = {
                plugins: { ...profileSnapshot().plugins, ...backup.plugins },
                theme: backup.themes.selected,
                font: fonts.__selected ?? null,
            };
            versionStorage.profiles = profiles;
        }

        // The plugin manager saves which plugins are on a moment after a change; the reload must not come first
        await flushStorages();
    } catch (e) {
        // The marker stays: the next start rolls the half-applied profile back
        throw e;
    }
    if (markerWritten) await clearPendingSwitch();
    return failed;
}
