/*
 * Endcord for Android
 * Copyright (c) 2026 rootpoi and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * What is known about a plugin before it runs: what it can do to the account, what it needs, what it fights with, and
 * where it works. Plugin code is ordinary JavaScript in Discord's runtime, with no sandbox and no permission system
 * behind this: the metadata is disclosure and a gate at turn-on time, not isolation. A plugin that is already on when
 * Discord starts is never stopped by anything here; the boot guard and safe mode are the recovery layer for those.
 *
 * The registry below is curated by hand for the built-in plugins that act on the account, send or delete messages, or
 * talk to a server of their own, found by reading the plugins (and plugins/banRisk.ts, whose list is the high-risk
 * core). Plugins not listed are treated as changing only what their owner sees. A plugin can also declare its own
 * metadata with definePlugin's `meta` (plugins/api.ts); a declared field wins over the registry's.
 *
 * This file also keeps each plugin's health: start failures, crash loops it was named in, quarantine, when it was
 * turned on and whether its permissions were already shown. That record is what turns a plugin that keeps breaking
 * Discord off by itself, and what the bisect helper orders suspects by.
 */

import { tx } from "@core/i18n";
import { createMMKVBackend, type StorageBackend } from "@core/vendetta/storage";

/**
 * What a plugin can reach, in the words the turn-on warning uses:
 * - account-actions: changes something Discord or other people can see (status, nickname, reactions, voice, friends)
 * - message-send: sends, edits or deletes messages as the account
 * - network: talks to a server other than Discord's, or asks Discord for far more than showing a screen needs
 * - storage: keeps its own record on the device beyond its settings (message logs, caches)
 * - ui-patch: rewrites Discord's screens or removes a safeguard from them
 */
export type PluginPermission = "account-actions" | "message-send" | "network" | "storage" | "ui-patch";

/** How much turning it on can cost: high is plugins/banRisk.ts territory, where Discord can suspend the account */
export type PluginRisk = "low" | "medium" | "high";

export interface PluginConflict {
    id: string;
    /** block: the two cannot be on together. warn: they can, but they fight over the same thing */
    severity: "block" | "warn";
    /** English, marked with tx() so it is translated where it is shown */
    reason?: string;
}

export interface PluginCompatibility {
    /** Cncord versions it works in ("normal", "v1", ...); unset means every version */
    versions?: string[];
    /** Oldest iOS it works on, like "16.0"; unset means no known floor */
    minIOS?: string;
    /** Discord build numbers it is known to work between, inclusive; either end may be left open */
    discordBuild?: { min?: number; max?: number; };
}

export interface PluginMeta {
    permissions?: PluginPermission[];
    risk?: PluginRisk;
    compatibility?: PluginCompatibility;
    /** Plugin IDs that should be on for this one to do its work */
    dependencies?: string[];
    /** Checked both ways, so a pair only has to be declared on one of the two plugins */
    conflictsWith?: Array<string | PluginConflict>;
    /** English, marked with tx(): one line on what it does with the permissions above */
    note?: string;
}

const meta = (risk: PluginRisk, permissions: PluginPermission[], extra: Omit<PluginMeta, "risk" | "permissions"> = {}): PluginMeta =>
    ({ risk, permissions, ...extra });

/** Plugins that each set the account's presence: whichever ran last wins, so the others look broken */
const PRESENCE = [
    "endcord.custom-rpc",
    "endcord.rich-presence",
    "endcord.lastfm-rich-presence",
    "endcord.music-rich-presence",
    "endcord.spotify-lyrics-status",
];
const presenceConflicts = (self: string): PluginConflict[] => PRESENCE
    .filter(id => id !== self)
    .map(id => ({ id, severity: "warn" as const, reason: tx("Both set your presence, so whichever ran last is the one people see.") }));

/**
 * The curated registry, by plugin ID. Compatibility is left unset everywhere: no built-in plugin is known to work in
 * one Cncord version, iOS or Discord build and not another, and inventing a restriction would turn working plugins
 * off. The fields are enforced as soon as one is declared. Dependencies are likewise empty for now: no built-in
 * plugin needs another one on (shared code is imported, not enabled), so none are claimed.
 */
