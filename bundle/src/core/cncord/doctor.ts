/*
 * The silent-failure doctor: things that break without an error — the language stuck on one the
 * phone isn't using, a theme selected but not the one the loader holds, a font selected but not
 * installed. Diagnosis is pure; the repairs (reapply theme/font, follow the phone's language
 * again) live in the cncordDoctor plugin. Strings ship in English, French and Arabic here because
 * a stuck language is exactly when the normal translation table may be the broken part.
 */

export interface DoctorInput {
    /** The language picked in Cncord's settings: "auto" or a language code */
    pickedLanguage?: string;
    /** Discord's / the phone's locale, like "fr-MA" */
    deviceLocale?: string;
    /** The language Cncord is actually showing */
    shownLanguage?: string;
    /** The selected theme's ID, or null for none */
    themeId?: string | null;
    /** The theme ID the loader holds, or null/undefined when it doesn't report one */
    loaderThemeId?: string | null;
    /** The selected font's name, or null for none */
    fontName?: string | null;
    /** Whether that font is installed */
    fontInstalled?: boolean;
    /** Whether themes/fonts are supported by this loader at all */
    themeSupported?: boolean;
    fontSupported?: boolean;
}

export type DoctorIssueKind = "language-stuck" | "theme-not-applied" | "font-missing" | "font-not-applied";
export type DoctorRepair = "follow-device-language" | "reapply-theme" | "reapply-font" | "clear-font";

export interface DoctorIssue {
    kind: DoctorIssueKind;
    repair: DoctorRepair;
}

const langOf = (locale?: string) => locale?.toLowerCase().split(/[-_]/)[0] ?? "";

/** What's silently wrong, from the facts gathered; an empty list means nothing was found */
export function diagnose(input: DoctorInput): DoctorIssue[] {
    const issues: DoctorIssue[] = [];

    // A picked language that is neither the phone's nor what is shown: the pick is stuck, or the
    // table for it failed and English is showing instead
    const picked = input.pickedLanguage && input.pickedLanguage !== "auto" ? input.pickedLanguage : null;
    if (picked && input.shownLanguage && input.shownLanguage !== picked) {
        issues.push({ kind: "language-stuck", repair: "follow-device-language" });
    } else if (picked && input.deviceLocale && langOf(input.deviceLocale) !== picked && !input.shownLanguage) {
        // Nothing proves it wrong without knowing what's shown; don't cry wolf
    }

    if (input.themeSupported && input.themeId && input.loaderThemeId !== undefined && input.loaderThemeId !== input.themeId) {
        issues.push({ kind: "theme-not-applied", repair: "reapply-theme" });
    }

    if (input.fontSupported && input.fontName) {
        if (input.fontInstalled === false) issues.push({ kind: "font-missing", repair: "clear-font" });
    }

    return issues;
}

export type DoctorLang = "en" | "fr" | "ar";

/** The doctor's language: French or Arabic when the phone is, English otherwise */
export function doctorLang(deviceLocale?: string, shownLanguage?: string): DoctorLang {
    const lang = langOf(deviceLocale) || shownLanguage || "";
    return lang === "fr" ? "fr" : lang === "ar" ? "ar" : "en";
}

const STRINGS: Record<DoctorLang, Record<string, string>> = {
    en: {
        title: "Silent-failure doctor",
        ok: "Nothing silently broken was found: language, theme and font agree with what you picked.",
        "language-stuck": "The language you picked isn't the one showing. Following the phone's language again usually unsticks it.",
        "theme-not-applied": "A theme is selected but the loader holds a different one, so Discord may not be wearing it.",
        "font-missing": "A font is selected but it isn't installed, so Discord falls back silently.",
        "font-not-applied": "A font is selected but doesn't seem applied.",
        "follow-device-language": "Follow the phone's language",
        "reapply-theme": "Reapply the theme",
        "reapply-font": "Reapply the font",
        "clear-font": "Clear the missing font",
        repaired: "Done. If it still looks wrong, restart Discord.",
        signingUnknown: "Signing: unknown — this loader doesn't report how the app was signed.",
    },
    fr: {
        title: "Docteur des pannes silencieuses",
        ok: "Rien de cassé en silence : la langue, le thème et la police correspondent à vos choix.",
        "language-stuck": "La langue choisie n'est pas celle affichée. Suivre à nouveau la langue du téléphone débloque souvent la situation.",
        "theme-not-applied": "Un thème est sélectionné mais le chargeur en tient un autre : Discord ne le porte peut-être pas.",
        "font-missing": "Une police est sélectionnée mais n'est pas installée : Discord retombe en silence sur celle par défaut.",
        "font-not-applied": "Une police est sélectionnée mais ne semble pas appliquée.",
        "follow-device-language": "Suivre la langue du téléphone",
        "reapply-theme": "Réappliquer le thème",
        "reapply-font": "Réappliquer la police",
        "clear-font": "Retirer la police manquante",
        repaired: "C'est fait. Si ça semble toujours faux, redémarrez Discord.",
        signingUnknown: "Signature : inconnue — ce chargeur ne dit pas comment l'app a été signée.",
    },
    ar: {
        title: "طبيب الأعطال الصامتة",
        ok: "لم نجد شيئًا معطّلًا بصمت: اللغة والمظهر والخط مطابقة لاختياراتك.",
        "language-stuck": "اللغة التي اخترتها ليست المعروضة. اتباع لغة الهاتف من جديد يحلّ المشكلة غالبًا.",
        "theme-not-applied": "هناك مظهر مختار لكن المحمّل يحتفظ بآخر، فقد لا يكون ديسكورد يرتديه.",
        "font-missing": "هناك خط مختار لكنه غير مثبّت، فيعود ديسكورد بصمت إلى الخط الافتراضي.",
        "font-not-applied": "هناك خط مختار لكنه لا يبدو مطبّقًا.",
        "follow-device-language": "اتباع لغة الهاتف",
        "reapply-theme": "إعادة تطبيق المظهر",
        "reapply-font": "إعادة تطبيق الخط",
        "clear-font": "إزالة الخط المفقود",
        repaired: "تم. إذا بقي الشكل خاطئًا، أعد تشغيل ديسكورد.",
        signingUnknown: "التوقيع: غير معروف — هذا المحمّل لا يخبر كيف وُقّع التطبيق.",
    },
};

export const doctorText = (lang: DoctorLang, key: string): string => STRINGS[lang][key] ?? STRINGS.en[key] ?? key;
