/*
 * Cncord's storage manager: what Cncord itself keeps (settings snapshots, ledger, habits,
 * tracker counter) with sizes where the app can measure them, and safe ways to clear it.
 * Discord's own cache size isn't exposed to JavaScript in this codebase, so it is reported as
 * unknown rather than invented; downloadable font files can be cleared and re-download.
 */

import { clearCncordToolsData, readHabits, readLedger, readTrackerCounter } from "@core/cncord/store";
import { t, tx } from "@core/i18n";
import { listSnapshots } from "@core/snapshots";
import { findAssetId } from "@lib/api/assets";
import { clearFolder } from "@lib/api/native/fs";
import { showToast } from "@lib/ui/toasts";
import { Button, Stack, TableRow, TableRowGroup, Text } from "@metro/common/components";
import { useEffect, useState } from "react";

import { definePlugin } from "../api";

const kb = (bytes: number) => bytes < 1024 ? `${bytes} B` : `${Math.round(bytes / 1024)} KB`;

function StoragePage() {
    const [snapshots, setSnapshots] = useState<{ count: number; bytes: number; } | null>(null);
    const [, setTick] = useState(0);
    useEffect(() => {
        listSnapshots()
            .then(list => setSnapshots({ count: list.length, bytes: list.reduce((sum, s) => sum + s.text.length, 0) }))
            .catch(() => setSnapshots({ count: 0, bytes: 0 }));
    }, []);

    const ledger = readLedger();
    const habits = readHabits();
    const tracker = readTrackerCounter();

    return <Stack spacing={12}>
        <TableRowGroup title={t("What Cncord keeps on this phone")}>
            <TableRow
                label={t("Settings snapshots")}
                subLabel={snapshots ? t("{count} copies, {size}", { count: snapshots.count, size: kb(snapshots.bytes) }) : t("Counting…")}
                icon={<TableRow.Icon source={findAssetId("BookCheckIcon")!} />}
            />
            <TableRow
                label={t("Missed-mentions ledger")}
                subLabel={t("{count} entries", { count: ledger.length })}
                icon={<TableRow.Icon source={findAssetId("AtIcon")!} />}
            />
            <TableRow
                label={t("Plugin-menu habits")}
                subLabel={t("{count} plugins remembered", { count: Object.keys(habits).length })}
                icon={<TableRow.Icon source={findAssetId("PuzzlePieceIcon")!} />}
            />
            <TableRow
                label={t("Tracker counter")}
                subLabel={t("{count} blocked", { count: tracker.total })}
                icon={<TableRow.Icon source={findAssetId("AnalyticsIcon")!} />}
            />
            <TableRow
                label={t("Discord's own cache")}
                subLabel={t("Size unknown: Discord doesn't expose it to Cncord. Clear it from your phone's app settings if needed.")}
                icon={<TableRow.Icon source={findAssetId("CircleInformationIcon-primary")!} />}
            />
        </TableRowGroup>
        <Button
            size="md"
            variant="secondary"
            text={t("Clear ledger, habits and counter")}
            onPress={() => {
                const cleared = clearCncordToolsData();
                showToast(t("Cleared {ledger} ledger entries and {habits} habits", cleared), findAssetId("TrashIcon"));
                setTick(n => n + 1);
            }}
        />
        <Button
            size="md"
            variant="tertiary"
            text={t("Clear downloaded font files")}
            onPress={() => clearFolder("downloads/fonts")
                .then(() => showToast(t("Font files cleared; they download again when needed."), findAssetId("LettersIcon")))
                .catch(e => showToast(String((e as Error)?.message ?? e), findAssetId("CircleXIcon-primary")))}
        />
        <Text variant="text-sm/medium" color="text-muted">
            {t("Snapshots are kept: they are how a bad switch or restore is undone. Manage them from the Backup page.")}
        </Text>
    </Stack>;
}

export default definePlugin({
    id: "endcord.cncord-storage",
    name: "CncordStorage",
    description: tx("Shows what Cncord keeps on your phone (snapshots, ledger, habits, tracker counter) and clears what's safe to clear."),
    icon: "FileIcon",
    tags: ["Utility"],
    meta: {
        risk: "low",
        permissions: ["storage"],
        note: tx("Clearing removes Cncord's own records and downloaded font files, only when you tap it."),
    },
    SettingsComponent: StoragePage,
    start() {
        // The page is the plugin; nothing runs in the background
    },
});