export const PLUGIN_META: Readonly<Record<string, PluginMeta>> = {
    // ---- High: Discord can suspend accounts for these (plugins/banRisk.ts) -------------------------------------------
    "endcord.auto-react": meta("high", ["account-actions"], { note: tx("It reacts to messages by itself.") }),
    "endcord.scheduled-messages": meta("high", ["message-send", "account-actions"], { note: tx("It sends messages by itself at the time you set.") }),
    "endcord.self-destruct": meta("high", ["message-send"], { note: tx("It deletes your messages by itself after a delay.") }),
    "endcord.anti-delete-message": meta("high", ["message-send", "storage"], { note: tx("It sends your messages again by itself when someone deletes them.") }),
    "endcord.anti-nickname": meta("high", ["account-actions"], { note: tx("It changes your nickname back by itself.") }),
    "endcord.auto-disconnect-and-auto-mute": meta("high", ["account-actions"], { note: tx("It disconnects and mutes people by itself, again and again.") }),
    "endcord.follow-user": meta("high", ["account-actions"], { note: tx("It joins voice channels by itself.") }),
    "endcord.wait-for-slot": meta("high", ["account-actions"], { note: tx("It joins voice channels by itself.") }),
    "endcord.pull-user-into-voice": meta("high", ["account-actions"], { note: tx("It moves someone into your voice channel again and again.") }),
    "endcord.clear-my-messages": meta("high", ["message-send"], { note: tx("It deletes many messages in a row.") }),
    "endcord.export-dm": meta("high", ["network", "storage"], { note: tx("It loads a whole conversation's history in one go.") }),
    "endcord.mutual-server-members": meta("high", ["network"], { note: tx("It asks Discord for whole member lists.") }),
    "endcord.split-large-messages": meta("high", ["message-send"], {
        note: tx("It sends several messages in a row."),
        conflictsWith: [{ id: "endcord.file-splitter", severity: "warn", reason: tx("Both rewrite what you send when it is too large.") }],
    }),
    "endcord.file-splitter": meta("high", ["message-send"], { note: tx("It sends several messages in a row.") }),
    "endcord.spotify-lyrics-status": meta("high", ["account-actions", "network"], {
        note: tx("It changes your status every few seconds."),
        conflictsWith: presenceConflicts("endcord.spotify-lyrics-status"),
    }),
    "endcord.fake-mute": meta("high", ["account-actions"], { note: tx("It tells Discord's servers you're muted or deafened when you aren't.") }),
    "endcord.clan-switcher": meta("high", ["account-actions"], { note: tx("It changes your server tag by itself, again and again.") }),
    "endcord.silent-delete": meta("high", ["message-send"], {
        note: tx("It edits and deletes many of your messages in a row."),
        conflictsWith: [
            { id: "endcord.message-logger", severity: "warn", reason: tx("It exists to bypass message loggers, including your own.") },
            { id: "endcord.message-logger-enhanced", severity: "warn", reason: tx("It exists to bypass message loggers, including your own.") },
        ],
    }),
    "endcord.voice-chat-utilities": meta("high", ["account-actions"], { note: tx("It moves, mutes or disconnects a whole voice channel at once.") }),

    // ---- Medium: acts on the account or sends, at the owner's word or on a clear trigger ----------------------------
    "endcord.anti-move-deco": meta("medium", ["account-actions"], { note: tx("It puts you back in your voice channel when someone moves you.") }),
    "endcord.auto-dnd-while-playing": meta("medium", ["account-actions"], {
        note: tx("It changes your online status by itself."),
        conflictsWith: [{ id: "endcord.status-while-active", severity: "warn", reason: tx("Both change your online status by themselves.") }],
    }),
    "endcord.status-while-active": meta("medium", ["account-actions"], { note: tx("It changes your online status by itself.") }),
    "endcord.custom-rpc": meta("medium", ["account-actions"], { conflictsWith: presenceConflicts("endcord.custom-rpc") }),
    "endcord.rich-presence": meta("medium", ["account-actions", "network"], {
        note: tx("It signs in to the servers you set up, with the passwords and keys you give it."),
        conflictsWith: presenceConflicts("endcord.rich-presence"),
    }),
    "endcord.lastfm-rich-presence": meta("medium", ["account-actions", "network"], { conflictsWith: presenceConflicts("endcord.lastfm-rich-presence") }),
    "endcord.music-rich-presence": meta("medium", ["account-actions", "network"], { conflictsWith: presenceConflicts("endcord.music-rich-presence") }),
    "endcord.new-guild-settings": meta("medium", ["account-actions"], { note: tx("It mutes servers and changes their settings as you join them.") }),
    "endcord.pause-invites-forever": meta("medium", ["account-actions"], { note: tx("It pauses a server's invites with no time limit.") }),
    "endcord.hypesquad-switcher": meta("medium", ["account-actions"], { note: tx("It changes your HypeSquad house, and the badge on your profile.") }),
    "endcord.cancel-friend-request": meta("medium", ["account-actions"]),
    "endcord.cancel-friend-request-nc": meta("medium", ["account-actions"], { note: tx("It cancels every friend request you sent, in one go.") }),
    "endcord.sort-friend-requests": meta("medium", ["account-actions"], { note: tx("It accepts or ignores friend requests from its settings.") }),
    "endcord.profile-sets": meta("medium", ["account-actions", "storage"], { note: tx("Loading a preset changes your profile.") }),
    "endcord.custom-profile": meta("medium", ["account-actions", "network", "storage"], {
        note: tx("The profile you make is published, so other Endcord users see it too."),
        conflictsWith: [{ id: "endcord.fake-profile-themes", severity: "warn", reason: tx("Both rewrite how your profile looks.") }],
    }),
    "endcord.fake-profile-themes": meta("medium", ["account-actions"], { note: tx("It hides profile colours in your bio, which it changes.") }),
    "endcord.quick-delete": meta("medium", ["message-send"], { note: tx("It deletes your messages without asking first.") }),
    "endcord.repeat-messages": meta("medium", ["message-send"]),
    "endcord.fake-nitro": meta("medium", ["message-send"], { note: tx("Emoji and stickers you can't use are sent as links instead.") }),
    "endcord.encrypted-message": meta("medium", ["message-send"], {
        conflictsWith: [{ id: "endcord.invisible-chat", severity: "warn", reason: tx("Both hide a second message inside the one you send.") }],
    }),
    "endcord.invisible-chat": meta("medium", ["message-send"]),
    "endcord.translate": meta("medium", ["message-send", "network"], { note: tx("What you translate is sent to the translation service you pick.") }),
    "endcord.message-translate": meta("medium", ["network"], { note: tx("Messages are sent to Google Translate to be translated.") }),
    "endcord.file-upload": meta("medium", ["network", "message-send"], { note: tx("It uploads your files to the hosting service you set up, with the keys you give it.") }),
    "endcord.chatgpt": meta("medium", ["network"], { note: tx("What you ask is sent to the service your key belongs to.") }),
    "endcord.chatgpt-writing": meta("medium", ["network"], { note: tx("What you write is sent to the service your key belongs to.") }),
    "endcord.trivia-ai": meta("medium", ["network"], { note: tx("Questions are sent to the service your key belongs to.") }),
    "endcord.silent-typing": meta("medium", ["account-actions"], { note: tx("Discord's servers are not told you are typing.") }),
    "endcord.message-logger": meta("medium", ["storage"], {
        note: tx("It keeps deleted and edited messages on this device."),
        conflictsWith: [{ id: "endcord.message-logger-enhanced", severity: "block", reason: tx("Both keep deleted messages; the enhanced one replaces this one.") }],
    }),
    "endcord.message-logger-enhanced": meta("medium", ["storage"], { note: tx("It keeps deleted and edited messages on this device, after restarts too.") }),
    "endcord.i-remember-you": meta("medium", ["storage"], { note: tx("It remembers everyone you talk to, on this device.") }),
    "endcord.hop-on": meta("medium", ["network"], { note: tx("It opens an address when a message matches, without asking.") }),
    "endcord.always-trust": meta("medium", ["ui-patch"], { note: tx("It removes Discord's warning about leaving for another website.") }),

    // ---- Low: worth disclosing, not worth stopping for --------------------------------------------------------------
    "endcord.better-blocked-users": meta("low", ["account-actions"], { note: tx("It can unblock people from its list.") }),
    "endcord.surface-translate": meta("low", ["network"], { note: tx("Channel names and topics are sent to Google Translate.") }),
    "endcord.more-stickers": meta("low", ["network", "message-send"]),
    "endcord.gif-provider-switcher": meta("low", ["network"], { note: tx("GIF searches go to Tenor or Giphy instead.") }),
    "endcord.decor": meta("low", ["network"], { note: tx("It asks Decor's server for people's avatar decorations.") }),
    "endcord.usrbg": meta("low", ["network"], { note: tx("It asks USRBG's server for people's profile banners.") }),
    "endcord.relationship-notifier": meta("low", ["storage"]),
    "endcord.event-logs": meta("low", ["storage"], { note: tx("It keeps a log of server events on this device.") }),
    "endcord.secret-guard": meta("low", ["message-send"], { note: tx("It reads what you send to stop tokens and keys going out.") }),
    "endcord.no-track": meta("low", ["network"], { note: tx("It stops Discord sending analytics and crash reports.") }),
    "endcord.show-hidden-channels": meta("low", ["ui-patch"]),
};

