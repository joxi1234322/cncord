/*
 * Cncord's You Bar reclaim — Phase 2, honestly: no module path for Discord's bottom "You" bar
 * exists anywhere in this codebase yet, and guessing one could hide the wrong bar and strand
 * navigation. This plugin probes the candidate paths a future Discord build may expose and
 * only patches an export that is actually named like the You bar; until one is found it turns
 * itself off with that explanation instead of pretending. The settings page says the same.
 */

import { t, tx } from "@core/i18n";
import { Stack, TableRow, TableRowGroup, Text } from "@metro/common/components";

import { definePlugin } from "../api";
import { afterRender, moduleAt } from "../common";

/** Candidate locations, checked by exact export name so nothing else can be hidden by mistake */
const CANDIDATES: ReadonlyArray<readonly [string, string]> = [
    ["modules/main_tabs/native/YouBar.tsx", "YouBar"],
    ["modules/main_tabs/native/YouTabBar.tsx", "YouTabBar"],
    ["modules/you/native/YouBar.tsx", "YouBar"],
    ["modules/navigation/native/YouBar.tsx", "YouBar"],
];

function YouBarPage({ store }: { store: { mode: string; }; }) {
    return <Stack spacing={12}>
        <TableRowGroup title={t("You Bar")}>
            <TableRow
                label={t("Not available in this Discord build yet")}
                subLabel={t("Cncord hasn't found Discord's bottom You bar component in this build, so there's nothing safe to hide or shrink. When a build exposes it, this plugin will use it; until then it stays off rather than guessing.")}
                icon={undefined}
            />
            <TableRow label={t("Chosen mode")} subLabel={store.mode} />
        </TableRowGroup>
        <Text variant="text-sm/medium" color="text-muted">
            {t("Meanwhile, Declutter and HideChatButtons reclaim space that Cncord can reach safely.")}
        </Text>
    </Stack>;
}

export default definePlugin({
    id: "endcord.cncord-you-bar",
    name: "CncordYouBar",
    description: tx("Hide or shrink Discord's bottom You bar. Not available in this Discord build yet: Cncord can't find that component safely, so it says so instead of guessing."),
    icon: "UserCircleIcon",
    tags: ["Appearance", "Customisation"],
    settings: {
        mode: {
            type: "select",
            label: tx("You Bar"),
            default: "shrink",
            options: [
                { label: tx("Shrink it"), value: "shrink" },
                { label: tx("Hide it"), value: "hide" },
            ],
        },
    },
    SettingsComponent: YouBarPage,
    start({ store, cleanup }) {
        let patched = 0;
        for (const [path, key] of CANDIDATES) {
            const unpatch = afterRender(moduleAt(path), key, (_props, tree) =>
                store.mode === "hide" ? <></> : tree);
            if (unpatch) {
                cleanup(unpatch);
                patched++;
            }
        }
        if (!patched) {
            throw new Error(t("Discord's You bar wasn't found in this build yet, so CncordYouBar stays off."));
        }
    },
});
