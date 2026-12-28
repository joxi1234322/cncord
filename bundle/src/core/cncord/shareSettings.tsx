/*
 * Cncord, based on Endcord
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * "Share Cncord IPA with friends": the user's own referral code, how many friends have joined
 * with it (out of the goal the server sets, 3), and the reward status the server reports.
 *
 * Server contract (server/REFERRAL.md): POST {licenseUrl}/v1/referral/progress,
 * /v1/referral/code and /v1/referral/claim, each with the JSON body {sub, device, vendor}
 * that postLicense() sends, answering {ok, referral: {code, code_formatted, share_link,
 * count, needed, remaining, reward_days, reward_status, granted_at, exp, days_left}}.
 * A 404 means the feature is off on the server: the section says referrals aren't active
 * yet and offers only a retry. It never invents a code, progress or a reward, and the
 * share/copy actions exist only once the server gave a code.
 *
 * Progress is read first because it also answers for an expired subscription (so a ready
 * reward can still be claimed); the code endpoint, which needs an active subscription and
 * creates the code on first call, is only asked when progress has no code yet. Claiming
 * posts /v1/referral/claim, then /v1/check so the server refreshes the signed token, then
 * re-reads progress — the days shown always come from the server, never from local math.
 *
 * The shared text carries the invite link (when the server gives one) and the formatted
 * code, and nothing else: no Discord name or id, and never the subscription or device
 * identifiers, which stay in the request body.
 */

import { t } from "@core/i18n";
import { type LicenseAuth, postLicense, readAuth } from "@core/license";
import { findAssetId } from "@lib/api/assets";
import { showToast } from "@lib/ui/toasts";
import { logger } from "@lib/utils/logger";
import { clipboard } from "@metro/common";
import { openAlert } from "@lib/ui/alerts";
import { AlertActionButton, AlertActions, AlertModal, TableRow, TableRowGroup } from "@metro/common/components";
import { semanticColors } from "@ui/color";
import { useCallback, useEffect, useState } from "react";
import { Share, View } from "react-native";

/** Friends needed for the reward when the server doesn't say; the server's goal wins */
const DEFAULT_GOAL = 3;

export type RewardStatus = "not_started" | "in_progress" | "ready" | "granted";

export interface Referral {
    /** The code as minted, or null until the server created one (expired, or not asked yet) */
    code: string | null;
    /** The code as shown and shared, XXXX-XXXX-XXXX-XXXX */
    codeFormatted: string | null;
    /** The server's invite link, when it gives one; sharing falls back to the code alone */
    shareLink: string | null;
    count: number;
    needed: number;
    remaining: number;
    rewardDays: number;
    rewardStatus: RewardStatus;
    grantedAt: number | null;
    /** Subscription end (unix seconds) and whole days left, as the server counts them */
    exp: number | null;
    daysLeft: number | null;
}

export type ReferralFailure = "no-auth" | "unavailable" | "error";
type ReferralState =
    | { status: "loading"; }
    | { status: "failed"; failure: ReferralFailure; }
    | { status: "ready"; referral: Referral; claiming: boolean; };

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/** A referral code as the server mints it: short, and safe to paste into a message or link */
export function cleanReferralCode(value: unknown): string | null {
    return typeof value === "string" && /^[A-Za-z0-9_-]{3,64}$/.test(value) ? value : null;
}

/** The formatted code (dashes allowed), kept only in the shape a person can retype */
export function cleanFormattedCode(value: unknown): string | null {
    return typeof value === "string" && /^[A-Za-z0-9-]{3,80}$/.test(value) ? value : null;
}

/**
 * The server's invite link, kept only if it is an https link that doesn't carry this device's
 * subscription or device identifiers. Anything else is dropped and the code is shared instead.
 */
export function cleanInviteUrl(value: unknown, auth: LicenseAuth): string | null {
    if (typeof value !== "string" || value.length > 500) return null;
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return null;
    }
    if (url.protocol !== "https:") return null;
    if (value.includes(auth.sub) || value.includes(auth.device)) return null;
    return value;
}

const count = (value: unknown): number | null =>
    typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100_000 ? value : null;

const REWARD_STATUSES: readonly string[] = ["not_started", "in_progress", "ready", "granted"];

/**
 * One server answer ({ok, referral}) as a referral, or null when it isn't in that shape —
 * including a 404 body, an error answer, or counts that don't hold together. A missing code
 * is not an error: progress answers that way until /code creates one, and for an expired
 * subscription whose reward is ready to claim.
 */
