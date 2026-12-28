import ShareSettings from "@core/cncord/shareSettings";
import { isSafeMode, toggleSafeMode } from "@core/debug/safeMode";
import { getLanguage, LANGUAGES, Strings, t } from "@core/i18n";
import InstagramIcon from "@assets/icons/instagram.png";
import { EndcordIcon } from "@core/ui/settings";
import About from "@core/ui/settings/pages/General/About";
import Backup from "@core/ui/settings/pages/General/Backup";
import FaceIdLock from "@core/ui/settings/pages/General/FaceIdLock";
import Subscribers from "@core/ui/settings/pages/General/Subscribers";
import Subscription from "@core/ui/settings/pages/General/Subscription";
import Updates from "@core/ui/settings/pages/General/Updates";
import Versions from "@core/ui/settings/pages/General/Versions";
import { useProxy } from "@core/vendetta/storage";
import { findAssetId } from "@lib/api/assets";
import { getDebugInfo } from "@lib/api/debug";
import { BundleUpdaterManager } from "@lib/api/native/modules";
import { settings } from "@lib/api/settings";
import { openAlert } from "@lib/ui/alerts";
import { DISCORD_SERVER } from "@lib/utils/constants";
import { openSafeLink } from "@lib/utils/externalLinks";
import { NavigationNative } from "@metro/common";
import { AlertActionButton, AlertActions, AlertModal, Stack, TableRadioGroup, TableRadioRow, TableRow, TableRowGroup, TableSwitchRow } from "@metro/common/components";
import { useEdgeInsets } from "@ui/insets";
import { Image, ScrollView } from "react-native";

/** An image, not TableRow.Icon: that one paints every icon in a single color, which turns this one into a plain square */
function InstagramRowIcon() {
    return <Image source={{ uri: InstagramIcon }} style={{ width: 24, height: 24, borderRadius: 6 }} />;
}

export default function General() {
    useProxy(settings);

    const debugInfo = getDebugInfo();
    const navigation = NavigationNative.useNavigation();
    const { bottom } = useEdgeInsets();

    return (
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 38 + bottom }}>
            <Stack style={{ paddingVertical: 24, paddingHorizontal: 12 }} spacing={24}>
                <TableRowGroup title={Strings.INFO}>
                    <TableRow
                        label={Strings.BUNNY}
                        icon={<TableRow.Icon source={{ uri: EndcordIcon }} />}
                        trailing={<TableRow.TrailingText text={debugInfo.bunny.version} />}
                    />
                    <TableRow
                        label={"Discord"}
                        icon={<TableRow.Icon source={findAssetId("ClydeIcon")!} />}
                        trailing={<TableRow.TrailingText text={`${debugInfo.discord.version} (${debugInfo.discord.build})`} />}
                    />
                    <TableRow
                        arrow
                        label={Strings.ABOUT}
                        icon={<TableRow.Icon source={findAssetId("CircleInformationIcon-primary")!} />}
                        onPress={() => navigation.push("BUNNY_CUSTOM_PAGE", {
                            title: Strings.ABOUT,
                            render: () => <About />,
                        })}
                    />
                </TableRowGroup>
                <Subscription />
                <ShareSettings />
                <Versions />
                <Subscribers />
                <FaceIdLock />
                <Updates />
                <TableRadioGroup
                    title={t("Language")}
                    value={settings.language ?? "auto"}
                    onChange={(v: string) => settings.language = v as typeof settings.language}
                >
                    <TableRadioRow
                        label={t("Same as Discord")}
                        subLabel={LANGUAGES.find(l => l.code === getLanguage())?.nativeName}
                        value="auto"
                    />
                    {LANGUAGES.map(l => <TableRadioRow key={l.code} label={l.nativeName} value={l.code} />)}
                </TableRadioGroup>
                <Backup />
                <TableRowGroup title={t("Developers")}>
                    <TableRow
                        arrow
                        label="Noir"
                        subLabel="Discord · @sexp1"
                        icon={<TableRow.Icon source={findAssetId("StaffBadgeIcon")!} />}
                        onPress={() => void openSafeLink("https://discord.com/users/1239787205342265346")}
                    />
                    <TableRow
                        arrow
                        label="Cfno"
                        subLabel="Discord · @cfn0"
                        icon={<TableRow.Icon source={findAssetId("StaffBadgeIcon")!} />}
                        onPress={() => void openSafeLink("https://discord.com/users/649929783916101651")}
                    />
                </TableRowGroup>
                <TableRowGroup title={t("Buy a key / Support")}>
                    <TableRow
                        arrow
                        label="Noir"
                        subLabel="Instagram · @f.scf"
                        icon={<InstagramRowIcon />}
                        onPress={() => void openSafeLink("https://www.instagram.com/f.scf")}
                    />
                    <TableRow
                        arrow
                        label="Cfno"
                        subLabel="Instagram · @c1fno"
                        icon={<InstagramRowIcon />}
                        onPress={() => void openSafeLink("https://www.instagram.com/c1fno")}
                    />
                    <TableRow
                        arrow
                        label={t("Join our Discord server")}
                        icon={<TableRow.Icon source={findAssetId("ClydeIcon")!} />}
                        onPress={() => void openSafeLink(DISCORD_SERVER)}
                    />
                </TableRowGroup>
                <TableRowGroup title={Strings.ACTIONS}>
                    <TableRow
                        label={Strings.RELOAD_DISCORD}
                        icon={<TableRow.Icon source={findAssetId("RetryIcon")!} />}
                        onPress={() => BundleUpdaterManager.reload()}
                    />
                    <TableSwitchRow
                        label={Strings.SAFE_MODE}
                        subLabel={settings.safeMode?.enabled ? Strings.RELOAD_IN_NORMAL_MODE_DESC : Strings.RELOAD_IN_SAFE_MODE_DESC}
                        icon={<TableRow.Icon source={findAssetId("ShieldIcon")!} />}
                        value={isSafeMode()}
                        onValueChange={(to: boolean) => {
                            toggleSafeMode({ to, reload: false });
                            openAlert(
                                "bunny-reload-safe-mode",
                                <AlertModal
                                    title={Strings.MODAL_RELOAD_REQUIRED}
                                    content={!to ? t("All add-ons will load normally.") : t("All add-ons will be turned off until you leave safe mode.")}
                                    actions={<AlertActions>
                                        <AlertActionButton
                                            text={t("Reload now")}
                                            variant="destructive"
                                            onPress={() => BundleUpdaterManager.reload()}
                                        />
                                        <AlertActionButton text={t("Later")} variant="secondary" />
                                    </AlertActions>}
                                />
                            );
                        }}
                    />
                    <TableSwitchRow
                        label={Strings.DEVELOPER_SETTINGS}
                        icon={<TableRow.Icon source={findAssetId("WrenchIcon")!} />}
                        value={settings.developerSettings}
                        onValueChange={(v: boolean) => {
                            settings.developerSettings = v;
                        }}
                    />
                </TableRowGroup>
                <TableRowGroup title={Strings.MISCELLANEOUS}>
                    <TableSwitchRow
                        label={Strings.SETTINGS_ACTIVATE_DISCORD_EXPERIMENTS}
                        subLabel={Strings.SETTINGS_ACTIVATE_DISCORD_EXPERIMENTS_DESC}
                        icon={<TableRow.Icon source={findAssetId("WrenchIcon")!} />}
                        value={settings.enableDiscordDeveloperSettings}
                        onValueChange={(v: boolean) => {
                            settings.enableDiscordDeveloperSettings = v;
                        }}
                    />
                </TableRowGroup>
            </Stack>
        </ScrollView>
    );
}
