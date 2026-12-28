// Cncord tools: plugin-menu recipes/habits, tracker matching, missed-mentions ledger, signing,
// doctor, guards and the moderator console's pure logic
import { describe, expect, mock, test } from "bun:test";

import { SRC } from "./src";

mock.module(SRC + "core/i18n/index.ts", () => ({ t: (s: string) => s, tx: (s: string) => s }));

const { manifest } = await import(SRC + "plugins/manifest.ts");
const habits = await import(SRC + "core/cncord/habits.ts");
const recipes = await import(SRC + "core/cncord/recipes.ts");
const tracker = await import(SRC + "core/cncord/tracker.ts");
const ledger = await import(SRC + "core/cncord/ledger.ts");
const signing = await import(SRC + "core/cncord/signing.ts");
const doctor = await import(SRC + "core/cncord/doctor.ts");
const guards = await import(SRC + "core/cncord/guards.ts");
const moderator = await import(SRC + "core/cncord/moderator.ts");

const ids = new Set(manifest.map((p: { id: string; }) => p.id));

describe("recipes and guard lists", () => {
    test("every plugin a recipe or guard names is a real built-in plugin", () => {
        for (const recipe of recipes.RECIPES) {
            expect(recipe.pluginIds.length).toBeGreaterThan(0);
            for (const id of recipe.pluginIds) expect(ids.has(id)).toBe(true);
        }
        for (const id of [...guards.HEAVY_PLUGIN_IDS, ...guards.TRAVEL_PLUGIN_IDS]) expect(ids.has(id)).toBe(true);
    });

    test("flipping a recipe turns the group on, then off when fully on", () => {
        const recipe = recipes.RECIPES[0];
        const on = new Set<string>([recipe.pluginIds[0]]);
        const isEnabled = (id: string) => on.has(id);
        const plan = recipes.planRecipeToggle(recipe, isEnabled);
        expect(plan.turnOn).toBe(true);
        expect(plan.enable).toEqual(recipe.pluginIds.slice(1));
        expect(plan.disable).toEqual([]);

        for (const id of recipe.pluginIds) on.add(id);
        const off = recipes.planRecipeToggle(recipe, isEnabled);
        expect(off.turnOn).toBe(false);
        expect(off.disable).toEqual([...recipe.pluginIds]);
        expect(recipes.recipeState(recipe, isEnabled).allOn).toBe(true);
    });

    test("context chips match by tag", () => {
        expect(recipes.inContext(["Chat", "Privacy"], "privacy")).toBe(true);
        expect(recipes.inContext(["Chat"], "voice")).toBe(false);
        expect(recipes.inContext(undefined, "ui")).toBe(false);
        expect(recipes.inContext(undefined, null)).toBe(true);
        expect(recipes.inContext(["Customisation"], "ui")).toBe(true);
    });
});

describe("habits", () => {
    test("frequent plugins sort first, toggles outweigh opens, old habits fade", () => {
        const now = 1_700_000_000_000;
        let h = habits.cleanHabits({});
        h = habits.recordHabit(h, "a", "open", now);
        h = habits.recordHabit(h, "b", "toggle", now);
        h = habits.recordHabit(h, "b", "toggle", now);
        const items = [{ id: "c" }, { id: "a" }, { id: "b" }];
        expect(habits.sortByHabit(items, h, now).map(i => i.id)).toEqual(["b", "a", "c"]);
        // Two months later the same habits pull far less
        expect(habits.habitScore(h.b, now + 60 * 86_400_000)).toBeLessThan(habits.habitScore(h.b, now) / 3);
    });

    test("damaged habits are cleaned, not trusted", () => {
        expect(habits.cleanHabits(null)).toEqual({});
        expect(habits.cleanHabits({ x: { opens: -1, toggles: "many" }, y: { opens: 2, toggles: 0, lastAt: 5 } }))
            .toEqual({ y: { opens: 2, toggles: 0, lastAt: 5 } });
    });
});

