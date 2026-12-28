/*
 * Endcord for Android
 * Copyright (c) 2026 rootpoi and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { t, tx } from "@core/i18n";
import { findAssetId } from "@lib/api/assets";
import { showToast } from "@lib/ui/toasts";
import { findByProps } from "@metro";

import { definePlugin } from "../api";
import { getStore } from "../common";
import { api, botMessage, command, toastError } from "../hooks";
import { myVoiceChannel } from "../shared/activity";
import { choose } from "../ui/dialogs";

interface Sound {
    soundId: string;
    name: string;
    guildId?: string;
    emojiName?: string;
}

/** Every soundboard sound Discord has loaded: its own, plus each server's */
function loadedSounds(): Sound[] {
    const store = getStore("SoundboardStore");
    const byKey = new Map<string, Sound>();
    const add = (sounds: any) => {
        for (const s of sounds ?? []) {
            if (!s?.soundId || !s?.name) continue;
            const sound: Sound = { soundId: String(s.soundId), name: String(s.name), guildId: s.guildId, emojiName: s.emojiName };
            byKey.set(`${sound.guildId ?? ""}:${sound.soundId}`, sound);
        }
    };
    try {
        add(store?.getDefaultSounds?.());
        const byGuild = store?.getSounds?.();
        if (byGuild instanceof Map) byGuild.forEach(add);
        else if (byGuild) Object.values(byGuild).forEach(add);
    } catch {
        // A Discord without the soundboard store simply has no sounds to offer
    }
    return [...byKey.values()];
}

/** The sounds, asking Discord to load them first when it hasn't yet (it does when the soundboard opens) */
async function loadSounds(): Promise<Sound[]> {
    if (loadedSounds().length) return loadedSounds();
    try {
        findByProps("maybeFetchSoundboardSounds")?.maybeFetchSoundboardSounds?.();
    } catch {
        // The wait below still ends, with no sounds
    }
    const store = getStore("SoundboardStore");
    await new Promise<void>(resolve => {
        const done = () => {
            clearTimeout(timer);
            store?.removeChangeListener?.(check);
            resolve();
        };
        const check = () => {
            if (loadedSounds().length) done();
        };
        const timer = setTimeout(done, 8000);
        store?.addChangeListener?.(check);
    });
    return loadedSounds();
}

export default definePlugin({
    id: "endcord.soundboard",
    name: "Soundboard",
    description: tx("Play soundboard sounds in your voice channel with /soundboard"),
    icon: "SoundboardIcon",
    tags: ["Voice", "Fun"],
    settings: {
        favorites: { type: "string", label: tx("Favorites"), description: tx("Comma-separated sound names to list first"), default: "" },
        showEmoji: { type: "boolean", label: tx("Show emoji"), description: tx("Show each sound's emoji in the picker"), default: true },
    },
    start({ store, cleanup, logger }) {
        const play = async (sound: Sound, textChannelId: string) => {
            const voiceChannelId = myVoiceChannel();
            if (!voiceChannelId) {
                botMessage(textChannelId, t("Join a voice channel first, then pick a sound."));
                return;
            }
            try {
                const sourceGuildId = sound.guildId && sound.guildId !== "DEFAULT" && sound.guildId !== "0" ? String(sound.guildId) : undefined;
                await api("post", `/channels/${voiceChannelId}/send-soundboard-sound`, {
                    sound_id: sound.soundId,
                    ...sourceGuildId ? { source_guild_id: sourceGuildId } : {},
                });
                showToast(t("Playing {sound}", { sound: sound.name }), findAssetId("SoundboardIcon"));
            } catch (e) {
                logger.warn("playing a soundboard sound failed", e);
                toastError(e);
            }
        };

        const sorted = (sounds: Sound[]): Sound[] => {
            const favorites = store.favorites.split(",").map(name => name.trim().toLowerCase()).filter(Boolean);
            const rank = (sound: Sound) => {
                const index = favorites.indexOf(sound.name.toLowerCase());
                return index === -1 ? favorites.length : index;
            };
            return [...sounds].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
        };

        cleanup(command({
            name: "soundboard",
            description: tx("Play a soundboard sound in your voice channel"),
            options: [{ name: "sound", description: tx("Part of the sound's name; leave empty to pick from a list"), required: false }],
            run: async ({ sound: query }, ctx) => {
                const sounds = sorted(await loadSounds());
                if (!sounds.length) {
                    botMessage(ctx.channel.id, t("No soundboard sounds are loaded yet; open the soundboard once in a voice channel, then try again."));
                    return;
                }
                const wanted = typeof query === "string" ? query.trim().toLowerCase() : "";
                const matches = wanted ? sounds.filter(s => s.name.toLowerCase().includes(wanted)) : sounds;
                const exact = matches.find(s => s.name.toLowerCase() === wanted);
                if (exact) return play(exact, ctx.channel.id);
                if (!matches.length) {
                    botMessage(ctx.channel.id, t("No sound matches \"{query}\". Try /soundboard with no name to see them all.", { query }));
                    return;
                }
                choose(t("Soundboard"), matches.slice(0, 100).map(s => ({
                    label: `${store.showEmoji && s.emojiName ? `${s.emojiName} ` : ""}${s.name}`,
                    value: s,
                })), s => void play(s, ctx.channel.id));
            },
        }));
    },
});
