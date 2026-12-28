/*
 * The missed-mentions ledger: mentions and DMs that arrived while the app was in the background,
 * kept on this phone so coming back shows what was missed instead of a pile of badges. Only the
 * who/where/when is kept, plus a short preview the owner can turn off. Pure logic; the Flux
 * listener lives in the cncordMissedMentions plugin.
 */

export interface LedgerEntry {
    messageId: string;
    channelId: string;
    guildId?: string;
    authorId: string;
    authorName: string;
    /** "mention" in a server, "dm" in a direct message */
    kind: "mention" | "dm";
    preview: string;
    at: number;
    seen: boolean;
}

export const MAX_LEDGER = 100;
const PREVIEW_LENGTH = 120;

const text = (value: unknown, max: number) => typeof value === "string" ? value.slice(0, max) : "";

/**
 * A ledger entry for a message, or null when it isn't one to keep: your own messages, messages
 * that don't mention you outside DMs, and anything without the IDs needed to jump back to it.
 */
export function ledgerEntryFor(
    message: any,
    { me, isDm, at = Date.now(), withPreview = true }: { me?: string; isDm: boolean; at?: number; withPreview?: boolean; },
): LedgerEntry | null {
    if (!message || !me || typeof message.id !== "string" || typeof message.channel_id !== "string") return null;
    const authorId = message.author?.id;
    if (typeof authorId !== "string" || authorId === me) return null;
    const mentioned = Array.isArray(message.mentions) && message.mentions.some((u: any) => (u?.id ?? u) === me);
    if (!mentioned && !isDm) return null;
    return {
        messageId: message.id,
        channelId: message.channel_id,
        guildId: typeof message.guild_id === "string" ? message.guild_id : undefined,
        authorId,
        authorName: text(message.author?.global_name ?? message.author?.username, 60) || "?",
        kind: isDm ? "dm" : "mention",
        preview: withPreview ? text(message.content, PREVIEW_LENGTH) : "",
        at,
        seen: false,
    };
}

/** The ledger with an entry added: newest first, no message twice, oldest dropped past the cap */
export function withLedgerEntry(ledger: readonly LedgerEntry[], entry: LedgerEntry): LedgerEntry[] {
    if (ledger.some(e => e.messageId === entry.messageId)) return [...ledger];
    return [entry, ...ledger].slice(0, MAX_LEDGER);
}

export function cleanLedger(raw: unknown): LedgerEntry[] {
    if (!Array.isArray(raw)) return [];
    const out: LedgerEntry[] = [];
    const seenIds = new Set<string>();
    for (const value of raw.slice(0, MAX_LEDGER * 2)) {
        if (!value || typeof value !== "object") continue;
        const e = value as Record<string, unknown>;
        const messageId = text(e.messageId, 40), channelId = text(e.channelId, 40), authorId = text(e.authorId, 40);
        if (!messageId || !channelId || !authorId || seenIds.has(messageId)) continue;
        seenIds.add(messageId);
        out.push({
            messageId,
            channelId,
            guildId: text(e.guildId, 40) || undefined,
            authorId,
            authorName: text(e.authorName, 60) || "?",
            kind: e.kind === "dm" ? "dm" : "mention",
            preview: text(e.preview, PREVIEW_LENGTH),
            at: typeof e.at === "number" && Number.isFinite(e.at) ? e.at : 0,
            seen: e.seen === true,
        });
        if (out.length >= MAX_LEDGER) break;
    }
    return out.sort((a, b) => b.at - a.at);
}

export const unseenCount = (ledger: readonly LedgerEntry[]) => ledger.filter(e => !e.seen).length;

export const markAllSeen = (ledger: readonly LedgerEntry[]): LedgerEntry[] =>
    ledger.map(e => e.seen ? e : { ...e, seen: true });
