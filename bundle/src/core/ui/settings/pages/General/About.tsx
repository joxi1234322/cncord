import { Strings, t } from "@core/i18n";
import { EndcordIcon } from "@core/ui/settings";
import Version from "@core/ui/settings/pages/General/Version";
import { useProxy } from "@core/vendetta/storage";
import { findAssetId } from "@lib/api/assets";
import { getDebugInfo } from "@lib/api/debug";
import { settings } from "@lib/api/settings";
import { openSafeLink } from "@lib/utils/externalLinks";
import { clipboard } from "@metro/common";
import { Stack, TableRow, TableRowGroup, Text } from "@metro/common/components";
import { showToast } from "@lib/ui/toasts";
import { useEdgeInsets } from "@ui/insets";
import { useEffect, useRef } from "react";
import { Animated, Image, Pressable, ScrollView, View } from "react-native";

const BLURPLE = "#5865F2";
const DISCORD_CARD = "#2b2d31";
const DISCORD_BODY = "#dbdee1";
const DISCORD_MUTED = "#949ba4";
const SUPPORT = "https://discord.gg/bEHyD9uq2w";

function Hero() {
    const fade = useRef(new Animated.Value(0)).current;
    const rise = useRef(new Animated.Value(16)).current;
    const pulse = useRef(new Animated.Value(1)).current;
    useEffect(() => {
        Animated.parallel([
            Animated.timing(fade, { toValue: 1, duration: 450, useNativeDriver: true }),
            Animated.spring(rise, { toValue: 0, speed: 14, bounciness: 6, useNativeDriver: true }),
        ]).start();
        const loop = Animated.loop(Animated.sequence([
            Animated.timing(pulse, { toValue: 1.04, duration: 1400, useNativeDriver: true }),
            Animated.timing(pulse, { toValue: 1, duration: 1400, useNativeDriver: true }),
        ]));
        loop.start();
        return () => loop.stop();
    }, [fade, rise, pulse]);

    const button = (label: string, primary: boolean, onPress: () => void) => (
        <Pressable
            accessibilityRole="button"
            onPress={onPress}
            style={({ pressed }) => ({
                flex: 1, paddingVertical: 12, borderRadius: 10, alignItems: "center",
                backgroundColor: primary ? BLURPLE : "#2b2d31",
                opacity: pressed ? 0.75 : 1,
                borderWidth: primary ? 0 : 1, borderColor: "#c0c0c055",
            })}
        >
            <Text variant="text-md/bold" style={{ color: "#ffffff" }}>{label}</Text>
        </Pressable>
    );

    return (
        <Animated.View style={{
            opacity: fade, transform: [{ translateY: rise }],
            backgroundColor: "#111214", borderRadius: 20, padding: 22, alignItems: "center",
            borderWidth: 1, borderColor: "#c0c0c044",
        }}>
            <Animated.View style={{ transform: [{ scale: pulse }] }}>
                <Image source={{ uri: EndcordIcon }} style={{ width: 84, height: 84, borderRadius: 22 }} />
            </Animated.View>
            <Text variant="heading-xl/bold" style={{ color: "#ffffff", marginTop: 14 }}>Cncord</Text>
            <Text variant="text-md/medium" style={{ color: "#c0c0c0", textAlign: "center", marginTop: 6 }}>
                {t("Discord, but better on iPhone — versions, plugins, themes, privacy.")}
            </Text>
            <Text variant="text-sm/medium" style={{ color: DISCORD_MUTED, marginTop: 10 }}>
                {t("Owners")}: Noir · Cfno
            </Text>
            <View style={{ flexDirection: "row", gap: 10, marginTop: 18, alignSelf: "stretch" }}>
                {button(t("Join support server"), true, () => void openSafeLink(SUPPORT))}
                {button(t("Copy invite"), false, () => { clipboard.setString(SUPPORT); showToast.showCopyToClipboard(); })}
            </View>
        </Animated.View>
    );
}