describe("tracker matching", () => {
    test("known telemetry matches, Discord's real traffic doesn't", () => {
        expect(tracker.matchTracker("https://discord.com/api/v9/science")?.name).toBe("Discord analytics");
        expect(tracker.matchTracker("https://discord.com/api/metrics")?.name).toBe("Discord analytics");
        expect(tracker.matchTracker("/api/v10/science")?.name).toBe("Discord analytics");
        expect(tracker.matchTracker("https://o123.ingest.sentry.io/api/456/envelope/")?.name).toBe("Sentry");
        expect(tracker.matchTracker("https://www.google-analytics.com/g/collect?v=2")?.name).toBe("Google Analytics");

        expect(tracker.matchTracker("https://discord.com/api/v9/channels/1/messages")).toBeNull();
        expect(tracker.matchTracker("https://cdn.discordapp.com/attachments/1/2/photo.png")).toBeNull();
        expect(tracker.matchTracker("https://media.discordapp.net/attachments/1/2/photo.png")).toBeNull();
        expect(tracker.matchTracker("https://gateway.discord.gg/?v=10")).toBeNull();
        expect(tracker.matchTracker("https://example.com/api/v9/science")).toBeNull();
        expect(tracker.matchTracker("not a url")).toBeNull();
        expect(tracker.matchTracker(undefined)).toBeNull();
    });

    test("the counter counts by name and cleans damaged data", () => {
        let counter = tracker.emptyTrackerCounter(1000);
        counter = tracker.countBlocked(counter, "Sentry");
        counter = tracker.countBlocked(counter, "Sentry");
        counter = tracker.countBlocked(counter, "Discord analytics");
        expect(counter).toEqual({ total: 3, byName: { Sentry: 2, "Discord analytics": 1 }, since: 1000 });
        expect(tracker.cleanTrackerCounter({ total: -5, byName: { Sentry: "x" } }, 7))
            .toEqual({ total: 0, byName: {}, since: 7 });
    });
});

describe("missed-mentions ledger", () => {
    const message = {
        id: "10", channel_id: "20", guild_id: "30",
        author: { id: "40", username: "sara" },
        mentions: [{ id: "me" }],
        content: "hello there, look at this",
    };

    test("mentions and DMs are kept, own and unmentioned messages aren't", () => {
        const entry = ledger.ledgerEntryFor(message, { me: "me", isDm: false, at: 123 });
        expect(entry).toMatchObject({ messageId: "10", kind: "mention", authorName: "sara", at: 123, seen: false });
        expect(ledger.ledgerEntryFor({ ...message, mentions: [] }, { me: "me", isDm: false })).toBeNull();
        expect(ledger.ledgerEntryFor({ ...message, mentions: [] }, { me: "me", isDm: true })?.kind).toBe("dm");
        expect(ledger.ledgerEntryFor(message, { me: "40", isDm: true })).toBeNull();
        expect(ledger.ledgerEntryFor(message, { me: undefined, isDm: true })).toBeNull();
        expect(ledger.ledgerEntryFor(message, { me: "me", isDm: false, withPreview: false })?.preview).toBe("");
    });

    test("no duplicates, capped, seen marking works", () => {
        const entry = ledger.ledgerEntryFor(message, { me: "me", isDm: false, at: 1 })!;
        let list = ledger.withLedgerEntry([], entry);
        list = ledger.withLedgerEntry(list, entry);
        expect(list).toHaveLength(1);
        expect(ledger.unseenCount(list)).toBe(1);
        expect(ledger.unseenCount(ledger.markAllSeen(list))).toBe(0);
        expect(ledger.cleanLedger([{ bad: true }, entry, entry])).toHaveLength(1);
    });
});

