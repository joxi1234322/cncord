import { backupBeforeVersionSwitch } from "@core/cncord/runtime";
import { t, tx } from "@core/i18n";
import {
    currentVersion, isVersionBad, lastGoodVersion, revertToLastGoodVersion, switchVersion,
    VersionId, versionName, VERSIONS, versionStorage,
} from "@core/versions";
import { BundleUpdaterManager } from "@lib/api/native/modules";
import { useObservable } from "@lib/api/storage";
import { openAlert } from "@lib/ui/alerts";
import { logger } from "@lib/utils/logger";
import { AlertActionButton, AlertActions, AlertModal, TableRow, TableRowGroup, Text } from "@metro/common/components";
import { useRef } from "react";
import { findAssetId } from "@lib/api/assets";
import { Animated, Image, Pressable, View } from "react-native";

/** Each version's personality: the look and plugins it starts with, in one line */
const CARDS: Record<VersionId, { color: string; icon: string; about: string; }> = {
    normal: { color: "#5865F2", icon: "ClydeIcon", about: tx("Your own setup, clean and stable") },
    v1: { color: "#7aa2ff", icon: "WrenchIcon", about: tx("Vencord spirit: PC power tools, message logger, declutter") },
    v2: { color: "#d8d8d8", icon: "ShieldIcon", about: tx("Nightcord spirit: dark Mono look, privacy, anti-delete") },
    v3: { color: "#74d49a", icon: "PaintPaletteIcon", about: tx("Equicord spirit: maximum customization and profile cosmetics") },
    v4: { color: "#c4a7e7", icon: "MobilePhoneIcon", about: tx("Unbound spirit: mobile quick navigation, pinned DMs") },
    v5: { color: "#ff3d9a", icon: "ScienceIcon", about: tx("The lab: experiments and toys, expect rough edges") },
};

let switching = false;

async function apply(id: VersionId) {
    if (switching) return;
    switching = true;
    try {
        await backupBeforeVersionSwitch();
        if (await switchVersion(id)) BundleUpdaterManager.reload();
    } catch (e) {
        logger.error("Couldn't switch the Cncord version", e);
    } finally {
        switching = false;
    }
}

async function revert() {
    if (switching) return;
    switching = true;
    try {
        await backupBeforeVersionSwitch();
        if (await revertToLastGoodVersion()) BundleUpdaterManager.reload();
    } catch (e) {
        logger.error("Couldn't go back to the last good version", e);
    } finally {
        switching = false;
    }
}

function confirm(id: VersionId) {
    if (id === currentVersion()) return;
    openAlert(
        "cncord-switch-version",
        <AlertModal
            title={versionName(id)}
            content={t("{about}\n\nEach version keeps its own plugins, plugin settings, theme and font. Cncord will restart to switch.", { about: t(CARDS[id].about) })}
            actions={
                <AlertActions>
                    <AlertActionButton text={t("Switch")} variant="primary" onPress={() => apply(id)} />
                    <AlertActionButton text={t("Cancel")} variant="secondary" />
                </AlertActions>
            }
        />,
    );
}

function confirmRevert(lastGood: VersionId) {
    openAlert(
        "cncord-revert-version",
        <AlertModal
            title={t("Go back to {version}?", { version: versionName(lastGood) })}
            content={t("{version} opened properly last time. {current} keeps its setup, so you can fix it and try it again. Cncord will restart.", {
                version: versionName(lastGood),
                current: versionName(currentVersion()),
            })}
            actions={
                <AlertActions>
                    <AlertActionButton text={t("Go back and restart")} variant="primary" onPress={() => revert()} />
                    <AlertActionButton text={t("Cancel")} variant="secondary" />
                </AlertActions>
            }
        />,
    );
}

function VersionCard({ id, selected, lastGood, bad }: { id: VersionId; selected: boolean; lastGood: boolean; bad: boolean; }) {
    const scale = useRef(new Animated.Value(1)).current;
    const spring = (toValue: number) => Animated.spring(scale, { toValue, useNativeDriver: true, speed: 30, bounciness: 8 }).start();
    const { color, icon, about } = CARDS[id];
    const state = selected
        ? t("Active")
        : bad
            ? t("Crash-looped last time")
            : lastGood
                ? t("Last good version")
                : t(about);

    return (
        <Animated.View style={{ width: "48%", transform: [{ scale }] }}>
            <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPressIn={() => spring(0.95)}
                onPressOut={() => spring(1)}
                onPress={() => confirm(id)}
                style={{ padding: 14, borderRadius: 18, borderWidth: 2, borderColor: selected ? color : "transparent", backgroundColor: `${color}26` }}
            >
                <View style={{ width: 40, height: 40, borderRadius: 12, backgroundColor: color, marginBottom: 10, alignItems: "center", justifyContent: "center" }}>
                    <Image source={findAssetId(icon) ?? findAssetId("ClydeIcon")} style={{ width: 24, height: 24, tintColor: "#ffffff" }} />
                </View>
                <Text variant="text-md/bold">{versionName(id)}</Text>
                <Text variant="text-xs/medium" color="text-muted">{state}</Text>
                {!selected && (bad || lastGood) && (
                    <Text variant="text-xs/medium" color="text-muted">{t(about)}</Text>
                )}
            </Pressable>
        </Animated.View>
    );
}

export default function Versions() {
    useObservable([versionStorage]);
    const current = currentVersion();
    const lastGood = lastGoodVersion();

    return (
        <TableRowGroup title={t("Version")}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", rowGap: 12, padding: 12 }}>
                {VERSIONS.map(id => (
                    <VersionCard
                        key={id}
                        id={id}
                        selected={id === current}
                        lastGood={id === lastGood}
                        bad={isVersionBad(id)}
                    />
                ))}
            </View>
            {lastGood && (
                <TableRow
                    arrow
                    label={t("Go back to {version}", { version: versionName(lastGood) })}
                    subLabel={isVersionBad(current)
                        ? t("{current} crash-looped; {version} opened properly last time", {
                            current: versionName(current),
                            version: versionName(lastGood),
                        })
                        : t("The last version that opened properly")}
                    onPress={() => confirmRevert(lastGood)}
                />
            )}
        </TableRowGroup>
    );
}
