import { tx } from "@core/i18n";

import { definePlugin } from "../api";
import { command, jumpTo } from "../hooks";

export default definePlugin({
    id: "cncord.jump-to-top",
    name: "JumpToTop",
    description: tx("/jumptotop goes to the first message of the chat."),
    icon: "ChatIcon",
    tags: ["Chat", "Utility"],
    start({ cleanup }) {
        cleanup(command({
            name: "jumptotop",
            description: tx("Go to the first message of this chat"),
            // A channel's ID is older than every message in it, so jumping there lands on the first one
            run: (_, ctx) => { jumpTo(ctx.channel.id, ctx.channel.id); },
        }));
    },
});
