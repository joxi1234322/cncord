/*
 * Cncord, based on Endcord
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { t } from "@core/i18n";
import { findAssetId } from "@lib/api/assets";
import { callLoaderMethod } from "@lib/api/native/modules";
import formatDate from "@lib/utils/formatDate";
import { TableRow, TableRowGroup } from "@metro/common/components";
import { UserStore } from "@metro/common/stores";
import { useEffect, useState } from "react";

interface LicenseInfo {
    /** active, expired, none (no key yet) or disabled (a build without the subscription screen) */
    state: "active" | "expired" | "none" | "disabled";
    /** The end of the subscription, in unix seconds */
    exp?: number;
    daysLeft?: number;
}

function readLicense(): LicenseInfo | null {
    try {
        return callLoaderMethod<LicenseInfo | null>("cncord.license.info") ?? null;
    } catch {
        return null; // a loader without the subscription methods
    }
}

function accountName(): string {
    try {
        const user = UserStore.getCurrentUser?.();
        if (!user) return "-";
        return user.globalName ? `${user.globalName} (@${user.username})` : `@${user.username}`;
    } catch {
        return "-";
    }
}

/** The account that is signed in, when the subscription ends, and a way to add time with a new key */
export default function Subscription() {
    const [info, setInfo] = useState<LicenseInfo | null>(readLicense);

    // The key screen opens above the app and this page stays under it: look again while it is up
    useEffect(() => {
        const timer = setInterval(() => setInfo(readLicense()), 2000);
        return () => clearInterval(timer);
    }, []);

    if (!info || info.state === "disabled") return null;

    let expires = t("No subscription yet");
    if (info.state === "active" && info.exp) {
        const date = formatDate(info.exp * 1000, { year: "numeric", month: "long", day: "numeric" });
        expires = `${date} · ${info.daysLeft} ${info.daysLeft === 1 ? t("day left") : t("days left")}`;
    } else if (info.state === "expired") {
        expires = t("Expired");
    }

    return (
        <TableRowGroup title={t("Subscription")}>
            <TableRow
                label={t("Account")}
                subLabel={accountName()}
                icon={<TableRow.Icon source={findAssetId("StaffBadgeIcon")!} />}
            />
            <TableRow
                label={t("Expires")}
                subLabel={expires}
                icon={<TableRow.Icon source={findAssetId("CalendarIcon")!} />}
            />
            <TableRow
                arrow
                label={t("Enter a new key")}
                subLabel={t("Adds a month on top of the time you have left")}
                icon={<TableRow.Icon source={findAssetId("StarIcon")!} />}
                onPress={() => {
                    try {
                        callLoaderMethod("cncord.license.renew");
                    } catch {
                        // nothing to open in a build without the subscription screen
                    }
                }}
            />
            <TableRow
                arrow
                label={t("About Cncord")}
                subLabel={t("How your subscription works and what is stored")}
                icon={<TableRow.Icon source={(findAssetId("CircleInformationIcon-primary") ?? findAssetId("StaffBadgeIcon"))!} />}
                onPress={() => {
                    try {
                        callLoaderMethod("cncord.license.about");
                    } catch {
                        // nothing to open in a build without the subscription screen
                    }
                }}
            />
        </TableRowGroup>
    );
}
