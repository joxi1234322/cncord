/*
 * Cncord Tools: the signing detector, the tracker wall's counter, the missed-mentions ledger at
 * a glance, and the auto-backup-before-switch preference. The heavier tools (moderator console,
 * doctor, guards, storage) are plugins, so they can be turned off like everything else; this
 * page only reports and holds the one preference the version switch itself needs.
 */

import { t } from "@core/i18n";
import { useProxy } from "@core/vendetta/storage";
import { findAssetId } from "@lib/api/assets";
import { Stack, TableRow, TableRowGroup, TableSwitchRow, Text } from "@metro/common/components";
import { ScrollView } from "react-native";

import { unseenCount } from "./ledger";
import { signingReport } from "./runtime";
import { type SigningTier,streamingOutlook } from "./signing";
import { cncordTools, readLedger, readTrackerCounter } from "./store";

const icon = (name: string) => <TableRow.Icon source={findAssetId(name)!} />;

const TIER_TEXT: Record<SigningTier, () => string> = {
    "unknown": () => t("Unknown — this loader doesn't report how the app was signed, so Cncord won't guess."),
    "free-personal": () => t("Free personal signing. It expires in about a week and some entitlements are stripped."),
    "paid-developer": () => t("Paid developer signing."),
    "enterprise": () => t("Enterprise signing."),
    "app-store": () => t("App Store signing."),
    "testflight": () => t("TestFlight signing."),
};

function SigningRows() {
    const report = signingReport();
    const outlook = streamingOutlook(report);
    return <TableRowGroup title={t("Signing")}>
        <TableRow
            label={t("How this copy was signed")}
            subLabel={TIER_TEXT[report.tier]()}
            icon={icon("ShieldIcon")}
        />
        {report.daysLeft != null && <TableRow
            label={t("Signing expires in")}
            subLabel={t("{days} days", { days: report.daysLeft })}
            icon={icon("ClockIcon")}
        />}
        {report.team && <TableRow label={t("Team")} subLabel={report.team} icon={icon("UserIcon")} />}
        <TableRow
            label={t("Streaming")}
            subLabel={outlook === false
                ? t("The app-group entitlement didn't survive signing, which streaming needs. Re-signing with it kept is the fix; Cncord can't add it back from inside.")
                : t("Not proven by signing alone — only a real stream test on this phone proves it.")}
            icon={icon("VideoIcon")}
        />
    </TableRowGroup>;
}

export default function CncordTools() {
    useProxy(cncordTools);
    const tracker = readTrackerCounter();
    const ledger = readLedger();
    const unseen = unseenCount(ledger);

    return <ScrollView contentContainerStyle={{ padding: 12 }}>
        <Stack spacing={16}>
            <SigningRows />
            <TableRowGroup title={t("Privacy")}>
                <TableRow
                    label={t("Tracker wall")}
                    subLabel={tracker.total
                        ? t("{count} telemetry requests blocked since {date}. Turn CncordTrackerWall on in the plugin menu to keep blocking.", {
                            count: tracker.total,
                            date: new Date(tracker.since).toLocaleDateString(),
                        })
                        : t("No telemetry blocked yet. Turn CncordTrackerWall on in the plugin menu; headers and bodies are never read.")}
                    icon={icon("AnalyticsIcon")}
                />
                {Object.entries(tracker.byName).sort((a, b) => b[1] - a[1]).map(([name, count]) => <TableRow
                    key={name}
                    label={name}
                    trailing={<TableRow.TrailingText text={String(count)} />}
                />)}
            </TableRowGroup>
            <TableRowGroup title={t("While you were away")}>
                <TableRow
                    label={t("Missed mentions")}
                    subLabel={ledger.length
                        ? t("{unseen} unseen of {total} kept. Open CncordMissedMentions in the plugin menu to read them.", { unseen, total: ledger.length })
                        : t("Nothing kept yet. Turn CncordMissedMentions on and mentions/DMs that arrive while the app is in the background are kept here.")}
                    icon={icon("AtIcon")}
                />
            </TableRowGroup>
            <TableRowGroup title={t("Backup")}>
                <TableSwitchRow
                    label={t("Back up before switching version")}
                    subLabel={t("Keeps a copy of your settings before a version switch or going back, so the switch can be undone.")}
                    icon={icon("BookCheckIcon")}
                    value={cncordTools.autoBackupBeforeSwitch !== false}
                    onValueChange={(v: boolean) => void (cncordTools.autoBackupBeforeSwitch = v)}
                />
            </TableRowGroup>
            <Text variant="text-sm/medium" color="text-muted">
                {t("More tools are plugins: CncordModerator, CncordDoctor, CncordLifeGuards and CncordStorage in the plugin menu.")}
            </Text>
        </Stack>
    </ScrollView>;
}
