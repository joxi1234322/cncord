/*
 * Endcord for Android
 * Copyright (c) 2026 rootpoi and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { t, tx } from "@core/i18n";

import { definePlugin } from "../api";
import { addMessageAction, copy, getChannel } from "../hooks";

export default definePlugin({
    id: "endcord.copy-ids",
    name: "CopyIds",
    description: tx("Copy message, author, channel and server IDs from the message menu"),
    icon: "IdIcon",
    tags: ["Utility"],
    settings: {
        messageId: { type: "boolean", label: tx("Message ID"), description: tx("Show \"Copy Message ID\" in the message menu"), default: true },
        authorId: { type: "boolean", label: tx("Author ID"), description: tx("Show \"Copy Author ID\" in the message menu"), default: true },
        channelId: { type: "boolean", label: tx("Channel ID"), description: tx("Show \"Copy Channel ID\" in the message menu"), default: true },
        serverId: { type: "boolean", label: tx("Server ID"), description: tx("Show \"Copy Server ID\" in the message menu, in servers"), default: true },
    },
    start({ store, cleanup }) {
        const serverIdOf = (message: any, channel: any): string | undefined =>
            channel?.guild_id ?? getChannel(message?.channel_id)?.guild_id ?? undefined;
        cleanup(
            addMessageAction({
                key: "copy-message-id",
                icon: "IdIcon",
                label: () => t("Copy Message ID"),
                visible: message => store.messageId && !!message.id,
                onPress: message => copy(String(message.id), t("Message ID copied")),
            }),
            addMessageAction({
                key: "copy-author-id",
                icon: "IdIcon",
                label: () => t("Copy Author ID"),
                visible: message => store.authorId && !!message.author?.id,
                onPress: message => copy(String(message.author.id), t("Author ID copied")),
            }),
            addMessageAction({
                key: "copy-channel-id",
                icon: "IdIcon",
                label: () => t("Copy Channel ID"),
                visible: message => store.channelId && !!message.channel_id,
                onPress: message => copy(String(message.channel_id), t("Channel ID copied")),
            }),
            addMessageAction({
                key: "copy-server-id",
                icon: "IdIcon",
                label: () => t("Copy Server ID"),
                visible: (message, channel) => store.serverId && !!serverIdOf(message, channel),
                onPress: (message, channel) => {
                    const id = serverIdOf(message, channel);
                    if (id) copy(String(id), t("Server ID copied"));
                },
            }),
        );
    },
});