/** A plugin's metadata: what it declared itself, over what the registry says about it */
export function metaOf(id: string, declared?: PluginMeta): PluginMeta {
    const known = Object.prototype.hasOwnProperty.call(PLUGIN_META, id) ? PLUGIN_META[id] : undefined;
    if (!declared) return known ?? {};
    if (!known) return declared;
    return { ...known, ...declared };
}

/** Whether it does something Discord or other people can see, rather than only changing its owner's screen */
export const actsOnAccount = (meta: PluginMeta): boolean =>
    !!meta.permissions?.some(p => p === "account-actions" || p === "message-send");

// ---- Turning a plugin on --------------------------------------------------------------------------------------------

export type EnableIssueKind =
    | "conflict"
    | "missing-dependency"
    | "incompatible-version"
    | "incompatible-ios"
    | "incompatible-discord-build"
    | "quarantined"
    | "permission";

export interface EnableIssue {
    kind: EnableIssueKind;
    pluginId: string;
    /** The other plugin, for a conflict or a missing dependency */
    otherId?: string;
    severity: "block" | "warn";
    permissions?: PluginPermission[];
    risk?: PluginRisk;
    /** English, translated where it is shown */
    reason?: string;
}

export interface EnableCheck {
    /** Turning it on must not happen until these are resolved */
    blockers: EnableIssue[];
    /** Turning it on asks first */
    warnings: EnableIssue[];
    ok: boolean;
}

