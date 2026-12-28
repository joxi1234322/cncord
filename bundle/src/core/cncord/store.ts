/*
 * What Cncord's own tools keep on this phone, in one MMKV store: plugin-menu habits, the tracker
 * wall's counter, the missed-mentions ledger and the auto-backup preference. Nothing here leaves
 * the device; the storage plugin can clear all of it.
 */

import { awaitStorage, createMMKVBackend, createStorage, wrapSync } from "@core/vendetta/storage";

import { cleanHabits, type Habits, recordHabit } from "./habits";
import { cleanLedger, type LedgerEntry } from "./ledger";
import { cleanTrackerCounter, type TrackerCounter } from "./tracker";

export interface CncordToolsStore {
    habits: Habits;
    tracker: TrackerCounter;
    ledger: LedgerEntry[];
    /** Keep a settings snapshot before switching Cncord version (wired in the Versions page) */
    autoBackupBeforeSwitch: boolean;
    /**
     * Hash of the native onboarding choices last applied by onboardingApply.ts. The choices
     * themselves live in cncord/onboarding.json; this only stops them applying twice (and a
     * version switch reloading in a loop). Clearing the tools data leaves it, like
     * autoBackupBeforeSwitch: the choices were still made.
     */
    onboardingAppliedHash?: string;
    /** Text size picked in onboarding ("s" | "m" | "l" | "xl"), kept for accessibility consumers */
    onboardingFontSize?: string;
}

export const cncordTools = wrapSync(createStorage<CncordToolsStore>(createMMKVBackend("CNCORD_TOOLS", {
    habits: {},
    tracker: { total: 0, byName: {}, since: 0 },
    ledger: [],
    autoBackupBeforeSwitch: true,
})));

export const awaitCncordTools = () => awaitStorage(cncordTools);

/** The habits as stored, cleaned */
export const readHabits = (): Habits => cleanHabits(cncordTools.habits);

/** Notes that a plugin's row was opened or its switch flipped, for the menu's ordering */
export function notePluginHabit(id: string, kind: "open" | "toggle") {
    try {
        cncordTools.habits = recordHabit(readHabits(), id, kind);
    } catch {
        // Ordering is a nicety; never let it break the switch it rode in on
    }
}

export const readTrackerCounter = (): TrackerCounter => cleanTrackerCounter(cncordTools.tracker);
export const readLedger = (): LedgerEntry[] => cleanLedger(cncordTools.ledger);

/** Clears everything the tools kept; returns what was cleared, for the storage page to say */
export function clearCncordToolsData() {
    const cleared = {
        habits: Object.keys(readHabits()).length,
        trackerTotal: readTrackerCounter().total,
        ledger: readLedger().length,
    };
    cncordTools.habits = {};
    cncordTools.tracker = { total: 0, byName: {}, since: Date.now() };
    cncordTools.ledger = [];
    return cleared;
}
