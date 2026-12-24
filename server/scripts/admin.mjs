// Admin CLI.  node scripts/admin.mjs <command> ...
//   stats
//   lookup KEY
//   revoke KEY        (also disables the subscription it belongs to)
//   unrevoke KEY
//   extend KEY DAYS   (adds days to the subscription the key belongs to)
//   note KEY "text"   (e.g. the buyer's name)
// Needs server-url.txt (your Worker URL) and admin-token.txt (created by npm run secrets).
import { existsSync, readFileSync } from "node:fs";

const read = (f) => (existsSync(f) ? readFileSync(f, "utf8").trim() : "");
const base = (process.env.CNCORD_URL || read("server-url.txt")).replace(/\/+$/, "");
const token = process.env.CNCORD_ADMIN_TOKEN || read("admin-token.txt");
if (!base || !token) {
  console.error("Missing server-url.txt or admin-token.txt");
  process.exit(1);
}
const [cmd, key, extra] = process.argv.slice(2);

async function call(path, body) {
  const res = await fetch(base + path, {
    method: body ? "POST" : "GET",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  const fmt = (t) => (t ? new Date(t * 1000).toISOString() : t);
  if (data.sub?.expires_at) data.sub.expires_at_iso = fmt(data.sub.expires_at);
  if (data.key?.used_at) data.key.used_at_iso = fmt(data.key.used_at);
  console.log(JSON.stringify(data, null, 2));
}

if (cmd === "stats") await call("/admin/stats");
else if (cmd === "lookup" && key) await call("/admin/lookup", { key });
else if (cmd === "revoke" && key) await call("/admin/revoke", { key });
else if (cmd === "unrevoke" && key) await call("/admin/unrevoke", { key });
else if (cmd === "extend" && key && extra) await call("/admin/extend", { key, days: Number(extra) });
else if (cmd === "note" && key) await call("/admin/note", { key, note: extra || "" });
else console.error("Commands: stats | lookup KEY | revoke KEY | unrevoke KEY | extend KEY DAYS | note KEY \"text\"");
