/*
 * Cncord tools that touch the running app: asking the native loader what it knows (signing,
 * battery) and keeping a settings snapshot before a version switch. Every native answer is
 * optional — a loader that doesn't provide one yields an honest "unknown", never a guess.
 * The native contract for the iOS/Android loader side:
 *   callLoaderMethod("cncord.signing.info") -> { tier?, daysLeft?, appGroup?, team? } | null
 *   callLoaderMethod("cncord.battery.info") -> { level?: 0..1, charging?: boolean } | null
 */

import { takeSnapshot } from "@core/snapshots";
import { callLoaderMethod } from "@lib/api/native/modules";

import type { BatteryInfo } from "./guards";
import { classifySigning, type SigningInfo, type SigningReport } from "./signing";
import { awaitCncordTools, cncordTools } from "./store";

function loaderInfo<T>(method: string): T | null {
    try {
        const info = callLoaderMethod<T | null>(method);
        return info && typeof info === "object" ? info : null;
    } catch {
        return null;
    }
}

/** How this copy of the app was signed, as far as the loader reports it */
export const signingReport = (): SigningReport => classifySigning(loaderInfo<SigningInfo>("cncord.signing.info"));

/** The battery reading, when the loader provides one */
export const batteryInfo = (): BatteryInfo | null => loaderInfo<BatteryInfo>("cncord.battery.info");

/**
 * Keeps a copy of the settings before a version switch, when the owner left that on. Wired into
 * the Versions page's switch/revert; a snapshot failure never blocks the switch itself.
 */
export async function backupBeforeVersionSwitch(): Promise<boolean> {
    try {
        await awaitCncordTools();
        if (cncordTools.autoBackupBeforeSwitch === false) return false;
        await takeSnapshot("before-restore");
        return true;
    } catch (e) {
        console.error("[Cncord] Couldn't keep a copy of the settings before switching version", e);
        return false;
    }
}
