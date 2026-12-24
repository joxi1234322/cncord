// Creates the ECDSA P-256 key pair that signs subscription tokens.
//   signing-private.jwk.json   SECRET. Never share it, never upload it anywhere except as a Cloudflare secret.
//   license-public-key.txt     public. This goes into the app.
import { generateKeyPairSync } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";

if (existsSync("signing-private.jwk.json")) {
  console.error("signing-private.jwk.json already exists. Refusing to overwrite it (that would invalidate every token already issued).");
  process.exit(1);
}
const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
writeFileSync("signing-private.jwk.json", JSON.stringify(privateKey.export({ format: "jwk" })));
writeFileSync("license-public-key.txt", publicKey.export({ type: "spki", format: "der" }).toString("base64") + "\n");
console.log("Done.");
console.log("  signing-private.jwk.json  -> SECRET, keep a backup somewhere safe (if you lose it, every customer must re-activate)");
console.log("  license-public-key.txt    -> public, send its content to Claude / put it in the app");
