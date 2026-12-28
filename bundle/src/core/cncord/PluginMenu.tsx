/*
 * The Cncord plugin menu: recipes (one tap for a named group), context chips, search, and every
 * built-in plugin with its icon, plain explanation and switch — ordered by what its owner
 * actually opens and flips (habits.ts). Switches go through the same ban-risk/permission gate as
 * the classic plugin list; nothing here turns a plugin on behind that gate's back.
 */

import { t } from "@core/i18n";
import { turnOnAfterBanRisk } from "@core/ui/settings/pages/Plugins/confirmBanRisk";
import { disablePlugin, enablePlugin, isPluginEnabled, pluginSettings } from "@lib/addons/plugins";
import { findAssetId } from "@lib/api/assets";
import { useObservable } from "@lib/api/storage";
import { showToast } from "@lib/ui/toasts";
import { Button, Card, Stack, TableSwitch, Text, TextInput } from "@metro/common/components";
import { manifest } from "@plugins/manifest";
import { useMemo, useState } from "react";
import { Image, ScrollView, View } from "react-native";

import { sortByHabit } from "./habits";
import { type ContextId, CONTEXTS, inContext, planRecipeToggle, type Recipe, RECIPES, recipeState } from "./recipes";
import { notePluginHabit, readHabits } from "./store";

// English descriptions, loaded with the page like the classic plugin list loads them
const descriptions = require("@plugins/descriptions.json") as Record<string, string>;
const byId = new Map(manifest.map(p => [p.id, p]));
const exists = (id: string) => byId.has(id);

/** How many plugin cards draw at once; search and chips narrow the rest into view */
const PAGE_SIZE = 60;

function turnOn(id: string) {
    const info = byId.get(id);
    if (!info || isPluginEnabled(id)) return;
    notePluginHabit(id, "toggle");
    turnOnAfterBanRisk(info.name, () => {
        enablePlugin(id, true).catch(() => showToast(
            t("{name} couldn't start and was turned off", { name: info.name }),
            findAssetId("CircleXIcon-primary"),
        ));
    }, id, true);
}

function turnOff(id: string) {
    if (!isPluginEnabled(id)) return;
    notePluginHabit(id, "toggle");
    disablePlugin(id);
}

function applyRecipe(recipe: Recipe) {
    const plan = planRecipeToggle(recipe, isPluginEnabled, exists);
    // Each plugin still passes the gate on its own; a recipe is a shortcut, not a bypass
    for (const id of plan.enable) turnOn(id);
    for (const id of plan.disable) turnOff(id);
    showToast(
        plan.turnOn
            ? t("{name} recipe on: {count} plugins", { name: t(recipe.name), count: plan.enable.length })
            : t("{name} recipe off", { name: t(recipe.name) }),
        findAssetId(recipe.icon),
    );
}

