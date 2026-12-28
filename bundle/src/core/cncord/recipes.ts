/*
 * Cncord plugin-menu recipes: one tap turns a small, named group of real built-in plugins on (or
 * off). Every ID below is a built-in plugin from plugins/manifest.ts — a test checks that, so a
 * renamed plugin can't leave a recipe pointing at nothing. Pure logic; the menu does the toggling
 * through the same ban-risk gate as every other switch.
 */

import { tx } from "@core/i18n";

export interface Recipe {
    id: "privacy" | "speed" | "beauty" | "voice";
    /** English, marked with tx() so it is translated where it is shown */
    name: string;
    /** One plain line on what turning it on does */
    about: string;
    icon: string;
    pluginIds: readonly string[];
}

export const RECIPES: readonly Recipe[] = [
    {
        id: "privacy",
        name: tx("Privacy"),
        about: tx("Stops tracking, hides typing, warns about fake links and guards your secrets."),
        icon: "ShieldIcon",
        pluginIds: [
            "endcord.no-track",
            "endcord.cncord-tracker-wall",
            "endcord.silent-typing",
            "endcord.secret-guard",
            "endcord.suspicious-links",
            "endcord.clear-urls",
            "endcord.privacy-curtain",
        ],
    },
    {
        id: "speed",
        name: tx("Speed"),
        about: tx("Removes ads and decoration, hides heavy media and calms animations down."),
        icon: "FlashIcon",
        pluginIds: [
            "endcord.cncord-promo-killer",
            "endcord.declutter",
            "endcord.hide-media",
            "endcord.better-gif-load",
            "endcord.hide-chat-buttons",
        ],
    },
    {
        id: "beauty",
        name: tx("Beauty"),
        about: tx("Themes, profile colours and gentle touches that make Discord yours."),
        icon: "PaintPaletteIcon",
        pluginIds: [
            "endcord.theme-library",
            "endcord.quick-theme-switcher",
            "endcord.snowfall",
            "endcord.click-sparkles",
        ],
    },
    {
        id: "voice",
        name: tx("Voice"),
        about: tx("Call timer, louder voices and calmer voice channels."),
        icon: "VoiceNormalIcon",
        pluginIds: [
            "endcord.call-timer",
            "endcord.volume-booster",
            "endcord.voice-stats",
            "endcord.no-push-to-talk",
            "endcord.disable-cameras",
        ],
    },
];

/** Context chips in the menu, and the plugin tags each one shows */
export const CONTEXTS = [
    { id: "chat", name: tx("Chat"), icon: "ChatIcon", tags: ["Chat"] },
    { id: "voice", name: tx("Voice"), icon: "VoiceNormalIcon", tags: ["Voice"] },
    { id: "privacy", name: tx("Privacy"), icon: "ShieldIcon", tags: ["Privacy"] },
    { id: "ui", name: tx("UI"), icon: "PaintPaletteIcon", tags: ["Appearance", "Customisation"] },
] as const;

export type ContextId = typeof CONTEXTS[number]["id"];

export const inContext = (tags: readonly string[] | undefined, context: ContextId | null): boolean => {
    if (!context) return true;
    const wanted = CONTEXTS.find(c => c.id === context)?.tags ?? [];
    return !!tags?.some(tag => (wanted as readonly string[]).includes(tag));
};

/** How many of a recipe's plugins are on, out of how many exist */
export function recipeState(recipe: Recipe, isEnabled: (id: string) => boolean, exists: (id: string) => boolean = () => true) {
    const ids = recipe.pluginIds.filter(exists);
    const on = ids.filter(isEnabled).length;
    return { on, total: ids.length, allOn: ids.length > 0 && on === ids.length };
}

/**
 * What flipping a recipe should do: turn the whole group on, unless it is already fully on, in
 * which case turn the group off. Plugins outside the recipe are never touched.
 */
export function planRecipeToggle(recipe: Recipe, isEnabled: (id: string) => boolean, exists: (id: string) => boolean = () => true) {
    const ids = recipe.pluginIds.filter(exists);
    const turnOn = !recipeState(recipe, isEnabled, exists).allOn;
    return {
        turnOn,
        enable: turnOn ? ids.filter(id => !isEnabled(id)) : [],
        disable: turnOn ? [] : ids.filter(id => isEnabled(id)),
    };
}
