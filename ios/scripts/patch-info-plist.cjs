// node ios/scripts/patch-info-plist.cjs <path to Info.plist> [--check]
//
// Adds what the iOS 27 ScreenCaptureKit path (ios/Sources/ScreenCapture27.m) needs from the app's
// Info.plist, if it is not already there:
//
//   NSScreenCaptureUsageDescription   why the app captures the screen (system prompt text)
//   UIBackgroundModes                 "screen-capture" and "audio", merged into whatever modes exist
//
// WORKFLOW MUST CALL THIS: the GitHub workflow that assembles the IPA has to run this against the app's
// Info.plist before signing, e.g. `node ios/scripts/patch-info-plist.cjs Payload/Discord.app/Info.plist`.
// The workflow file cannot be pushed through the GitHub connector (it refuses .github/workflows), so until
// someone adds that step by hand the keys will not be in the shipped plist and Diagnostics will say so.
// This script also does NOT add the com.apple.developer.screen-recording entitlement: that lives in the
// signing entitlements/profile, which the signer controls and may strip; the app detects and reports it.
//
// macOS only, by design: it drives /usr/bin/plutil, which is what CI (macos-*) has and what correctly edits
// binary plists in place. Idempotent: a plist that already has everything is left byte-for-byte alone and
// the script says so. --check changes nothing and exits 1 listing what is missing.
const { execFileSync } = require("child_process");
const fs = require("fs");

const USAGE_DESCRIPTION =
    "Cncord uses screen capture to share your screen in a voice channel when you start screen sharing.";
const REQUIRED_MODES = ["screen-capture", "audio"];

const args = process.argv.slice(2);
const checkOnly = args.includes("--check");
const paths = args.filter((a) => a !== "--check");
if (paths.length !== 1) {
    console.error("usage: node ios/scripts/patch-info-plist.cjs <path to Info.plist> [--check]");
    process.exit(2);
}
const plist = paths[0];
if (!fs.existsSync(plist)) {
    console.error(`patch-info-plist: no such file: ${plist}`);
    process.exit(1);
}

function plutil(argv, { allowFailure = false } = {}) {
    try {
        // stderr piped, not inherited: probing for an absent key is normal here and must not print
        // plutil's "No value at that key path" into the CI log as if something failed
        return execFileSync("/usr/bin/plutil", argv, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
        if (e.code === "ENOENT") {
            console.error(
                "patch-info-plist: /usr/bin/plutil not found — this script runs on macOS (CI) only, " +
                    "because plutil is what edits binary Info.plists correctly."
            );
            process.exit(1);
        }
        if (allowFailure) return null;
        const detail = `${e.stdout || ""}${e.stderr || ""}`.trim();
        console.error(`patch-info-plist: plutil ${argv.join(" ")} failed${detail ? `: ${detail}` : ""}`);
        process.exit(1);
    }
}

// Refuse to touch a file plutil cannot read as a plist; a half-patched Info.plist breaks the whole app.
plutil(["-lint", plist]);

/** The raw string at key, or null when the key is absent (or not a string). */
function extractRaw(key) {
    const out = plutil(["-extract", key, "raw", "-o", "-", plist], { allowFailure: true });
    return out === null ? null : out.replace(/\n$/, "");
}

/** The JSON value at key, or null when the key is absent. */
function extractJSON(key) {
    const out = plutil(["-extract", key, "json", "-o", "-", plist], { allowFailure: true });
    if (out === null) return null;
    try {
        return JSON.parse(out);
    } catch {
        console.error(`patch-info-plist: ${key} is in ${plist} but plutil's JSON for it did not parse: ${out}`);
        process.exit(1);
    }
}

const changes = [];

// NSScreenCaptureUsageDescription: keep Discord's own wording if it ever ships one; only fill a gap.
const usage = extractRaw("NSScreenCaptureUsageDescription");
if (usage === null || usage.trim() === "") {
    changes.push({
        describe: "NSScreenCaptureUsageDescription",
        apply() {
            if (usage === null) plutil(["-insert", "NSScreenCaptureUsageDescription", "-string", USAGE_DESCRIPTION, plist]);
            else plutil(["-replace", "NSScreenCaptureUsageDescription", "-string", USAGE_DESCRIPTION, plist]);
        },
    });
}

// UIBackgroundModes: merge, never replace Discord's existing modes (voip, audio, ...). Order of existing
// modes is kept; the missing required ones are appended.
const modes = extractJSON("UIBackgroundModes");
if (modes !== null && !Array.isArray(modes)) {
    console.error(
        `patch-info-plist: UIBackgroundModes in ${plist} is a ${typeof modes}, not an array; ` +
            "refusing to overwrite it. Fix the plist, then re-run."
    );
    process.exit(1);
}
const existing = modes || [];
const missingModes = REQUIRED_MODES.filter((m) => !existing.includes(m));
if (missingModes.length > 0) {
    const merged = [...existing, ...missingModes];
    changes.push({
        describe: `UIBackgroundModes += ${missingModes.join(", ")} (now: ${merged.join(", ")})`,
        apply() {
            const json = JSON.stringify(merged);
            if (modes === null) plutil(["-insert", "UIBackgroundModes", "-json", json, plist]);
            else plutil(["-replace", "UIBackgroundModes", "-json", json, plist]);
        },
    });
}

if (changes.length === 0) {
    console.log(`patch-info-plist: ${plist} already has NSScreenCaptureUsageDescription and ` +
        `UIBackgroundModes (${existing.join(", ")}); unchanged.`);
    process.exit(0);
}
if (checkOnly) {
    console.error(`patch-info-plist: ${plist} is missing: ${changes.map((c) => c.describe).join("; ")}`);
    process.exit(1);
}
for (const change of changes) change.apply();

// Prove the result instead of trusting the edits: lint again and read the keys back.
plutil(["-lint", plist]);
const usageAfter = extractRaw("NSScreenCaptureUsageDescription");
const modesAfter = extractJSON("UIBackgroundModes") || [];
if (!usageAfter || !REQUIRED_MODES.every((m) => modesAfter.includes(m))) {
    console.error(
        `patch-info-plist: patched ${plist} but reading it back gives ` +
            `NSScreenCaptureUsageDescription=${JSON.stringify(usageAfter)}, UIBackgroundModes=${JSON.stringify(modesAfter)}`
    );
    process.exit(1);
}
console.log(`patch-info-plist: ${plist}: ${changes.map((c) => c.describe).join("; ")}.`);
