// Plugin metadata, the turn-on check, quarantine and the bisect order
import { describe, expect, mock, test } from "bun:test";

import { SRC } from "./src";

mock.module(SRC + "core/i18n/index.ts", () => ({ t: (s: string) => s, tx: (s: string) => s }));
let stored: unknown = { plugins: {} };
mock.module(SRC + "core/vendetta/storage.ts", () => ({
    createMMKVBackend: () => ({
        get: async () => stored,
        set: async (value: unknown) => {
            stored = JSON.parse(JSON.stringify(value));
        },
    }),
}));

const meta = await import(SRC + "core/pluginMeta.ts");
const { manifest } = await import(SRC + "plugins/manifest.ts");
const { BAN_RISK } = await import(SRC + "plugins/banRisk.ts");

describe("the curated registry", () => {
    test("every plugin it names, and every conflict it declares, is a real built-in plugin", () => {
        const ids = new Set(manifest.map((p: { id: string; }) => p.id));
        for (const [id, entry] of Object.entries<any>(meta.PLUGIN_META)) {
            expect(ids.has(id)).toBe(true);
            for (const conflict of entry.conflictsWith ?? []) {
                expect(ids.has(typeof conflict === "string" ? conflict : conflict.id)).toBe(true);
            }
            for (const dependency of entry.dependencies ?? []) expect(ids.has(dependency)).toBe(true);
        }
    });

    test("every ban-risk plugin is registered high risk and acting on the account or sending", () => {
        const byName = new Map(manifest.map((p: { id: string; name: string; }) => [p.name, p.id]));
        for (const name of Object.keys(BAN_RISK)) {
            const entry = meta.metaOf(byName.get(name)!);
            expect(entry.risk).toBe("high");
            expect(entry.permissions?.length).toBeGreaterThan(0);
        }
    });

    test("no compatibility restriction is invented for a built-in plugin", () => {
        for (const entry of Object.values<any>(meta.PLUGIN_META)) expect(entry.compatibility).toBeUndefined();
    });
});

describe("checkEnable", () => {
    test("a plugin with no metadata and nothing against it turns on clean", () => {
        expect(meta.checkEnable("endcord.calculator", ["endcord.auto-react"], "v1")).toEqual({ blockers: [], warnings: [], ok: true });
    });

    test("account-acting permissions warn once, until acknowledged", () => {
        const first = meta.checkEnable("endcord.auto-react", [], "normal");
        expect(first.warnings.map(w => w.kind)).toEqual(["permission"]);
        expect(first.warnings[0].risk).toBe("high");
        expect(meta.checkEnable("endcord.auto-react", [], "normal", { acknowledged: true }).warnings).toEqual([]);
    });

    test("a block conflict stops the second of the pair, whichever way round it is declared", () => {
        const check = meta.checkEnable("endcord.message-logger-enhanced", ["endcord.message-logger"], "normal", { acknowledged: true });
        expect(check.ok).toBe(false);
        expect(check.blockers).toEqual([expect.objectContaining({ kind: "conflict", otherId: "endcord.message-logger", severity: "block" })]);
        // Declared on MessageLogger only, so this direction is found by scanning the enabled plugins
        const reverse = meta.checkEnable("endcord.message-logger", ["endcord.message-logger-enhanced"], "normal", { acknowledged: true });
        expect(reverse.blockers.map(b => b.otherId)).toEqual(["endcord.message-logger-enhanced"]);
        // And with the other one off, neither is blocked
        expect(meta.checkEnable("endcord.message-logger", [], "normal", { acknowledged: true }).ok).toBe(true);
    });

    test("a warn conflict warns and still allows", () => {
        const check = meta.checkEnable("endcord.custom-rpc", ["endcord.rich-presence"], "normal", { acknowledged: true });
        expect(check.ok).toBe(true);
        expect(check.warnings).toEqual([expect.objectContaining({ kind: "conflict", otherId: "endcord.rich-presence", severity: "warn" })]);
    });

    test("declared metadata: dependency, version, iOS and Discord build", () => {
        const declared = {
            permissions: ["ui-patch" as const],
            dependencies: ["endcord.calculator"],
            compatibility: { versions: ["v1", "v2"], minIOS: "16.0", discordBuild: { min: 100, max: 200 } },
        };
        const missing = meta.checkEnable("example.plugin", [], "v1", { meta: declared });
        expect(missing.warnings.map(w => w.kind)).toEqual(["missing-dependency"]);
        expect(meta.checkEnable("example.plugin", ["endcord.calculator"], "v1", { meta: declared }).warnings).toEqual([]);

        expect(meta.checkEnable("example.plugin", [], "v3", { meta: declared }).blockers.map(b => b.kind)).toEqual(["incompatible-version"]);
        expect(meta.checkEnable("example.plugin", [], "v1", { meta: declared, iosVersion: "15.7" }).blockers.map(b => b.kind)).toEqual(["incompatible-ios"]);
        expect(meta.checkEnable("example.plugin", [], "v1", { meta: declared, iosVersion: "16.10" }).blockers).toEqual([]);
        expect(meta.checkEnable("example.plugin", [], "v1", { meta: declared, discordBuild: 201 }).blockers.map(b => b.kind)).toEqual(["incompatible-discord-build"]);
        // Unknown environment is not a blocker: compatibility only bites on what the caller knows
        expect(meta.checkEnable("example.plugin", [], undefined, { meta: declared }).blockers).toEqual([]);
    });

    test("quarantine blocks until it is cleared", () => {
        const check = meta.checkEnable("endcord.calculator", [], "normal", { quarantined: true });
        expect(check.ok).toBe(false);
        expect(check.blockers.map(b => b.kind)).toEqual(["quarantined"]);
    });
});

