// Referral tests. Run from server/:  node --test test/referral.test.mjs
// Uses node:sqlite (Node >= 22.5, prints an ExperimentalWarning) as an in-memory fake D1,
// so UNIQUE constraints, INSERT OR IGNORE and batch atomicity behave like real D1/SQLite.
// No network, no production data, throwaway signing key generated per run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";

const DAY = 86400;
const nowS = () => Math.floor(Date.now() / 1000);
const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const root = new URL("..", import.meta.url).pathname;
const schemaSql = readFileSync(root + "schema.sql", "utf8");
const migrate3Sql = readFileSync(root + "migrate-3-referral.sql", "utf8");

// schema.sql already contains the referral tables (fresh installs); to prove the flag-off
// flow never touches them, one test builds a DB from schema.sql minus the referral part.
const schemaWithoutReferral = schemaSql.slice(0, schemaSql.indexOf("-- Referral feature"));

const keyPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const signingJwk = JSON.stringify(await crypto.subtle.exportKey("jwk", keyPair.privateKey));

function fakeD1(db) {
  const prepare = (sql) => ({
    sql,
    args: [],
    bind(...args) {
      this.args = args;
      return this;
    },
    async first() {
      return db.prepare(sql).get(...this.args) ?? null;
    },
    async all() {
      return { results: db.prepare(sql).all(...this.args) };
    },
    async run() {
      const r = db.prepare(sql).run(...this.args);
      return { meta: { changes: Number(r.changes) } };
    },
  });
  return {
    prepare,
    async batch(stmts) {
      db.exec("BEGIN");
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
}

function makeEnv({ flag = "1", referralTables = true, shareUrl } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(referralTables ? schemaSql : schemaWithoutReferral);
  const env = { DB: fakeD1(db), SIGNING_KEY_JWK: signingJwk, ADMIN_TOKEN: "test-admin" };
  if (flag != null) env.REFERRAL_ENABLED = flag;
  if (shareUrl) env.REFERRAL_SHARE_URL = shareUrl;
  return { db, env };
}

async function call(env, path, body, ip = "1.2.3.4") {
  const res = await worker.fetch(
    new Request("https://license.test" + path, {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": ip },
      body: JSON.stringify(body),
    }),
    env,
  );
  return { status: res.status, data: await res.json() };
}

let keySeq = 0;
function seedKey(db, { days = 30, owner = 0 } = {}) {
  const raw = ("K" + String(++keySeq).padStart(19, "0")).slice(0, 20); // normalized form
  db.prepare("INSERT INTO keys (key_hash, days, status, created_at, owner) VALUES (?, ?, 'unused', ?, ?)")
    .run(sha256(raw), days, nowS(), owner);
  return raw;
}

function seedSub(db, { device, vendor = null, daysLeft = 30, owner = 0, createdAgo = 0 } = {}) {
  const id = randomUUID();
  const now = nowS();
  db.prepare(
    `INSERT INTO subs (id, device_id, vendor_id, expires_at, rebinds, revoked, created_at, updated_at, last_seen, owner)
     VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?, ?)`,
  ).run(id, device, vendor, now + daysLeft * DAY, now - createdAgo, now, now, owner);
  return id;
}

const auth = (sub, device, vendor = null) => ({ sub, device, vendor });
const subRow = (db, id) => db.prepare("SELECT * FROM subs WHERE id = ?").get(id);

async function activateFriend(env, db, device, referralCode, opts = {}) {
  const key = seedKey(db, opts);
  return call(env, "/v1/activate", { key, device, vendor: null, referralCode });
}

test("migration is additive and idempotent", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(schemaWithoutReferral);
  db.exec(migrate3Sql);
  db.exec(migrate3Sql); // second run must not throw
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  for (const t of ["referrals", "referral_activations", "referral_rewards"]) assert.ok(tables.includes(t), t);
});

test("flag off: referral routes 404 and activate ignores referralCode, tables not needed", async () => {
  const { db, env } = makeEnv({ flag: null, referralTables: false });
  const sub = seedSub(db, { device: "device-referrer-1" });
  for (const path of ["/v1/referral/code", "/v1/referral/progress", "/v1/referral/claim", "/v1/referral/redeem"]) {
    const r = await call(env, path, { ...auth(sub, "device-referrer-1"), referralCode: "AAAA-BBBB-CCCC-DDDD" });
    assert.equal(r.status, 404, path);
    assert.equal(r.data.error, "not_found");
  }
  const r = await activateFriend(env, db, "device-friend-0001", "AAAA-BBBB-CCCC-DDDD");
  assert.equal(r.data.ok, true);
  assert.equal(r.data.referral, undefined);
});

test("flag on but migration missing: activation still succeeds (best-effort attribution)", async () => {
  const { db, env } = makeEnv({ referralTables: false });
  const r = await activateFriend(env, db, "device-friend-0001", "AAAA-BBBB-CCCC-DDDD");
  assert.equal(r.data.ok, true);
  assert.deepEqual(r.data.referral, { attributed: false });
});

test("code creation is idempotent, formatted, bound to active subscription", async () => {
  const { db, env } = makeEnv({ shareUrl: "https://example.test/get" });
  const sub = seedSub(db, { device: "device-referrer-1" });
  const a = await call(env, "/v1/referral/code", auth(sub, "device-referrer-1"));
  const b = await call(env, "/v1/referral/code", auth(sub, "device-referrer-1"));
  assert.equal(a.data.ok, true);
  assert.equal(a.data.referral.code, b.data.referral.code);
  assert.match(a.data.referral.code, /^[0-9A-HJKMNP-TV-Z]{16}$/);
  assert.match(a.data.referral.code_formatted, /^.{4}-.{4}-.{4}-.{4}$/);
  assert.equal(a.data.referral.share_link, "https://example.test/get?ref=" + a.data.referral.code);
  assert.equal(a.data.referral.count, 0);
  assert.equal(a.data.referral.needed, 3);
  assert.equal(a.data.referral.reward_status, "not_started");

  const wrongDevice = await call(env, "/v1/referral/code", auth(sub, "device-someone-else"));
  assert.equal(wrongDevice.status, 403);

  const expired = seedSub(db, { device: "device-expired-01", daysLeft: -1 });
  const r = await call(env, "/v1/referral/code", auth(expired, "device-expired-01"));
  assert.equal(r.data.error, "expired");
});

test("3 distinct friend activations grant +5 days exactly once; 4th and re-claim add nothing", async () => {
  const { db, env } = makeEnv();
  const sub = seedSub(db, { device: "device-referrer-1" });
  const expBefore = subRow(db, sub).expires_at;
  const { data } = await call(env, "/v1/referral/code", auth(sub, "device-referrer-1"));
  const code = data.referral.code_formatted; // dashed/lowercase-tolerant input path

  for (const d of ["device-friend-0001", "device-friend-0002"]) {
    const r = await activateFriend(env, db, d, code.toLowerCase());
    assert.equal(r.data.ok, true);
    assert.deepEqual(r.data.referral, { attributed: true });
  }
  let progress = await call(env, "/v1/referral/progress", auth(sub, "device-referrer-1"));
  assert.equal(progress.data.referral.count, 2);
  assert.equal(progress.data.referral.remaining, 1);
  assert.equal(progress.data.referral.reward_status, "in_progress");
  assert.equal(subRow(db, sub).expires_at, expBefore);

  const third = await activateFriend(env, db, "device-friend-0003", code);
  assert.deepEqual(third.data.referral, { attributed: true });
  assert.equal(subRow(db, sub).expires_at, expBefore + 5 * DAY, "auto-grant on 3rd activation");

  const fourth = await activateFriend(env, db, "device-friend-0004", code);
  assert.deepEqual(fourth.data.referral, { attributed: true });
  assert.equal(subRow(db, sub).expires_at, expBefore + 5 * DAY, "no second reward");

  const claim = await call(env, "/v1/referral/claim", auth(sub, "device-referrer-1"));
  assert.equal(claim.data.ok, true);
  assert.equal(claim.data.granted_now, false);
  assert.equal(claim.data.referral.reward_status, "granted");
  assert.equal(subRow(db, sub).expires_at, expBefore + 5 * DAY, "claim after grant is a no-op");

  // Stored device identifier is a hash, never the raw device id.
  const rows = db.prepare("SELECT device_hash FROM referral_activations").all();
  assert.equal(rows.length, 4);
  for (const row of rows) assert.match(row.device_hash, /^[0-9a-f]{64}$/);
});

test("self-referral, duplicate device/sub, renewal and owner activations never count", async () => {
  const { db, env } = makeEnv();
  const sub = seedSub(db, { device: "device-referrer-1", vendor: "vendor-referrer-1" });
  const { data } = await call(env, "/v1/referral/code", auth(sub, "device-referrer-1", "vendor-referrer-1"));
  const code = data.referral.code;

  // Own code via redeem.
  let r = await call(env, "/v1/referral/redeem", { ...auth(sub, "device-referrer-1"), referralCode: code });
  assert.equal(r.data.error, "self_referral");

  // Second subscription on the referrer's own device.
  const altSub = seedSub(db, { device: "device-referrer-1" });
  r = await call(env, "/v1/referral/redeem", { ...auth(altSub, "device-referrer-1"), referralCode: code });
  assert.equal(r.data.error, "self_referral");

  // A real friend counts once...
  r = await activateFriend(env, db, "device-friend-0001", code);
  assert.deepEqual(r.data.referral, { attributed: true });
  const friendSub = db.prepare("SELECT referee_sub_id FROM referral_activations").get().referee_sub_id;

  // ...not again via redeem (same sub), nor via a new sub on the same device.
  r = await call(env, "/v1/referral/redeem", { ...auth(friendSub, "device-friend-0001"), referralCode: code });
  assert.equal(r.data.error, "already_counted");
  const friendAlt = seedSub(db, { device: "device-friend-0001" });
  r = await call(env, "/v1/referral/redeem", { ...auth(friendAlt, "device-friend-0001"), referralCode: code });
  assert.equal(r.data.error, "already_counted");

  // Renewal: existing device redeeming another key with a code is not a new friend.
  const other = seedSub(db, { device: "device-other-00001" });
  const otherCode = (await call(env, "/v1/referral/code", auth(other, "device-other-00001"))).data.referral.code;
  r = await activateFriend(env, db, "device-friend-0001", otherCode);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.referral, undefined);

  // Owner-key activation does not count.
  r = await activateFriend(env, db, "device-owner-00001", code, { owner: 1 });
  assert.deepEqual(r.data.referral, { attributed: false });

  // Invalid code never blocks a paid activation.
  r = await activateFriend(env, db, "device-friend-0009", "ZZZZ-ZZZZ-ZZZZ-ZZZZ");
  assert.equal(r.data.ok, true);
  assert.deepEqual(r.data.referral, { attributed: false });

  const progress = await call(env, "/v1/referral/progress", auth(sub, "device-referrer-1"));
  assert.equal(progress.data.referral.count, 1);
});

