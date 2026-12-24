// Creates the key pair that signs your app's interface bundle. Run it ONCE, from the repository folder, before the
// first push:   node tools/gen-bundle-key.mjs
//
//   bundle-signing-private.pem   SECRET. Paste its whole content into the GitHub secret ENDCORD_RELEASE_KEY. Never upload it
//                                anywhere else, and keep a backup: if it is lost, existing installs stop accepting updates.
//   bundle/release-key.pub       public. Overwritten here with the matching public key; commit and push it.
import { generateKeyPairSync } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";

if (existsSync("bundle-signing-private.pem")) {
  console.error("bundle-signing-private.pem already exists. Refusing to overwrite it.");
  process.exit(1);
}
if (!existsSync("bundle")) {
  console.error("Run this from the repository folder (the one that contains the bundle folder).");
  process.exit(1);
}
const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
writeFileSync("bundle-signing-private.pem", privateKey.export({ type: "pkcs8", format: "pem" }));
writeFileSync("bundle/release-key.pub", publicKey.export({ type: "spki", format: "der" }).toString("base64") + "\n");
console.log("Done.");
console.log("  bundle-signing-private.pem  -> SECRET (backup it, and paste it into the GitHub secret ENDCORD_RELEASE_KEY)");
console.log("  bundle/release-key.pub      -> public, updated; commit it");