describe("quarantine", () => {
    test("three failed starts in a row quarantine, a success in between resets the count", () => {
        const state = meta.readPluginMetaState(undefined);
        expect(meta.applyStartFailure(state, "a", 1).quarantined).toBe(false);
        expect(meta.applyStartFailure(state, "a", 2).quarantined).toBe(false);
        expect(meta.applyStartSuccess(state, "a")).toBe(true);
        expect(meta.applyStartFailure(state, "a", 3).quarantined).toBe(false);
        expect(meta.applyStartFailure(state, "a", 4).quarantined).toBe(false);
        expect(meta.applyStartFailure(state, "a", 5).quarantined).toBe(true);
        expect(state.plugins.a.quarantineReason).toBe("start-failures");
        // The notice is for the crossing only
        expect(meta.applyStartFailure(state, "a", 6).quarantined).toBe(false);
    });

    test("being named in two crash loops quarantines; once is only suspicion", () => {
        const state = meta.readPluginMetaState(undefined);
        expect(meta.applyCrashSuspects(state, ["a", "b"], 1)).toEqual([]);
        expect(meta.applyCrashSuspects(state, ["a", "a"], 2)).toEqual(["a"]);
        expect(state.plugins.a.quarantineReason).toBe("crash-loops");
        expect(state.plugins.b.crashLoops).toBe(1);
    });

    test("clearing quarantine gives a clean record", () => {
        const state = meta.readPluginMetaState(undefined);
        meta.applyCrashSuspects(state, ["a"], 1);
        meta.applyCrashSuspects(state, ["a"], 2);
        expect(meta.applyClearQuarantine(state, "a")).toBe(true);
        expect(state.plugins.a).toMatchObject({ startFailures: 0, crashLoops: 0, quarantinedAt: undefined });
        expect(meta.applyClearQuarantine(state, "a")).toBe(false);
    });

    test("whatever was stored comes back in shape", () => {
        for (const raw of [undefined, null, 5, "x", [], { plugins: "a" }, { plugins: { a: 5, "": {}, ["b".repeat(300)]: {} } }]) {
            expect(meta.readPluginMetaState(raw).plugins).toEqual({});
        }
        const state = meta.readPluginMetaState({
            plugins: { a: { startFailures: "2", crashLoops: -1, quarantinedAt: "soon", quarantineReason: "other", enabledAt: 123 } },
        });
        expect(state.plugins.a).toEqual({
            startFailures: 2,
            crashLoops: 0,
            quarantinedAt: undefined,
            quarantineReason: undefined,
            acknowledgedAt: undefined,
            enabledAt: 123,
            lastFailureAt: undefined,
        });
    });

    test("the record persists through the storage backend and fails open", async () => {
        stored = { plugins: { "endcord.calculator": { startFailures: 2, crashLoops: 0 } } };
        await meta.ensurePluginMetaLoaded();
        expect(meta.pluginMetaLoaded()).toBe(true);
        expect(await meta.recordPluginStartFailure("endcord.calculator")).toBe(true);
        expect(meta.isQuarantined("endcord.calculator")).toBe(true);
        expect((stored as any).plugins["endcord.calculator"].quarantinedAt).toBeGreaterThan(0);
        meta.clearQuarantine("endcord.calculator");
        expect(meta.isQuarantined("endcord.calculator")).toBe(false);
    });
});

describe("finding the problem plugin", () => {
    const state = meta.readPluginMetaState({
        plugins: {
            old: { enabledAt: 100 },
            newer: { enabledAt: 300 },
            newest: { enabledAt: 500 },
        },
    });

    test("suspects first, then most recently turned on, no record last", () => {
        expect(meta.suspectOrder(["old", "newer", "newest", "unknown"], ["old"], state))
            .toEqual(["old", "newest", "newer", "unknown"]);
        expect(meta.suspectOrder(["old", "newer", "newest"], [], state)).toEqual(["newest", "newer", "old"]);
    });

    test("the bisect turns the likeliest half off first", () => {
        const plan = meta.bisectPlan(["a", "b", "c", "d", "e"], ["c"]);
        expect(plan.ordered[0]).toBe("c");
        expect(plan.disableFirst).toHaveLength(3);
        expect(plan.keepOn).toHaveLength(2);
        expect([...plan.disableFirst, ...plan.keepOn].sort()).toEqual(["a", "b", "c", "d", "e"]);
        expect(meta.bisectPlan(["only"]).disableFirst).toEqual(["only"]);
        expect(meta.bisectPlan([])).toEqual({ ordered: [], disableFirst: [], keepOn: [] });
    });
});
