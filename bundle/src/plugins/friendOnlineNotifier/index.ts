/*
 * Endcord for Android
 * Copyright (c) 2026 rootpoi and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { t, tx } from "@core/i18n";
import { findAssetId } from "@lib/api/assets";
import { showToast } from "@lib/ui/toasts";

import { definePlugin } from "../api";
import { currentUserId, getStore, subscribe } from "../common";
import { displayName, getUser } from "../hooks";
import { FRIEND, relationships } from "../shared/people";

export default definePlugin({
    id: "endcord.friend-online-notifier",
    name: "FriendOnlineNotifier",
    description: tx("Toast when a friend comes online"),
    icon: "FriendsIcon",
    tags: ["Friends", "Notifications"],
    settings: {
        notifyOffline: { type: "boolean", label: tx("Going offline too"), description: tx("Also notify when a friend goes offline"), default: false },
        cooldownMinutes: { type: "number", label: tx("Cooldown (minutes)"), description: tx("Wait at least this long before notifying about the same friend again"), default: 5, min: 1, max: 60 },
    },
    start({ store, cleanup, logger }) {
        // The last status seen per friend. Seeded silently, so friends who were already online when the
        // plugin started (or when Discord reconnects) don't all toast at once.
        const statuses = new Map<string, string>();
        const lastToast = new Map<string, number>();
        try {
            const presence = getStore("PresenceStore");
            for (const [id, type] of relationships()) {
                if (type !== FRIEND) continue;
                const status = presence?.getStatus?.(id);
                if (typeof status === "string" && status) statuses.set(id, status);
            }
        } catch (e) {
            logger.warn("couldn't read friends' current statuses", e);
        }

        const statusLabel = (status: string): string => status === "idle" ? t("idle")
            : status === "dnd" ? t("on do not disturb")
                : t("online");

        cleanup(
            () => {
                statuses.clear();
                lastToast.clear();
            },
            subscribe("PRESENCE_UPDATES", ({ updates }) => {
                try {
                    const me = currentUserId();
                    const relationshipsStore = getStore("RelationshipStore");
                    if (!relationshipsStore?.isFriend) return;
                    for (const update of updates ?? []) {
                        const id = update?.user?.id;
                        const status = update?.status;
                        if (!id || id === me || typeof status !== "string" || !status) continue;
                        if (!relationshipsStore.isFriend(id)) continue;
                        const before = statuses.get(id);
                        statuses.set(id, status);
                        // First sighting is only noted, never toasted
                        if (before === undefined || before === status) continue;
                        const cameOnline = before === "offline" && status !== "offline";
                        const wentOffline = before !== "offline" && status === "offline";
                        if (!cameOnline && !(wentOffline && store.notifyOffline)) continue;
                        const user = getUser(id);
                        if (user?.bot) continue;
                        const now = Date.now();
                        if (now - (lastToast.get(id) ?? 0) < store.cooldownMinutes * 60_000) continue;
                        lastToast.set(id, now);
                        const name = user ? displayName(user) : id;
                        showToast(wentOffline
                            ? t("{name} went offline", { name })
                            : t("{name} is now {status}", { name, status: statusLabel(status) }),
                        findAssetId("FriendsIcon"));
                    }
                } catch (e) {
                    logger.warn("friend presence notification failed", e);
                }
            }),
        );
    },
});