export function parseReferral(data: unknown, auth: LicenseAuth): Referral | null {
    if (!isRecord(data) || data.ok !== true || !isRecord(data.referral)) return null;
    const raw = data.referral;
    const joined = count(raw.count);
    const needed = count(raw.needed);
    const rewardDays = count(raw.reward_days);
    if (joined === null || rewardDays === null) return null;
    if (typeof raw.reward_status !== "string" || !REWARD_STATUSES.includes(raw.reward_status)) return null;
    const goal = needed !== null && needed > 0 ? needed : DEFAULT_GOAL;
    const remaining = count(raw.remaining);
    const code = cleanReferralCode(raw.code);
    return {
        code,
        codeFormatted: code ? cleanFormattedCode(raw.code_formatted) ?? code : null,
        shareLink: code ? cleanInviteUrl(raw.share_link, auth) : null,
        count: joined,
        needed: goal,
        remaining: remaining ?? Math.max(0, goal - joined),
        rewardDays,
        rewardStatus: raw.reward_status as RewardStatus,
        grantedAt: typeof raw.granted_at === "number" && Number.isFinite(raw.granted_at) ? raw.granted_at : null,
        exp: typeof raw.exp === "number" && Number.isFinite(raw.exp) ? raw.exp : null,
        daysLeft: count(raw.days_left),
    };
}

type ReferralAnswer =
    | { kind: "ok"; referral: Referral; }
    /** 404: the feature is off on the server — coming soon, no error worth showing */
    | { kind: "unavailable"; }
    | { kind: "error"; };

async function referralCall(auth: LicenseAuth, path: string): Promise<ReferralAnswer> {
    const { status, data } = await postLicense(auth, path, {});
    if (status === 404) return { kind: "unavailable" };
    const referral = parseReferral(data, auth);
    return referral ? { kind: "ok", referral } : { kind: "error" };
}

/**
 * The user's referral from the license server, or null while referrals aren't active there.
 * Progress first (it answers when expired too); /code only to create a code progress
 * doesn't have yet, and its failure (an expired subscription) keeps the progress answer.
 */
export async function fetchReferralState(): Promise<{ referral: Referral; } | { failure: ReferralFailure; }> {
    const auth = readAuth();
    // No auth = no activated key on THIS install/server yet (e.g. already logged into
    // Discord but key never entered, or entered on the old server). That is not
    // "coming soon" and must not be shown as such.
    if (!auth) return { failure: "no-auth" };
    try {
        const progress = await referralCall(auth, "/v1/referral/progress");
        if (progress.kind !== "ok") {
            if (progress.kind === "error") logger.warn("Referral progress wasn't in the expected shape");
            return { failure: progress.kind === "unavailable" ? "unavailable" : "error" };
        }
        if (progress.referral.code) return { referral: progress.referral };
        const created = await referralCall(auth, "/v1/referral/code").catch(() => null);
        return { referral: created?.kind === "ok" ? created.referral : progress.referral };
    } catch (e) {
        logger.warn("Referral fetch failed", e);
        return { failure: "error" };
    }
}

export async function fetchReferral(): Promise<Referral | null> {
    const result = await fetchReferralState();
    return "referral" in result ? result.referral : null;
}

/**
 * Claims a ready reward, then asks /v1/check to refresh the signed token (claim returns no
 * token on purpose), then re-reads progress. Resolves to the fresh referral, or null when
 * the claim didn't go through — the caller keeps showing the ready state to retry from.
 */
export async function claimReferral(): Promise<Referral | null> {
    const auth = readAuth();
    if (!auth) return null;
    try {
        const claim = await referralCall(auth, "/v1/referral/claim");
        if (claim.kind !== "ok") return null;
        // The subscription just grew; the check call is what re-issues its signed token.
        // Its failure doesn't undo the grant, so the fresh progress still shows.
        await postLicense(auth, "/v1/check", {}).catch(e => logger.warn("Couldn't refresh the subscription after claiming", e));
        const progress = await referralCall(auth, "/v1/referral/progress").catch(() => null);
        return progress?.kind === "ok" ? progress.referral : claim.referral;
    } catch (e) {
        logger.warn("Couldn't claim the referral reward", e);
        return null;
    }
}

/** What gets shared or copied: the invite link and the code, and nothing about the person sharing it */
export function shareText(referral: Referral): string {
    const code = referral.codeFormatted ?? referral.code;
    const lines = [t("Try Cncord — Discord, but better on iPhone.")];
    if (referral.shareLink) lines.push(t("Get it here: {link}", { link: referral.shareLink }));
    if (code) lines.push(t("Use my referral code {code} when you activate.", { code }));
    return lines.join("\n");
}

function rewardLabel(referral: Referral): string {
    switch (referral.rewardStatus) {
        case "granted":
            return t("{days} free days added", { days: referral.rewardDays });
        case "ready":
            return t("You earned {days} free days!", { days: referral.rewardDays });
        default:
            return t("Invite {needed} friends who activate Cncord and get {days} days free", {
                needed: referral.needed,
                days: referral.rewardDays,
            });
    }
}

