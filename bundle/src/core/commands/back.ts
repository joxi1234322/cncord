import { t } from "@core/i18n";
import { ApplicationCommand, ApplicationCommandOptionType } from "@lib/api/commands/types";
import { callLoaderMethod } from "@lib/api/native/modules";
import { messageUtil } from "@metro/common";

/**
 * /back cncord: the way back from plain Discord. In plain mode this bundle isn't loaded, so a
 * native watcher (ios/Sources/Utils.m) catches the typed words in the composer and restarts
 * into Cncord. This command covers the same words typed while Cncord is already running —
 * including the plain flag being set without a restart yet — and answers honestly instead of
 * posting "/back cncord" in the chat.
 */
export default () => <ApplicationCommand>{
    name: "back",
    description: t("Back to Cncord (type /back cncord)"),
    options: [
        {
            name: "to",
            type: ApplicationCommandOptionType.STRING,
            required: false,
            description: t("Where to go back to — type cncord"),
        },
    ],
    execute([to], ctx) {
        const target = String(to?.value ?? "").trim().toLowerCase();
        if (target && target !== "cncord") {
            messageUtil.sendBotMessage(ctx.channel.id, t("Type /back cncord to return to Cncord."));
            return;
        }
        try {
            const state = callLoaderMethod<{ enabled: boolean; restarting?: boolean; }>("cncord.plain.set", false);
            messageUtil.sendBotMessage(ctx.channel.id, state?.restarting
                ? t("Restarting back into Cncord — your settings are exactly as you left them.")
                : t("You're already in Cncord. /normal restarts into plain Discord."));
        } catch {
            messageUtil.sendBotMessage(ctx.channel.id,
                t("This build's native side didn't answer. Shake the phone and use Back to Cncord in the recovery menu."));
        }
    },
};
