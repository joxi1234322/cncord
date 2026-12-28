/*
 * Cncord's missed-mentions ledger: mentions and DMs that arrive while Discord is in the
 * background are kept on this phone (who, where, when, short preview) so coming back shows what
 * was missed. It only sees what Discord itself delivers to the app while it runs; a killed app
 * receives nothing here, and this doesn't pretend otherwise.
 */

import { ledgerEntryFor, markAllSeen, unseenCount, withLedgerEntry } from "@core/cncord/ledger";
import { signingReport } from "@core/cncord/runtime";
import { awaitCncordTools, cncordTools, readLedger } from "@core/cncord/store";
import { t, tx } from "@core/i18n";
import { useProxy } from "@core/vendetta/storage";
import { findAssetId } from "@lib/api/assets";
import { Button, Stack, TableRow, TableRowGroup, Text } from "@metro/common/components";
import { AppState } from "react-native";

import { definePlugin } from "../api";
import { currentUserId, getStore, subscribe } from "../common";
import { jumpTo } from "../hooks";

function LedgerPage() {
    useProxy(cncordTools);
    const ledger = readLedger();
    const signing = signingReport();
    return <Stack spacing={12}>
        <TableRowGroup title={t("Signing")}>
            <TableRow
                label={t("How this copy was signed")}
                subLabel={signing.known
                    ? t("{tier}{days}", {
                        tier: signing.tier,
                        days: signing.daysLeft != null ? t(", expires in {days} days", { days: signing.daysLeft }) : "",
                    })
                    : t("Unknown — this loader doesn't report how the app was signed, so Cncord won't guess.")}
                icon={<TableRow.Icon source={findAssetId("ShieldIcon")!} />}
            />
        </TableRowGroup>
        <TableRowGroup title={t("Missed while away ({unseen} unseen)", { unseen: unseenCount(ledger) })}>
            {!ledger.length && <TableRow
                label={t("Nothing missed yet")}
                subLabel={t("Mentions and DMs that arrive while Discord is in the background will be kept here.")}
                icon={<TableRow.Icon source={findAssetId("AtIcon")!} />}
            />}
            {ledger.map(entry => <TableRow
                key={entry.messageId}
                arrow
                label={`${entry.kind === "dm" ? "DM" : "@"} ${entry.authorName}`}
                subLabel={[new Date(entry.at).toLocaleString(), entry.preview].filter(Boolean).join(" — ")}
                icon={<TableRow.Icon source={findAssetId(entry.kind === "dm" ? "ChatIcon" : "AtIcon")!} />}
                onPress={() => {
                    cncordTools.ledger = readLedger().map(e => e.messageId === entry.messageId ? { ...e, seen: true } : e);
                    jumpTo(entry.channelId, entry.messageId);
                }}
            />)}
        </TableRowGroup>
        {!!ledger.length && <>
            <Button
                size="md"
                variant="secondary"
                text={t("Mark all as seen")}
                onPress={() => void (cncordTools.ledger = markAllSeen(readLedger()))}
            />
            <Button
                size="md"
                variant="tertiary"
                text={t("Clear the ledger")}
                onPress={() => void (cncordTools.ledger = [])}
            />
        </>}
        <Text variant="text-sm/medium" color="text-muted">
            {t("Kept only on this phone. If Discord is killed, nothing is recorded until it runs again.")}
        </Text>
    </Stack>;
}

export default definePlugin({
    id: "endcord.cncord-missed-mentions",
    name: "CncordMissedMentions",
    description: tx("Keeps mentions and DMs that arrive while Discord is in the background, so you can see what you missed and jump to it. Kept only on your phone."),
    icon: "AtIcon",
    tags: ["Notifications", "Privacy"],
    meta: {
        risk: "low",
        permissions: ["storage"],
        note: tx("It keeps who mentioned or DM'd you while the app was in the background, on this device."),
    },
    settings: {
        previews: { type: "boolean", label: tx("Keep a short preview"), description: tx("Keep the first words of each missed message; off keeps only who and where"), default: true },
        dms: { type: "boolean", label: tx("Direct messages too"), default: true },
    },
    SettingsComponent: LedgerPage,
    async start({ store, cleanup }) {
        await awaitCncordTools();
        cleanup(subscribe("MESSAGE_CREATE", ({ message, optimistic }: any) => {
            if (optimistic || AppState.currentState === "active") return;
            const channel = getStore("ChannelStore")?.getChannel?.(message?.channel_id);
            const isDm = !!channel && !channel.guild_id;
            if (isDm && !store.dms) return;
            const entry = ledgerEntryFor(message, {
                me: currentUserId(),
                isDm,
                withPreview: store.previews,
            });
            if (entry) cncordTools.ledger = withLedgerEntry(readLedger(), entry);
        }));
    },
});
