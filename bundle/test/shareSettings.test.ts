// Share Cncord settings: the real server contract (server/REFERRAL.md) is parsed defensively,
// 404 reads as coming-soon, claim refreshes the token via /v1/check, and nothing about the
// person sharing (or their subscription/device identifiers) can end up in the shared text
import { beforeEach, describe, expect, mock, test } from "bun:test";

import { SRC } from "./src";

const auth = { url: "https://license.example", sub: "sub-secret", device: "device-secret", vendor: "vendor-secret" };
let currentAuth: typeof auth | null = auth;
const calls: Array<{ path: string; body: Record<string, unknown>; }> = [];
let answers = new Map<string, { status: number; data: unknown; }>();

mock.module(SRC + "core/i18n/index.ts", () => ({
    t: (s: string, vars?: Record<string, unknown>) =>
        vars ? s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : s,
}));
mock.module(SRC + "core/license.ts", () => ({
    readAuth: () => currentAuth,
    // The real postLicense sends {sub, device, vendor, ...body}; record what it was asked for
    postLicense: async (_auth: unknown, path: string, body: Record<string, unknown>) => {
        calls.push({ path, body });
        const answer = answers.get(path);
        if (!answer) throw new Error(`no answer for ${path}`);
        return answer;
    },
}));
mock.module(SRC + "lib/api/assets/index.ts", () => ({ findAssetId: () => 1 }));
mock.module(SRC + "lib/ui/toasts.ts", () => ({ showToast: Object.assign(() => { }, { showCopyToClipboard: () => { } }) }));
mock.module(SRC + "lib/utils/logger.ts", () => ({ logger: { warn: () => { }, error: () => { }, log: () => { } } }));
mock.module(SRC + "metro/common/index.ts", () => ({ clipboard: { setString: () => { } } }));
mock.module(SRC + "metro/common/components.ts", () => ({ TableRow: Object.assign(() => null, { Icon: () => null }), TableRowGroup: () => null, AlertModal: () => null, AlertActions: () => null, AlertActionButton: () => null }));
mock.module(SRC + "lib/ui/alerts.ts", () => ({ openAlert: () => { } }));
mock.module(SRC + "lib/ui/color.ts", () => ({ semanticColors: {} }));
mock.module("react", () => ({ useCallback: (f: unknown) => f, useEffect: () => { }, useState: (v: unknown) => [v, () => { }] }));
mock.module("react-native", () => ({ Share: { share: async () => { } }, View: () => null }));
mock.module("react/jsx-runtime", () => ({ jsx: () => null, jsxs: () => null, Fragment: Symbol("Fragment") }));

const share = await import(SRC + "core/cncord/shareSettings.tsx");

const serverReferral = (over: Record<string, unknown> = {}) => ({
    ok: true,
    referral: {
        enabled: true,
        code: "AB3D9K2M7QX4W8ZP",
        code_formatted: "AB3D-9K2M-7QX4-W8ZP",
        share_link: "https://cncord.example/get?ref=AB3D9K2M7QX4W8ZP",
        count: 1,
        needed: 3,
        remaining: 2,
        reward_days: 5,
        reward_status: "in_progress",
        granted_at: null,
        exp: 1_800_000_000,
        days_left: 24,
        ...over,
    },
});

beforeEach(() => {
    currentAuth = auth;
    calls.length = 0;
    answers = new Map();
});