export interface EnableCheckOptions {
    /** Metadata the plugin declared itself, if its code is loaded */
    meta?: PluginMeta;
    /** This device's iOS version, like "17.4"; compatibility is only checked against what is given */
    iosVersion?: string;
    /** Discord's build number, when the caller knows it */
    discordBuild?: number;
    /** Its permissions were already shown and accepted, so they are not warned about again */
    acknowledged?: boolean;
    /** Quarantine as the caller knows it; by default the health record below, once it has loaded */
    quarantined?: boolean;
}

const conflictsOf = (meta: PluginMeta): PluginConflict[] =>
    (meta.conflictsWith ?? []).map(c => typeof c === "string" ? { id: c, severity: "warn" as const } : c);

/** Dotted numbers compared part by part, so "16.10" is newer than "16.9" */
export function compareVersions(a: string, b: string): number {
    const left = String(a).split(".").map(n => Number.parseInt(n, 10) || 0);
    const right = String(b).split(".").map(n => Number.parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
        const diff = (left[i] ?? 0) - (right[i] ?? 0);
        if (diff) return diff;
    }
    return 0;
}

/**
 * Whether a plugin may be turned on, given the ones already on and the Cncord version in use. Pure apart from the
 * quarantine record, which only counts once it has loaded: a check that cannot read it lets the plugin on rather
 * than keeping Discord's start waiting, and a quarantined plugin is already off, so nothing starts by itself.
 */
