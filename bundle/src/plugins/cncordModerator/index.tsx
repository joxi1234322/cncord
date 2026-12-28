/*
 * Cncord's moderator console: the servers you moderate, their text channels, and two careful
 * actions — slowmode and lock/unlock — each behind a human confirmation and a rate limit, sent
 * through Discord's own API module with your session. Nothing here acts by itself, and member
 * search only shows members Discord has already loaded (no member-list scraping).
 */

import { isValidSlowmode, modGuilds, SLOWMODE_CHOICES, takeRateSlot } from "@core/cncord/moderator";
import { Strings, t, tx } from "@core/i18n";
import { showConfirmationAlert } from "@core/vendetta/alerts";
import { findAssetId } from "@lib/api/assets";
import { showToast } from "@lib/ui/toasts";
import { findByProps } from "@metro";
import { Button, Stack, TableRow, TableRowGroup, Text, TextInput } from "@metro/common/components";
import { useMemo, useState } from "react";
import { ScrollView } from "react-native";

import { definePlugin } from "../api";
import { currentUserId, getStore } from "../common";
import { api, describeError } from "../hooks";
import { choose } from "../ui/dialogs";

/** When moderation actions were taken, for the rate limit (this session only) */
let actionStamps: number[] = [];

function permissionFlag(name: string) {
    return findByProps("Permissions", "ChannelTypes")?.Permissions?.[name];
}

