/*
 * Endcord for Android
 * Copyright (c) 2026 rootpoi and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * What the boot guard (bootGuard.ts) does about failed starts: safe mode, and a notice naming the plugins turned on
 * since Discord last came up, with a way to turn them off and start normally again.
 */

import { t } from "@core/i18n";
import { recordCrashSuspects } from "@core/pluginMeta";
import { showConfirmationAlert } from "@core/vendetta/alerts";
import { VdPluginManager } from "@core/vendetta/plugins";
import { currentVersion, lastGoodVersion, markCurrentVersionBad, revertToLastGoodVersion, versionName } from "@core/versions";
import { BundleUpdaterManager } from "@lib/api/native/modules";
import { disableHalfForBisect, disablePlugin, isPluginEnabled, registeredPlugins, SAFE_MODE_PLUGINS } from "@lib/addons/plugins";
import { writeThemeToNative } from "@lib/addons/themes";
import { settings } from "@lib/api/settings";

import { type BootState, suspectsOf } from "./bootGuard";
import { rememberThemeForSafeMode, toggleSafeMode } from "./safeMode";

/** Vendetta plugins are kept by their link, so they're told apart from the others in the boot record */
const VENDETTA = "vendetta:";

/** The plugins someone turned on themselves: not the ones safe mode keeps, nor the link installer Endcord needs */
export function enabledPluginIds(): string[] {
    const ids = [...registeredPlugins.keys()].filter(id => isPluginEnabled(id) && !SAFE_MODE_PLUGINS.has(id) && id !== "bunny.quickinstall");
    for (const [id, plugin] of Object.entries<any>(VdPluginManager.plugins ?? {})) {
        if (plugin?.enabled) ids.push(VENDETTA + id);
    }
    return ids;
}

function nameOf(id: string): string {
    if (id.startsWith(VENDETTA)) return (VdPluginManager.plugins as any)?.[id.slice(VENDETTA.length)]?.manifest?.name ?? id.slice(VENDETTA.length);
    return registeredPlugins.get(id)?.display?.name ?? id;
}

function turnOff(id: string) {
    try {
        if (id.startsWith(VENDETTA)) VdPluginManager.stopPlugin(id.slice(VENDETTA.length), true);
        else if (registeredPlugins.has(id)) disablePlugin(id);
    } catch (e) {
        console.error(`[Endcord] ${id} couldn't be turned off`, e);
    }
}

/** Safe mode from this start on, until the person leaves it: no reload, since no plugin has run yet */
export async function enterSafeModeAfterCrashes() {
    // The version that crash-looped is marked, so the Versions page can say so and offer the way back
    markCurrentVersionBad();
    settings.safeMode = { ...settings.safeMode, enabled: true, fromCrashes: true };
    // Comes back when safe mode is left
    rememberThemeForSafeMode();
    // The loader applies the theme before Endcord runs; from the next start on, none
    await writeThemeToNative({});
}

/**
 * Back to the last version that came up properly, out of safe mode, and restart. Safe mode is left
 * first (it puts the remembered theme back), then the switch applies the good version's theme over
 * it; if the switch fails, safe mode goes back on rather than restarting into the version that
 * crash-looped with everything enabled.
 */
async function revertAndRestart() {
    await toggleSafeMode({ to: false, reload: false });
    try {
        if (!await revertToLastGoodVersion()) throw new Error("There is no last good version to go back to");
    } catch (e) {
        console.error("[Endcord] Couldn't go back to the last good version", e);
        await toggleSafeMode({ to: true, reload: false }).catch(err => console.error("[Endcord] Couldn't turn safe mode back on", err));
        return;
    }
    BundleUpdaterManager.reload();
}

/** Says why Discord started in safe mode, once Discord can show it */
export function showCrashSafeModeNotice(state: BootState) {
    void showCrashSafeModeNoticeAsync(state).catch(e => console.error("[Endcord] The safe mode notice couldn't be shown", e));
}

