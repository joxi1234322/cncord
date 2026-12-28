// Backup format v2: all version profiles and per-version plugin settings, v1 files still restore
import { beforeEach, describe, expect, mock, test } from "bun:test";

import { SRC } from "./src";

const files = new Map<string, string>();
const versionStore: Record<string, any> = {};
const pluginSettings: Record<string, { enabled: boolean; }> = {};
const themes: Record<string, any> = {};
const fonts: Record<string, any> = {};
const settings: Record<string, any> = {};

mock.module("bunny-build-info", () => ({ version: "1.0.0" }));
mock.module(SRC + "core/i18n/index.ts", () => ({
    LANGUAGES: [{ code: "en" }],
    t: (s: string, v?: Record<string, unknown>) => s.replace(/\{(\w+)\}/g, (_, k) => String(v?.[k] ?? `{${k}}`)),
    tx: (s: string) => s,
}));
mock.module(SRC + "core/vendetta/storage.ts", () => ({
    awaitStorage: async () => { },
    filePathFixer: (p: string) => p,
}));
mock.module(SRC + "lib/addons/fonts/index.ts", () => ({
    fonts,
    installFont: async () => { },
    saveFont: async (def: any) => { fonts[def.name] = def; },
    selectFont: async (name: string | null) => { if (name) fonts.__selected = name; else delete fonts.__selected; },
}));
mock.module(SRC + "lib/addons/fonts/builtin.ts", () => ({
    BUILTIN_FONTS: [{ definition: { spec: 1, name: "Barlow", main: {} }, description: "" }],
}));
mock.module(SRC + "lib/addons/plugins/index.ts", () => ({
    corePluginInstances: new Map([["endcord.declutter", {}], ["endcord.message-logger", {}]]),
    pluginSettings,
}));
mock.module(SRC + "lib/addons/themes/index.ts", () => ({
    themes,
    fetchTheme: async (id: string, selected = false) => {
        themes[id] ??= { id, selected: false, data: {} };
        if (selected) for (const key of Object.keys(themes)) themes[key].selected = key === id;
    },
    getCurrentTheme: () => Object.values(themes).find((t: any) => t.selected) ?? null,
    selectTheme: async (theme: any) => {
        for (const id of Object.keys(themes)) themes[id].selected = id === theme?.id;
    },
    writeThemeToNative: async () => { },
}));
mock.module(SRC + "lib/addons/themes/builtin/index.ts", () => ({
    BUILTIN_THEME_PREFIX: "endcord:theme/",
    isBuiltinTheme: (id: unknown) => typeof id === "string" && id.startsWith("endcord:theme/"),
}));
mock.module(SRC + "lib/api/native/fs.ts", () => ({
    fileExists: async (p: string) => files.has(p),
    readFile: async (p: string) => {
        if (!files.has(p)) throw new Error("missing");
        return files.get(p)!;
    },
    removeFile: async (p: string) => { files.delete(p); },
    writeDocument: async (p: string, text: string) => { files.set(p, text); },
    writeFile: async (p: string, text: string) => { files.set(p, text); },
}));
mock.module(SRC + "lib/api/native/modules/index.ts", () => ({
    NativeFileModule: {
        getConstants: () => ({ DocumentsDirPath: "/docs" }),
        fileExists: async (p: string) => files.has(p.replace("/docs/", "")),
        readFile: async (p: string) => files.get(p.replace("/docs/", ""))!,
    },
}));
mock.module(SRC + "lib/api/settings.ts", () => ({ settings }));
mock.module(SRC + "lib/api/storage/index.ts", () => ({
    awaitStorage: async () => { },
    createStorage: () => versionStore,
    flushStorages: async () => { },
}));
mock.module(SRC + "lib/utils/logger.ts", () => ({ logger: { log() { }, error() { }, warn() { } } }));

const backup = await import(SRC + "core/backup.ts");
const versions = await import(SRC + "core/versions.ts");

beforeEach(() => {
    files.clear();
    for (const store of [versionStore, pluginSettings, themes, fonts, settings]) {
        for (const key of Object.keys(store)) delete store[key];
    }
    pluginSettings["endcord.declutter"] = { enabled: true };
    pluginSettings["endcord.message-logger"] = { enabled: false };
});

