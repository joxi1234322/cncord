// Uploads the two Cloudflare secrets: SIGNING_KEY_JWK (from signing-private.jwk.json) and ADMIN_TOKEN (random, saved to admin-token.txt).
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

if (!existsSync("signing-private.jwk.json")) {
  console.error("Run  npm run keygen  first.");
  process.exit(1);
}
if (!existsSync("admin-token.txt")) writeFileSync("admin-token.txt", randomBytes(32).toString("hex") + "\n");

function put(name, value) {
  console.log(`Uploading secret ${name} ...`);
  const r = spawnSync("npx", ["wrangler", "secret", "put", name], { input: value, shell: true, stdio: ["pipe", "inherit", "inherit"] });
  if (r.status !== 0) {
    console.error(`Failed to upload ${name}.`);
    process.exit(1);
  }
}
put("SIGNING_KEY_JWK", readFileSync("signing-private.jwk.json", "utf8").trim());
put("ADMIN_TOKEN", readFileSync("admin-token.txt", "utf8").trim());
console.log("Secrets uploaded. Your admin token is in admin-token.txt (keep it private).");
