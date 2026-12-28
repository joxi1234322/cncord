// Referral feature: share Cncord with friends; when 3 distinct people install + activate
// with your code, your subscription gets +5 days, once. See REFERRAL.md.
//
// Everything here is behind env.REFERRAL_ENABLED ("1" or "true"). With the flag absent/off
// the routes 404 and /v1/activate ignores referralCode completely, so the existing license
// flow is untouched (and the referral tables do not even need to exist yet).
//
// Auth follows the existing pattern (profile/ownerUsers): {sub, device, vendor} must match a
// non-revoked subscription. No new credential is introduced; the referral code itself is a
// public share code, never a credential.

const SECONDS_PER_DAY = 86400;
export const REFERRAL_MILESTONE = 3;        // distinct activated friends needed
export const REFERRAL_REWARD_DAYS = 5;      // days granted to the referrer, once
const CODE_LENGTH = 16;                     // 16 chars x 5 bits = 80 bits, unguessable
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // same 32 symbols as license keys (no I, L, O, U)
const REDEEM_WINDOW = 7 * SECONDS_PER_DAY;  // /redeem only for subscriptions created this recently
const RATE_LIMIT_FAILS = 20;                // failed referral attempts per IP per window (same as activate)
const RATE_WINDOW = 3600;

const enc = new TextEncoder();
const nowS = () => Math.floor(Date.now() / 1000);

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}
const fail = (error, message, extra = {}, status = 200) => json({ ok: false, error, message, ...extra }, status);

async function sha256hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function referralEnabled(env) {
  const v = String(env.REFERRAL_ENABLED ?? "").trim().toLowerCase();
  return v === "1" || v === "true";
}

// Same normalization as license keys: upper case, strip punctuation, O -> 0, I/L -> 1.
export function normalizeReferralCode(input) {
  return String(input ?? "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
}

export function formatReferralCode(code) {
  return code.match(/.{4}/g).join("-");
}

export function generateReferralCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH));
  let s = "";
  for (const b of bytes) s += ALPHABET[b & 31]; // 256 divisible by 32: uniform
  return s;
}

// Only this hash of a friend's device is stored in referral_activations (no raw device id, no PII).
export const deviceHash = (device) => sha256hex("cncord-referral-device-v1:" + device);

// ---------- auth + rate limit (existing patterns) ----------

const ID_RE = /^[A-Za-z0-9-]{8,100}$/;

async function readJson(request) {
  try {
    const body = await request.json();
    return body && typeof body === "object" ? body : null;
  } catch {
    return null;
  }
}

function validIds(body) {
  if (typeof body.device !== "string" || !ID_RE.test(body.device)) return false;
  if (body.vendor != null && (typeof body.vendor !== "string" || !ID_RE.test(body.vendor))) return false;
  if (typeof body.sub !== "string" || !ID_RE.test(body.sub)) return false;
  return true;
}

const matches = (sub, device, vendor) =>
  sub.device_id === device || (vendor != null && sub.vendor_id != null && sub.vendor_id === vendor);

// Returns the caller's subscription row, or null. Same check as /v1/profile.
async function authenticate(env, body) {
  if (!validIds(body)) return null;
  const sub = await env.DB.prepare("SELECT * FROM subs WHERE id = ?").bind(body.sub).first();
  if (!sub || sub.revoked || !matches(sub, body.device, body.vendor ?? null)) return null;
  return sub;
}

// Failed referral attempts per IP, in the existing rl table under its own bucket prefix,
// so referral guessing can never lock anyone out of key activation (and vice versa).
async function ipBucket(request) {
  return "refip:" + (await sha256hex(request.headers.get("CF-Connecting-IP") || "unknown"));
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

// ---------- core logic ----------

async function getOrCreateCode(env, subId, now) {
  const existing = await env.DB.prepare("SELECT * FROM referrals WHERE referrer_sub_id = ?").bind(subId).first();
  if (existing) return existing;
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateReferralCode();
    await env.DB.prepare(
      "INSERT OR IGNORE INTO referrals (code, referrer_sub_id, created_at, disabled) VALUES (?, ?, ?, 0)",
    ).bind(code, subId, now).run();
    // Re-read by owner: wins both the concurrent-create race (same sub) and a code collision (other sub).
    const row = await env.DB.prepare("SELECT * FROM referrals WHERE referrer_sub_id = ?").bind(subId).first();
    if (row) return row;
  }
  return null;
}