test("redeem window: fresh subscription can attribute after activation, old one cannot", async () => {
  const { db, env } = makeEnv();
  const sub = seedSub(db, { device: "device-referrer-1" });
  const code = (await call(env, "/v1/referral/code", auth(sub, "device-referrer-1"))).data.referral.code;

  const fresh = seedSub(db, { device: "device-friend-0001", createdAgo: 3600 });
  let r = await call(env, "/v1/referral/redeem", { ...auth(fresh, "device-friend-0001"), referralCode: code });
  assert.deepEqual(r.data, { ok: true, attributed: true });

  const old = seedSub(db, { device: "device-friend-0002", createdAgo: 30 * DAY });
  r = await call(env, "/v1/referral/redeem", { ...auth(old, "device-friend-0002"), referralCode: code });
  assert.equal(r.data.error, "referral_window_closed");
});

test("claim: incomplete is refused; concurrent claims grant once; expired referrer revives", async () => {
  const { db, env } = makeEnv();
  const sub = seedSub(db, { device: "device-referrer-1" });
  let r = await call(env, "/v1/referral/claim", auth(sub, "device-referrer-1"));
  assert.equal(r.data.ok, false);
  assert.equal(r.data.error, "referral_incomplete");
  assert.equal(r.data.referral.remaining, 3);

  // Milestone reached but not yet granted (e.g. auto-grant was interrupted).
  const expBefore = subRow(db, sub).expires_at;
  for (let i = 1; i <= 3; i++) {
    db.prepare(
      "INSERT INTO referral_activations (id, referrer_sub_id, referee_sub_id, device_hash, source, created_at) VALUES (?, ?, ?, ?, 'activate', ?)",
    ).run(randomUUID(), sub, randomUUID(), sha256("device-" + i), nowS());
  }
  const claims = await Promise.all(
    Array.from({ length: 5 }, () => call(env, "/v1/referral/claim", auth(sub, "device-referrer-1"))),
  );
  assert.ok(claims.every((c) => c.data.ok));
  assert.equal(claims.filter((c) => c.data.granted_now).length, 1, "exactly one winner");
  assert.equal(subRow(db, sub).expires_at, expBefore + 5 * DAY);

  // Expired referrer: +5 days from now, not from the past expiry.
  const expired = seedSub(db, { device: "device-expired-01", daysLeft: -10 });
  for (let i = 1; i <= 3; i++) {
    db.prepare(
      "INSERT INTO referral_activations (id, referrer_sub_id, referee_sub_id, device_hash, source, created_at) VALUES (?, ?, ?, ?, 'activate', ?)",
    ).run(randomUUID(), expired, randomUUID(), sha256("expired-device-" + i), nowS());
  }
  const before = nowS();
  r = await call(env, "/v1/referral/claim", auth(expired, "device-expired-01"));
  assert.equal(r.data.ok, true);
  assert.equal(r.data.granted_now, true);
  assert.ok(r.data.exp >= before + 5 * DAY && r.data.exp <= nowS() + 5 * DAY);
});

