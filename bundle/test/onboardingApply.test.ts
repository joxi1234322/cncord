// Onboarding apply: the native choices file (ios/Sources/Onboarding.m) parsed and planned
// purely, then applied once per change against fakes — version switch, shape theme, privacy
// plugins, light performance, language, font size, and the backup import replacing it all
import { beforeEach, describe, expect, mock, test } from "bun:test";

import { SRC } from "./src";

const files = new Map<string, string>();
const pluginSettings: Record<string, { enabled: boolean; }> = {};
const themes: Record<string, { id: string; selected: boolean; }> = {};
const settings: Record<string, any> = {};
const cncordTools: Record<string, any> = {};
const calls: string[] = [];
let current = "normal";
let switchFails = false;
let restoreFails = false;

mock.module(SRC + "core/backup.ts", () => ({
    parseBackup: (text: string) => {
        if (!text.includes("endcord-settings")) throw new Error("not a backup");
        return { format: "endcord-settings" };
    },
    restoreBackup: async () => {
        calls.push("restoreBackup");
        if (restoreFails) throw new Error("restore broke");
        return 0;
    },
}));
mock.module(SRC + "core/versions.ts", () => ({
    currentVersion: () => current,
    isVersionId: (v: unknown) => typeof v === "string" && ["normal", "v1", "v2", "v3", "v4", "v5"].includes(v),
    switchVersion: async (target: string) => {
        calls.push(`switchVersion:${target}:hash=${cncordTools.onboardingAppliedHash ?? "unset"}`);
        if (switchFails) throw new Error("switch broke");
        if (target === current) return false;
        current = target;
        return true;
    },
}));
mock.module(SRC + "lib/addons/plugins/index.ts", () => ({
    pluginSettings,
    isPluginEnabled: (id: string) => pluginSettings[id]?.enabled === true,
    enablePlugin: async (id: string, start: boolean) => {
        calls.push(`enablePlugin:${id}:${start}`);
        pluginSettings[id] = { enabled: true };
    },
    disablePlugin: (id: string) => {
        calls.push(`disablePlugin:${id}`);
        pluginSettings[id] = { enabled: false };
    },
}));
mock.module(SRC + "lib/addons/themes/index.ts", () => ({
    themes,
    fetchTheme: async (id: string) => { themes[id] ??= { id, selected: false }; },
    getCurrentTheme: () => Object.values(themes).find(t => t.selected) ?? null,
    selectTheme: async (theme: { id: string; } | null) => {
        calls.push(`selectTheme:${theme?.id}`);
        for (const t of Object.values(themes)) t.selected = t.id === theme?.id;
    },
}));
mock.module(SRC + "lib/addons/themes/builtin/index.ts", () => ({ BUILTIN_THEME_PREFIX: "endcord:theme/" }));
mock.module(SRC + "lib/api/native/fs.ts", () => ({
    fileExists: async (p: string) => files.has(p),
    readFile: async (p: string) => {
        if (!files.has(p)) throw new Error("missing");
        return files.get(p)!;
    },
    removeFile: async (p: string) => { files.delete(p); },
    writeFile: async (p: string, text: string) => { files.set(p, text); },
}));
mock.module(SRC + "lib/api/native/modules/index.ts", () => ({
    BundleUpdaterManager: { reload: () => calls.push("reload") },
}));
mock.module(SRC + "lib/api/settings.ts", () => ({ settings }));
mock.module(SRC + "lib/utils/logger.ts", () => ({ logger: { log() { }, error() { }, warn() { } } }));
mock.module(SRC + "core/cncord/store.ts", () => ({ cncordTools, awaitCncordTools: async () => { } }));

const onboarding = await import(SRC + "core/cncord/onboardingApply.ts");
const { HEAVY_PLUGIN_IDS } = await import(SRC + "core/cncord/guards.ts");

/** The file exactly as Onboarding.m mirrors it */
const onboardingFile = (over: Record<string, unknown> = {}) => JSON.stringify({
    completed: true,
    userCompleted: true,
    page: 0,
    version: "v2",
    shape: "prism",
    privacy: { trackerWall: true, silentTyping: true, faceID: false },
    performance: "light",
    performanceSuggested: "balanced",
    language: "fr",
    fontSize: "l",
    import: { pending: false, path: "" },
    loginVideo: { enabled: true },
    updatedAt: 1_700_000_000,
    ...over,
});

