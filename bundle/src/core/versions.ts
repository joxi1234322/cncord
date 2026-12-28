/*
 * Cncord versions: each one remembers which plugins are on, and its own theme and font.
 * Switching saves the current choices, applies the target's and needs a reload.
 * A version used for the first time starts as a copy of the current one.
 */

import { filePathFixer } from "@core/vendetta/storage";
import { pluginStoreName } from "@core/versionStores";
import { fonts, selectFont } from "@lib/addons/fonts";
import { pluginSettings } from "@lib/addons/plugins";
import { fetchTheme, getCurrentTheme, selectTheme, themes } from "@lib/addons/themes";
import { BUILTIN_THEME_PREFIX, isBuiltinTheme } from "@lib/addons/themes/builtin";
import { writeDocument } from "@lib/api/native/fs";
import { NativeFileModule } from "@lib/api/native/modules";
import { awaitStorage, createStorage, flushStorages } from "@lib/api/storage";

export const VERSIONS = ["normal", "v1", "v2", "v3", "v4", "v5"] as const;
export type VersionId = typeof VERSIONS[number];

/** The look a version starts with, so that each one differs from the first switch. Normal keeps the current one. */
const STARTING_THEMES: Partial<Record<VersionId, string>> = { v1: "midnight", v2: "ocean", v3: "forest", v4: "soft", v5: "rose" };

/** The plugins a version turns on the first time, after the project it is modelled on. The user's own stay on. */
const STARTING_PLUGINS: Partial<Record<VersionId, string[]>> = {
    // Vencord
    v1: ["endcord.message-logger", "endcord.silent-typing", "endcord.show-hidden-channels", "endcord.permissions-viewer", "endcord.clear-urls", "endcord.view-icons", "endcord.view-raw", "endcord.reveal-all-spoilers", "endcord.platform-indicators", "endcord.call-timer", "endcord.read-all-notifications", "endcord.volume-booster"],
    // Nightcord
    v2: ["endcord.anti-delete-message", "endcord.anti-move-deco", "endcord.anti-nickname", "endcord.event-logs", "endcord.export-dm", "endcord.realtime-timestamps", "endcord.smooth-type", "endcord.stream-proof", "endcord.cancel-friend-request", "endcord.no-dm-while-streaming"],
    // Equicord
    v3: ["endcord.message-logger-enhanced", "endcord.show-roles-in-chat", "endcord.toast-notifications", "endcord.theme-library", "endcord.recent-dm-switcher", "endcord.friendship-ranks", "endcord.voice-stats", "endcord.url-highlighter", "endcord.timezones", "endcord.scheduled-messages", "endcord.quoter"],
};

interface Profile {
    plugins: Record<string, boolean>;
    theme: string | null;
    font: string | null;
}

interface VersionStorage {
    current?: VersionId;
    profiles?: Partial<Record<VersionId, Profile>>;
}

export const versionStorage = createStorage<VersionStorage>("cncord/version-profiles.json");

export const versionName = (id: VersionId) => id === "normal" ? "Cncord Normal" : `Cncord ${id.toUpperCase()}`;

export const currentVersion = (): VersionId =>
    VERSIONS.includes(versionStorage.current!) ? versionStorage.current! : "normal";

function takeProfile(): Profile {
    return {
        plugins: Object.fromEntries(Object.entries(pluginSettings).map(([id, s]) => [id, s?.enabled === true])),
        theme: getCurrentTheme()?.id ?? null,
        font: fonts.__selected ?? null,
    };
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
    }));
}

export async function switchVersion(target: VersionId) {
    await awaitStorage(versionStorage, pluginSettings, themes, fonts);
    const from = currentVersion();
    if (target === from) return false;

    const now = takeProfile();
    if (!versionStorage.profiles?.[target] && target !== "normal") {
        await flushStorages();
        await copyPluginSettings(from, target);
    }
    const starting = STARTING_THEMES[target];
    const next = versionStorage.profiles?.[target] ?? {
        ...now,
        theme: starting ? BUILTIN_THEME_PREFIX + starting : now.theme,
        plugins: { ...now.plugins, ...Object.fromEntries((STARTING_PLUGINS[target] ?? []).map(id => [id, true])) },
    };
    versionStorage.profiles = { ...versionStorage.profiles, [from]: now, [target]: next };

    // Plugins added since the profile was saved keep their current state
    for (const [id, enabled] of Object.entries(next.plugins)) {
        const plugin = pluginSettings[id];
        if (plugin) plugin.enabled = enabled;
    }

    // Built-in themes are made by the app itself, so a missing one can be added again without a download
    if (next.theme && !themes[next.theme] && isBuiltinTheme(next.theme)) await fetchTheme(next.theme);

    // A theme or font removed since then falls back to none
    await selectTheme(next.theme ? themes[next.theme] ?? null : null);
    await selectFont(next.font && next.font in fonts ? next.font : null);

    versionStorage.current = target;
    await flushStorages();
    return true;
}
