/*
 * Cncord Tools: the signing detector, the tracker wall's counter, the missed-mentions ledger at
 * a glance, and the auto-backup-before-switch preference. The heavier tools (moderator console,
 * doctor, guards, storage) are plugins, so they can be turned off like everything else; this
 * page only reports and holds the one preference the version switch itself needs.
 */

import { t } from "@core/i18n";
import { turnOnAfterBanRisk } from "@core/ui/settings/pages/Plugins/confirmBanRisk";
import { useProxy } from "@core/vendetta/storage";
import { disablePlugin, enablePlugin, isPluginEnabled, pluginSettings } from "@lib/addons/plugins";
import { findAssetId } from "@lib/api/assets";
import { callLoaderMethod } from "@lib/api/native/modules";
import { useObservable } from "@lib/api/storage";
import { Stack, TableRow, TableRowGroup, TableSwitchRow, Text } from "@metro/common/components";
import { useState } from "react";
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
        <TableRow label={t("Owners")} subLabel="Noir · Cfno" icon={icon("UserIcon")} />
        <TableRow
            label={t("Streaming")}
            subLabel={outlook === false
                ? t("The app-group entitlement didn't survive signing, which streaming needs. Re-signing with it kept is the fix; Cncord can't add it back from inside.")
                : t("Not proven by signing alone — only a real stream test on this phone proves it.")}
            icon={icon("VideoIcon")}
        />
    </TableRowGroup>;
}


/** Picked extras, each a real built-in plugin with its own icon — one clear place to flip them. */
const EXTRAS: readonly { id: string; label: string; about: string; icon: string; }[] = [
    { id: "endcord.focus-mode", label: "Focus mode", about: "Do Not Disturb for a while, then back to your old status.", icon: "BellZIcon" },
    { id: "endcord.privacy-curtain", label: "Emergency privacy", about: "Hides chats from recent apps, screenshots and recordings.", icon: "EyeSlashIcon" },
    { id: "endcord.translate", label: "Translate", about: "Translate messages from the message menu or /translate.", icon: "LanguageIcon" },
    { id: "endcord.suspicious-links", label: "Malicious-link warning", about: "Warns when a link only pretends to be Discord or Steam.", icon: "ShieldIcon" },
    { id: "endcord.secret-guard", label: "Account guard", about: "Stops messages that look like a token, key or password.", icon: "ShieldIcon" },
    { id: "endcord.scheduled-messages", label: "Scheduled messages", about: "Send a message at a set time or after a delay.", icon: "ClockIcon" },
    { id: "endcord.ghosted", label: "Ghost list", about: "DMs you haven't answered yet, with a ghost for each.", icon: "ChatIcon" },
    { id: "endcord.wellbeing", label: "Sleep & wellbeing", about: "Screen time, messages and break reminders, on-device only.", icon: "HeartIcon" },
    { id: "endcord.cncord-life-guards", label: "Sleep, travel, battery, accessibility", about: "Quiet-hours dimming, travel data-saver, battery guard, text size and reduced motion.", icon: "BellZIcon" },
    { id: "endcord.silent-typing", label: "Silent typing", about: "Hide that you are typing.", icon: "KeyboardIcon" },
    { id: "endcord.character-counter", label: "Character counter", about: "Counts characters in the chat box.", icon: "TextIcon" },
    { id: "endcord.preview-message", label: "Message preview", about: "Preview a message before sending it.", icon: "EyeIcon" },
    { id: "endcord.cncord-storage", label: "Storage", about: "See and clear what Cncord keeps on your phone.", icon: "FileIcon" },
    { id: "endcord.no-track", label: "No tracking", about: "Stops Discord analytics and crash reports about you.", icon: "AnalyticsIcon" },
    { id: "endcord.quick-theme-switcher", label: "Quick theme switch", about: "Switch themes with /theme or a button by the chat box.", icon: "PaintPaletteIcon" },
    { id: "endcord.message-reminders", label: "Reminders", about: "Get reminded about a message later.", icon: "ClockIcon" },
];

function ExtrasRows() {
    useObservable([pluginSettings]);
    return <TableRowGroup title={t("Extras — tap to turn on")}>
        {EXTRAS.map(extra => <TableSwitchRow
            key={extra.id}
            label={t(extra.label)}
            subLabel={t(extra.about)}
            icon={icon(extra.icon)}
            value={isPluginEnabled(extra.id)}
            onValueChange={(v: boolean) => {
                if (!v) { disablePlugin(extra.id); return; }
                turnOnAfterBanRisk(t(extra.label), () => void enablePlugin(extra.id, true).catch(() => {}), extra.id, true);
            }}
        />)}
    </TableRowGroup>;
}

type GlassState = { supported: boolean; enabled: boolean; ios?: string; };
function readGlass(): GlassState | null {
    try { return callLoaderMethod<GlassState>("cncord.glass.get") ?? null; } catch { return null; }
}

/** Start Video + Liquid Glass: real native rows, never fake. Unsupported = explained, disabled. */
function NativeRows() {
    const [glass, setGlass] = useState<GlassState | null>(() => readGlass());
    const [videoError, setVideoError] = useState(false);
    return <TableRowGroup title={t("Start & look")}>
        <TableRow
            arrow
            label={t("Start Video")}
            subLabel={videoError
                ? t("This build's native side didn't answer. Update Cncord, then try again.")
                : t("Off by default — Discord opens normally. Tap to turn on, pick your own MP4/sound, mute, or preview.")}
            icon={icon("VideoIcon")}
            onPress={() => {
                try { callLoaderMethod("cncord.startVideo.show"); setVideoError(false); }
                catch { setVideoError(true); }
            }}
        />
        {glass?.supported
            ? <TableSwitchRow
                label={t("Liquid Glass")}
                subLabel={t("Off until you turn it on (iOS {ios} supports it). Turning it on or off restarts Cncord, then glass is on Cncord's screens, buttons and cards — light on the phone. Discord's own screens stay as they are.", { ios: glass.ios ?? "" })}
                icon={icon("StarIcon")}
                value={glass.enabled}
                onValueChange={(v: boolean) => {
                    try { setGlass(callLoaderMethod<GlassState>("cncord.glass.set", v)); } catch { /* keep state */ }
                }}
            />
            : <TableRow
                label={t("Liquid Glass")}
                subLabel={glass
                    ? t("Not supported on this iPhone/iOS{ios} — needs iOS 26+. Cncord uses a blur fallback instead.", { ios: glass.ios ? ` (${glass.ios})` : "" })
                    : t("This build's native side didn't report Liquid Glass support.")}
                icon={icon("StarIcon")}
            />}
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
            <NativeRows />
            <ExtrasRows />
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
