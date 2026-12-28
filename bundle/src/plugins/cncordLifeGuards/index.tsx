/*
 * Cncord's life guards, one plugin with four opt-in guards:
 *  - Sleep: dims the whole app during quiet hours (an overlay that never takes touches).
 *  - Travel: data-saver — hides media until tapped, loads GIFs gently, calms heavy plugins.
 *  - Battery: turns animation-heavy plugins off while saving (manual switch, or automatically
 *    when the loader reports a low, unplugged battery), and puts back what it turned off.
 *  - Accessibility: caps how far text may grow, reduced motion, optional high-contrast theme.
 * Every guard only undoes what it did itself.
 */

import {
    batteryIsLow, cleanAccessibilityPrefs, heavyPluginsOn, inQuietHours, minutesNow, parseClock, TRAVEL_PLUGIN_IDS,
} from "@core/cncord/guards";
import { batteryInfo } from "@core/cncord/runtime";
import { t, tx } from "@core/i18n";
import { addOverlay } from "@core/overlay";
import { disablePlugin, enablePlugin, isPluginEnabled } from "@lib/addons/plugins";
import { fetchTheme, getCurrentTheme, selectTheme, themes } from "@lib/addons/themes";
import { BUILTIN_THEME_PREFIX } from "@lib/addons/themes/builtin";
import { findAssetId } from "@lib/api/assets";
import { showToast } from "@lib/ui/toasts";
import { useEffect, useReducer } from "react";
import { Text as RNText, View } from "react-native";

import { definePlugin, onSettingChange } from "../api";

const disabledByGuard = new Set<string>();
const enabledByGuard = new Set<string>();
let themeBeforeContrast: string | null | undefined;

async function calmHeavy() {
    for (const id of heavyPluginsOn(isPluginEnabled)) {
        disablePlugin(id);
        disabledByGuard.add(id);
    }
}

async function restoreHeavy() {
    for (const id of disabledByGuard) {
        try {
            await enablePlugin(id, true);
        } catch { }
    }
    disabledByGuard.clear();
}

const plugin = definePlugin({
    id: "endcord.cncord-life-guards",
    name: "CncordLifeGuards",
    description: tx("Sleep dimming during quiet hours, travel data-saver, a battery guard that calms heavy plugins, and accessibility options (text size cap, reduced motion, high contrast)."),
    icon: "BellZIcon",
    tags: ["Utility", "Appearance"],
    settings: {
        sleepDim: { type: "boolean", label: tx("Sleep guard: dim at night"), default: false },
        quietStart: { type: "string", label: tx("Quiet hours start (HH:MM)"), default: "23:00" },
        quietEnd: { type: "string", label: tx("Quiet hours end (HH:MM)"), default: "07:00" },
        dimAmount: { type: "number", label: tx("Dim amount (percent)"), default: 35, min: 5, max: 80 },
        travelMode: { type: "boolean", label: tx("Travel mode (data saver)"), description: tx("Hides media until tapped and calms heavy plugins"), default: false },
        batterySaver: { type: "boolean", label: tx("Battery guard"), description: tx("Turns animation-heavy plugins off; also automatic when the loader reports a low battery"), default: false },
        maxFontScale: { type: "number", label: tx("Text size cap (percent)"), description: tx("How far the phone's font size may grow Discord's text"), default: 130, min: 100, max: 160 },
        reducedMotion: { type: "boolean", label: tx("Reduced motion"), description: tx("Turns snowfall, oneko, sparkles and other animation plugins off"), default: false },
        highContrast: { type: "boolean", label: tx("High contrast"), description: tx("Wears the black-and-white Mono theme while on"), default: false },
    },
    start({ store, cleanup, logger }) {
        const prefs = () => cleanAccessibilityPrefs({
            maxFontScale: store.maxFontScale / 100,
            reducedMotion: store.reducedMotion,
            highContrast: store.highContrast,
        });

        // Sleep dim: an overlay that only darkens, never takes a touch
        function Dim() {
            const [, redraw] = useReducer((n: number) => n + 1, 0);
            useEffect(() => {
                const timer = setInterval(redraw, 60_000);
                return () => clearInterval(timer);
            }, []);
            if (!store.sleepDim) return null;
            if (!inQuietHours(minutesNow(), parseClock(store.quietStart), parseClock(store.quietEnd))) return null;
            return <View
                pointerEvents="none"
                style={{
                    position: "absolute", top: 0, left: 0, right: 0, bottom: 0,
                    backgroundColor: `rgba(0,0,0,${Math.min(80, Math.max(5, store.dimAmount)) / 100})`,
                }}
            />;
        }
        cleanup(addOverlay("cncord-sleep-dim", Dim));

        // Text size cap through React Native's own default props
        const textDefaults = (RNText as any).defaultProps ?? ((RNText as any).defaultProps = {});
        const previousCap = textDefaults.maxFontSizeMultiplier;
        const applyFontCap = () => {
            textDefaults.maxFontSizeMultiplier = prefs().maxFontScale;
        };
        applyFontCap();
        cleanup(() => {
            if (previousCap === undefined) delete textDefaults.maxFontSizeMultiplier;
            else textDefaults.maxFontSizeMultiplier = previousCap;
        });

        let guarding = false;
        const applyGuards = async () => {
            const nativeLow = batteryIsLow(batteryInfo());
            const shouldCalm = store.travelMode || store.batterySaver || store.reducedMotion || nativeLow === true;
            if (shouldCalm && !guarding) {
                guarding = true;
                await calmHeavy();
                if (nativeLow === true && !store.batterySaver) {
                    showToast(t("Battery is low: heavy plugins are calmed until you plug in."), findAssetId("FlashIcon"));
                }
            } else if (!shouldCalm && guarding) {
                guarding = false;
                await restoreHeavy();
            }

            if (store.travelMode) {
                for (const id of TRAVEL_PLUGIN_IDS) {
                    if (isPluginEnabled(id)) continue;
                    try {
                        await enablePlugin(id, true);
                        enabledByGuard.add(id);
                    } catch (e) {
                        logger.warn(`Travel mode couldn't turn on ${id}`, e);
                    }
                }
            } else {
                for (const id of enabledByGuard) disablePlugin(id);
                enabledByGuard.clear();
            }

            if (store.highContrast && themeBeforeContrast === undefined) {
                themeBeforeContrast = getCurrentTheme()?.id ?? null;
                const monoId = `${BUILTIN_THEME_PREFIX}mono`;
                if (!themes[monoId]) await fetchTheme(monoId).catch(e => logger.warn("Couldn't fetch the Mono theme", e));
                if (themes[monoId]) await selectTheme(themes[monoId]);
            } else if (!store.highContrast && themeBeforeContrast !== undefined) {
                const back = themeBeforeContrast ? themes[themeBeforeContrast] ?? null : null;
                themeBeforeContrast = undefined;
                await selectTheme(back);
            }
        };

        void applyGuards();
        const poll = setInterval(() => void applyGuards(), 60_000);
        cleanup(
            () => clearInterval(poll),
            onSettingChange(store, () => {
                applyFontCap();
                void applyGuards();
            }),
            () => {
                void restoreHeavy();
                for (const id of enabledByGuard) disablePlugin(id);
                enabledByGuard.clear();
                if (themeBeforeContrast !== undefined) {
                    const back = themeBeforeContrast ? themes[themeBeforeContrast] ?? null : null;
                    themeBeforeContrast = undefined;
                    void selectTheme(back);
                }
            },
        );
    },
});

export default plugin;