test("failed referral attempts are rate-limited per IP (own rl bucket)", async () => {
  const { db, env } = makeEnv();
  const sub = seedSub(db, { device: "device-referrer-1" });
  for (let i = 0; i < 20; i++) {
    const r = await call(env, "/v1/referral/code", auth(sub, "device-wrong-00001"), "9.9.9.9");
    assert.equal(r.status, 403);
  }
  const blocked = await call(env, "/v1/referral/code", auth(sub, "device-referrer-1"), "9.9.9.9");
  assert.equal(blocked.status, 429);
  assert.equal(blocked.data.error, "rate_limited");
  // A different IP, and key activation from the blocked IP, are unaffected.
  const okOtherIp = await call(env, "/v1/referral/code", auth(sub, "device-referrer-1"), "8.8.8.8");
  assert.equal(okOtherIp.data.ok, true);
  const activation = await activateFriend(env, db, "device-friend-0001", null);
  assert.equal(activation.data.ok, true);
});

test("existing license flow still works with flag on (activate + check)", async () => {
  const { db, env } = makeEnv();
  const key = seedKey(db);
  const a = await call(env, "/v1/activate", { key, device: "device-friend-0001", vendor: null });
  assert.equal(a.data.ok, true);
  assert.ok(a.data.token);
  const sub = db.prepare("SELECT id FROM subs").get().id;
  const c = await call(env, "/v1/check", auth(sub, "device-friend-0001"));
  assert.equal(c.data.ok, true);
  assert.equal(c.data.days_left, 30);
});
