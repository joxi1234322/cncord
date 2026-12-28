/*
 * Endcord for Android
 * Copyright (c) 2026 rootpoi and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { t, tx } from "@core/i18n";
import { findAssetId } from "@lib/api/assets";
import { showToast } from "@lib/ui/toasts";

import { definePlugin } from "../api";
import { currentUserId, subscribe } from "../common";
import { currentChannelId, displayName, getUser, loadedMessages } from "../hooks";
import { isBlocked } from "../shared/filters";
import { placeOf } from "../shared/notify";

const MAX_OWN_MESSAGES = 1000;
const DEDUPE_MS = 60_000;
const MAX_TOASTS = 5;
const TOAST_WINDOW_MS = 10_000;

/** A reaction's emoji as people write it: itself, or :name: for a custom one */
const emojiLabel = (emoji: any): string => {
    const name = String(emoji?.name ?? "?").slice(0, 64);
    return emoji?.id ? `:${name}:` : name;
};

export default definePlugin({
    id: "endcord.reaction-notifier",
    name: "ReactionNotifier",
    description: tx("Toast when someone reacts to one of your messages. Only messages loaded in the app, or sent since it opened, are known."),
    icon: "ReactionIcon",
    tags: ["Notifications", "Chat"],
    settings: {
        notifyRemove: { type: "boolean", label: tx("Removed reactions"), description: tx("Also notify when someone removes their reaction"), default: false },
        showInActiveChannel: { type: "boolean", label: tx("In the open chat too"), description: tx("Show notifications even for the chat you have open"), default: false },
        ignoreBots: { type: "boolean", label: tx("Ignore bots"), description: tx("Ignore reactions from bots"), default: true },
        ignoreBlocked: { type: "boolean", label: tx("Ignore blocked users"), description: tx("Ignore reactions from people you blocked"), default: true },
    },
    start({ store, cleanup, logger }) {
        // Your messages sent since the plugin started, so reactions to them are known even after their chat unloads
        const own = new Set<string>();
        const seen = new Map<string, number>();
        let toasts: number[] = [];

        const isOwnMessage = (channelId: string, messageId: string): boolean => {
            if (own.has(`${channelId}:${messageId}`)) return true;
            try {
                const me = currentUserId();
                return !!me && loadedMessages(channelId).some(m => m?.id === messageId && m.author?.id === me);
            } catch (e) {
                logger.warn("couldn't check a reacted message's author", e);
                return false;
            }
        };

        const onReaction = (removed: boolean) => (event: any) => {
            try {
                const { channelId, messageId, userId, emoji, optimistic } = event ?? {};
                if (optimistic || !channelId || !messageId || !userId) return;
                if (removed && !store.notifyRemove) return;
                if (userId === currentUserId()) return;
                if (!store.showInActiveChannel && channelId === currentChannelId()) return;
                const user = getUser(userId);
                if (store.ignoreBots && user?.bot) return;
                if (store.ignoreBlocked && isBlocked(userId)) return;
                if (!isOwnMessage(channelId, messageId)) return;

                const now = Date.now();
                const key = `${removed ? "remove" : "add"}:${userId}:${messageId}:${emoji?.id ?? emoji?.name ?? ""}`;
                if (now - (seen.get(key) ?? 0) < DEDUPE_MS) return;
                seen.set(key, now);
                if (seen.size > 500) for (const [k, at] of seen) if (now - at >= DEDUPE_MS) seen.delete(k);

                toasts = toasts.filter(at => now - at < TOAST_WINDOW_MS);
                if (toasts.length >= MAX_TOASTS) return;
                toasts.push(now);

                const name = user ? displayName(user) : userId;
                const place = placeOf(channelId);
                const text = removed
                    ? t("{name} removed {emoji} from your message", { name, emoji: emojiLabel(emoji) })
                    : t("{name} reacted {emoji} to your message", { name, emoji: emojiLabel(emoji) });
                showToast(place ? `${text} · ${place}` : text, findAssetId("ReactionIcon"));
            } catch (e) {
                logger.warn("reaction notification failed", e);
            }
        };

        cleanup(
            () => {
                own.clear();
                seen.clear();
                toasts = [];
            },
            subscribe("MESSAGE_CREATE", ({ message, optimistic }) => {
                if (optimistic || !message?.id || !message.channel_id) return;
                if (message.author?.id !== currentUserId()) return;
                own.add(`${message.channel_id}:${message.id}`);
                if (own.size > MAX_OWN_MESSAGES) own.delete(own.values().next().value as string);
            }),
            subscribe("MESSAGE_DELETE", ({ channelId, id }) => {
                if (channelId && id) own.delete(`${channelId}:${id}`);
            }),
            subscribe("MESSAGE_REACTION_ADD", onReaction(false)),
            subscribe("MESSAGE_REACTION_REMOVE", onReaction(true)),
        );
    },
});