describe("creating a v2 backup", () => {
    test("all profiles, current version, per-version settings, and no secrets", async () => {
        versionStore.current = "v1";
        versionStore.profiles = {
            normal: { plugins: { "endcord.declutter": false }, theme: null, font: null },
            v1: { plugins: { "endcord.declutter": true }, theme: "endcord:theme/midnight", font: "Barlow" },
        };
        themes["endcord:theme/midnight"] = { id: "endcord:theme/midnight", selected: true, data: {} };
        fonts.__selected = "Barlow";
        files.set("vd_mmkv/ENDCORD_PLUGIN_endcord.declutter@v1", JSON.stringify({ hide: true, api_key: "secret" }));
        files.set("vd_mmkv/ENDCORD_PLUGIN_endcord.declutter", JSON.stringify({ hide: false, token: "secret" }));

        const parsed = backup.parseBackup(await backup.createBackup());
        expect(parsed.version).toBe(2);
        expect(parsed.versions?.current).toBe("v1");
        expect(Object.keys(parsed.versions!.profiles).sort()).toEqual(["normal", "v1"]);
        // The current version's settings are the top-level ones; the other version rides in the block
        expect(parsed.pluginSettings["endcord.declutter"]).toEqual({ hide: true });
        expect(parsed.versions?.pluginSettings.normal?.["endcord.declutter"]).toEqual({ hide: false });
        expect(parsed.versions?.pluginSettings.v1).toBeUndefined();
    });

    test("a settings-only snapshot keeps profiles but not every version's settings", async () => {
        versionStore.current = "v1";
        versionStore.profiles = {
            normal: { plugins: {}, theme: null, font: null },
            v1: { plugins: {}, theme: null, font: null },
        };
        files.set("vd_mmkv/ENDCORD_PLUGIN_endcord.declutter", JSON.stringify({ hide: false }));

        const parsed = backup.parseBackup(await backup.createBackup({ withData: false }));
        expect(parsed.versions?.current).toBe("v1");
        expect(Object.keys(parsed.versions!.profiles).sort()).toEqual(["normal", "v1"]);
        expect(parsed.versions?.pluginSettings).toEqual({});
    });
});

describe("restoring", () => {
    const v2File = () => JSON.stringify({
        format: "endcord-settings", version: 2, endcord: "1", createdAt: "",
        settings: {}, plugins: { "endcord.declutter": true, "endcord.message-logger": true },
        pluginSettings: { "endcord.declutter": { hide: true, api_key: "from-file" } },
        data: {}, themes: { urls: [], selected: "endcord:theme/midnight" }, fonts: { urls: [], selected: null },
        versions: {
            current: "v1",
            profiles: {
                normal: { plugins: { "endcord.declutter": false }, theme: null, font: null },
                v1: { plugins: { "endcord.declutter": true, "endcord.message-logger": true }, theme: "endcord:theme/midnight", font: "Barlow" },
                v9: { plugins: {}, theme: "https://evil.example/theme.json", font: null },
            },
            pluginSettings: {
                normal: { "endcord.declutter": { hide: false, password: "from-file" } },
            },
        },
    });

    test("v2: profiles written, per-version settings in their files, current applied last, secrets kept local", async () => {
        files.set("vd_mmkv/ENDCORD_PLUGIN_endcord.declutter@v1", JSON.stringify({ api_key: "mine" }));
        versionStore.lastGood = "normal";

        expect(await backup.restoreBackup(backup.parseBackup(v2File()))).toBe(0);
        expect(versions.currentVersion()).toBe("v1");
        expect(Object.keys(versionStore.profiles).sort()).toEqual(["normal", "v1"]);
        expect(pluginSettings["endcord.message-logger"].enabled).toBe(true);
        expect(themes["endcord:theme/midnight"].selected).toBe(true);
        expect(fonts.__selected).toBe("Barlow");
        // Each version's settings landed in that version's file, with this phone's secrets kept
        expect(JSON.parse(files.get("vd_mmkv/ENDCORD_PLUGIN_endcord.declutter@v1")!))
            .toEqual({ hide: true, api_key: "mine" });
        expect(JSON.parse(files.get("vd_mmkv/ENDCORD_PLUGIN_endcord.declutter")!)).toEqual({ hide: false });
        // Nothing restored has come up properly here yet
        expect(versionStore.lastGood).toBeUndefined();
        expect(files.has("cncord/pending-switch.json")).toBe(false);
    });

    test("v1: restores into the version that is on and brings its profile up to date", async () => {
        versionStore.current = "v2";
        const parsed = backup.parseBackup(JSON.stringify({
            format: "endcord-settings", version: 1, endcord: "1", createdAt: "",
            settings: {}, plugins: { "endcord.declutter": false },
            pluginSettings: { "endcord.declutter": { hide: false } },
            data: {}, themes: { urls: [], selected: null }, fonts: { urls: [], selected: null },
        }));
        expect(parsed.versions).toBeUndefined();

        expect(await backup.restoreBackup(parsed)).toBe(0);
        expect(versions.currentVersion()).toBe("v2");
        expect(JSON.parse(files.get("vd_mmkv/ENDCORD_PLUGIN_endcord.declutter@v2")!)).toEqual({ hide: false });
        expect(versionStore.profiles.v2.plugins["endcord.declutter"]).toBe(false);
    });

    test("a newer format and a damaged versions block are handled", () => {
        expect(() => backup.parseBackup(JSON.stringify({ format: "endcord-settings", version: 3 })))
            .toThrow("newer Endcord");
        const parsed = backup.parseBackup(JSON.stringify({
            format: "endcord-settings", version: 2, settings: {}, plugins: {}, pluginSettings: {},
            data: {}, themes: { urls: [], selected: null }, fonts: { urls: [], selected: null },
            versions: { current: "v9", profiles: {} },
        }));
        expect(parsed.versions).toBeUndefined();
    });
});
