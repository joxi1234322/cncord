// Cncord license server: Cloudflare Worker + D1.
//
// POST /v1/activate     {key, device, vendor, signExp?}  redeem a key on this device (also re-binds a used key to a new device)
// POST /v1/check        {sub, device, vendor, signExp?}  refresh the signed token of an active subscription
// POST /v1/profile      {sub, device, vendor, discordId, username, globalName?}  who the subscriber is (shown to the owners)
// POST /v1/owner/users  {sub, device, vendor}  the subscribers with their days left, for subscriptions made with an owner key
// POST /v1/referral/*   invite friends, 3 distinct activations = +5 days once (flag REFERRAL_ENABLED, see REFERRAL.md)
// /admin/*              Bearer ADMIN_TOKEN, used by scripts/admin.mjs

import {
  referralEnabled,
  attributeReferral,
  referralCode,
  referralProgress,
  referralClaim,
  referralRedeem,
} from "./referral.js";
//
// A token is  base64url(payload JSON) + "." + base64url(DER ECDSA P-256 signature over the payload bytes).
// Payload: {v:1, sub, dev, exp, iat}. exp = subscription end, iat = when the server issued it (the app's offline grace
// runs from iat). All times are unix seconds from the server's clock, never the phone's.

const SECONDS_PER_DAY = 86400;
const MAX_REBINDS = 2;          // how many times one subscription may move to another device
const RATE_LIMIT_FAILS = 20;    // failed activations per IP per window
const RATE_WINDOW = 3600;       // seconds
const KEY_LENGTH = 20;          // characters, without dashes

// Time given back when the app could not open (see pauseCredit)
const UNKNOWN_MIN_AWAY = 4 * SECONDS_PER_DAY;  // away for less than this gives nothing: the app runs 3 days without the server
const UNKNOWN_CAP = 5 * SECONDS_PER_DAY;       // for a gap with no known cause, in total per subscription
const KNOWN_CAP = 30 * SECONDS_PER_DAY;        // for a signing that ran out, in total per subscription

const enc = new TextEncoder();
const nowS = () => Math.floor(Date.now() / 1000);

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}
const fail = (error, message, extra = {}, status = 200) => json({ ok: false, error, message, ...extra }, status);

// ---------- crypto helpers ----------

function b64u(buf) {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a, b) {
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

// WebCrypto signs as r||s (64 bytes); iOS SecKey (X9.62) wants a DER SEQUENCE of two INTEGERs.
function derInt(bytes) {
  let i = 0;
  while (i < bytes.length - 1 && bytes[i] === 0) i++;
  let v = bytes.slice(i);
  if (v[0] & 0x80) {
    const padded = new Uint8Array(v.length + 1);
    padded.set(v, 1);
    v = padded;
  }
  const out = new Uint8Array(v.length + 2);
  out[0] = 0x02;
  out[1] = v.length;
  out.set(v, 2);
  return out;
}
function rawToDer(raw) {
  const r = derInt(raw.slice(0, 32));
  const s = derInt(raw.slice(32, 64));
  const out = new Uint8Array(r.length + s.length + 2);
  out[0] = 0x30;
  out[1] = r.length + s.length; // always < 128 for P-256
  out.set(r, 2);
  out.set(s, 2 + r.length);
  return out;
}

let signingKeyPromise;
function getSigningKey(env) {
  if (!signingKeyPromise) {
    signingKeyPromise = crypto.subtle.importKey(
      "jwk",
      JSON.parse(env.SIGNING_KEY_JWK),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
  }
  return signingKeyPromise;
}

async function makeToken(env, subId, device, exp, iat) {
  const data = enc.encode(JSON.stringify({ v: 1, sub: subId, dev: device, exp, iat }));
  const raw = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, await getSigningKey(env), data),
  );
  return `${b64u(data)}.${b64u(rawToDer(raw))}`;
}

async function okResponse(env, subId, device, exp, now, extra = {}) {
  return json({
    ok: true,
    token: await makeToken(env, subId, device, exp, now),
    exp,
    days_left: Math.max(0, Math.ceil((exp - now) / SECONDS_PER_DAY)),
    ...extra,
  });
}

// ---------- input helpers ----------

// Crockford-style: upper case, only letters and digits, O -> 0, I and L -> 1. The generator never uses I, L, O or U.
function normalizeKey(input) {
  return String(input)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
}

const ID_RE = /^[A-Za-z0-9-]{8,100}$/;

async function readJson(request) {
  try {
    const body = await request.json();
    return body && typeof body === "object" ? body : null;
  } catch {
    return null;
  }
}

