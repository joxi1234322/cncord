import { t, tx } from "@core/i18n";
import { currentVersion, switchVersion, VERSIONS, VersionId, versionName, versionStorage } from "@core/versions";
import { BundleUpdaterManager } from "@lib/api/native/modules";
import { useObservable } from "@lib/api/storage";
import { openAlert } from "@lib/ui/alerts";
import { logger } from "@lib/utils/logger";
import { AlertActionButton, AlertActions, AlertModal, TableRowGroup, Text } from "@metro/common/components";
import { useRef } from "react";
import { Animated, Pressable, View } from "react-native";

const CARDS: Record<VersionId, { color: string; about: string; }> = {
    normal: { color: "#3d74e0", about: tx("Your own setup") },
    v1: { color: "#7aa2ff", about: tx("Vencord style") },
    v2: { color: "#4fc3f7", about: tx("Nightcord style") },
    v3: { color: "#74d49a", about: tx("Equicord style") },
    v4: { color: "#c4a7e7", about: tx("Soft look") },
    v5: { color: "#f38ba8", about: tx("Rose look") },
};

let switching = false;

async function apply(id: VersionId) {
    if (switching) return;
    switching = true;
    try {
        if (await switchVersion(id)) BundleUpdaterManager.reload();
    } catch (e) {
        logger.error("Couldn't switch the Cncord version", e);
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
            content={t("Cncord will restart to switch versions.")}
            actions={
                <AlertActions>
                    <AlertActionButton text={t("Switch")} variant="primary" onPress={() => apply(id)} />
                    <AlertActionButton text={t("Cancel")} variant="secondary" />
                </AlertActions>
            }
        />,
    );
}

function VersionCard({ id, selected }: { id: VersionId; selected: boolean; }) {
    const scale = useRef(new Animated.Value(1)).current;
    const spring = (toValue: number) => Animated.spring(scale, { toValue, useNativeDriver: true, speed: 30, bounciness: 8 }).start();
    const { color, about } = CARDS[id];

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
                <View style={{ width: 26, height: 26, borderRadius: 13, backgroundColor: color, marginBottom: 10 }} />
                <Text variant="text-md/bold">{versionName(id)}</Text>
                <Text variant="text-xs/medium" color="text-muted">{selected ? t("Active") : t(about)}</Text>
            </Pressable>
        </Animated.View>
    );
}

export default function Versions() {
    useObservable([versionStorage]);
    const current = currentVersion();

    return (
        <TableRowGroup title={t("Version")}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", rowGap: 12, padding: 12 }}>
                {VERSIONS.map(id => <VersionCard key={id} id={id} selected={id === current} />)}
            </View>
        </TableRowGroup>
    );
}
