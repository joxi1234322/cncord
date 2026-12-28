/*
 * Cncord's promo/ad killer: one switch for the existing promo removers (Nitro upsells, Quests,
 * profile decoration). It orchestrates those plugins rather than duplicating their patches, and
 * only turns back off the ones it turned on itself.
 */

import { tx } from "@core/i18n";
import { disablePlugin, enablePlugin, isPluginEnabled } from "@lib/addons/plugins";

import { definePlugin } from "../api";

const TARGETS = [
    { id: "endcord.no-nitro-upsell", setting: "nitro" },
    { id: "endcord.questify", setting: "quests" },
    { id: "endcord.declutter", setting: "decoration" },
] as const;

/** Plugins this switch turned on, so turning it off doesn't undo the owner's own choices */
const turnedOnByUs = new Set<string>();

export default definePlugin({
    id: "endcord.cncord-promo-killer",
    name: "CncordPromoKiller",
    description: tx("One switch that turns on the promo removers: Nitro ads, Quest promotions and profile decoration. Turning it off only undoes what it turned on."),
    icon: "SlashBoxIcon",
    tags: ["Appearance", "Utility"],
    settings: {
        nitro: { type: "boolean", label: tx("Nitro ads"), default: true },
        quests: { type: "boolean", label: tx("Quest promotions"), default: true },
        decoration: { type: "boolean", label: tx("Profile decoration"), description: tx("Profile effects and avatar decorations"), default: false },
    },
    async start({ store, logger }) {
        for (const target of TARGETS) {
            if (!store[target.setting] || isPluginEnabled(target.id)) continue;
            try {
                await enablePlugin(target.id, true);
                turnedOnByUs.add(target.id);
            } catch (e) {
                logger.warn(`Couldn't turn on ${target.id}`, e);
            }
        }
    },
    stop() {
        for (const id of turnedOnByUs) disablePlugin(id);
        turnedOnByUs.clear();
    },
});