function validIds(body, needSub = false) {
  if (typeof body.device !== "string" || !ID_RE.test(body.device)) return false;
  if (body.vendor != null && (typeof body.vendor !== "string" || !ID_RE.test(body.vendor))) return false;
  if (needSub && (typeof body.sub !== "string" || !ID_RE.test(body.sub))) return false;
  return true;
}

const matches = (sub, device, vendor) =>
  sub.device_id === device || (vendor != null && sub.vendor_id != null && sub.vendor_id === vendor);

// ---------- rate limit (failed activations per IP) ----------

async function ipBucket(request) {
  return "ip:" + (await sha256hex(request.headers.get("CF-Connecting-IP") || "unknown"));
}
async function rateAllowed(env, bucket) {
  const row = await env.DB.prepare("SELECT count, reset_at FROM rl WHERE bucket = ?").bind(bucket).first();
  return !(row && row.reset_at > nowS() && row.count >= RATE_LIMIT_FAILS);
}
async function rateFail(env, bucket) {
  const now = nowS();
  await env.DB.prepare(
    `INSERT INTO rl (bucket, count, reset_at) VALUES (?1, 1, ?2)
     ON CONFLICT(bucket) DO UPDATE SET
       count = CASE WHEN reset_at <= ?3 THEN 1 ELSE count + 1 END,
       reset_at = CASE WHEN reset_at <= ?3 THEN ?2 ELSE reset_at END`,
  ).bind(bucket, now + RATE_WINDOW, now).run();
}

function readSignExp(body, now) {
  const value = Number(body.signExp);
  if (!Number.isFinite(value) || value <= 0) return null;
  if (value < now - 10 * 365 * SECONDS_PER_DAY || value > now + 10 * 365 * SECONDS_PER_DAY) return null;
  return Math.trunc(value);
}

const NO_CREDIT = { add: 0, known: 0, unknown: 0 };

// The time the subscription stood still because the app could not open, to add to its end, so the days left stay the
// same while it was shut. The app reports when its signing ends (the expiry of its provisioning profile) with every check:
//  - the signing ran out: the days stood still from that moment until now. The server measures the absence itself (when it
//    last heard from the app), but the signing date comes from the app, so this is capped in total, and it never gives more
//    than the time the app was away
//  - no such reason (a revoked certificate, or the app deleted): the server cannot tell those apart. Away for 4 days or more,
//    a small allowance is given back in total, and the rest is up to the seller (admin lookup shows what happened)
// Nothing is given back when the subscription was over already at the moment the app stopped opening.
function pauseCredit(sub, now) {
  if (sub.owner || !sub.last_seen) return NO_CREDIT;
  const away = now - sub.last_seen;
  if (sub.sign_exp && sub.sign_exp < now) {
    const stoppedAt = Math.max(sub.sign_exp, sub.last_seen);
    if (sub.expires_at <= stoppedAt) return NO_CREDIT;
    const add = Math.max(0, Math.min(now - stoppedAt, KNOWN_CAP - (sub.credit_known || 0)));
    return { add, known: add, unknown: 0 };
  }
  if (away < UNKNOWN_MIN_AWAY) return NO_CREDIT;
  if (sub.expires_at <= sub.last_seen) return NO_CREDIT;
  const add = Math.max(0, Math.min(away, UNKNOWN_CAP - (sub.credit_unknown || 0)));
  return { add, known: 0, unknown: add };
}

// Records that the subscription's app was seen just now, on this device, with this credit. Returns the new end.
async function persistSeen(env, sub, device, vendor, now, signExp, credit, expires, rebindsPlus = 0) {
  await env.DB.prepare(
    `UPDATE subs SET expires_at = ?, last_seen = ?, sign_exp = ?,
       credit_known = credit_known + ?, credit_unknown = credit_unknown + ?,
       device_id = ?, vendor_id = COALESCE(?, vendor_id), rebinds = rebinds + ?, updated_at = ?
     WHERE id = ?`,
  ).bind(expires, now, signExp, credit.known, credit.unknown, device, vendor ?? null, rebindsPlus, now, sub.id).run();
  return expires;
}

// ---------- routes ----------

async function findSubByDevice(env, device, vendor) {
  return env.DB.prepare(
    `SELECT * FROM subs
      WHERE revoked = 0 AND (device_id = ?1 OR (?2 IS NOT NULL AND vendor_id = ?2))
      ORDER BY expires_at DESC LIMIT 1`,
  ).bind(device, vendor ?? null).first();
}

