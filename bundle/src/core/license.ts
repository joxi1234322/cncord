/*
 * Cncord, based on Endcord
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { t } from "@core/i18n";
import { findAssetId } from "@lib/api/assets";
import { showToast } from "@lib/ui/toasts";
import { callLoaderMethod } from "@lib/api/native/modules";
import { logger } from "@lib/utils/logger";
import { UserStore } from "@metro/common/stores";

/** What the app needs to talk to the license server for this subscription (the native side holds it) */
export interface LicenseAuth {
    url: string;
    sub: string;
    device: string;
    vendor: string | null;
}

/** The Discord ids of the two owners. The server checks its own owner flag on top of this, so this only hides the panel. */
export const OWNER_DISCORD_IDS = ["649929783916101651", "1239787205342265346"];

export function readAuth(): LicenseAuth | null {
    try {
        return callLoaderMethod<LicenseAuth | null>("cncord.license.auth") ?? null;
    } catch {
        return null; // a loader without the subscription methods
    }
}

export async function postLicense<T = any>(auth: LicenseAuth, path: string, body: Record<string, unknown>): Promise<{ status: number; data: T }> {
    const request = fetch(auth.url + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sub: auth.sub, device: auth.device, vendor: auth.vendor, ...body }),
    }).then(async res => ({ status: res.status, data: (await res.json()) as T }));
    const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 15_000));
    return Promise.race([request, timeout]);
}

export function currentDiscordUser(): { id: string; username: string; globalName: string | null } | null {
    try {
        const user = UserStore.getCurrentUser?.();
        return user?.id ? { id: String(user.id), username: String(user.username), globalName: user.globalName ?? null } : null;
    } catch {
        return null;
    }
}

/** Tells the server which Discord account holds this subscription, so the owners can see their subscribers. */
export function startLicenseSync() {
    let tries = 0;
    const timer = setInterval(async () => {
        // The account is there once the user is signed in, the subscription once a key worked: wait for both, for ten minutes
        if (++tries > 60) return clearInterval(timer);
        const user = currentDiscordUser();
        const auth = readAuth();
        if (!user || !auth) return;
        clearInterval(timer);
        try {
            await postLicense(auth, "/v1/profile", { discordId: user.id, username: user.username, globalName: user.globalName });
        } catch (e) {
            logger.warn("Couldn't tell the license server who this is", e);
        }
    }, 10_000);
}

/** A few seconds after start, a toast when the subscription ends in 3 days or fewer */
export function warnWhenEnding() {
    setTimeout(() => {
        try {
            const info = callLoaderMethod<{ state: string; daysLeft?: number } | null>("cncord.license.info");
            if (info?.state !== "active" || info.daysLeft == null || info.daysLeft > 3) return;
            const days = info.daysLeft === 1 ? t("day") : t("days");
            showToast(`${t("Your subscription ends in")} ${info.daysLeft} ${days}. ${t("Add a new key in Settings > Cncord.")}`, findAssetId("ClockIcon"));
        } catch {
            // a loader without the subscription methods
        }
    }, 12_000);
}