/** A recipe card with a small honest preview: the plugins it flips and how many are on */
function RecipeCard({ recipe }: { recipe: Recipe; }) {
    const state = recipeState(recipe, isPluginEnabled, exists);
    const names = recipe.pluginIds.map(id => byId.get(id)?.name).filter(Boolean) as string[];
    return <Card style={{ flex: 1, minWidth: 150, gap: 6 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Image source={findAssetId(recipe.icon)} style={{ width: 20, height: 20 }} />
            <Text variant="heading-md/semibold">{t(recipe.name)}</Text>
            <Text variant="text-xs/semibold" color="text-muted">{`${state.on}/${state.total}`}</Text>
        </View>
        <Text variant="text-sm/medium" color="text-muted">{t(recipe.about)}</Text>
        {/* Preview: one dot per plugin, filled when it is on */}
        <View style={{ flexDirection: "row", gap: 4, flexWrap: "wrap" }}>
            {recipe.pluginIds.filter(exists).map(id => <View
                key={id}
                style={{
                    width: 8, height: 8, borderRadius: 4,
                    backgroundColor: isPluginEnabled(id) ? "#23A55A" : "#4E5058",
                }}
            />)}
        </View>
        <Text variant="text-xs/medium" color="text-muted" numberOfLines={2}>{names.join(", ")}</Text>
        <Button
            size="sm"
            variant={state.allOn ? "secondary" : "primary"}
            text={state.allOn ? t("Turn recipe off") : t("Turn recipe on")}
            onPress={() => applyRecipe(recipe)}
        />
    </Card>;
}

function PluginRow({ id }: { id: string; }) {
    const info = byId.get(id)!;
    const icon = info.icon && findAssetId(info.icon);
    const enabled = isPluginEnabled(id);
    return <Card>
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
            {icon ? <Image source={icon} style={{ width: 24, height: 24, marginTop: 2 }} /> : null}
            <View style={{ flex: 1, gap: 2 }}>
                <Text variant="heading-md/semibold">{info.name}</Text>
                <Text variant="text-sm/medium" color="text-muted">{t(descriptions[id] ?? "Turn it on to use it; its settings open from the classic plugin list.")}</Text>
                {!!info.tags?.length && <Text variant="text-xs/semibold" color="text-muted">
                    {info.tags.map(tag => t(tag)).join(" · ")}
                </Text>}
            </View>
            <TableSwitch
                value={enabled}
                onValueChange={(v: boolean) => v ? turnOn(id) : turnOff(id)}
            />
        </View>
    </Card>;
}

export default function PluginMenu() {
    useObservable([pluginSettings]);
    const [search, setSearch] = useState("");
    const [context, setContext] = useState<ContextId | null>(null);
    const [limit, setLimit] = useState(PAGE_SIZE);

    const shown = useMemo(() => {
        const query = search.trim().toLowerCase();
        const filtered = manifest.filter(info =>
            inContext(info.tags, context)
            && (!query
                || info.name.toLowerCase().includes(query)
                || (descriptions[info.id] ?? "").toLowerCase().includes(query)));
        return sortByHabit(filtered, readHabits());
    }, [search, context]);

    return <ScrollView contentContainerStyle={{ padding: 12, gap: 12 }} keyboardShouldPersistTaps="handled">
        <Stack spacing={8}>
            <Text variant="heading-lg/bold">{t("Recipes")}</Text>
            <Text variant="text-sm/medium" color="text-muted">
                {t("One tap turns a whole group on or off. Plugins you open and flip most come first below.")}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                {RECIPES.map(recipe => <RecipeCard key={recipe.id} recipe={recipe} />)}
            </View>
        </Stack>

        <TextInput
            placeholder={t("Search plugins")}
            value={search}
            onChange={(v: string) => { setSearch(v); setLimit(PAGE_SIZE); }}
            isClearable
        />
        <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 6 }}>
            <Button
                size="sm"
                variant={context === null ? "primary" : "secondary"}
                text={t("All")}
                onPress={() => { setContext(null); setLimit(PAGE_SIZE); }}
            />
            {CONTEXTS.map(c => <Button
                key={c.id}
                size="sm"
                variant={context === c.id ? "primary" : "secondary"}
                text={t(c.name)}
                icon={findAssetId(c.icon)}
                onPress={() => { setContext(context === c.id ? null : c.id); setLimit(PAGE_SIZE); }}
            />)}
        </ScrollView>

        <Text variant="text-sm/medium" color="text-muted">
            {shown.length > limit
                ? t("Showing {shown} of {total} plugins — search, pick a context, or show more below", { shown: limit, total: shown.length })
                : t("{total} plugins", { total: shown.length })}
        </Text>
        <Stack spacing={8}>
            {shown.slice(0, limit).map(info => <View
                key={info.id}
                // Noted for next time's ordering; re-sorting under the finger would move the row
                onTouchStart={() => notePluginHabit(info.id, "open")}
            >
                <PluginRow id={info.id} />
            </View>)}
        </Stack>
        {shown.length > limit && <Button
            text={t("Show more plugins")}
            onPress={() => setLimit(limit + PAGE_SIZE)}
        />}
        {shown.length === 0 && <Text variant="text-md/medium" color="text-muted">
            {t("No plugin matches that search. Clear it to see all plugins.")}
        </Text>}
    </ScrollView>;
}
