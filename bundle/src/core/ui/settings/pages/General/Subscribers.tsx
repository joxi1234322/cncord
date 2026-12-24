/*
 * Cncord, based on Endcord
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { t } from "@core/i18n";
import { currentDiscordUser, OWNER_DISCORD_IDS, postLicense, readAuth } from "@core/license";
import { findAssetId } from "@lib/api/assets";
import formatDate from "@lib/utils/formatDate";
import { TableRow, TableRowGroup } from "@metro/common/components";
import { useCallback, useEffect, useState } from "react";

interface Subscriber {
    ref: string;
    name: string | null;
    daysLeft: number;
    lastSeen: number | null;
    revoked: boolean;
    owner: boolean;
}

/** For the two owners only: every subscriber with how many days are left */
export default function Subscribers() {
    const [phase, setPhase] = useState<"loading" | "ready" | "error" | "hidden">("loading");
    const [users, setUsers] = useState<Subscriber[]>([]);
    const [message, setMessage] = useState("");

    const load = useCallback(async () => {
        const me = currentDiscordUser();
        const auth = readAuth();
        if (!me || !auth || !OWNER_DISCORD_IDS.includes(me.id)) return setPhase("hidden");
        setPhase("loading");
        try {
            const { status, data } = await postLicense<{ ok: boolean; users?: Subscriber[]; message?: string }>(auth, "/v1/owner/users", {});
            if (status === 403) return setPhase("hidden"); // not a subscription made with an owner key
            if (!data.ok || !data.users) throw new Error(data.message ?? "Bad answer");
            setUsers(data.users);
            setPhase("ready");
        } catch (e) {
            setMessage(e instanceof Error ? e.message : String(e));
            setPhase("error");
        }
    }, []);

    useEffect(() => {
        void load();
    }, [load]);

    if (phase === "hidden") return null;

    const active = users.filter(u => !u.revoked && u.daysLeft > 0).length;
    const summary =
        phase === "loading" ? t("Loading...")
        : phase === "error" ? `${t("Couldn't load")}: ${message}`
        : `${users.length} ${t("subscribers")} · ${active} ${t("active")}`;

    return (
        <TableRowGroup title={t("Subscribers")}>
            <TableRow
                arrow
                label={t("Refresh")}
                subLabel={summary}
                icon={<TableRow.Icon source={findAssetId("StarIcon")!} />}
                onPress={() => void load()}
            />
            {phase === "ready" &&
                users.slice(0, 100).map(user => (
                    <TableRow
                        key={user.ref}
                        label={user.name ?? t("Not signed in yet")}
                        subLabel={
                            user.revoked ? t("Disabled")
                            : `${user.daysLeft} ${user.daysLeft === 1 ? t("day left") : t("days left")} · ${t("last seen")} ${
                                user.lastSeen ? formatDate(user.lastSeen * 1000, { year: "numeric", month: "short", day: "numeric" }) : "-"
                            }`
                        }
                    />
                ))}
        </TableRowGroup>
    );
}
