/*
 * Cncord's tracker wall: known telemetry endpoints (Discord analytics/metrics, Sentry, Google
 * Analytics, Amplitude, Segment, Mixpanel and friends) are stopped at fetch/XHR before they
 * leave the phone, with a counter of what was blocked. Matching is by host and path only —
 * headers and bodies are never read, kept or logged. Discord's API, gateway, CDN and media are
 * never matched (core/cncord/tracker.ts).
 */

import { awaitCncordTools, cncordTools, readTrackerCounter } from "@core/cncord/store";
import { countBlocked, matchTracker } from "@core/cncord/tracker";
import { t, tx } from "@core/i18n";
import { useProxy } from "@core/vendetta/storage";
import { findAssetId } from "@lib/api/assets";
import { Button, Stack, TableRow, TableRowGroup } from "@metro/common/components";

import { definePlugin } from "../api";

function TrackerPage() {
    useProxy(cncordTools);
    const counter = readTrackerCounter();
    return <Stack spacing={12}>
        <TableRowGroup title={t("Blocked telemetry")}>
            <TableRow
                label={t("Requests blocked")}
                subLabel={counter.total
                    ? t("Since {date}. Only host and path are checked; headers and bodies are never read.", {
                        date: new Date(counter.since).toLocaleDateString(),
                    })
                    : t("Nothing blocked yet in this session of the wall.")}
                icon={<TableRow.Icon source={findAssetId("AnalyticsIcon")!} />}
                trailing={<TableRow.TrailingText text={String(counter.total)} />}
            />
            {Object.entries(counter.byName).sort((a, b) => b[1] - a[1]).map(([name, count]) => <TableRow
                key={name}
                label={name}
                trailing={<TableRow.TrailingText text={String(count)} />}
            />)}
        </TableRowGroup>
        <Button
            size="md"
            variant="secondary"
            text={t("Reset the counter")}
            onPress={() => void (cncordTools.tracker = { total: 0, byName: {}, since: Date.now() })}
        />
    </Stack>;
}

export default definePlugin({
    id: "endcord.cncord-tracker-wall",
    name: "CncordTrackerWall",
    description: tx("Blocks known telemetry endpoints (Discord analytics, Sentry, Google Analytics and friends) before they leave your phone, and counts what it blocked. Headers and bodies are never read."),
    icon: "ShieldIcon",
    tags: ["Privacy", "Utility"],
    meta: {
        risk: "low",
        permissions: ["network", "storage"],
        note: tx("It stops telemetry requests and keeps a count of them on this device."),
    },
    SettingsComponent: TrackerPage,
    async start({ cleanup, logger }) {
        await awaitCncordTools();
        let pending = readTrackerCounter();
        let timer: ReturnType<typeof setTimeout> | null = null;
        const flush = () => {
            timer = null;
            try {
                cncordTools.tracker = pending;
            } catch (e) {
                logger.warn("Couldn't save the tracker counter", e);
            }
        };
        const blocked = (url: unknown): boolean => {
            const rule = matchTracker(url);
            if (!rule) return false;
            pending = countBlocked(pending, rule.name);
            // Batched: a burst of telemetry shouldn't write to storage per request
            if (!timer) timer = setTimeout(flush, 1000);
            return true;
        };

        const originalFetch = globalThis.fetch;
        if (typeof originalFetch === "function") {
            globalThis.fetch = function (this: unknown, input: any, init?: any) {
                const url = typeof input === "string" ? input : input?.url;
                if (blocked(url)) {
                    // A quiet empty answer: telemetry callers ignore it, and nothing left the phone
                    return Promise.resolve({
                        ok: true, status: 204, statusText: "Blocked by Cncord",
                        headers: new Map(), url: String(url ?? ""),
                        text: async () => "", json: async () => ({}), blob: async () => new Blob([]),
                        arrayBuffer: async () => new ArrayBuffer(0), clone() { return this; },
                    } as unknown as Response);
                }
                return originalFetch.call(this, input, init);
            } as typeof fetch;
            cleanup(() => {
                if (globalThis.fetch !== originalFetch) globalThis.fetch = originalFetch;
            });
        }

        const XHR = (globalThis as any).XMLHttpRequest;
        if (XHR?.prototype?.open && XHR?.prototype?.send) {
            const originalOpen = XHR.prototype.open;
            const originalSend = XHR.prototype.send;
            XHR.prototype.open = function (method: string, url: string, ...rest: any[]) {
                this.__cncordBlocked = blocked(url);
                return originalOpen.call(this, method, url, ...rest);
            };
            XHR.prototype.send = function (...args: any[]) {
                if (this.__cncordBlocked) {
                    // Never sent; tell the caller it finished so nothing waits forever
                    setTimeout(() => {
                        try {
                            this.onload?.();
                            this.onreadystatechange?.();
                        } catch { }
                    }, 0);
                    return;
                }
                return originalSend.call(this, ...args);
            };
            cleanup(() => {
                XHR.prototype.open = originalOpen;
                XHR.prototype.send = originalSend;
            });
        }

        cleanup(() => {
            if (timer) clearTimeout(timer);
            flush();
        });
    },
});