beforeEach(() => {
    files.clear();
    calls.length = 0;
    current = "normal";
    switchFails = false;
    restoreFails = false;
    for (const key of Object.keys(pluginSettings)) delete pluginSettings[key];
    for (const key of Object.keys(themes)) delete themes[key];
    for (const key of Object.keys(settings)) delete settings[key];
    for (const key of Object.keys(cncordTools)) delete cncordTools[key];
    pluginSettings["endcord.cncord-tracker-wall"] = { enabled: false };
    pluginSettings["endcord.silent-typing"] = { enabled: false };
    for (const id of HEAVY_PLUGIN_IDS) pluginSettings[id] = { enabled: true };
});

describe("parseOnboarding / planOnboardingApply", () => {
    test("reads the exact native keys", () => {
        expect(onboarding.parseOnboarding(onboardingFile())).toEqual({
            completed: true,
            userCompleted: true,
            version: "v2",
            shape: "prism",
            trackerWall: true,
            silentTyping: true,
            performance: "light",
            language: "fr",
            fontSize: "l",
            importPending: false,
            importPath: "",
        });
    });

    test("garbage and unknown values are left alone, not reset to defaults", () => {
        expect(onboarding.parseOnboarding("not json")).toBeNull();
        expect(onboarding.parseOnboarding("[1,2]")).toBeNull();
        const prefs = onboarding.parseOnboarding(onboardingFile({
            version: "v9", shape: "round", performance: "fast", language: "de", fontSize: "xxl",
        }))!;
        expect(prefs.version).toBeNull();
        expect(prefs.shape).toBeNull();
        expect(prefs.performance).toBeNull();
        expect(prefs.language).toBeNull();
        expect(prefs.fontSize).toBeNull();
    });

    test("the plan: switch, prism theme, privacy on, heavy off on light", () => {
        const prefs = onboarding.parseOnboarding(onboardingFile())!;
        const plan = onboarding.planOnboardingApply(prefs, { currentVersion: "normal", appliedHash: undefined, safeMode: false });
        expect(plan.skip).toBeNull();
        expect(plan.switchTo).toBe("v2");
        expect(plan.themeId).toBe("endcord:theme/prism");
        expect(plan.enablePlugins).toEqual(["endcord.cncord-tracker-wall", "endcord.silent-typing"]);
        expect(plan.disablePlugins).toEqual([...HEAVY_PLUGIN_IDS]);
        expect(plan.language).toBe("fr");
        expect(plan.fontSize).toBe("l");
    });

    test("balanced and wow turn nothing off; privacy off never disables", () => {
        for (const performance of ["balanced", "wow"]) {
            const prefs = onboarding.parseOnboarding(onboardingFile({
                performance, privacy: { trackerWall: false, silentTyping: false, faceID: false },
            }))!;
            const plan = onboarding.planOnboardingApply(prefs, { currentVersion: "v2", appliedHash: undefined, safeMode: false });
            expect(plan.disablePlugins).toEqual([]);
            expect(plan.enablePlugins).toEqual([]);
            expect(plan.switchTo).toBeNull(); // already on v2
        }
    });

    test("not user-completed, safe mode and already-applied all skip", () => {
        const base = { currentVersion: "normal" as const, appliedHash: undefined, safeMode: false };
        const existing = onboarding.parseOnboarding(onboardingFile({ userCompleted: false }))!;
        expect(onboarding.planOnboardingApply(existing, base).skip).toBe("not-completed");
        const unfinished = onboarding.parseOnboarding(onboardingFile({ completed: false }))!;
        expect(onboarding.planOnboardingApply(unfinished, base).skip).toBe("not-completed");
        const prefs = onboarding.parseOnboarding(onboardingFile())!;
        expect(onboarding.planOnboardingApply(prefs, { ...base, safeMode: true }).skip).toBe("safe-mode");
        expect(onboarding.planOnboardingApply(prefs, { ...base, appliedHash: onboarding.onboardingHash(prefs) }).skip)
            .toBe("already-applied");
    });

    test("the hash ignores native bookkeeping and the import flag", () => {
        const a = onboarding.parseOnboarding(onboardingFile())!;
        const b = onboarding.parseOnboarding(onboardingFile({
            page: 7, updatedAt: 1_800_000_000, performanceSuggested: "wow",
            import: { pending: true, path: "pyoncord/cncord/imported-backup.json" },
        }))!;
        expect(onboarding.onboardingHash(a)).toBe(onboarding.onboardingHash(b));
        const c = onboarding.parseOnboarding(onboardingFile({ shape: "vault" }))!;
        expect(onboarding.onboardingHash(c)).not.toBe(onboarding.onboardingHash(a));
    });
});