describe("signing detector", () => {
    test("unknown without a native answer, never guessed", () => {
        expect(signing.classifySigning(null)).toEqual({
            tier: "unknown", daysLeft: null, appGroup: null, team: null, known: false,
        });
        expect(signing.classifySigning({ tier: "something-else" }).known).toBe(false);
    });

    test("native answers classify, and a stripped app group means no streaming", () => {
        const report = signing.classifySigning({ tier: "free", daysLeft: 6.9, appGroup: false, team: " Ayoube " });
        expect(report).toEqual({ tier: "free-personal", daysLeft: 6, appGroup: false, team: "Ayoube", known: true });
        expect(signing.streamingOutlook(report)).toBe(false);
        // App group present still doesn't promise streaming works
        expect(signing.streamingOutlook(signing.classifySigning({ tier: "paid", appGroup: true }))).toBeNull();
    });
});

describe("doctor", () => {
    test("finds stuck language, unapplied theme and missing font", () => {
        const issues = doctor.diagnose({
            pickedLanguage: "fr", shownLanguage: "en", deviceLocale: "fr-MA",
            themeId: "endcord:theme/mono", loaderThemeId: null, themeSupported: true,
            fontName: "Barlow", fontInstalled: false, fontSupported: true,
        });
        expect(issues.map(i => i.kind)).toEqual(["language-stuck", "theme-not-applied", "font-missing"]);
    });

    test("healthy state finds nothing, and strings exist in fr/ar", () => {
        expect(doctor.diagnose({
            pickedLanguage: "auto", shownLanguage: "fr", deviceLocale: "fr-MA",
            themeId: "x", loaderThemeId: "x", themeSupported: true,
            fontName: "Barlow", fontInstalled: true, fontSupported: true,
        })).toEqual([]);
        expect(doctor.doctorLang("ar-MA")).toBe("ar");
        expect(doctor.doctorLang("fr-FR")).toBe("fr");
        expect(doctor.doctorText("ar", "title")).not.toBe(doctor.doctorText("en", "title"));
        expect(doctor.doctorText("fr", "reapply-theme")).toContain("Réappliquer");
    });
});

describe("guards", () => {
    test("quiet hours wrap past midnight", () => {
        expect(guards.parseClock("23:00")).toBe(1380);
        expect(guards.parseClock("25:00")).toBeNull();
        expect(guards.inQuietHours(23 * 60 + 30, 1380, 420)).toBe(true);
        expect(guards.inQuietHours(3 * 60, 1380, 420)).toBe(true);
        expect(guards.inQuietHours(12 * 60, 1380, 420)).toBe(false);
        expect(guards.inQuietHours(100, null, 420)).toBe(false);
    });

    test("battery low only when known and unplugged", () => {
        expect(guards.batteryIsLow(null)).toBeNull();
        expect(guards.batteryIsLow({})).toBeNull();
        expect(guards.batteryIsLow({ level: 0.1 })).toBe(true);
        expect(guards.batteryIsLow({ level: 0.1, charging: true })).toBe(false);
        expect(guards.batteryIsLow({ level: 0.9 })).toBe(false);
    });
});

describe("moderator console logic", () => {
    test("only owned or moderated servers, slowmode bounds, rate limit", () => {
        const guilds = [
            { id: "1", name: "Mine", ownerId: "me" },
            { id: "2", name: "Modded", ownerId: "x" },
            { id: "3", name: "Plain", ownerId: "x" },
        ];
        const can = (permission: string, guild: { id: string; }) => guild.id === "2" && permission === "MANAGE_MESSAGES";
        expect(moderator.modGuilds(guilds, "me", can).map(g => g.id)).toEqual(["1", "2"]);

        expect(moderator.isValidSlowmode(60)).toBe(true);
        expect(moderator.isValidSlowmode(21601)).toBe(false);
        expect(moderator.isValidSlowmode(-1)).toBe(false);

        const first = moderator.takeRateSlot([], 10_000)!;
        expect(moderator.takeRateSlot(first, 10_500)).toBeNull(); // too soon after the last
        expect(moderator.takeRateSlot(first, 13_000)).toHaveLength(2);
        const full = Array.from({ length: 10 }, (_, i) => i * 3000);
        expect(moderator.takeRateSlot(full, 29_000)).toBeNull(); // 10 in a minute is the cap
    });
});