function InfoCard({ title, rows, delay = 0 }: { title: string; rows: { heading: string; body: string }[]; delay?: number }) {
    const fade = useRef(new Animated.Value(0)).current;
    const rise = useRef(new Animated.Value(14)).current;
    useEffect(() => {
        Animated.sequence([
            Animated.delay(delay),
            Animated.parallel([
                Animated.timing(fade, { toValue: 1, duration: 420, useNativeDriver: true }),
                Animated.spring(rise, { toValue: 0, speed: 14, bounciness: 5, useNativeDriver: true }),
            ]),
        ]).start();
    }, [fade, rise, delay]);
    return (
        <Animated.View style={{
            opacity: fade, transform: [{ translateY: rise }],
            backgroundColor: DISCORD_CARD, borderRadius: 16, paddingHorizontal: 16, paddingVertical: 6,
            borderWidth: 1, borderColor: "#c0c0c033",
        }}>
            <Text variant="text-md/bold" style={{ color: "#ffffff", marginTop: 12, marginBottom: 4 }}>{title}</Text>
            {rows.map((row, i) => (
                <View key={row.heading} style={{
                    flexDirection: "row", gap: 12, paddingVertical: 12,
                    borderTopWidth: i === 0 ? 0 : 1, borderTopColor: "#ffffff14",
                }}>
                    <View style={{
                        width: 8, height: 8, borderRadius: 4, backgroundColor: BLURPLE, marginTop: 6,
                    }} />
                    <View style={{ flex: 1 }}>
                        <Text variant="text-md/bold" style={{ color: "#ffffff" }}>{row.heading}</Text>
                        <Text variant="text-sm/medium" style={{ color: DISCORD_BODY, marginTop: 3, lineHeight: 18 }}>{row.body}</Text>
                    </View>
                </View>
            ))}
            <View style={{ height: 6 }} />
        </Animated.View>
    );
}

export default function About() {
    const debugInfo = getDebugInfo();
    useProxy(settings);
    const versions = [
        { label: Strings.BUNNY, version: debugInfo.bunny.version, icon: { uri: EndcordIcon } },
        { label: "Discord", version: `${debugInfo.discord.version} (${debugInfo.discord.build})`, icon: "ClydeIcon" },
        { label: "React", version: debugInfo.react.version, icon: "ScienceIcon" },
        { label: "React Native", version: debugInfo.react.nativeVersion, icon: "MobilePhoneIcon" },
        { label: Strings.BYTECODE, version: debugInfo.hermes.bytecodeVersion, icon: "TopicsIcon" },
    ];
    const platformInfo = [
        { label: Strings.LOADER, version: `${debugInfo.bunny.loader.name} (${debugInfo.bunny.loader.version})`, icon: "DownloadIcon" },
        { label: Strings.OPERATING_SYSTEM, version: `${debugInfo.os.name} ${debugInfo.os.version}`, icon: "ScreenIcon" },
        ...(debugInfo.os.sdk ? [{ label: "SDK", version: debugInfo.os.sdk, icon: "StaffBadgeIcon" }] : []),
        { label: Strings.MANUFACTURER, version: debugInfo.device.manufacturer, icon: "WrenchIcon" },
        { label: Strings.BRAND, version: debugInfo.device.brand, icon: "PencilSparkleIcon" },
        { label: Strings.MODEL, version: debugInfo.device.model, icon: "MobilePhoneIcon" },
    ];
    const { bottom } = useEdgeInsets();
    return (
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 38 + bottom }}>
            <Stack style={{ paddingVertical: 24, paddingHorizontal: 12 }} spacing={24}>
                <Hero />
                <InfoCard
                    delay={80}
                    title={t("How your subscription works")}
                    rows={[
                        {
                            heading: t("30 days per key"),
                            body: t("A key adds 30 days. Another key adds 30 more days on top of what you have left."),
                        },
                        {
                            heading: t("Linked to your device"),
                            body: t("Your key is linked to your device. With a new phone, or after a reset, enter the same key there. It can move 2 times."),
                        },
                        {
                            heading: t("Reminders"),
                            body: t("You get a reminder 3 days and 1 day before your subscription ends, and 1 day before the signing of the app ends."),
                        },
                        {
                            heading: t("If the app stops opening"),
                            body: t("When the signing of the app runs out (Sideloadly: every 7 days), your days stand still until you install the app again and enter your key. Then they continue. If your certificate gets revoked, you get back up to 5 days automatically. If you delete the app yourself, your days keep counting."),
                        },
                    ]}
                />
                <InfoCard
                    delay={160}
                    title={t("What is stored")}
                    rows={[
                        {
                            heading: t("Stored to run your subscription"),
                            body: t("Your key, an id of your device, your Discord username and id, and your subscription dates. This is how we run your subscription and tell users apart."),
                        },
                        {
                            heading: t("Never stored"),
                            body: t("We never see your Discord password or your token."),
                        },
                    ]}
                />
                <TableRowGroup title={t("Team")}>
                    <TableRow label="Noir" subLabel={t("Owner")} icon={<TableRow.Icon source={findAssetId("ClydeIcon")!} />} />
                    <TableRow label="Cfno" subLabel={t("Owner")} icon={<TableRow.Icon source={findAssetId("ClydeIcon")!} />} />
                </TableRowGroup>
                <TableRowGroup title={Strings.VERSIONS}>
                    {versions.map(v => <Version key={v.label} label={v.label} version={v.version} icon={v.icon} />)}
                </TableRowGroup>
                <TableRowGroup title={Strings.PLATFORM}>
                    {platformInfo.map(p => <Version key={p.label} label={p.label} version={p.version} icon={p.icon} />)}
                </TableRowGroup>
            </Stack>
        </ScrollView>
    );
}