describe("parseReferral", () => {
    test("reads the real contract", () => {
        expect(share.parseReferral(serverReferral(), auth)).toEqual({
            code: "AB3D9K2M7QX4W8ZP",
            codeFormatted: "AB3D-9K2M-7QX4-W8ZP",
            shareLink: "https://cncord.example/get?ref=AB3D9K2M7QX4W8ZP",
            count: 1,
            needed: 3,
            remaining: 2,
            rewardDays: 5,
            rewardStatus: "in_progress",
            grantedAt: null,
            exp: 1_800_000_000,
            daysLeft: 24,
        });
    });

    test("a missing code is progress, not an error (expired, reward ready)", () => {
        const referral = share.parseReferral(serverReferral({
            code: null, code_formatted: null, share_link: null,
            count: 3, remaining: 0, reward_status: "ready", days_left: 0,
        }), auth);
        expect(referral?.code).toBeNull();
        expect(referral?.codeFormatted).toBeNull();
        expect(referral?.shareLink).toBeNull();
        expect(referral?.rewardStatus).toBe("ready");
    });

    test("rejects answers that aren't referrals, so the UI stays in its coming-soon state", () => {
        expect(share.parseReferral(null, auth)).toBeNull();
        expect(share.parseReferral({ ok: false, error: "not_found" }, auth)).toBeNull();
        expect(share.parseReferral({ ok: true }, auth)).toBeNull();
        expect(share.parseReferral(serverReferral({ count: -1 }), auth)).toBeNull();
        expect(share.parseReferral(serverReferral({ count: 1.5 }), auth)).toBeNull();
        expect(share.parseReferral(serverReferral({ count: "1" }), auth)).toBeNull();
        expect(share.parseReferral(serverReferral({ reward_status: "almost" }), auth)).toBeNull();
        expect(share.parseReferral(serverReferral({ reward_days: undefined }), auth)).toBeNull();
    });

    test("drops a share link that is not https or that carries the subscription/device ids", () => {
        expect(share.parseReferral(serverReferral({ share_link: "http://cncord.example/get?ref=X" }), auth)?.shareLink).toBeNull();
        expect(share.parseReferral(serverReferral({ share_link: "https://cncord.example/get?sub=sub-secret" }), auth)?.shareLink).toBeNull();
        expect(share.parseReferral(serverReferral({ share_link: "https://cncord.example/get/device-secret" }), auth)?.shareLink).toBeNull();
        expect(share.parseReferral(serverReferral({ share_link: "not a url" }), auth)?.shareLink).toBeNull();
        expect(share.parseReferral(serverReferral({ share_link: null }), auth)?.shareLink).toBeNull();
    });

    test("the shared text carries the link and the formatted code, and nothing else", () => {
        const referral = share.parseReferral(serverReferral(), auth)!;
        const text = share.shareText(referral);
        expect(text).toContain("https://cncord.example/get?ref=AB3D9K2M7QX4W8ZP");
        expect(text).toContain("AB3D-9K2M-7QX4-W8ZP");
        expect(text).not.toContain("sub-secret");
        expect(text).not.toContain("device-secret");
        expect(text).not.toContain("vendor-secret");

        const codeOnly = share.parseReferral(serverReferral({ share_link: null }), auth)!;
        expect(share.shareText(codeOnly)).toContain("AB3D-9K2M-7QX4-W8ZP");
        expect(share.shareText(codeOnly)).not.toContain("http");
    });
});

describe("fetchReferral / claimReferral", () => {
    test("progress with a code needs no second call", async () => {
        answers.set("/v1/referral/progress", { status: 200, data: serverReferral() });
        const referral = await share.fetchReferral();
        expect(referral?.code).toBe("AB3D9K2M7QX4W8ZP");
        expect(calls.map(c => c.path)).toEqual(["/v1/referral/progress"]);
    });

    test("progress without a code asks /code to create one", async () => {
        answers.set("/v1/referral/progress", {
            status: 200,
            data: serverReferral({ code: null, code_formatted: null, share_link: null, count: 0, remaining: 3, reward_status: "not_started" }),
        });
        answers.set("/v1/referral/code", { status: 200, data: serverReferral({ count: 0, remaining: 3, reward_status: "not_started" }) });
        const referral = await share.fetchReferral();
        expect(referral?.code).toBe("AB3D9K2M7QX4W8ZP");
        expect(calls.map(c => c.path)).toEqual(["/v1/referral/progress", "/v1/referral/code"]);
    });

    test("an expired subscription keeps its progress when /code refuses", async () => {
        answers.set("/v1/referral/progress", {
            status: 200,
            data: serverReferral({ code: null, code_formatted: null, share_link: null, count: 3, remaining: 0, reward_status: "ready", days_left: 0 }),
        });
        answers.set("/v1/referral/code", { status: 403, data: { ok: false, error: "expired" } });
        const referral = await share.fetchReferral();
        expect(referral?.rewardStatus).toBe("ready");
        expect(referral?.code).toBeNull();
    });

    test("404 means referrals aren't active yet: null, no invented progress", async () => {
        answers.set("/v1/referral/progress", { status: 404, data: { ok: false, error: "not_found" } });
        expect(await share.fetchReferral()).toBeNull();
        expect(calls.map(c => c.path)).toEqual(["/v1/referral/progress"]);
    });

    test("no subscription on this device: null without a call", async () => {
        currentAuth = null;
        expect(await share.fetchReferral()).toBeNull();
        expect(calls).toEqual([]);
    });

    test("claim posts claim, refreshes via /v1/check, then re-reads progress", async () => {
        const granted = serverReferral({ count: 3, remaining: 0, reward_status: "granted", granted_at: 1_700_000_000, days_left: 29 });
        answers.set("/v1/referral/claim", { status: 200, data: { ok: true, granted_now: true, exp: 1_800_432_000, days_left: 29, referral: granted.referral } });
        answers.set("/v1/check", { status: 200, data: { ok: true } });
        answers.set("/v1/referral/progress", { status: 200, data: granted });
        const referral = await share.claimReferral();
        expect(referral?.rewardStatus).toBe("granted");
        expect(referral?.daysLeft).toBe(29);
        expect(calls.map(c => c.path)).toEqual(["/v1/referral/claim", "/v1/check", "/v1/referral/progress"]);
    });

    test("a refused claim resolves null and never calls check", async () => {
        answers.set("/v1/referral/claim", {
            status: 400,
            data: { ok: false, error: "referral_incomplete", referral: serverReferral().referral },
        });
        expect(await share.claimReferral()).toBeNull();
        expect(calls.map(c => c.path)).toEqual(["/v1/referral/claim"]);
    });
});
