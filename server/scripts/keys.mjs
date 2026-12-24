// Generates license keys.
//   node scripts/keys.mjs gen --count 100 --days 30 --batch batch1
//   node scripts/keys.mjs gen --count 1 --days 365 --owner --batch owner-noir     (an owner key: opens the subscribers panel)
// Writes out/keys-<batch>.txt  (the plain keys, send these to buyers, keep the file private)
//        out/keys-<batch>.sql  (only the SHA-256 hashes, import into D1)
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // 32 symbols, no I, L, O, U
const args = Object.fromEntries(
  process.argv.slice(3).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
);
if (process.argv[2] !== "gen") {
  console.error("Usage: node scripts/keys.mjs gen --count 100 --days 30 --batch batch1");
  process.exit(1);
}
const count = Number(args.count || 100);
const days = Number(args.days || 30);
const owner = "owner" in args ? 1 : 0;
const batch = String(args.batch || "batch-" + new Date().toISOString().slice(0, 10)).replace(/[^A-Za-z0-9_-]/g, "");
if (!(count > 0 && count <= 5000) || !(days > 0 && days <= 3650)) {
  console.error("Bad --count or --days.");
  process.exit(1);
}

function newKey() {
  const bytes = randomBytes(20);
  let s = "";
  for (const b of bytes) s += ALPHABET[b & 31]; // 256 is divisible by 32, so this is uniform
  return s;
}
const seen = new Set();
while (seen.size < count) seen.add(newKey());

const now = Math.floor(Date.now() / 1000);
const pretty = [...seen].map((k) => k.match(/.{5}/g).join("-"));
const rows = [...seen].map(
  (k) => `INSERT OR IGNORE INTO keys (key_hash, days, status, batch, created_at, owner) VALUES ('${createHash("sha256").update(k).digest("hex")}', ${days}, 'unused', '${batch}', ${now}, ${owner});`,
);
mkdirSync("out", { recursive: true });
writeFileSync(`out/keys-${batch}.txt`, pretty.join("\n") + "\n");
writeFileSync(`out/keys-${batch}.sql`, rows.join("\n") + "\n");
console.log(`${count} ${owner ? "OWNER " : ""}keys (${days} days each)`);
console.log(`  out/keys-${batch}.txt  <- the keys to sell (private!)`);
console.log(`  out/keys-${batch}.sql  <- import into the database`);