async function activate(request, env) {
  const body = await readJson(request);
  if (!body || typeof body.key !== "string" || body.key.length > 80 || !validIds(body)) {
    return fail("bad_request", "Bad request.", {}, 400);
  }
  const { device } = body;
  const vendor = body.vendor ?? null;

  const bucket = await ipBucket(request);
  if (!(await rateAllowed(env, bucket))) return fail("rate_limited", "Too many attempts. Try again later.", {}, 429);

  const normalized = normalizeKey(body.key);
  if (normalized.length !== KEY_LENGTH) {
    await rateFail(env, bucket);
    return fail("invalid_key", "That key isn't valid.");
  }
  const hash = await sha256hex(normalized);
  const key = await env.DB.prepare("SELECT key_hash, days, status, sub_id, owner FROM keys WHERE key_hash = ?").bind(hash).first();
  if (!key) {
    await rateFail(env, bucket);
    return fail("invalid_key", "That key isn't valid.");
  }
  if (key.status === "revoked") return fail("revoked", "This key has been disabled.");

  const now = nowS();
  const signExp = readSignExp(body, now);

  if (key.status === "unused") {
    // Time is added to this device's subscription if it has one (even an expired one), otherwise a new one starts.
    const existing = await findSubByDevice(env, device, vendor);
    const subId = existing ? existing.id : crypto.randomUUID();
    const credit = existing ? pauseCredit(existing, now) : NO_CREDIT;
    const exp = Math.max(now, existing ? existing.expires_at + credit.add : 0) + key.days * SECONDS_PER_DAY;

    const claim = await env.DB.prepare(
      "UPDATE keys SET status = 'used', used_at = ?, sub_id = ? WHERE key_hash = ? AND status = 'unused'",
    ).bind(now, subId, hash).run();
    if (!claim.meta || claim.meta.changes !== 1) return fail("key_used", "This key has already been used.");

    if (existing) {
      await persistSeen(env, existing, device, vendor, now, signExp, credit, exp);
      if (key.owner) await env.DB.prepare("UPDATE subs SET owner = 1 WHERE id = ?").bind(subId).run();
    } else {
      await env.DB.prepare(
        `INSERT INTO subs (id, device_id, vendor_id, expires_at, rebinds, revoked, created_at, updated_at, last_seen, sign_exp, owner)
         VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?)`,
      ).bind(subId, device, vendor, exp, now, now, now, signExp, key.owner ? 1 : 0).run();
    }
    // Referral attribution (flag-gated, best-effort): only a brand-new subscription on a
    // device that never had one counts as an invited friend. Renewals, rebinds and bad
    // codes never fail or delay the paid activation itself.
    let referral;
    if (!existing && referralEnabled(env) && typeof body.referralCode === "string" && body.referralCode.length <= 40) {
      try {
        const result = await attributeReferral(env, {
          code: body.referralCode,
          refereeSub: { id: subId, owner: key.owner ? 1 : 0 },
          device,
          vendor,
          source: "activate",
          now,
        });
        referral = { attributed: result.attributed };
      } catch (error) {
        console.error("referral attribution failed", error && error.stack ? error.stack : String(error));
        referral = { attributed: false };
      }
    }
    return okResponse(env, subId, device, exp, now, referral ? { referral } : {});
  }

  // A key that was used already: the same buyer on the same or a new device, or somebody else holding a copy.
  const sub = await env.DB.prepare("SELECT * FROM subs WHERE id = ?").bind(key.sub_id).first();
  if (!sub) return fail("server_error", "Something went wrong. Contact the seller.", {}, 500);
  if (sub.revoked) return fail("revoked", "This key has been disabled.");

  const credit = pauseCredit(sub, now);
  const effective = sub.expires_at + credit.add;
  if (effective <= now) return fail("key_used", "This key has already been used and its time has ended.");

  let rebinds = 0;
  if (!matches(sub, device, vendor)) {
    if (sub.rebinds >= MAX_REBINDS) return fail("bound_elsewhere", "This key is already active on another device.");
    rebinds = 1;
  }
  const exp = await persistSeen(env, sub, device, vendor, now, signExp, credit, effective, rebinds);
  return okResponse(env, sub.id, device, exp, now);
}

