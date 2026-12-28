import { t, tx } from "@core/i18n";

import { definePlugin } from "../api";
import { getStore } from "../common";
import { botMessage, command } from "../hooks";

const INCOMING = 3;
const OUTGOING = 4;

export default definePlugin({
    id: "cncord.pending-requests",
    name: "PendingRequests",
    description: tx("/pending lists your pending friend requests (only you see it)."),
    icon: "UserIcon",
    tags: ["Friends", "Utility"],
    start({ cleanup }) {
        cleanup(command({
            name: "pending",
            description: tx("List your pending friend requests"),
            run: (_, ctx) => {
                const store = getStore("RelationshipStore");
                const raw = store?.getMutableRelationships?.() ?? store?.getRelationships?.();
                if (!raw) {
                    botMessage(ctx.channel.id, t("Couldn't read your friend requests."));
                    return;
                }
                const entries: [string, number][] = raw instanceof Map ? [...raw] : Object.entries(raw) as [string, number][];
                const list = (type: number) => entries.filter(([, v]) => v === type).map(([id]) => `<@${id}>`);
                const incoming = list(INCOMING);
                const outgoing = list(OUTGOING);
                const line = (title: string, users: string[]) =>
                    `**${title} (${users.length})**: ${users.slice(0, 40).join(" ") || "-"}`;
                botMessage(ctx.channel.id, [line(t("Incoming"), incoming), line(t("Sent"), outgoing)].join("\n"));
            },
        }));
    },
});