export function checkEnable(
    pluginId: string,
    enabledIds: Iterable<string>,
    currentVersion?: string,
    options: EnableCheckOptions = {},
): EnableCheck {
    const meta = metaOf(pluginId, options.meta);
    const enabled = new Set(enabledIds);
    enabled.delete(pluginId);
    const blockers: EnableIssue[] = [];
    const warnings: EnableIssue[] = [];
    const issue = (i: EnableIssue) => (i.severity === "block" ? blockers : warnings).push(i);

    // A blocker, not a warning: it stays off until the owner is told why and chooses to retry it, which clears the
    // quarantine (clearQuarantine) before the plugin is turned on
    if (options.quarantined ?? isQuarantined(pluginId)) {
        blockers.push({ kind: "quarantined", pluginId, severity: "block" });
    }

    const compat = meta.compatibility;
    if (compat?.versions?.length && currentVersion && !compat.versions.includes(currentVersion)) {
        blockers.push({ kind: "incompatible-version", pluginId, severity: "block" });
    }
    if (compat?.minIOS && options.iosVersion && compareVersions(options.iosVersion, compat.minIOS) < 0) {
        blockers.push({ kind: "incompatible-ios", pluginId, severity: "block" });
    }
    const build = compat?.discordBuild;
    if (build && options.discordBuild != null
        && ((build.min != null && options.discordBuild < build.min) || (build.max != null && options.discordBuild > build.max))) {
        blockers.push({ kind: "incompatible-discord-build", pluginId, severity: "block" });
    }

    for (const dependency of meta.dependencies ?? []) {
        if (!enabled.has(dependency)) {
            warnings.push({ kind: "missing-dependency", pluginId, otherId: dependency, severity: "warn" });
        }
    }

    // Its own conflicts, and the ones the plugins already on declared against it
    const seen = new Set<string>();
    const conflict = (otherId: string, severity: "block" | "warn", reason?: string) => {
        if (!enabled.has(otherId) || seen.has(otherId)) return;
        seen.add(otherId);
        issue({ kind: "conflict", pluginId, otherId, severity, reason });
    };
    for (const c of conflictsOf(meta)) conflict(c.id, c.severity, c.reason);
    for (const otherId of enabled) {
        for (const c of conflictsOf(metaOf(otherId))) {
            if (c.id === pluginId) conflict(otherId, c.severity, c.reason);
        }
    }

    if (!options.acknowledged && actsOnAccount(meta) && meta.risk !== "low") {
        warnings.push({
            kind: "permission",
            pluginId,
            severity: "warn",
            permissions: meta.permissions,
            risk: meta.risk,
            reason: meta.note,
        });
    }

    return { blockers, warnings, ok: blockers.length === 0 };
}

// ---- Health, quarantine, and finding the plugin that breaks Discord --------------------------------------------------

/** Starts that failed in a row before a plugin is kept off */
export const START_FAILURES_BEFORE_QUARANTINE = 3;
/** Crash-loop safe modes it was named in before a plugin is kept off */
export const CRASH_LOOPS_BEFORE_QUARANTINE = 2;

export interface PluginHealth {
    /** Starts that failed since one last worked */
    startFailures: number;
    /** Times the boot guard named it among the plugins turned on since Discord last came up properly */
    crashLoops: number;
    /** Set while it is kept off for breaking Discord; turning it on again, after the warning, clears it */
    quarantinedAt?: number;
    quarantineReason?: "start-failures" | "crash-loops";
    /** Its permissions were shown and accepted */
    acknowledgedAt?: number;
    /** When it was last turned on, for ordering suspects; absent for plugins on since before this record existed */
    enabledAt?: number;
    lastFailureAt?: number;
}

export interface PluginMetaState {
    plugins: Record<string, PluginHealth>;
}

const MAX_PLUGINS = 1000;
const count = (value: unknown) => {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? Math.min(n, 1000) : 0;
};
const time = (value: unknown) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : undefined;
};