function myModGuilds(): any[] {
    const guilds = Object.values<any>(getStore("GuildStore")?.getGuilds?.() ?? {});
    return modGuilds(guilds, currentUserId(), (permission, guild) => {
        const flag = permissionFlag(permission);
        return flag != null && !!getStore("PermissionStore")?.can?.(flag, guild);
    }).sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

function textChannels(guildId: string): any[] {
    const channels = Object.values<any>(getStore("ChannelStore")?.getMutableGuildChannelsForGuild?.(guildId) ?? {});
    // 0 = guild text, 5 = announcement; threads and voice are left alone
    return channels
        .filter(c => c && (c.type === 0 || c.type === 5))
        .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
}

/** Runs one moderation action after confirmation, inside the rate limit */
function confirmAction(title: string, content: string, run: () => Promise<void>) {
    showConfirmationAlert({
        title,
        content,
        confirmText: t("Do it"),
        cancelText: Strings.CANCEL,
        onConfirm: () => {
            const slot = takeRateSlot(actionStamps, Date.now());
            if (!slot) {
                showToast(t("Slow down: moderation actions are rate-limited here so a double-tap can't burst."), findAssetId("ClockIcon"));
                return;
            }
            actionStamps = slot;
            run()
                .then(() => showToast(t("Done"), findAssetId("CheckmarkLargeIcon")))
                .catch(e => showToast(describeError(e), findAssetId("CircleXIcon-primary")));
        },
    });
}

const slowmodeLabel = (seconds: number) => {
    if (seconds === 0) return t("Off");
    if (seconds < 60) return t("{seconds}s", { seconds });
    if (seconds < 3600) return t("{minutes}m", { minutes: Math.round(seconds / 60) });
    return t("{hours}h", { hours: Math.round(seconds / 3600) });
};

function ChannelActions({ guild, channel }: { guild: any; channel: any; }) {
    const locked = String(channel.permissionOverwrites?.[guild.id]?.deny ?? "0") !== "0"
        && (() => {
            const send = permissionFlag("SEND_MESSAGES");
            if (send == null) return false;
            try {
                return (BigInt(channel.permissionOverwrites[guild.id].deny) & BigInt(send)) !== 0n;
            } catch {
                return false;
            }
        })();

    const pickSlowmode = () => choose(
        t("Slowmode for #{channel}", { channel: channel.name }),
        SLOWMODE_CHOICES.map(seconds => ({ label: slowmodeLabel(seconds), value: seconds })),
        seconds => {
            if (!isValidSlowmode(seconds)) return;
            confirmAction(
                t("Set slowmode?"),
                t("#{channel} in {server}: one message per person every {time}.", {
                    channel: channel.name, server: guild.name, time: slowmodeLabel(seconds),
                }),
                () => api("patch", `/channels/${channel.id}`, { rate_limit_per_user: seconds }),
            );
        },
    );

    const toggleLock = () => {
        const send = permissionFlag("SEND_MESSAGES");
        if (send == null) {
            showToast(t("Discord's permission table wasn't found, so locking isn't available."), findAssetId("CircleXIcon-primary"));
            return;
        }
        confirmAction(
            locked ? t("Unlock #{channel}?", { channel: channel.name }) : t("Lock #{channel}?", { channel: channel.name }),
            locked
                ? t("Everyone in {server} will be able to send in #{channel} again.", { server: guild.name, channel: channel.name })
                : t("Only moderators will be able to send in #{channel} in {server} until you unlock it.", { server: guild.name, channel: channel.name }),
            // @everyone's overwrite is keyed by the guild's own ID
            () => api("put", `/channels/${channel.id}/permissions/${guild.id}`, locked
                ? { type: 0, allow: "0", deny: "0" }
                : { type: 0, allow: "0", deny: String(send) }),
        );
    };

    return <TableRow
        label={`#${channel.name}`}
        subLabel={t("Slowmode {time}{locked}", {
            time: slowmodeLabel(channel.rateLimitPerUser ?? channel.rate_limit_per_user ?? 0),
            locked: locked ? t(" · locked") : "",
        })}
        icon={<TableRow.Icon source={findAssetId(locked ? "LockIcon" : "ChatIcon")!} />}
        trailing={<>
            <Button size="sm" variant="secondary" text={t("Slowmode")} onPress={pickSlowmode} />
            <Button size="sm" variant={locked ? "primary" : "tertiary"} text={locked ? t("Unlock") : t("Lock")} onPress={toggleLock} />
        </>}
    />;
}

/** Members Discord has already loaded for a server; empty when it hasn't loaded any */
function loadedMembers(guildId: string): any[] {
    const store = getStore("GuildMemberStore");
    const members = store?.getMembers?.(guildId) ?? store?.getMutableMembers?.(guildId);
    return Array.isArray(members) ? members : members && typeof members === "object" ? Object.values(members) : [];
}

function ModeratorPage() {
    const guilds = useMemo(myModGuilds, []);
    const [guildId, setGuildId] = useState<string | null>(guilds[0]?.id ?? null);
    const [query, setQuery] = useState("");
    const guild = guilds.find(g => g.id === guildId) ?? null;
    const members = guild ? loadedMembers(guild.id) : [];
    const shownMembers = query.trim()
        ? members.filter(m => String(m?.nick ?? m?.user?.username ?? "").toLowerCase().includes(query.trim().toLowerCase())).slice(0, 20)
        : [];

    if (!guilds.length) {
        return <Stack spacing={12}>
            <TableRowGroup title={t("Moderator console")}>
                <TableRow
                    label={t("No servers you moderate")}
                    subLabel={t("Servers where you own or can manage messages/channels or moderate members will show here.")}
                    icon={<TableRow.Icon source={findAssetId("HammerIcon")!} />}
                />
            </TableRowGroup>
        </Stack>;
    }

    return <ScrollView contentContainerStyle={{ gap: 16 }}>
        <Stack spacing={16}>
            <TableRowGroup title={t("Servers you moderate")}>
                {guilds.map(g => <TableRow
                    key={g.id}
                    arrow
                    label={g.name}
                    subLabel={g.ownerId === currentUserId() ? t("You own this server") : t("You moderate this server")}
                    icon={<TableRow.Icon source={findAssetId("ServerIcon")!} />}
                    onPress={() => setGuildId(g.id)}
                />)}
            </TableRowGroup>
            {guild && <TableRowGroup title={t("Channels in {server}", { server: guild.name })}>
                {textChannels(guild.id).map(channel => <ChannelActions key={channel.id} guild={guild} channel={channel} />)}
            </TableRowGroup>}
            {guild && <Stack spacing={8}>
                <Text variant="heading-md/semibold">{t("Find a loaded member")}</Text>
                <TextInput
                    placeholder={t("Search members Discord has loaded")}
                    value={query}
                    onChange={(v: string) => setQuery(v)}
                    isClearable
                />
                {!members.length
                    ? <Text variant="text-sm/medium" color="text-muted">
                        {t("Discord hasn't loaded this server's members here, so there's nobody to search. Cncord won't scrape member lists.")}
                    </Text>
                    : shownMembers.map((m, i) => <TableRow
                        key={m?.userId ?? m?.user?.id ?? i}
                        label={m?.nick ?? m?.user?.global_name ?? m?.user?.username ?? "?"}
                        subLabel={m?.user?.username}
                        icon={<TableRow.Icon source={findAssetId("UserIcon")!} />}
                    />)}
            </Stack>}
            <Text variant="text-sm/medium" color="text-muted">
                {t("Every action asks first and is rate-limited. Nothing here acts by itself.")}
            </Text>
        </Stack>
    </ScrollView>;
}

export default definePlugin({
    id: "endcord.cncord-moderator",
    name: "CncordModerator",
    description: tx("A moderator console for servers you moderate: slowmode and lock/unlock per channel, each behind a confirmation and a rate limit. Nothing acts by itself."),
    icon: "HammerIcon",
    tags: ["Servers", "Utility"],
    meta: {
        risk: "medium",
        permissions: ["account-actions"],
        note: tx("Slowmode and lock/unlock change your server, only when you confirm each one."),
    },
    SettingsComponent: ModeratorPage,
    start({ logger }) {
        if (typeof getStore("GuildStore")?.getGuilds !== "function") {
            logger.warn("Discord's server list wasn't found; the moderator console will say so");
        }
    },
});