async function showCrashSafeModeNoticeAsync(state: BootState) {
    let suspects: string[] = [];
    try {
        suspects = state.lastGood.length ? suspectsOf(state, enabledPluginIds()) : [];
    } catch (e) {
        console.error("[Endcord] The plugins turned on since the last good start couldn't be listed", e);
    }
    // Named in a second crash loop, a plugin is quarantined: turned off now, and kept off until it is turned on
    // again from the plugin list, after its warning (core/pluginMeta.ts). Vendetta plugins are left out: their
    // turn-on path has no quarantine gate yet.
    const quarantined = await recordCrashSuspects(suspects.filter(id => !id.startsWith(VENDETTA)));
    for (const id of quarantined) turnOff(id);
    const quarantineText = quarantined.length
        ? t("\n\nTurned off and kept off, after being named more than once when Discord broke:\n\n{plugins}", {
            plugins: quarantined.map(id => `• ${nameOf(id)}`).join("\n"),
        })
        : "";
    // "Find a problem plugin": the likeliest half off, then start normally and see whether the crash followed
    const bisect = {
        secondaryConfirmText: t("Turn off half the plugins and restart"),
        onConfirmSecondary: () => {
            disableHalfForBisect(suspects.filter(id => !id.startsWith(VENDETTA)))
                .then(() => toggleSafeMode({ to: false }))
                .catch(e => console.error("[Endcord] Couldn't turn half the plugins off", e));
        },
    };
    const count = state.failedStarts;
    // A whole version to go back to beats turning plugins off one by one: it is offered first,
    // with the suspects as the other way out when there are any
    const lastGood = lastGoodVersion();
    if (lastGood) {
        const suspectText = suspects.length
            ? t("\n\nThese plugins were turned on since it last opened properly:\n\n{plugins}", {
                plugins: suspects.map(id => `• ${nameOf(id)}`).join("\n"),
            })
            : "";
        showConfirmationAlert({
            title: t("Endcord started in safe mode"),
            content: t("Discord didn't open properly {count} times in a row in {version}, so Endcord started with its plugins and themes off. {lastGood} opened properly last time.{suspects}{quarantined}\n\nGo back to {lastGood} and start normally again? {version} keeps its setup, so you can fix it and try it again.", {
                count,
                version: versionName(currentVersion()),
                lastGood: versionName(lastGood),
                suspects: suspectText,
                quarantined: quarantineText,
            }),
            confirmText: t("Go back to {lastGood} and restart", { lastGood: versionName(lastGood) }),
            onConfirm: () => revertAndRestart().catch(e => console.error("[Endcord] Couldn't go back to the last good version", e)),
            ...suspects.length ? {
                secondaryConfirmText: t("Turn the new plugins off and restart"),
                onConfirmSecondary: () => {
                    for (const id of suspects) turnOff(id);
                    toggleSafeMode({ to: false }).catch(e => console.error("[Endcord] Couldn't leave safe mode", e));
                },
            } : {},
            cancelText: t("Not now"),
        });
    } else if (suspects.length) {
        showConfirmationAlert({
            title: t("Endcord started in safe mode"),
            content: t("Discord didn't open properly {count} times in a row, so Endcord started with its plugins and themes off. These plugins were turned on since it last opened properly:\n\n{plugins}{quarantined}\n\nTurn them off and start normally again?", {
                count,
                plugins: suspects.map(id => `• ${nameOf(id)}`).join("\n"),
                quarantined: quarantineText,
            }),
            confirmText: t("Turn them off and restart"),
            ...bisect,
            cancelText: t("Not now"),
            onConfirm: () => {
                for (const id of suspects) turnOff(id);
                toggleSafeMode({ to: false }).catch(e => console.error("[Endcord] Couldn't leave safe mode", e));
            },
        });
    } else {
        showConfirmationAlert({
            title: t("Endcord started in safe mode"),
            content: t("Discord didn't open properly {count} times in a row, so Endcord started with its plugins and themes off. No plugin was turned on since it last opened properly; one that updated may be the cause. Leave safe mode from Endcord's General page when you're ready, or turn off half the plugins to find the one that breaks it.", { count }),
            confirmText: t("OK"),
            ...bisect,
            onConfirm: () => { },
        });
    }
}
