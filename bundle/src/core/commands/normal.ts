import { t } from "@core/i18n";
import { ApplicationCommand } from "@lib/api/commands/types";
import { callLoaderMethod } from "@lib/api/native/modules";
import { messageUtil } from "@metro/common";

/**
 * /normal: restart into plain Discord — no bundle, no onboarding, no Face ID lock, no theme or
 * fonts, nothing of Cncord visible. Only the native flag flips; every setting and all data stay
 * exactly as they are. The way back there is typing "/back cncord" in the composer (a native
 * watcher, since this bundle won't be loaded) or shaking the phone for the recovery menu.
 */
export default () => <ApplicationCommand>{
    name: "normal",
    description: t("Restart into plain Discord (type /back cncord there to return)"),
    options: [],
    execute(_args, ctx) {
        try {
            callLoaderMethod("cncord.plain.set", true);
            // Ephemeral only: returning a result would post it in the channel for everyone
            messageUtil.sendBotMessage(ctx.channel.id,
                t("Restarting into plain Discord. Your Cncord settings stay untouched — type /back cncord there, or shake the phone, to come back."));
        } catch {
            messageUtil.sendBotMessage(ctx.channel.id,
                t("This build's native side didn't answer, so plain Discord mode wasn't turned on. Update Cncord, then try again."));
        }
    },
};
