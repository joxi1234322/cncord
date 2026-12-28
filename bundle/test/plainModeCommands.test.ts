// Plain Discord mode commands: the typed "/back cncord" two-word form must run the back
// command with its string argument instead of posting in the chat, "/normal" must flip the
// native flag through the bridge, and neither may ever return a result (that would post
// publicly) or claim success when the native side doesn't answer.
import { beforeEach, describe, expect, mock, test } from "bun:test";

import { SRC } from "./src";

const bridgeCalls: Array<{ method: string; args: unknown[]; }> = [];
const botMessages: Array<{ channel: string; content: string; }> = [];
let bridgeAnswer: unknown = { enabled: true, restarting: true };
let bridgeThrows = false;

mock.module(SRC + "core/i18n/index.ts", () => ({ t: (s: string) => s }));
mock.module(SRC + "lib/api/native/modules/index.ts", () => ({
    callLoaderMethod: (method: string, ...args: unknown[]) => {
        bridgeCalls.push({ method, args });
        if (bridgeThrows) throw new Error("Method not implemented");
        return bridgeAnswer;
    },
}));
mock.module(SRC + "metro/common/index.ts", () => ({
    commands: { getBuiltInCommands: () => [] },
    messageUtil: {
        sendBotMessage: (channel: string, content: string) => botMessages.push({ channel, content }),
        sendMessage: () => { },
    },
}));
mock.module(SRC + "metro/index.ts", () => ({ findByStoreName: () => undefined }));
mock.module(SRC + "lib/api/patcher.ts", () => ({ after: () => () => { }, instead: () => () => { } }));
mock.module(SRC + "lib/utils/logger.ts", () => ({ logger: { error: () => { }, warn: () => { }, log: () => { } } }));

const { parseTypedCommand } = await import(SRC + "lib/api/commands/index.ts");
const normal = (await import(SRC + "core/commands/normal.ts")).default();
const back = (await import(SRC + "core/commands/back.ts")).default();

const ctx = { channel: { id: "chan-1" }, guild: undefined };
const available = [normal, back,
    { name: "plugins", description: "", options: [{ name: "ephemeral", type: 5, description: "" }], execute: () => { } },
    { name: "needs", description: "", options: [{ name: "what", type: 3, required: true, description: "" }], execute: () => { } },
    { name: "hidden", description: "", options: [], execute: () => { }, __bunny: { shouldHide: () => false } },
];

beforeEach(() => {
    bridgeCalls.length = 0;
    botMessages.length = 0;
    bridgeAnswer = { enabled: true, restarting: true };
    bridgeThrows = false;
});

describe("typed command parsing", () => {
    test("/normal and /back run with no arguments", () => {
        expect(parseTypedCommand("/normal", available)?.command.name).toBe("normal");
        expect(parseTypedCommand("  /NORMAL  ", available)?.args).toEqual([]);
        expect(parseTypedCommand("/back", available)?.command.name).toBe("back");
    });

    test("the two-word /back cncord fills the string option", () => {
        const typed = parseTypedCommand("/back cncord", available);
        expect(typed?.command.name).toBe("back");
        expect(typed?.args).toEqual([{ type: 3, name: "to", value: "cncord", focused: undefined, options: [] }]);
        expect(parseTypedCommand("/back   Cncord", available)?.args[0].value).toBe("Cncord");
    });

    test("words for a command with no string option are not intercepted", () => {
        expect(parseTypedCommand("/normal please", available)).toBeUndefined();
        expect(parseTypedCommand("/plugins true", available)).toBeUndefined();
    });

    test("a required string option needs its words, and takes them", () => {
        expect(parseTypedCommand("/needs", available)).toBeUndefined();
        expect(parseTypedCommand("/needs this thing", available)?.args[0].value).toBe("this thing");
    });

    test("unknown, hidden and non-command messages send as normal messages", () => {
        expect(parseTypedCommand("/whatever", available)).toBeUndefined();
        expect(parseTypedCommand("/hidden", available)).toBeUndefined();
        expect(parseTypedCommand("hello /back cncord", available)).toBeUndefined();
        expect(parseTypedCommand("/back cncord!", available)?.args[0].value).toBe("cncord!");
        expect(parseTypedCommand(undefined, available)).toBeUndefined();
        expect(parseTypedCommand(42, available)).toBeUndefined();
    });
});

describe("/normal and /back cncord", () => {
    test("/normal flips the native plain flag on and only answers ephemerally", () => {
        expect(normal.execute([], ctx)).toBeUndefined();
        expect(bridgeCalls).toEqual([{ method: "cncord.plain.set", args: [true] }]);
        expect(botMessages[0].content).toContain("/back cncord");
    });

    test("/back cncord flips it off; already in Cncord says so without a restart claim", () => {
        bridgeAnswer = { enabled: false, restarting: true };
        expect(back.execute([{ name: "to", value: "cncord" }], ctx)).toBeUndefined();
        expect(bridgeCalls).toEqual([{ method: "cncord.plain.set", args: [false] }]);
        expect(botMessages[0].content).toContain("Restarting back");

        bridgeAnswer = { enabled: false, restarting: false };
        back.execute([{ name: "to", value: "CNCORD" }], ctx);
        expect(botMessages[1].content).toContain("already in Cncord");
    });

    test("/back somewhere-else is refused before the bridge", () => {
        back.execute([{ name: "to", value: "discord" }], ctx);
        expect(bridgeCalls).toEqual([]);
        expect(botMessages[0].content).toContain("/back cncord");
    });

    test("a native side that doesn't answer is reported, never faked", () => {
        bridgeThrows = true;
        normal.execute([], ctx);
        expect(botMessages[0].content).toContain("didn't answer");
        back.execute([{ name: "to", value: "cncord" }], ctx);
        expect(botMessages[1].content).toContain("Shake the phone");
    });
});
