/*
 * Cncord's silent-failure doctor: language stuck, theme selected but not applied, font selected
 * but missing — found from the app's own state and repaired with the app's own setters
 * (reapply theme/font, follow the phone's language). Its own strings ship in English, French
 * and Arabic, because a stuck language is when the normal translation table may be the problem.
 * Clearing Discord's intl cache has no pattern in this codebase, so that repair is not offered
 * rather than faked.
 */

import { diagnose, type DoctorIssue,doctorLang, doctorText } from "@core/cncord/doctor";
import { getLanguage, tx } from "@core/i18n";
import { fonts, selectFont } from "@lib/addons/fonts";
import { getCurrentTheme, getThemeFromLoader, selectTheme } from "@lib/addons/themes";
import { findAssetId } from "@lib/api/assets";
import { isFontSupported, isThemeSupported } from "@lib/api/native/loader";
import { settings } from "@lib/api/settings";
import { showToast } from "@lib/ui/toasts";
import { Button, Stack, TableRow, TableRowGroup, Text } from "@metro/common/components";
import { useState } from "react";
import { NativeModules } from "react-native";

import { definePlugin } from "../api";

const deviceLocale = () => NativeModules.I18nManager?.localeIdentifier as string | undefined;

function gather() {
    const theme = getCurrentTheme();
    const loaderTheme = (() => {
        try {
            return getThemeFromLoader();
        } catch {
            return undefined;
        }
    })();
    const fontName = fonts.__selected ?? null;
    return {
        pickedLanguage: settings.language ?? "auto",
        deviceLocale: deviceLocale(),
        shownLanguage: getLanguage(),
        themeId: theme?.id ?? null,
        loaderThemeId: loaderTheme === undefined ? undefined : loaderTheme?.id ?? null,
        fontName,
        fontInstalled: fontName ? fontName in fonts : undefined,
        themeSupported: isThemeSupported(),
        fontSupported: isFontSupported(),
    };
}

async function repair(issue: DoctorIssue) {
    switch (issue.repair) {
        case "follow-device-language":
            settings.language = "auto";
            break;
        case "reapply-theme": {
            const theme = getCurrentTheme();
            if (theme) await selectTheme(theme);
            break;
        }
        case "reapply-font":
            if (fonts.__selected) await selectFont(fonts.__selected);
            break;
        case "clear-font":
            await selectFont(null);
            break;
    }
}

function DoctorPage() {
    const [tick, setTick] = useState(0);
    void tick;
    const facts = gather();
    const lang = doctorLang(facts.deviceLocale, facts.shownLanguage);
    const issues = diagnose(facts);

    return <Stack spacing={12}>
        <Text variant="heading-lg/bold">{doctorText(lang, "title")}</Text>
        <TableRowGroup title={doctorText(lang, "title")}>
            <TableRow
                label={`${facts.shownLanguage} · ${facts.deviceLocale ?? "?"}`}
                subLabel={facts.themeId ?? "—"}
                icon={<TableRow.Icon source={findAssetId("LanguageIcon")!} />}
            />
            <TableRow
                label={facts.fontName ?? "—"}
                subLabel={facts.fontName && facts.fontInstalled === false ? doctorText(lang, "font-missing") : undefined}
                icon={<TableRow.Icon source={findAssetId("LettersIcon")!} />}
            />
        </TableRowGroup>
        {!issues.length && <Text variant="text-md/medium">{doctorText(lang, "ok")}</Text>}
        {issues.map(issue => <Stack key={issue.kind} spacing={6}>
            <Text variant="text-md/medium">{doctorText(lang, issue.kind)}</Text>
            <Button
                size="md"
                variant="primary"
                text={doctorText(lang, issue.repair)}
                onPress={() => repair(issue)
                    .then(() => {
                        showToast(doctorText(lang, "repaired"), findAssetId("CheckmarkLargeIcon"));
                        setTick(n => n + 1);
                    })
                    .catch(e => showToast(String((e as Error)?.message ?? e), findAssetId("CircleXIcon-primary")))}
            />
        </Stack>)}
        <Button
            size="md"
            variant="secondary"
            text={doctorText(lang, "reapply-theme")}
            onPress={() => repair({ kind: "theme-not-applied", repair: "reapply-theme" })
                .then(() => showToast(doctorText(lang, "repaired"), findAssetId("PaintPaletteIcon")))}
        />
        <Button
            size="md"
            variant="secondary"
            text={doctorText(lang, "reapply-font")}
            onPress={() => repair({ kind: "font-not-applied", repair: "reapply-font" })
                .then(() => showToast(doctorText(lang, "repaired"), findAssetId("LettersIcon")))}
        />
    </Stack>;
}

export default definePlugin({
    id: "endcord.cncord-doctor",
    name: "CncordDoctor",
    description: tx("Finds silent failures — stuck language, theme not applied, missing font — and repairs them. Speaks English, French and Arabic."),
    icon: "WrenchIcon",
    tags: ["Utility"],
    SettingsComponent: DoctorPage,
    start({ logger }) {
        const issues = diagnose(gather());
        if (issues.length) logger.warn(`Silent failures found: ${issues.map(i => i.kind).join(", ")} — open CncordDoctor's settings to repair`);
    },
});