describe("applyOnboarding", () => {
    test("applies once: hash marked before the switch, choices land, then reload", async () => {
        files.set("cncord/onboarding.json", onboardingFile());
        await onboarding.applyOnboarding();
        expect(current).toBe("v2");
        expect(settings.language).toBe("fr");
        expect(cncordTools.onboardingFontSize).toBe("l");
        expect(pluginSettings["endcord.cncord-tracker-wall"].enabled).toBe(true);
        expect(pluginSettings["endcord.silent-typing"].enabled).toBe(true);
        for (const id of HEAVY_PLUGIN_IDS) expect(pluginSettings[id].enabled).toBe(false);
        expect(themes["endcord:theme/prism"].selected).toBe(true);
        // Hash was already stored when the switch ran, and the reload came last;
        // plugins weren't started live because the reload starts them
        expect(calls[0]).toMatch(/^switchVersion:v2:hash=.+/);
        expect(calls).toContain("enablePlugin:endcord.cncord-tracker-wall:false");
        expect(calls[calls.length - 1]).toBe("reload");

        // Second boot with the same file: nothing happens again
        calls.length = 0;
        await onboarding.applyOnboarding();
        expect(calls).toEqual([]);
    });

    test("no file, unfinished setup and safe mode all do nothing", async () => {
        await onboarding.applyOnboarding();
        files.set("cncord/onboarding.json", onboardingFile({ userCompleted: false }));
        await onboarding.applyOnboarding();
        files.set("cncord/onboarding.json", onboardingFile());
        settings.safeMode = { enabled: true };
        await onboarding.applyOnboarding();
        expect(calls).toEqual([]);
        expect(cncordTools.onboardingAppliedHash).toBeUndefined();
    });

    test("without a version switch there is no reload, and plugins start live", async () => {
        current = "v2";
        files.set("cncord/onboarding.json", onboardingFile({ performance: "wow" }));
        await onboarding.applyOnboarding();
        expect(calls).toContain("enablePlugin:endcord.silent-typing:true");
        expect(calls).not.toContain("reload");
        for (const id of HEAVY_PLUGIN_IDS) expect(pluginSettings[id].enabled).toBe(true);
    });

    test("a failed switch still applies the rest and doesn't reload", async () => {
        switchFails = true;
        files.set("cncord/onboarding.json", onboardingFile());
        await onboarding.applyOnboarding();
        expect(current).toBe("normal");
        expect(settings.language).toBe("fr");
        expect(themes["endcord:theme/prism"].selected).toBe(true);
        expect(calls).not.toContain("reload");
    });

    test("a pending import restores instead of the choices, consumes the file, reloads", async () => {
        files.set("cncord/onboarding.json", onboardingFile({
            import: { pending: true, path: "pyoncord/cncord/imported-backup.json" },
        }));
        files.set("cncord/imported-backup.json", JSON.stringify({ format: "endcord-settings" }));
        await onboarding.applyOnboarding();
        expect(calls).toEqual(["restoreBackup", "reload"]);
        expect(files.has("cncord/imported-backup.json")).toBe(false);
        expect(JSON.parse(files.get("cncord/onboarding.json")!).import.pending).toBe(false);
        expect(settings.language).toBeUndefined(); // the backup's language wins, not fr

        // Native defaults mirror pending=true again: no second restore, no choices on top
        files.set("cncord/onboarding.json", onboardingFile({
            import: { pending: true, path: "pyoncord/cncord/imported-backup.json" },
        }));
        calls.length = 0;
        await onboarding.applyOnboarding();
        expect(calls).toEqual([]);
    });

    test("an invalid import file falls back to the setup choices", async () => {
        current = "v2";
        files.set("cncord/onboarding.json", onboardingFile({
            import: { pending: true, path: "pyoncord/cncord/imported-backup.json" },
        }));
        files.set("cncord/imported-backup.json", "not a backup");
        await onboarding.applyOnboarding();
        expect(calls).not.toContain("restoreBackup");
        expect(files.has("cncord/imported-backup.json")).toBe(false);
        expect(settings.language).toBe("fr");
    });
});