/** Whatever was stored, damaged or written by another version, comes back in this shape */
export function readPluginMetaState(raw: unknown): PluginMetaState {
    const plugins: Record<string, PluginHealth> = {};
    const stored = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>).plugins : undefined;
    if (stored === null || typeof stored !== "object") return { plugins };
    for (const [id, value] of Object.entries(stored as Record<string, unknown>).slice(0, MAX_PLUGINS)) {
        if (!id || id.length >= 200 || value === null || typeof value !== "object") continue;
        const health = value as Record<string, unknown>;
        plugins[id] = {
            startFailures: count(health.startFailures),
            crashLoops: count(health.crashLoops),
            quarantinedAt: time(health.quarantinedAt),
            quarantineReason: health.quarantineReason === "crash-loops" ? "crash-loops"
                : health.quarantineReason === "start-failures" ? "start-failures" : undefined,
            acknowledgedAt: time(health.acknowledgedAt),
            enabledAt: time(health.enabledAt),
            lastFailureAt: time(health.lastFailureAt),
        };
    }
    return { plugins };
}

const healthIn = (state: PluginMetaState, id: string): PluginHealth =>
    state.plugins[id] ??= { startFailures: 0, crashLoops: 0 };

/** A start that failed. `quarantined` is only the start that crosses the line, so the notice shows once */
export function applyStartFailure(state: PluginMetaState, id: string, now: number): { quarantined: boolean; } {
    const health = healthIn(state, id);
    health.startFailures += 1;
    health.lastFailureAt = now;
    if (!health.quarantinedAt && health.startFailures >= START_FAILURES_BEFORE_QUARANTINE) {
        health.quarantinedAt = now;
        health.quarantineReason = "start-failures";
        return { quarantined: true };
    }
    return { quarantined: false };
}

/** A start that worked: the failures before it no longer count against it */
export function applyStartSuccess(state: PluginMetaState, id: string): boolean {
    const health = state.plugins[id];
    if (!health?.startFailures) return false;
    health.startFailures = 0;
    return true;
}

/**
 * The boot guard named these plugins when Discord started in safe mode after failed starts. Being named once is
 * suspicion; twice, in separate crash loops, keeps a plugin off. Returns the ones newly quarantined.
 */
export function applyCrashSuspects(state: PluginMetaState, ids: Iterable<string>, now: number): string[] {
    const newly: string[] = [];
    for (const id of new Set(ids)) {
        const health = healthIn(state, id);
        health.crashLoops += 1;
        if (!health.quarantinedAt && health.crashLoops >= CRASH_LOOPS_BEFORE_QUARANTINE) {
            health.quarantinedAt = now;
            health.quarantineReason = "crash-loops";
            newly.push(id);
        }
    }
    return newly;
}

/** Turning a quarantined plugin on again, after its warning: a clean record, so it has to earn quarantine again */
export function applyClearQuarantine(state: PluginMetaState, id: string): boolean {
    const health = state.plugins[id];
    if (!health?.quarantinedAt) return false;
    health.quarantinedAt = undefined;
    health.quarantineReason = undefined;
    health.startFailures = 0;
    health.crashLoops = 0;
    return true;
}

/**
 * The order to suspect plugins in: the ones the boot guard named first, then the most recently turned on. Plugins
 * with no record of being turned on are the oldest suspects there are, so they come last.
 */
export function suspectOrder(enabledIds: Iterable<string>, suspects: Iterable<string> = [], state: PluginMetaState = current): string[] {
    const named = new Set(suspects);
    return [...new Set(enabledIds)].sort((a, b) => {
        const namedDiff = Number(named.has(b)) - Number(named.has(a));
        if (namedDiff) return namedDiff;
        return (state.plugins[b]?.enabledAt ?? 0) - (state.plugins[a]?.enabledAt ?? 0);
    });
}

/** Plugins turned on within the last `withinMs`, newest first: the first place to look when Discord breaks */
export function recentlyEnabledIds(enabledIds: Iterable<string>, withinMs: number, now = Date.now()): string[] {
    return suspectOrder(enabledIds).filter(id => {
        const at = current.plugins[id]?.enabledAt;
        return at !== undefined && now - at <= withinMs;
    });
}

export interface BisectPlan {
    /** Every enabled plugin, likeliest cause first */
    ordered: string[];
    /** The half to turn off first: the likeliest causes */
    disableFirst: string[];
    /** The half left on while Discord is tried again */
    keepOn: string[];
}