async function referralState(env, sub, now) {
  const referral = await env.DB.prepare("SELECT * FROM referrals WHERE referrer_sub_id = ?").bind(sub.id).first();
  const counted = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM referral_activations WHERE referrer_sub_id = ?",
  ).bind(sub.id).first();
  const reward = await env.DB.prepare(
    "SELECT * FROM referral_rewards WHERE referrer_sub_id = ? AND milestone = ?",
  ).bind(sub.id, REFERRAL_MILESTONE).first();
  const count = counted ? counted.n : 0;
  const code = referral && !referral.disabled ? referral.code : null;
  const shareBase = String(env.REFERRAL_SHARE_URL ?? "").trim();
  return {
    enabled: true,
    code,
    code_formatted: code ? formatReferralCode(code) : null,
    share_link: code && shareBase ? shareBase + (shareBase.includes("?") ? "&" : "?") + "ref=" + code : null,
    count,
    needed: REFERRAL_MILESTONE,
    remaining: Math.max(0, REFERRAL_MILESTONE - count),
    reward_days: REFERRAL_REWARD_DAYS,
    reward_status: reward ? "granted" : count >= REFERRAL_MILESTONE ? "ready" : count > 0 ? "in_progress" : "not_started",
    granted_at: reward ? reward.granted_at : null,
    exp: sub.expires_at,
    days_left: Math.max(0, Math.ceil((sub.expires_at - now) / SECONDS_PER_DAY)),
  };
}

