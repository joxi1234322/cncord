/*
 * Cncord plugin-menu habits: how often a plugin's row was opened or its switch flipped, kept on
 * this phone only, so the menu can put the plugins its owner actually reaches for first.
 * Pure logic; the persisted store lives in store.ts.
 */

export interface HabitEntry {
    opens: number;
    toggles: number;
    lastAt: number;
}

export type Habits = Record<string, HabitEntry>;

const MAX_HABITS = 400;
const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0 ? Math.min(value as number, 100_000) : 0;

/** Habits in the shape everything reads, whatever a hand-edited or damaged store held */
export function cleanHabits(raw: unknown): Habits {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Habits = {};
    for (const [id, value] of Object.entries(raw as Record<string, unknown>).slice(0, MAX_HABITS)) {
        if (!id || id.length > 200 || !value || typeof value !== "object") continue;
        const entry = value as Record<string, unknown>;
        const opens = count(entry.opens), toggles = count(entry.toggles);
        if (!opens && !toggles) continue;
        out[id] = {
            opens,
            toggles,
            lastAt: typeof entry.lastAt === "number" && Number.isFinite(entry.lastAt) ? entry.lastAt : 0,
        };
    }
    return out;
}

/** One more open or toggle of a plugin, as a new habits record */
export function recordHabit(habits: Habits, id: string, kind: "open" | "toggle", now = Date.now()): Habits {
    if (!id) return habits;
    const entry = habits[id] ?? { opens: 0, toggles: 0, lastAt: 0 };
    return {
        ...habits,
        [id]: {
            opens: entry.opens + (kind === "open" ? 1 : 0),
            toggles: entry.toggles + (kind === "toggle" ? 1 : 0),
            lastAt: now,
        },
    };
}

/**
 * How strongly a habit should pull a plugin up the list. Toggles count more than opens (flipping
 * a switch is a stronger signal than looking), and both fade over about a month so last season's
 * favourite doesn't sit on top forever.
 */
export function habitScore(entry: HabitEntry | undefined, now = Date.now()): number {
    if (!entry) return 0;
    const ageDays = Math.max(0, (now - entry.lastAt) / 86_400_000);
    const fade = Math.pow(0.5, ageDays / 30);
    return (entry.opens + entry.toggles * 3) * fade;
}

/** Items with a habit first, strongest first; the rest keep the order they came in */
export function sortByHabit<T extends { id: string; }>(items: readonly T[], habits: Habits, now = Date.now()): T[] {
    return items
        .map((item, index) => ({ item, index, score: habitScore(habits[item.id], now) }))
        .sort((a, b) => b.score - a.score || a.index - b.index)
        .map(({ item }) => item);
}