/**
 * "Find a problem plugin": turn the likeliest half off, try Discord, and whichever half the crash follows is the
 * half to split again. With one plugin on there is nothing to split, so it is the one to turn off.
 */
export function bisectPlan(enabledIds: Iterable<string>, suspects: Iterable<string> = []): BisectPlan {
    const ordered = suspectOrder(enabledIds, suspects);
    const half = Math.ceil(ordered.length / 2);
    return { ordered, disableFirst: ordered.slice(0, half), keepOn: ordered.slice(half) };
}

// ---- Keeping the record ----------------------------------------------------------------------------------------------
// The same MMKV pattern as the boot guard's. Every read and write here fails open: a record that cannot be read
// never keeps a plugin off, and one that cannot be written never stops Discord starting.

let backend: StorageBackend | undefined;
const store = () => backend ??= createMMKVBackend("ENDCORD_PLUGIN_META", { plugins: {} });
let current: PluginMetaState = { plugins: {} };
let loaded = false;
let loading: Promise<void> | undefined;
let writing: Promise<unknown> = Promise.resolve();

function save() {
    const snapshot = JSON.parse(JSON.stringify(current)) as PluginMetaState;
    writing = writing.then(() => store().set(snapshot)).catch(e => console.error("[Endcord] The plugin record couldn't be saved", e));
    return writing;
}

/** Reads the record once. Resolves either way: what could not be read is treated as no record */
export function ensurePluginMetaLoaded(): Promise<void> {
    loading ??= (async () => {
        try {
            current = readPluginMetaState(await store().get());
        } catch (e) {
            console.error("[Endcord] The plugin record couldn't be read", e);
        }
        loaded = true;
    })();
    return loading;
}

export const pluginMetaLoaded = () => loaded;
export const pluginHealthOf = (id: string): Readonly<PluginHealth> | undefined => current.plugins[id];
export const isQuarantined = (id: string): boolean => !!current.plugins[id]?.quarantinedAt;
export const hasAcknowledgedPermissions = (id: string): boolean => !!current.plugins[id]?.acknowledgedAt;

/** A plugin's start failed; resolves to whether that failure quarantined it. Never rejects */
export async function recordPluginStartFailure(id: string): Promise<boolean> {
    try {
        await ensurePluginMetaLoaded();
        const { quarantined } = applyStartFailure(current, id, Date.now());
        await save();
        return quarantined;
    } catch (e) {
        console.error(`[Endcord] ${id}'s failed start couldn't be recorded`, e);
        return false;
    }
}

/** A plugin's start worked. Only writes when there were failures to clear, so a healthy start costs nothing */
export function recordPluginStartSuccess(id: string): void {
    if (!loaded || !current.plugins[id]?.startFailures) return;
    if (applyStartSuccess(current, id)) void save();
}

/** The boot guard's suspects, recorded; resolves to the ones this quarantined, for the caller to turn off and name */
export async function recordCrashSuspects(ids: Iterable<string>): Promise<string[]> {
    try {
        await ensurePluginMetaLoaded();
        const newly = applyCrashSuspects(current, ids, Date.now());
        await save();
        return newly;
    } catch (e) {
        console.error("[Endcord] The crash suspects couldn't be recorded", e);
        return [];
    }
}

export function recordPluginEnabled(id: string): void {
    void ensurePluginMetaLoaded().then(() => {
        healthIn(current, id).enabledAt = Date.now();
        return save();
    }).catch(() => { });
}

export function acknowledgePermissions(id: string): void {
    void ensurePluginMetaLoaded().then(() => {
        const health = healthIn(current, id);
        if (!health.acknowledgedAt) {
            health.acknowledgedAt = Date.now();
            return save();
        }
    }).catch(() => { });
}

/** The owner turned a quarantined plugin on again after its warning */
export function clearQuarantine(id: string): void {
    if (loaded && applyClearQuarantine(current, id)) void save();
    else void ensurePluginMetaLoaded().then(() => {
        if (applyClearQuarantine(current, id)) return save();
    }).catch(() => { });
}