// Grants the +5 days if the milestone is reached and not yet granted. Exactly-once and
// race-safe: the reward INSERT (guarded by the count + not-revoked checks, PRIMARY KEY on
// (referrer, milestone)) and the subscription UPDATE run in one atomic D1 batch, and the
// UPDATE only fires when the row that landed carries this request's claim_id. A concurrent
// loser inserts nothing, so its UPDATE matches nothing. Extension is from
// max(now, current end), like /admin/extend, so an expired referrer revives with 5 days.
export async function tryGrantReward(env, referrerSubId, now) {
  const claimId = crypto.randomUUID();
  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO referral_rewards (referrer_sub_id, milestone, days, status, claim_id, granted_at)
       SELECT ?1, ?2, ?3, 'granted', ?4, ?5
        WHERE (SELECT COUNT(*) FROM referral_activations WHERE referrer_sub_id = ?1) >= ?2
          AND EXISTS (SELECT 1 FROM subs WHERE id = ?1 AND revoked = 0)`,
    ).bind(referrerSubId, REFERRAL_MILESTONE, REFERRAL_REWARD_DAYS, claimId, now),
    env.DB.prepare(
      `UPDATE subs SET expires_at = MAX(?1, expires_at) + ?2, updated_at = ?1
        WHERE id = ?3
          AND EXISTS (SELECT 1 FROM referral_rewards
                       WHERE referrer_sub_id = ?3 AND milestone = ?4 AND claim_id = ?5)`,
    ).bind(now, REFERRAL_REWARD_DAYS * SECONDS_PER_DAY, referrerSubId, REFERRAL_MILESTONE, claimId),
  ]);
  return !!(results[0].meta && results[0].meta.changes === 1);
}

// Attributes one newly activated subscription to a referral code. Best-effort by design:
// callers on the activation path must never fail a paid activation because of this.
// Returns {attributed, reason?, granted?}. Reasons are for logs/client copy, not security.
export async function attributeReferral(env, { code, refereeSub, device, vendor, source, now }) {
  const normalized = normalizeReferralCode(code);
  if (normalized.length !== CODE_LENGTH) return { attributed: false, reason: "invalid_code" };

  const referral = await env.DB.prepare("SELECT * FROM referrals WHERE code = ?").bind(normalized).first();
  if (!referral || referral.disabled) return { attributed: false, reason: "invalid_code" };
  if (referral.referrer_sub_id === refereeSub.id) return { attributed: false, reason: "self_referral" };
  if (refereeSub.owner) return { attributed: false, reason: "owner_not_counted" };

  const referrer = await env.DB.prepare("SELECT * FROM subs WHERE id = ?").bind(referral.referrer_sub_id).first();
  if (!referrer || referrer.revoked) return { attributed: false, reason: "referrer_inactive" };
  // Same physical device as the referrer (device or vendor id match) never counts, even
  // under a second subscription/key.
  if (matches(referrer, device, vendor ?? null)) return { attributed: false, reason: "self_referral" };

  const hash = await deviceHash(device);
  const insert = await env.DB.prepare(
    `INSERT OR IGNORE INTO referral_activations (id, referrer_sub_id, referee_sub_id, device_hash, source, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(crypto.randomUUID(), referral.referrer_sub_id, refereeSub.id, hash, source, now).run();
  if (!insert.meta || insert.meta.changes !== 1) {
    // UNIQUE(referee_sub_id) or UNIQUE(device_hash) said no: already counted (for someone).
    return { attributed: false, reason: "already_counted" };
  }
  const granted = await tryGrantReward(env, referral.referrer_sub_id, now);
  return { attributed: true, granted };
}

// ---------- routes (all POST, flag checked by the router in index.js) ----------

// POST /v1/referral/code {sub, device, vendor} -> own code (created on first call) + progress.
// Requires an active subscription: only paying/activated users can invite.
export async function referralCode(request, env) {
  const body = await readJson(request);
  if (!body) return fail("bad_request", "Bad request.", {}, 400);
  const bucket = await ipBucket(request);
  if (!(await rateAllowed(env, bucket))) return fail("rate_limited", "Too many attempts. Try again later.", {}, 429);
  const sub = await authenticate(env, body);
  const now = nowS();
  if (!sub) {
    await rateFail(env, bucket);
    return fail("unknown", "Not found.", {}, 403);
  }
  if (sub.expires_at <= now) return fail("expired", "Your subscription has expired.", { exp: sub.expires_at });
  const row = await getOrCreateCode(env, sub.id, now);
  if (!row) return fail("server_error", "Something went wrong. Contact the seller.", {}, 500);
  if (row.disabled) return fail("referral_disabled", "Referrals are disabled for this account.", {}, 403);
  return json({ ok: true, referral: await referralState(env, sub, now) });
}

// POST /v1/referral/progress {sub, device, vendor} -> count/3 + reward status. Works when
// expired too, so the app can show "your 5 days are ready" after the subscription ends.
export async function referralProgress(request, env) {
  const body = await readJson(request);
  if (!body) return fail("bad_request", "Bad request.", {}, 400);
  const bucket = await ipBucket(request);
  if (!(await rateAllowed(env, bucket))) return fail("rate_limited", "Too many attempts. Try again later.", {}, 429);
  const sub = await authenticate(env, body);
  if (!sub) {
    await rateFail(env, bucket);
    return fail("unknown", "Not found.", {}, 403);
  }
  return json({ ok: true, referral: await referralState(env, sub, nowS()) });
}

// POST /v1/referral/claim {sub, device, vendor} -> idempotent grant. The reward is normally
// granted automatically when the 3rd friend activates; claim is the repair path (and the
// revive path for an expired referrer). After a grant the client calls /v1/check to refresh
// its signed token. Calling claim again never extends twice.
export async function referralClaim(request, env) {
  const body = await readJson(request);
  if (!body) return fail("bad_request", "Bad request.", {}, 400);
  const bucket = await ipBucket(request);
  if (!(await rateAllowed(env, bucket))) return fail("rate_limited", "Too many attempts. Try again later.", {}, 429);
  const sub = await authenticate(env, body);
  if (!sub) {
    await rateFail(env, bucket);
    return fail("unknown", "Not found.", {}, 403);
  }
  const now = nowS();
  const grantedNow = await tryGrantReward(env, sub.id, now);
  const fresh = await env.DB.prepare("SELECT * FROM subs WHERE id = ?").bind(sub.id).first();
  const state = await referralState(env, fresh, now);
  if (state.reward_status !== "granted") {
    return fail("referral_incomplete", `Invite ${state.remaining} more friend(s) to earn ${REFERRAL_REWARD_DAYS} free days.`, { referral: state });
  }
  return json({ ok: true, granted_now: grantedNow, exp: fresh.expires_at, days_left: state.days_left, referral: state });
}

// POST /v1/referral/redeem {sub, device, vendor, referralCode} -> attribute this (new)
// subscription to a friend's code after activation, for clients that cannot collect the
// code on the native activation screen. Only subscriptions created within REDEEM_WINDOW can
// redeem, once ever, so the existing user base cannot be retroactively farmed at launch.
// The preferred path is referralCode on /v1/activate itself.
export async function referralRedeem(request, env) {
  const body = await readJson(request);
  if (!body || typeof body.referralCode !== "string" || body.referralCode.length > 40) {
    return fail("bad_request", "Bad request.", {}, 400);
  }
  const bucket = await ipBucket(request);
  if (!(await rateAllowed(env, bucket))) return fail("rate_limited", "Too many attempts. Try again later.", {}, 429);
  const sub = await authenticate(env, body);
  const now = nowS();
  if (!sub) {
    await rateFail(env, bucket);
    return fail("unknown", "Not found.", {}, 403);
  }
  if (sub.expires_at <= now) return fail("expired", "Your subscription has expired.", { exp: sub.expires_at });
  if (sub.created_at < now - REDEEM_WINDOW) {
    return fail("referral_window_closed", "A referral code can only be added right after your first activation.");
  }
  const result = await attributeReferral(env, {
    code: body.referralCode,
    refereeSub: sub,
    device: body.device,
    vendor: body.vendor ?? null,
    source: "redeem",
    now,
  });
  if (!result.attributed) {
    if (result.reason === "invalid_code") await rateFail(env, bucket);
    const messages = {
      invalid_code: "That referral code isn't valid.",
      self_referral: "You can't use your own referral code.",
      already_counted: "This device has already been counted for a referral.",
      owner_not_counted: "Owner subscriptions don't count as referrals.",
      referrer_inactive: "That referral code isn't active anymore.",
    };
    return fail(result.reason, messages[result.reason] || "That referral code isn't valid.");
  }
  return json({ ok: true, attributed: true });
}