export default function ShareSettings() {
    const [state, setState] = useState<ReferralState>({ status: "loading" });

    const load = useCallback(async () => {
        setState({ status: "loading" });
        const result = await fetchReferralState();
        setState("referral" in result
            ? { status: "ready", referral: result.referral, claiming: false }
            : { status: "failed", failure: result.failure });
    }, []);

    useEffect(() => {
        void load();
    }, [load]);

    const claim = useCallback(async () => {
        setState(current => current.status === "ready" ? { ...current, claiming: true } : current);
        const referral = await claimReferral();
        if (referral) {
            setState({ status: "ready", referral, claiming: false });
            showToast(t("{days} free days added", { days: referral.rewardDays }), findAssetId("StarIcon"));
        } else {
            // Still ready on the server as far as we know: keep the button to retry from
            setState(current => current.status === "ready" ? { ...current, claiming: false } : current);
            showToast(t("Couldn't claim yet — check your connection and try again"), findAssetId("RetryIcon"));
        }
    }, []);

    const friendsIcon = <TableRow.Icon source={(findAssetId("FriendsIcon") ?? findAssetId("StarIcon"))!} />;

    const explain = () => openAlert(
        "cncord-share-how",
        <AlertModal
            title={t("How sharing works")}
            content={t("1. Activate your Cncord key first (Settings > Cncord).\n2. Come back here — your code and 0/3 progress appear.\n3. Tap Share with friends and send the link/code.\n4. Your friend installs Cncord and enters your code when activating.\n5. When 3 friends activated, tap Claim here for free days.")}
            actions={<AlertActions><AlertActionButton text={t("Got it")} variant="primary" /></AlertActions>}
        />,
    );

    if (state.status !== "ready") {
        const failureText = state.status === "loading"
            ? t("Checking your referral…")
            : state.failure === "no-auth"
                ? t("Activate your key first, then your code and 0/3 appear here. Tap for steps.")
                : state.failure === "unavailable"
                    ? t("Referrals aren't active on the server yet. Tap for how it will work.")
                    : t("Couldn't reach the license server. Check connection, then Check again. Tap for steps.");
        return (
            <TableRowGroup title={t("Share Cncord")}>
                <TableRow
                    arrow
                    label={t("Share Cncord IPA with friends")}
                    subLabel={failureText}
                    icon={friendsIcon}
                    onPress={explain}
                />
                {state.status === "failed" && (
                    <TableRow
                        arrow
                        label={t("Check again")}
                        icon={<TableRow.Icon source={findAssetId("RetryIcon")!} />}
                        onPress={() => void load()}
                    />
                )}
            </TableRowGroup>
        );
    }

    const { referral, claiming } = state;
    const shareable = referral.shareLink ?? referral.codeFormatted ?? referral.code;
    const filled = Math.min(1, referral.count / referral.needed);

    return (
        <TableRowGroup title={t("Share Cncord")}>
            <TableRow
                arrow
                label={t("Share Cncord IPA with friends")}
                onPress={explain}
                subLabel={t("{count}/{needed} friends joined · {reward}", {
                    count: referral.count,
                    needed: referral.needed,
                    reward: rewardLabel(referral),
                })}
                icon={friendsIcon}
            />
            <View
                accessibilityRole="progressbar"
                accessibilityValue={{ min: 0, max: referral.needed, now: Math.min(referral.count, referral.needed) }}
                style={{
                    height: 6,
                    borderRadius: 3,
                    marginHorizontal: 16,
                    marginBottom: 12,
                    overflow: "hidden",
                    backgroundColor: semanticColors.CARD_SECONDARY_BG,
                }}
            >
                <View style={{ height: "100%", width: `${filled * 100}%`, backgroundColor: semanticColors.TEXT_BRAND }} />
            </View>
            {referral.rewardStatus === "ready" && (
                <TableRow
                    arrow
                    label={claiming ? t("Claiming…") : t("Claim {days} free days", { days: referral.rewardDays })}
                    subLabel={t("Adds them to your subscription right away")}
                    icon={<TableRow.Icon source={findAssetId("StarIcon")!} />}
                    onPress={claiming ? undefined : () => void claim()}
                />
            )}
            {referral.code && (
                <>
                    <TableRow
                        label={t("Your code: {code}", { code: referral.codeFormatted ?? referral.code })}
                        subLabel={referral.shareLink ? referral.shareLink : t("Friends enter this code when they join")}
                        icon={<TableRow.Icon source={(findAssetId("LinkIcon") ?? findAssetId("CopyIcon"))!} />}
                        onPress={() => {
                            clipboard.setString(shareable!);
                            showToast.showCopyToClipboard();
                        }}
                    />
                    <TableRow
                        arrow
                        label={referral.shareLink ? t("Copy invite link") : t("Copy my code")}
                        icon={<TableRow.Icon source={findAssetId("CopyIcon")!} />}
                        onPress={() => {
                            clipboard.setString(shareable!);
                            showToast.showCopyToClipboard();
                        }}
                    />
                    <TableRow
                        arrow
                        label={t("Share with friends")}
                        subLabel={t("WhatsApp, Messages and more, through the share sheet")}
                        icon={<TableRow.Icon source={(findAssetId("SendMessageIcon") ?? findAssetId("FriendsIcon"))!} />}
                        onPress={() => {
                            // The system share sheet is where WhatsApp and the rest live; backing out of
                            // it rejects on some versions and is not an error worth a toast
                            Share.share({ message: shareText(referral), title: "Cncord" }).catch(() => { });
                        }}
                    />
                </>
            )}
        </TableRowGroup>
    );
}