async function check(request, env) {
  const body = await readJson(request);
  if (!body || !validIds(body, true)) return fail("bad_request", "Bad request.", {}, 400);
  const { sub: subId, device } = body;
  const vendor = body.vendor ?? null;

  const sub = await env.DB.prepare("SELECT * FROM subs WHERE id = ?").bind(subId).first();
  if (!sub) return fail("unknown", "Subscription not found. Enter your key again.");
  if (sub.revoked) return fail("revoked", "This subscription has been disabled.");
  if (!matches(sub, device, vendor)) {
    return fail("bound_elsewhere", "This subscription is active on another device. Enter your key to move it here.");
  }
  const now = nowS();
  const credit = pauseCredit(sub, now);
  const effective = sub.expires_at + credit.add;
  if (effective <= now) return fail("expired", "Your subscription has expired.", { exp: sub.expires_at });

  const exp = await persistSeen(env, sub, device, vendor, now, readSignExp(body, now), credit, effective);
  return okResponse(env, sub.id, device, exp, now);
}

// Who the subscriber is. The app sends it after it starts, and the owners can see it.
async function profile(request, env) {
  const body = await readJson(request);
  if (!body || !validIds(body, true)) return fail("bad_request", "Bad request.", {}, 400);
  const discordId = String(body.discordId ?? "");
  const name = String(body.globalName ? `${body.globalName} (@${body.username})` : `@${body.username}`).slice(0, 120);
  if (!/^\d{5,25}$/.test(discordId) || typeof body.username !== "string" || body.username.length === 0 || body.username.length > 64) {
    return fail("bad_request", "Bad request.", {}, 400);
  }
  const sub = await env.DB.prepare("SELECT * FROM subs WHERE id = ?").bind(body.sub).first();
  if (!sub || sub.revoked || !matches(sub, body.device, body.vendor ?? null)) return fail("unknown", "Not found.", {}, 403);
  await env.DB.prepare("UPDATE subs SET discord_id = ?, discord_name = ?, updated_at = ? WHERE id = ?").bind(discordId, name, nowS(), sub.id).run();
  return json({ ok: true });
}

// The subscribers with their days left, for a subscription that came from an owner key
async function ownerUsers(request, env) {
  const body = await readJson(request);
  if (!body || !validIds(body, true)) return fail("bad_request", "Bad request.", {}, 400);
  const now = nowS();
  const me = await env.DB.prepare("SELECT * FROM subs WHERE id = ?").bind(body.sub).first();
  if (!me || me.revoked || !me.owner || me.expires_at <= now || !matches(me, body.device, body.vendor ?? null)) {
    return fail("forbidden", "Not allowed.", {}, 403);
  }
  const rows = await env.DB.prepare(
    `SELECT id, discord_id, discord_name, expires_at, last_seen, revoked, owner, created_at
       FROM subs ORDER BY revoked ASC, expires_at ASC LIMIT 300`,
  ).all();
  return json({
    ok: true,
    now,
    users: rows.results.map((r) => ({
      ref: r.id.slice(0, 8),
      discordId: r.discord_id,
      name: r.discord_name,
      daysLeft: Math.max(0, Math.ceil((r.expires_at - now) / SECONDS_PER_DAY)),
      expiresAt: r.expires_at,
      lastSeen: r.last_seen,
      createdAt: r.created_at,
      revoked: !!r.revoked,
      owner: !!r.owner,
    })),
  });
}

// ---------- admin ----------

async function lookupKey(env, rawKey) {
  const normalized = normalizeKey(rawKey || "");
  if (normalized.length !== KEY_LENGTH) return null;
  const hash = await sha256hex(normalized);
  const key = await env.DB.prepare("SELECT * FROM keys WHERE key_hash = ?").bind(hash).first();
  return key ? { hash, key } : null;
}

