// Version Engine: atomic switch, boot reconcile, last-good recovery, against in-memory storages
import { beforeEach, describe, expect, mock, test } from "bun:test";

import { SRC } from "./src";

const files = new Map<string, string>();
const versionStore: Record<string, any> = {};
const pluginSettings: Record<string, { enabled: boolean; }> = {};
const themes: Record<string, any> = {};
const fonts: Record<string, any> = {};
let markerAtApply: string | undefined;
let failThemeId: string | null = null;

mock.module(SRC + "core/vendetta/storage.ts", () => ({ awaitStorage: async () => { }, filePathFixer: (p: string) => p }));
mock.module(SRC + "lib/addons/fonts/index.ts", () => ({
    fonts,
    saveFont: async (def: any) => { fonts[def.name] = def; },
    selectFont: async (name: string | null) => { if (name) fonts.__selected = name; else delete fonts.__selected; },
}));
mock.module(SRC + "lib/addons/fonts/builtin.ts", () => ({
    BUILTIN_FONTS: [{ definition: { spec: 1, name: "Barlow", main: {} }, description: "" }],
}));
mock.module(SRC + "lib/addons/plugins/index.ts", () => ({ pluginSettings }));
mock.module(SRC + "lib/addons/themes/index.ts", () => ({
    themes,
    fetchTheme: async (id: string) => { themes[id] ??= { id, selected: false, data: {} }; },
    getCurrentTheme: () => Object.values(themes).find((t: any) => t.selected) ?? null,
    selectTheme: async (theme: any) => {
        markerAtApply = files.get("cncord/pending-switch.json");
        if (theme && theme.id === failThemeId) throw new Error("theme failed");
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
mock.module(SRC + "lib/api/storage/index.ts", () => ({
    awaitStorage: async () => { },
    createStorage: () => versionStore,
    flushStorages: async () => { },
}));
mock.module(SRC + "lib/utils/logger.ts", () => ({ logger: { log() { }, error() { }, warn() { } } }));

const versions = await import(SRC + "core/versions.ts");

beforeEach(() => {
    files.clear();
    for (const key of Object.keys(versionStore)) delete versionStore[key];
    for (const key of Object.keys(pluginSettings)) delete pluginSettings[key];
    for (const key of Object.keys(themes)) delete themes[key];
    for (const key of Object.keys(fonts)) delete fonts[key];
    pluginSettings["endcord.a"] = { enabled: true };
    pluginSettings["endcord.declutter"] = { enabled: false };
    markerAtApply = undefined;
    failThemeId = null;
});

describe("cleaning what a file held", () => {
    test("a resolved or malformed marker never acts", () => {
        expect(versions.cleanPendingSwitch({ resolved: true })).toBeNull();
        expect(versions.cleanPendingSwitch({ from: "v1", to: "v1", fromProfile: {}, toProfile: {} })).toBeNull();
        expect(versions.cleanPendingSwitch({ from: "nope", to: "v1", fromProfile: {}, toProfile: {} })).toBeNull();
        expect(versions.cleanPendingSwitch(null)).toBeNull();
    });

    test("a profile keeps only boolean plugin flags and string names", () => {
        expect(versions.cleanProfile({ plugins: { a: true, b: 1 }, theme: 5, font: "Barlow" }))
            .toEqual({ plugins: { a: true }, theme: null, font: "Barlow" });
        expect(versions.cleanProfile("x")).toBeNull();
    });
});

describe("switching", () => {
    test("first use: marker before applying, settings copied, preset applied, marker cleared", async () => {
        files.set("vd_mmkv/ENDCORD_PLUGIN_endcord.a", JSON.stringify({ level: 3 }));
        expect(await versions.switchVersion("v1")).toBe(true);

        // The marker was on disk while the target profile was being applied
        expect(JSON.parse(markerAtApply!).to).toBe("v1");
        expect(versions.currentVersion()).toBe("v1");
        expect(files.has("cncord/pending-switch.json")).toBe(false);
        // The old version's choices are saved, the preset turned its plugins on
        expect(versionStore.profiles.normal.plugins["endcord.declutter"]).toBe(false);
        expect(pluginSettings["endcord.declutter"].enabled).toBe(true);
        expect(versionStore.profiles.v1.theme).toBe("endcord:theme/midnight");
        expect(fonts.__selected).toBe("Barlow");
        // Plugin settings were copied to the target's own files
        expect(JSON.parse(files.get("vd_mmkv/ENDCORD_PLUGIN_endcord.a@v1")!)).toEqual({ level: 3 });
    });

    test("a failure while applying rolls back and clears the marker", async () => {
        versionStore.profiles = {
            v2: { plugins: { "endcord.a": false }, theme: "endcord:theme/mono", font: null },
        };
        failThemeId = "endcord:theme/mono";
        await expect(versions.switchVersion("v2")).rejects.toThrow("theme failed");
        expect(versions.currentVersion()).toBe("normal");
        expect(pluginSettings["endcord.a"].enabled).toBe(true);
        expect(files.has("cncord/pending-switch.json")).toBe(false);
    });

    test("switching to the version already on does nothing", async () => {
        expect(await versions.switchVersion("normal")).toBe(false);
        expect(files.size).toBe(0);
    });
});

describe("reconcile on boot", () => {
    const marker = (over: Record<string, any> = {}) => JSON.stringify({
        from: "normal", to: "v1", at: 1, firstUse: true,
        fromProfile: { plugins: { "endcord.a": true, "endcord.declutter": false }, theme: null, font: null },
        toProfile: { plugins: { "endcord.a": false, "endcord.declutter": true }, theme: "endcord:theme/midnight", font: null },
        ...over,
    });

    test("commit never landed: the old profile is applied again", async () => {
        files.set("cncord/pending-switch.json", marker());
        // Half-applied target state, as a kill mid-switch would leave it
        pluginSettings["endcord.a"].enabled = false;
        pluginSettings["endcord.declutter"].enabled = true;

        expect(await versions.reconcilePendingSwitch()).toEqual({ action: "rolled-back", from: "normal", to: "v1" });
        expect(versions.currentVersion()).toBe("normal");
        expect(pluginSettings["endcord.a"].enabled).toBe(true);
        expect(pluginSettings["endcord.declutter"].enabled).toBe(false);
        // A first-use target keeps no profile, so its next switch copies settings again
        expect(versionStore.profiles.v1).toBeUndefined();
        expect(versionStore.profiles.normal).toBeDefined();
        expect(files.has("cncord/pending-switch.json")).toBe(false);
    });

    test("commit landed: only the marker is cleared, nothing is re-applied", async () => {
        files.set("cncord/pending-switch.json", marker());
        versionStore.current = "v1";
        // Changed since the switch: reconcile must not revert it
        pluginSettings["endcord.a"].enabled = true;

        expect(await versions.reconcilePendingSwitch()).toEqual({ action: "completed", from: "normal", to: "v1" });
        expect(pluginSettings["endcord.a"].enabled).toBe(true);
        expect(versionStore.profiles.v1).toBeDefined();
        expect(files.has("cncord/pending-switch.json")).toBe(false);
    });

    test("a torn marker falls back to its copy; no marker is a no-op", async () => {
        expect(await versions.reconcilePendingSwitch()).toEqual({ action: "none" });
        files.set("cncord/pending-switch.json", "{torn");
        files.set("cncord/pending-switch.json.bak", marker());
        expect((await versions.reconcilePendingSwitch()).action).toBe("rolled-back");
    });
});

describe("last-good recovery", () => {
    test("stable start records last good; revert goes back; bad marks clear on a good start", async () => {
        versions.markCurrentVersionGood();
        expect(versions.lastGoodVersion()).toBeNull();

        versionStore.profiles = { v2: { plugins: {}, theme: null, font: null } };
        await versions.switchVersion("v2");
        expect(versions.lastGoodVersion()).toBe("normal");

        versions.markCurrentVersionBad();
        expect(versions.isVersionBad("v2")).toBe(true);

        expect(await versions.revertToLastGoodVersion()).toBe(true);
        expect(versions.currentVersion()).toBe("normal");
        // The bad version's profile is kept for fixing and retrying
        expect(versionStore.profiles.v2).toBeDefined();

        await versions.switchVersion("v2");
        versions.markCurrentVersionGood();
        expect(versions.isVersionBad("v2")).toBe(false);
        expect(versions.lastGoodVersion()).toBeNull();
    });
});