async function admin(request, env, url) {
  const expected = "Bearer " + (env.ADMIN_TOKEN || "");
  if (!env.ADMIN_TOKEN || !safeEqual(request.headers.get("authorization") || "", expected)) {
    return fail("unauthorized", "Unauthorized.", {}, 401);
  }
  const now = nowS();

  if (url.pathname === "/admin/stats") {
    const keys = await env.DB.prepare("SELECT status, COUNT(*) AS n FROM keys GROUP BY status").all();
    const active = await env.DB.prepare("SELECT COUNT(*) AS n FROM subs WHERE revoked = 0 AND expires_at > ?").bind(now).first();
    const total = await env.DB.prepare("SELECT COUNT(*) AS n FROM subs").first();
    return json({ ok: true, keys: Object.fromEntries(keys.results.map((r) => [r.status, r.n])), active_subs: active.n, total_subs: total.n });
  }

  const body = request.method === "POST" ? await readJson(request) : null;
  if (!body) return fail("bad_request", "POST a JSON body.", {}, 400);
  const found = await lookupKey(env, body.key);
  if (!found) return fail("not_found", "No such key.", {}, 404);
  const { hash, key } = found;
  const sub = key.sub_id ? await env.DB.prepare("SELECT * FROM subs WHERE id = ?").bind(key.sub_id).first() : null;

  if (url.pathname === "/admin/lookup") {
    return json({
      ok: true,
      key: { status: key.status, days: key.days, batch: key.batch, note: key.note, owner: !!key.owner, used_at: key.used_at },
      sub: sub && {
        id: sub.id,
        expires_at: sub.expires_at,
        days_left: Math.max(0, Math.ceil((sub.expires_at - now) / SECONDS_PER_DAY)),
        rebinds: sub.rebinds,
        revoked: !!sub.revoked,
        owner: !!sub.owner,
        discord: sub.discord_name,
        last_seen: sub.last_seen,
        last_seen_iso: sub.last_seen ? new Date(sub.last_seen * 1000).toISOString() : null,
        signing_ends_iso: sub.sign_exp ? new Date(sub.sign_exp * 1000).toISOString() : null,
        credit_days: { signing_expired: +((sub.credit_known || 0) / SECONDS_PER_DAY).toFixed(2), unexplained: +((sub.credit_unknown || 0) / SECONDS_PER_DAY).toFixed(2) },
        device_hint: sub.device_id.slice(0, 8),
      },
    });
  }
  if (url.pathname === "/admin/revoke") {
    await env.DB.prepare("UPDATE keys SET status = 'revoked' WHERE key_hash = ?").bind(hash).run();
    if (sub) await env.DB.prepare("UPDATE subs SET revoked = 1, updated_at = ? WHERE id = ?").bind(now, sub.id).run();
    return json({ ok: true, message: "Revoked" + (sub ? " (the subscription it belongs to too)." : ".") });
  }
  if (url.pathname === "/admin/unrevoke") {
    await env.DB.prepare("UPDATE keys SET status = ? WHERE key_hash = ?").bind(sub ? "used" : "unused", hash).run();
    if (sub) await env.DB.prepare("UPDATE subs SET revoked = 0, updated_at = ? WHERE id = ?").bind(now, sub.id).run();
    return json({ ok: true, message: "Restored." });
  }
  if (url.pathname === "/admin/extend") {
    const days = Number(body.days);
    if (!sub || !Number.isFinite(days) || days === 0 || Math.abs(days) > 3650) return fail("bad_request", "Needs a used key and a number of days.", {}, 400);
    const exp = Math.max(now, sub.expires_at) + Math.trunc(days) * SECONDS_PER_DAY;
    await env.DB.prepare("UPDATE subs SET expires_at = ?, updated_at = ? WHERE id = ?").bind(exp, now, sub.id).run();
    return json({ ok: true, exp, days_left: Math.max(0, Math.ceil((exp - now) / SECONDS_PER_DAY)) });
  }
  if (url.pathname === "/admin/note") {
    await env.DB.prepare("UPDATE keys SET note = ? WHERE key_hash = ?").bind(String(body.note || "").slice(0, 200), hash).run();
    return json({ ok: true });
  }
  return fail("not_found", "Not found.", {}, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (request.method === "GET" && url.pathname === "/") return json({ ok: true, service: "cncord-license" });
      if (url.pathname.startsWith("/admin/")) return await admin(request, env, url);
      if (request.method !== "POST") return fail("bad_request", "POST only.", {}, 405);
      if (url.pathname === "/v1/activate") return await activate(request, env);
      if (url.pathname === "/v1/check") return await check(request, env);
      if (url.pathname === "/v1/profile") return await profile(request, env);
      if (url.pathname === "/v1/owner/users") return await ownerUsers(request, env);
      if (url.pathname.startsWith("/v1/referral/")) {
        if (!referralEnabled(env)) return fail("not_found", "Not found.", {}, 404);
        if (url.pathname === "/v1/referral/code") return await referralCode(request, env);
        if (url.pathname === "/v1/referral/progress") return await referralProgress(request, env);
        if (url.pathname === "/v1/referral/claim") return await referralClaim(request, env);
        if (url.pathname === "/v1/referral/redeem") return await referralRedeem(request, env);
        return fail("not_found", "Not found.", {}, 404);
      }
      return fail("not_found", "Not found.", {}, 404);
    } catch (error) {
      console.error(error && error.stack ? error.stack : String(error));
      return fail("server_error", "Server error.", {}, 500);
    }
  },
};
