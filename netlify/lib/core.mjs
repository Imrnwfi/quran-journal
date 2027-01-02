// Shared backend logic for Quran Note.
// Every handler takes a `store` with the Netlify Blobs API (get/setJSON/delete/list),
// so the same code runs on Netlify and in local tests.
import crypto from "node:crypto";

export const TOTAL_PAGES = 604;
export const DEFAULT_TZ = "Asia/Kuala_Lumpur";
const MAX_DOC_BYTES = 1_000_000;
const MIN_PIN = 6;
const MAX_FAILS = 10;
const FAIL_WINDOW_MS = 15 * 60 * 1000;

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });

/* ---------------- validation ---------------- */
const isIso = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
const isPage = (n) => Number.isInteger(n) && n >= 1 && n <= TOTAL_PAGES;

export function validEntry(e) {
  return !!e && typeof e.id === "string" && e.id.length <= 80 && isPage(e.page) && isIso(e.date) &&
    typeof e.ts === "number" && (e.from == null || isPage(e.from)) &&
    (e.note == null || (typeof e.note === "string" && e.note.length <= 2000)) &&
    (e.tag == null || (typeof e.tag === "string" && e.tag.length <= 60));
}
export function validKhatam(k) {
  return !!k && typeof k.id === "string" && k.id.length <= 80 && isIso(k.date) && typeof k.ts === "number" &&
    (k.note == null || (typeof k.note === "string" && k.note.length <= 500)) &&
    (k.letter == null || (typeof k.letter === "string" && k.letter.length <= 3000));
}
// Learning data synced for the owner: tajwid stats per rule and the quiz history.
export function cleanLearn(l) {
  if (!l || typeof l !== "object") return undefined;
  const tj = {};
  if (l.tj && typeof l.tj === "object") {
    for (const [k, v] of Object.entries(l.tj).slice(0, 40)) {
      if (!/^[a-z0-9_]{1,30}$/.test(k) || !v || typeof v !== "object") continue;
      const n = Math.min(1e5, Math.max(0, Math.floor(+v.n || 0))), r = Math.min(n, Math.max(0, Math.floor(+v.r || 0)));
      const h = Array.isArray(v.h) ? v.h.slice(-10).map((x) => (x ? 1 : 0)) : [];
      tj[k] = { n, r, h };
    }
  }
  const log = [];
  if (Array.isArray(l.log)) {
    for (const x of l.log.slice(0, 300)) {
      if (!x) continue;
      if (["asma", "kata", "sirah", "hadis"].includes(x.k)) {
        const ts = Math.floor(+x.ts), id = String(x.id || "");
        if (!(ts > 0) || !/^[a-z0-9_-]{1,30}$/.test(id)) continue;
        const it = { k: x.k, id, ts, ok: !!x.ok, pick: typeof x.pick === "string" && /^[a-z0-9_-]{1,30}$/.test(x.pick) ? x.pick : null };
        if (x.h) it.h = 1;
        log.push(it); continue;
      }
      if (!["surah", "tajwid", "makna"].includes(x.k)) continue;
      const s = Math.floor(+x.s), a = Math.floor(+x.a), ts = Math.floor(+x.ts);
      if (!(s >= 1 && s <= 114 && a >= 1 && a <= 286 && ts > 0)) continue;
      const it = { k: x.k, s, a, ts, ok: !!x.ok };
      if (x.h) it.h = 1;
      if (x.p != null) { const pg = Math.floor(+x.p); if (pg >= 1 && pg <= 604) it.p = pg; }
      if (typeof x.rule === "string" && /^[a-z0-9_]{1,30}$/.test(x.rule)) it.rule = x.rule;
      if (x.pick === null || x.pick === undefined) it.pick = null;
      else if (typeof x.pick === "number" && x.pick >= 1 && x.pick <= 114) it.pick = Math.floor(x.pick);
      else if (typeof x.pick === "string" && /^[a-z0-9_:]{1,30}$/.test(x.pick)) it.pick = x.pick;
      log.push(it);
    }
  }
  const out = { tj, log };
  if (Array.isArray(l.notes)) {
    const notes = [];
    for (const x of l.notes.slice(0, 400)) {
      if (!x || typeof x.id !== "string" || !/^[a-z0-9-]{4,40}$/.test(x.id)) continue;
      const s = Math.floor(+x.s), a = Math.floor(+x.a), ts = Math.floor(+x.ts);
      if (!(s >= 1 && s <= 114 && a >= 1 && a <= 286 && ts > 0)) continue;
      if (x.del) { notes.push({ id: x.id, s, a, ts, del: 1 }); continue; }
      const t = String(x.t || "").replace(/[\u0000-\u0008\u000b-\u001f]/g, "").slice(0, 1000);
      const c = Math.floor(+x.c);
      if (t.trim()) notes.push({ id: x.id, s, a, ts, t, ...(c > 0 ? { c } : {}) });
    }
    out.notes = notes;
  }
  if (l.zk && typeof l.zk === "object" && !Array.isArray(l.zk)) {
    const zk = {};
    for (const [d, day] of Object.entries(l.zk).slice(-60)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !day || typeof day !== "object") continue;
      const o = {};
      for (const [k, v] of Object.entries(day).slice(0, 30)) {
        if (!/^_?[a-z0-9]{1,20}$/.test(k)) continue;
        if (k[0] === "_") { if (Array.isArray(v)) { const a = [...new Set(v.filter((x) => typeof x === "string" && /^[a-z0-9]{1,12}$/.test(x)))].slice(0, 10); if (a.length) o[k] = a; } }
        else { const n = Math.floor(+v); if (n > 0) o[k] = Math.min(1e6, n); }
      }
      if (Object.keys(o).length) zk[d] = o;
    }
    out.zk = zk;
  }
  if (l.tz && typeof l.tz === "object" && !Array.isArray(l.tz)) {
    const okId = (x) => typeof x === "string" && /^[a-z0-9_-]{1,24}$/.test(x), okD = (x) => typeof x === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x);
    const t = { r: {}, a: {}, s: [] };
    if (l.tz.r && typeof l.tz.r === "object") for (const [k, v] of Object.entries(l.tz.r).slice(0, 400)) if (okId(k) && okD(v)) t.r[k] = v;
    if (l.tz.a && typeof l.tz.a === "object") for (const [k, v] of Object.entries(l.tz.a).slice(-60)) if (okD(k) && Array.isArray(v)) { const ids = [...new Set(v.filter(okId))].slice(0, 10); if (ids.length) t.a[k] = ids; }
    if (Array.isArray(l.tz.s)) t.s = [...new Set(l.tz.s.filter(okId))].slice(0, 100);
    out.tz = t;
  }
  // Group memberships follow the account: the family challenge (f) and the tazkirah group (t).
  // g: null means the member left; an invalid g is dropped so it can never erase a group on another phone.
  if (l.grp && typeof l.grp === "object" && !Array.isArray(l.grp)) {
    const ts = (v) => Math.max(0, Math.min(1e13, Math.floor(+v || 0))), grp = {}, f = l.grp.f, t = l.grp.t;
    if (f && typeof f === "object") {
      const g = f.g;
      if (g === null) grp.f = { ts: ts(f.ts), g: null };
      else if (g && typeof g === "object" && /^[A-Z0-9]{6}$/.test(g.code) && /^[a-z0-9]{8,24}$/.test(g.id) && typeof g.key === "string" && /^[a-z0-9]{16,64}$/.test(g.key))
        grp.f = { ts: ts(f.ts), g: { code: g.code, id: g.id, key: g.key, name: cleanName(g.name) } };
    }
    if (t && typeof t === "object") {
      const g = t.g;
      if (g === null) grp.t = { ts: ts(t.ts), g: null };
      else if (g && typeof g === "object" && /^[A-HJ-NP-Z2-9]{8}$/.test(g.code) && typeof g.me === "string" && /^[a-z0-9]{8,32}$/.test(g.me))
        grp.t = { ts: ts(t.ts), g: { code: g.code, me: g.me, myName: cleanName(g.myName), name: String(g.name || "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 40) } };
    }
    if (grp.f || grp.t) out.grp = grp;
  }
  if (Array.isArray(l.sfav)) out.sfav = [...new Set(l.sfav.map((n) => Math.floor(+n)).filter((n) => n >= 1 && n <= 114))].slice(0, 114);
  return out;
}
export function cleanName(v) { return String(v || "").replace(/[\u0000-\u001f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 30); }
// Profile: an app-made picture ("k:c"), the starting page, khatams before the app, and a daily goal.
export function cleanAv(v) { return typeof v === "string" && /^[a-z]{3,12}:[0-9a-f]{6}$/.test(v) ? v : ""; }
export function cleanProf(p) {
  if (!p || typeof p !== "object") return null;
  const o = {};
  if (cleanAv(p.av)) o.av = p.av;
  if (p.start && Number.isInteger(p.start.page) && p.start.page >= 0 && p.start.page <= 604 && typeof p.start.ts === "number" && isIso(p.start.date)) o.start = { page: p.start.page, ts: p.start.ts, date: p.start.date };
  if (Number.isInteger(p.prior) && p.prior >= 0 && p.prior <= 999) o.prior = p.prior;
  if ([2, 5, 10, 20].includes(p.goal)) o.goal = p.goal;
  if (typeof p.avShare === "boolean") o.avShare = p.avShare;
  return Object.keys(o).length ? o : null;
}
export function cleanDoc(doc) {
  if (!doc || typeof doc !== "object") return null;
  const { entries, khatams } = doc;
  if (!Array.isArray(entries) || !entries.every(validEntry)) return null;
  if (!Array.isArray(khatams) || !khatams.every(validKhatam)) return null;
  const del = doc.deleted || {};
  const ids = (a) => (Array.isArray(a) ? a.filter((x) => typeof x === "string").slice(-5000) : []);
  const s = doc.settings || {};
  return {
    entries: entries.map(({ id, page, from, note, date, ts, tag }) => ({ id, page, from: from ?? null, note: note || "", date, ts, ...(tag ? { tag } : {}) })),
    khatams: khatams.map(({ id, date, note, ts, letter }) => ({ id, date, note: note || "", ts, ...(typeof letter === "string" ? { letter } : {}) })),
    deleted: { entries: ids(del.entries), khatams: ids(del.khatams) },
    settings: {
      targetDate: isIso(s.targetDate) ? s.targetDate : "",
      tz: typeof s.tz === "string" && s.tz.length < 64 ? s.tz : DEFAULT_TZ,
      reminderMode: s.reminderMode === "fixed" ? "fixed" : "smart",
      weeklyReport: s.weeklyReport !== false,
      name: cleanName(s.name),
      ...(cleanProf(s.prof) ? { prof: cleanProf(s.prof) } : {}),
    },
    ...(doc.learn !== undefined ? { learn: cleanLearn(doc.learn) } : {}),
  };
}

/* ---------------- auth ---------------- */
function scrypt(pin, salt) {
  return crypto.scryptSync(pin, Buffer.from(salt, "hex"), 32).toString("hex");
}
function tokenFor(auth) {
  return crypto.createHmac("sha256", Buffer.from(auth.secret, "hex")).update("owner-v1").digest("hex");
}
function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
// Owner sessions (2026-12-11): every device that signs in gets its own token, so one device can be signed out
// without changing the PIN. The old shared token (tokenFor) still works until "sign out all other devices".
const OWN_SESS_DAYS = 400;
const cleanDev = (v) => String(v || "").replace(/[\u0000-\u001f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 48);
const shaHex = (v) => crypto.createHash("sha256").update(String(v)).digest("hex");
async function ownerSession(store, auth, dev, now = Date.now()) {
  const token = crypto.randomBytes(32).toString("hex"), h = shaHex(token);
  await store.setJSON(`own/s/${h}`, { exp: now + OWN_SESS_DAYS * 86400e3, dev: cleanDev(dev), created: now, seen: now });
  auth.sess = [...(auth.sess || []).filter((x) => x !== h), h].slice(-30);
  await store.setJSON("auth", auth);
  return token;
}
export async function ownerAuth(req, store, now = Date.now()) {
  const m = (req.headers.get("authorization") || "").match(/^Bearer\s+([a-f0-9]{64})$/i);
  if (!m) return null;
  const auth = await store.get("auth", { type: "json" });
  if (!auth) return null;
  if (!auth.noLegacy && safeEq(m[1], tokenFor(auth))) return { auth, legacy: true };
  const h = shaHex(m[1]);
  if (!(auth.sess || []).includes(h)) return null;
  const s = await store.get(`own/s/${h}`, { type: "json" });
  if (!s || s.exp < now) return null;
  if (now - (s.seen || 0) > 3600e3) { s.seen = now; await store.setJSON(`own/s/${h}`, s); }
  return { auth, h, s };
}
export async function isOwner(req, store) {
  return !!(await ownerAuth(req, store));
}
async function listSessions(store, hashes, prefix, cur) {
  const out = [];
  for (const h of hashes || []) {
    const s = await store.get(prefix + h, { type: "json" });
    if (s) out.push({ id: h.slice(0, 12), dev: s.dev || "", created: s.created || 0, seen: s.seen || s.created || 0, current: h === cur });
  }
  return out.sort((a, b) => (b.current - a.current) || b.seen - a.seen);
}

export async function handleAuth(req, store) {
  if (req.method === "GET") {
    const auth = await store.get("auth", { type: "json" });
    const ok = auth ? await isOwner(req, store) : false;
    return json({ hasOwner: !!auth, valid: ok });
  }
  if (req.method !== "POST") return json({ error: "method" }, 405);
  let body;
  try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  if (["devices", "revoke", "revoke-others", "logout", "session"].includes(body.mode)) {
    const oa = await ownerAuth(req, store);
    if (!oa) return json({ error: "unauthorized" }, 401);
    const a = oa.auth;
    if (body.mode === "session") return json({ token: oa.legacy ? await ownerSession(store, a, body.dev) : null });
    if (body.mode === "devices") return json({ devices: await listSessions(store, a.sess, "own/s/", oa.h), legacy: !a.noLegacy && !oa.legacy ? 1 : 0 });
    if (body.mode === "logout") {
      if (oa.h) { await store.delete(`own/s/${oa.h}`); a.sess = (a.sess || []).filter((x) => x !== oa.h); await store.setJSON("auth", a); }
      return json({ ok: true });
    }
    if (body.mode === "revoke") {
      const h = (a.sess || []).find((x) => x.slice(0, 12) === String(body.id || ""));
      if (!h || h === oa.h) return json({ error: "not_found" }, 404);
      await store.delete(`own/s/${h}`); a.sess = a.sess.filter((x) => x !== h); await store.setJSON("auth", a);
      return json({ ok: true });
    }
    // revoke-others: keep only this device, and retire the old shared token for good.
    let token = null, keep = oa.h;
    if (oa.legacy) { token = await ownerSession(store, a, body.dev); keep = shaHex(token); }
    for (const h of a.sess || []) if (h !== keep) await store.delete(`own/s/${h}`);
    a.sess = [keep]; a.noLegacy = true; a.secret = crypto.randomBytes(32).toString("hex");
    await store.setJSON("auth", a);
    return json({ ok: true, token });
  }
  const pin = typeof body.pin === "string" ? body.pin : "";
  const auth = await store.get("auth", { type: "json" });

  if (body.mode === "claim") {
    if (auth) return json({ error: "already_claimed" }, 409);
    if (pin.length < MIN_PIN || pin.length > 64) return json({ error: "pin_too_short" }, 400);
    const salt = crypto.randomBytes(16).toString("hex");
    const created = { salt, hash: scrypt(pin, salt), secret: crypto.randomBytes(32).toString("hex"), createdAt: Date.now() };
    created.noLegacy = true;
    await store.setJSON("auth", created);
    return json({ token: await ownerSession(store, created, body.dev) });
  }

  if (!auth) return json({ error: "no_owner" }, 404);
  const now = Date.now();
  const fails = ((await store.get("auth-fails", { type: "json" })) || { times: [] }).times.filter((t) => now - t < FAIL_WINDOW_MS);
  if (fails.length >= MAX_FAILS) return json({ error: "too_many_attempts" }, 429);
  if (!safeEq(scrypt(pin, auth.salt), auth.hash)) {
    await store.setJSON("auth-fails", { times: [...fails, now] });
    return json({ error: "wrong_pin", left: MAX_FAILS - fails.length - 1 }, 401);
  }
  if (fails.length) await store.setJSON("auth-fails", { times: [] });
  return json({ token: await ownerSession(store, auth, body.dev) });
}

/* ---------------- journal ---------------- */
export async function handleJournal(req, store) {
  const current = (await store.get("journal", { type: "json" })) || null;
  if (req.method === "GET") {
    const auth = await store.get("auth", { type: "json" });
    let doc = current ? current.doc : null;
    // Khatam time-capsule letters are private: only the owner gets them.
    // Visitors see the journal's shape, not its private words: no reflections, life events, khatam notes or letters.
    const redacted = !!doc && !(await isOwner(req, store));
    if (redacted) {
      const { learn, ...rest } = doc;
      doc = { ...rest, entries: doc.entries.map(({ note, tag, ...e }) => ({ ...e, note: "" })), khatams: doc.khatams.map(({ letter, note, ...k }) => ({ ...k, note: "" })) };
    }
    return json({ doc, version: current ? current.version : 0, hasOwner: !!auth, ...(redacted ? { redacted: true } : {}) });
  }
  if (req.method !== "PUT") return json({ error: "method" }, 405);
  if (!(await isOwner(req, store))) return json({ error: "unauthorized" }, 401);
  const raw = await req.text();
  if (raw.length > MAX_DOC_BYTES) return json({ error: "too_large" }, 413);
  let body;
  try { body = JSON.parse(raw); } catch { return json({ error: "bad_json" }, 400); }
  const version = current ? current.version : 0;
  if (body.baseVersion !== version) return json({ error: "conflict", doc: current ? current.doc : null, version }, 409);
  const doc = cleanDoc(body.doc);
  if (!doc) return json({ error: "invalid_doc" }, 400);
  // A client that never received a letter (older app, or fetched without the owner token) must not erase it.
  if (current && current.doc) {
    const prev = new Map(current.doc.khatams.map((k) => [k.id, k]));
    doc.khatams = doc.khatams.map((k) => (k.letter === undefined && prev.get(k.id)?.letter ? { ...k, letter: prev.get(k.id).letter } : k));
    if (doc.learn === undefined && current.doc.learn) doc.learn = current.doc.learn;
    else if (doc.learn && !doc.learn.grp && current.doc.learn && current.doc.learn.grp) doc.learn.grp = current.doc.learn.grp;
  }
  const next = { doc, version: version + 1, updatedAt: Date.now() };
  await store.setJSON("journal", next);
  return json({ version: next.version });
}

/* ---------------- push ---------------- */
export async function vapidKeys(store, webpush) {
  let keys = await store.get("vapid", { type: "json" });
  if (!keys) {
    keys = webpush.generateVAPIDKeys();
    await store.setJSON("vapid", keys);
  }
  return keys;
}
const subKey = (endpoint) => "subs/" + crypto.createHash("sha256").update(endpoint).digest("hex").slice(0, 40);

function validSub(s) {
  return !!s && typeof s.endpoint === "string" && /^https:\/\//.test(s.endpoint) && s.endpoint.length < 1000 &&
    s.keys && typeof s.keys.p256dh === "string" && typeof s.keys.auth === "string";
}

export async function sendToAll(store, webpush, payload) {
  const keys = await vapidKeys(store, webpush);
  webpush.setVapidDetails("mailto:noreply@quran-journal.app", keys.publicKey, keys.privateKey);
  const { blobs } = await store.list({ prefix: "subs/" });
  let sent = 0, removed = 0, failed = 0;
  for (const b of blobs) {
    const sub = await store.get(b.key, { type: "json" });
    if (!sub) continue;
    try {
      await webpush.sendNotification(sub, JSON.stringify(payload), { TTL: 6 * 3600, urgency: "normal" });
      sent++;
    } catch (err) {
      if (err && (err.statusCode === 404 || err.statusCode === 410)) { await store.delete(b.key); removed++; }
      else failed++;
    }
  }
  return { sent, removed, failed };
}

export async function handlePush(req, store, webpush) {
  if (req.method === "GET") {
    const keys = await vapidKeys(store, webpush);
    return json({ publicKey: keys.publicKey });
  }
  if (!(await isOwner(req, store))) return json({ error: "unauthorized" }, 401);
  let body;
  try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  if (req.method === "POST" && body.action === "test") {
    const r = await sendToAll(store, webpush, {
      title: "Quran Note", body: "Notifikasi berfungsi ✓ Peringatan akan dihantar jam 7 malam jika belum membaca.", url: "/",
    });
    return json(r);
  }
  if (req.method === "POST") {
    if (!validSub(body.subscription)) return json({ error: "invalid_subscription" }, 400);
    const { endpoint, keys } = body.subscription;
    await store.setJSON(subKey(endpoint), { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } });
    return json({ ok: true });
  }
  if (req.method === "DELETE") {
    if (typeof body.endpoint !== "string") return json({ error: "invalid" }, 400);
    await store.delete(subKey(body.endpoint));
    return json({ ok: true });
  }
  return json({ error: "method" }, 405);
}

/* ---------------- daily reminder ---------------- */
export function localDate(date, tz) {
  // en-CA gives YYYY-MM-DD
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

export function localHour(date, tz) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(date);
  const h = Number(parts.find((p) => p.type === "hour").value), m = Number(parts.find((p) => p.type === "minute").value);
  return h + m / 60;
}
// "Smart" reminder hour: one hour after the owner's usual logging time (median of the last 30 same-day logs).
// Needs at least 5 such logs; otherwise null. Clamped to 8:00–22:00.
export function smartHour(entries, tz) {
  const samples = entries
    .filter((e) => typeof e.ts === "number" && !String(e.id || "").startsWith("seed-") && localDate(new Date(e.ts), tz) === e.date)
    .sort((a, b) => b.ts - a.ts).slice(0, 30)
    .map((e) => localHour(new Date(e.ts), tz))
    .sort((a, b) => a - b);
  if (samples.length < 5) return null;
  const median = samples[Math.floor(samples.length / 2)];
  return Math.min(22, Math.max(8, Math.floor(median) + 1));
}
export function reminderHour(doc) {
  const tz = doc.settings?.tz || DEFAULT_TZ;
  if (doc.settings?.reminderMode === "fixed") return 19;
  return smartHour(doc.entries, tz) ?? 19;
}

export async function runReminder(store, webpush, now = new Date()) {
  const current = await store.get("journal", { type: "json" });
  if (!current || !current.doc) return { skipped: "no_data" };
  const tz = current.doc.settings?.tz || DEFAULT_TZ;
  const today = localDate(now, tz);
  if (current.doc.entries.some((e) => e.date === today)) return { skipped: "already_read", today };
  const hour = reminderHour(current.doc);
  if (localHour(now, tz) < hour) return { skipped: "not_yet", today, hour };
  const log = (await store.get("reminder-log", { type: "json" })) || {};
  if (log.lastSent === today) return { skipped: "already_sent", today };
  const last = [...current.doc.entries].sort((a, b) => (a.date === b.date ? b.ts - a.ts : b.date.localeCompare(a.date)))[0];
  const next = last ? Math.min(last.page + 1, TOTAL_PAGES) : 1;
  const result = await sendToAll(store, webpush, {
    title: "Quran Note 🌙",
    body: `${current.doc.settings?.name ? `${current.doc.settings.name}, hari` : "Hari"} ini belum dicatat lagi. Sambung dari muka surat ${next} — sedikit pun tak apa.`,
    url: "/?action=log",
  });
  await store.setJSON("reminder-log", { lastSent: today, at: now.toISOString(), ...result });
  return { today, ...result };
}

/* ---------------- reminders for every user (one record per device) ----------------
 * rs/<hash(endpoint)> = { sub, tz, lang, daily: hour|null, waqiah: hour|null, mulk: hour|null,
 *                         lastRead: "YYYY-MM-DD", done: { "56": date, "67": date }, sent: { daily, waqiah, mulk }, upd }
 * The device sends its own smart hour (worked out from its log) and its last reading day,
 * so the server never needs the journal itself. */
const rsKey = (endpoint) => "rs/" + crypto.createHash("sha256").update(endpoint).digest("hex").slice(0, 40);
const okHour = (h, lo = 0, hi = 23) => (Number.isInteger(h) && h >= lo && h <= hi ? h : null);
const okDate = (d) => (typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null);
function okTz(tz) { try { if (typeof tz === "string" && tz.length < 60) { new Intl.DateTimeFormat("en", { timeZone: tz }); return tz; } } catch {} return DEFAULT_TZ; }
function cleanDone(d) { const o = {}; if (d && typeof d === "object") for (const k of ["56", "67"]) if (okDate(d[k])) o[k] = d[k]; return o; }
const RS_TEXT = {
  ms: {
    daily: { title: "Quran Note 🌙", body: "Hari ini belum dicatat lagi. Sedikit pun tak apa.", url: "/?action=log" },
    waqiah: { title: "Al-Waqi'ah pagi ini 🌅", body: "Luangkan beberapa minit untuk Surah Al-Waqi'ah. Tekan untuk baca.", url: "/?surah=56" },
    mulk: { title: "Al-Mulk sebelum tidur 🌙", body: "Surah Al-Mulk, 30 ayat. Tekan untuk baca.", url: "/?surah=67" },
    test: { title: "Quran Note", body: "Notifikasi berfungsi ✓", url: "/" },
    fast: { title: "Puasa sunat esok 🌙", body: (l) => `Esok: ${l}. Jangan lupa niat dan bersahur.`, url: "/" },
    yasin: { title: "Malam Jumaat 🌙", body: "Malam ini malam Jumaat. Jom baca Surah Yasin.", url: "/?surah=36" },
    jumaat: { title: "Petang Jumaat ✨", body: "Sejam sebelum Maghrib: antara waktu yang diharapkan doa dimakbulkan.", url: "/?action=doa-jumaat" },
    night: { title: "Sepertiga malam terakhir ✨", body: "Waktu yang baik untuk tahajjud, istighfar dan berdoa.", url: "/?action=doa-night" },
    dazan: { title: (p) => `Waktu doa mustajab · ${p} 🤲`, body: "Antara azan dan iqamah: doa pada waktu ini tidak ditolak. Tekan untuk doa cadangan.", url: "/?action=doa-azan" },
    dbuka: { title: "Hampir berbuka 🌙", body: "10 minit lagi Maghrib. Doa orang berpuasa hingga dia berbuka tidak ditolak.", url: "/?action=doa-buka" },
    darafah: { title: "Hari Arafah ✨", body: "Sebaik-baik doa ialah doa hari Arafah. Luangkan masa untuk berdoa hari ini.", url: "/?action=doa-arafah" },
    dqadr: { title: "Malam terakhir Ramadan 🌙", body: "Carilah Lailatul Qadar. Perbanyakkan doa: Allahumma innaka 'afuwwun tuhibbul 'afwa fa'fu 'anni.", url: "/?action=doa-qadr" },
    zkprd: { title: "Zikir & doa selepas solat 🤲", body: (p) => `Selepas ${p}: zikir, kemudian berdoa. Doa selepas solat fardu antara yang paling didengar.`, url: "/?action=doa-fardu" },
    zkpr: { title: "Zikir selepas solat 📿", body: (p) => `Selepas ${p}: Tasbih 33, Tahmid 33, Takbir 33 dan tahlil.`, url: "/?action=zikir-solat" },
    zkev: { title: "Masa untuk berzikir 📿", body: "Sasaran zikir hari ini belum capai. Sambung sedikit?", url: "/?action=zikir" },
    zksl: { title: "Zikir sebelum tidur 🌙", body: "Ayat Kursi, 3 Qul, dan Tasbih 33 · Tahmid 33 · Takbir 34.", url: "/?action=zikir-tidur" },
    zkjm: { title: "Perbanyakkan selawat ✨", body: "Malam dan hari Jumaat: perbanyakkan selawat ke atas Nabi ﷺ.", url: "/?action=zikir-selawat" },
    prayers: { fajr: "Subuh", dhuhr: "Zohor", asr: "Asar", maghrib: "Maghrib", isha: "Isyak" },
    az: { title: (p, n) => `Azan ${p} dalam ${n} minit 🕌`, body: (t, z) => `${t} · ${z}. Masa untuk bersiap dan berwuduk.`, url: "/?action=solat" },
    azj: { title: (p, n) => `Solat Jumaat dalam ${n} minit 🕌`, body: (t) => `Azan Zohor ${t}. Bersiap ke masjid; jangan lupa baca Al-Kahfi.`, url: "/?action=solat" },
    aznow: { title: (p) => `Sudah masuk waktu ${p}`, body: (t, z) => `${t} · ${z}`, url: "/?action=solat" },
    ampm: (h) => (h < 12 ? "pagi" : h < 14 ? "tengah hari" : h < 19 ? "petang" : "malam"),
    labels: { isnin: "puasa sunat Isnin", khamis: "puasa sunat Khamis", bidh: "puasa Ayyamul Bidh", arafah: "puasa Hari Arafah", tasua: "puasa Tasu'a (9 Muharam)", asyura: "puasa Asyura (10 Muharam)" },
  },
  en: {
    daily: { title: "Quran Note 🌙", body: "Nothing logged yet today. A little is fine.", url: "/?action=log" },
    waqiah: { title: "Al-Waqi'ah this morning 🌅", body: "Take a few minutes for Surah Al-Waqi'ah. Tap to read.", url: "/?surah=56" },
    mulk: { title: "Al-Mulk before sleep 🌙", body: "Surah Al-Mulk, 30 verses. Tap to read.", url: "/?surah=67" },
    test: { title: "Quran Note", body: "Notifications work ✓", url: "/" },
    fast: { title: "Sunnah fast tomorrow 🌙", body: (l) => `Tomorrow: ${l}. Remember your intention and suhoor.`, url: "/" },
    yasin: { title: "Friday night 🌙", body: "Tonight is the night before Friday. Let's read Surah Yasin.", url: "/?surah=36" },
    jumaat: { title: "Friday afternoon ✨", body: "The hour before Maghrib: a time hoped for answered prayers.", url: "/?action=doa-jumaat" },
    night: { title: "Last third of the night ✨", body: "A good time for tahajjud, seeking forgiveness and du'a.", url: "/?action=doa-night" },
    dazan: { title: (p) => `A time for answered du'a · ${p} 🤲`, body: "Between the adhan and the iqamah: du'a at this time is not rejected. Tap for a suggested du'a.", url: "/?action=doa-azan" },
    dbuka: { title: "Almost time to break your fast 🌙", body: "Maghrib in 10 minutes. The du'a of a fasting person until they break their fast is not rejected.", url: "/?action=doa-buka" },
    darafah: { title: "Day of Arafah ✨", body: "The best du'a is the du'a of the Day of Arafah. Make time for du'a today.", url: "/?action=doa-arafah" },
    dqadr: { title: "Last nights of Ramadan 🌙", body: "Seek Laylat al-Qadr. Say often: Allahumma innaka 'afuwwun tuhibbul 'afwa fa'fu 'anni.", url: "/?action=doa-qadr" },
    zkprd: { title: "Dhikr & du'a after prayer 🤲", body: (p) => `After ${p}: dhikr, then make du'a. Du'a after the obligatory prayers is among the most heard.`, url: "/?action=doa-fardu" },
    zkpr: { title: "After-prayer dhikr 📿", body: (p) => `After ${p}: Tasbih 33, Tahmid 33, Takbir 33 and the tahlil.`, url: "/?action=zikir-solat" },
    zkev: { title: "Time for dhikr 📿", body: "Today's dhikr targets aren't met yet. Carry on a little?", url: "/?action=zikir" },
    zksl: { title: "Dhikr before sleep 🌙", body: "Ayat al-Kursi, the 3 Quls, and Tasbih 33 · Tahmid 33 · Takbir 34.", url: "/?action=zikir-tidur" },
    zkjm: { title: "Send abundant salawat ✨", body: "Thursday night and Friday: send abundant blessings upon the Prophet ﷺ.", url: "/?action=zikir-selawat" },
    prayers: { fajr: "Fajr", dhuhr: "Dhuhr", asr: "Asr", maghrib: "Maghrib", isha: "Isha" },
    az: { title: (p, n) => `${p} adhan in ${n} minutes 🕌`, body: (t, z) => `${t} · ${z}. Time to get ready and make wudu.`, url: "/?action=solat" },
    azj: { title: (p, n) => `Friday prayer in ${n} minutes 🕌`, body: (t) => `Dhuhr adhan ${t}. Get ready for the mosque, and read Al-Kahf.`, url: "/?action=solat" },
    aznow: { title: (p) => `It's time for ${p}`, body: (t, z) => `${t} · ${z}`, url: "/?action=solat" },
    ampm: (h) => (h < 12 ? "am" : "pm"),
    labels: { isnin: "Monday fast", khamis: "Thursday fast", bidh: "the White Days fast", arafah: "the Day of Arafah fast", tasua: "Tasu'a fast (9 Muharram)", asyura: "Ashura fast (10 Muharram)" },
  },
};
// Du'a events (breaking the fast, Day of Arafah, last nights of Ramadan) go out from the 5-minute check, so they arrive on time.
const DUA_EV = ["dbuka", "darafah", "dqadr"];
const hasDuaEv = (rec) => Array.isArray(rec.ev) && rec.ev.some((e) => DUA_EV.includes(e.k));
const EV_KINDS = ["fast", "yasin", "jumaat", "night", ...DUA_EV], EV_LABELS = ["isnin", "khamis", "bidh", "arafah", "tasua", "asyura"];
// Timed events worked out on the device (sunnah fasts, Friday-night Yasin, Friday afternoon, last third of the night).
function cleanEvents(list, now) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const e of list.slice(0, 200)) {
    const t = Math.floor(+(e && e.t));
    if (!(t > now - 86400000 && t < now + 50 * 86400000) || !EV_KINDS.includes(e.k)) continue;
    const it = { t, k: e.k };
    if (e.k === "fast") { const x = Array.isArray(e.x) ? [...new Set(e.x.filter((v) => EV_LABELS.includes(v)))] : []; if (!x.length) continue; it.x = x; }
    out.push(it);
  }
  return out.sort((a, b) => a.t - b.t);
}
const ZK_PR = ["fajr", "dhuhr", "asr", "maghrib", "isha"];
// Zikir reminder settings sent by the device: after-prayer times (local minutes), every-N-hours nudge, before-sleep hour, Friday salawat.
export function cleanZk(z) {
  if (!z || typeof z !== "object") return null;
  const pr = (Array.isArray(z.pr) ? z.pr.slice(0, 5) : []).filter((x) => Array.isArray(x) && ZK_PR.includes(x[0]) && Number.isInteger(x[1]) && x[1] >= 0 && x[1] < 1440).map((x) => [x[0], x[1]]);
  const ev = [2, 3, 4].includes(z.ev) ? z.ev : 0, sl = okHour(z.sl, 20, 23), jm = !!z.jm;
  const mg = Number.isInteger(z.mg) && z.mg >= 900 && z.mg <= 1300 ? z.mg : 1155;
  if (!pr.length && !ev && sl == null && !jm) return null;
  return { pr, ev, sl, jm, mg, dd: okDate(z.dd), du: !!z.du };
}
export async function handleRemind(req, store, webpush, now = Date.now()) {
  if (req.method === "GET") {
    const keys = await vapidKeys(store, webpush);
    return json({ publicKey: keys.publicKey });
  }
  let body;
  try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  if (!body || typeof body !== "object") return json({ error: "bad_json" }, 400);
  if (req.method === "DELETE") {
    if (typeof body.endpoint !== "string" || body.endpoint.length > 1000) return json({ error: "invalid" }, 400);
    await store.delete(rsKey(body.endpoint));
    return json({ ok: true });
  }
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const rl = await rateLimit(req, store, "remind", 60, 10 * 60 * 1000, now); if (rl) return rl;
  if (body.action === "test") {
    const rl2 = await rateLimit(req, store, "remind-test", 5, 60 * 60 * 1000, now); if (rl2) return rl2;
    const rec = typeof body.endpoint === "string" ? await store.get(rsKey(body.endpoint), { type: "json" }) : null;
    if (!rec) return json({ error: "not_found" }, 404);
    const keys = await vapidKeys(store, webpush);
    webpush.setVapidDetails("mailto:noreply@quran-journal.app", keys.publicKey, keys.privateKey);
    try { await webpush.sendNotification(rec.sub, JSON.stringify({ ...RS_TEXT[rec.lang === "en" ? "en" : "ms"].test, tag: "test" }), { TTL: 600 }); return json({ ok: true, sent: 1 }); }
    catch { return json({ error: "send_failed" }, 502); }
  }
  if (!validSub(body.subscription)) return json({ error: "invalid_subscription" }, 400);
  const { endpoint, keys } = body.subscription;
  const old = (await store.get(rsKey(endpoint), { type: "json" })) || {};
  const rec = {
    sub: { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } },
    tz: okTz(body.tz), lang: body.lang === "en" ? "en" : "ms",
    daily: okHour(body.daily, 5, 23), waqiah: okHour(body.waqiah, 4, 11), mulk: okHour(body.mulk, 18, 23),
    lastRead: okDate(body.lastRead) || old.lastRead || null,
    done: { ...cleanDone(old.done), ...cleanDone(body.done) },
    sent: old.sent && typeof old.sent === "object" ? old.sent : {},
    ev: cleanEvents(body.ev, now), sentEv: Array.isArray(old.sentEv) ? old.sentEv.slice(-60) : [],
    zk: cleanZk(body.zk), zsent: old.zsent && typeof old.zsent === "object" ? old.zsent : {}, az: cleanAzan(body.az), du: cleanDua(body.du),
    uz: okDate(body.uz) || null,
    upd: now,
  };
  const off = rec.daily == null && rec.waqiah == null && rec.mulk == null && !rec.ev.length && !rec.zk && !rec.az && !rec.du;
  await azIndex(store, rsKey(endpoint), !off && !!(rec.az || rec.du || hasDuaEv(rec)));
  if (off) { await store.delete(rsKey(endpoint)); return json({ ok: true, off: true }); }
  await store.setJSON(rsKey(endpoint), rec);
  return json({ ok: true });
}
// Which reminders are due for one device right now (each is sent at most once a day, and not late into the day).
export function dueReminders(rec, now = new Date()) {
  const tz = okTz(rec.tz), today = localDate(now, tz), h = Math.floor(localHour(now, tz)), sent = rec.sent || {}, done = rec.done || {};
  const due = [];
  const quiet = !!rec.uz && today <= rec.uz; // reading reminders paused (period mode) until this date
  if (!quiet && rec.daily != null && rec.lastRead !== today && sent.daily !== today && h >= rec.daily && h <= 23) due.push("daily");
  if (!quiet && rec.waqiah != null && done["56"] !== today && sent.waqiah !== today && h >= rec.waqiah && h < 12) due.push("waqiah");
  if (!quiet && rec.mulk != null && done["67"] !== today && sent.mulk !== today && h >= rec.mulk && h <= 23) due.push("mulk");
  const t = now.getTime(), sentEv = rec.sentEv || [];
  const events = (rec.ev || []).filter((e) => !DUA_EV.includes(e.k) && e.t <= t && t - e.t <= 90 * 60000 && !sentEv.includes(e.t));
  const zk = [], z = rec.zk, zs = rec.zsent || {};
  if (z) {
    const m = Math.round(localHour(now, tz) * 60), dow = new Date(today + "T00:00:00Z").getUTCDay();
    for (const [p, at] of z.pr || []) if (m >= at && m - at <= 90 && zs["p_" + p] !== today) zk.push({ k: z.du ? "zkprd" : "zkpr", key: "p_" + p, v: today, x: p });
    if (z.ev && z.dd !== today && h >= 8 && h <= 22 && (h - 8) % z.ev === 0 && zs.ev !== `${today}T${h}`) zk.push({ k: "zkev", key: "ev", v: `${today}T${h}` });
    if (z.sl != null && h >= z.sl && zs.sl !== today) zk.push({ k: "zksl", key: "sl", v: today });
    const jThu = dow === 4 && m >= z.mg + 30 && m - (z.mg + 30) <= 150, jFri = dow === 5 && h >= 8 && h < 12;
    if (z.jm && (jThu || jFri) && zs.jm !== today) zk.push({ k: "zkjm", key: "jm", v: today });
  }
  return { today, due, events, zk };
}
export async function runDeviceReminders(store, webpush, now = new Date()) {
  const { blobs } = await store.list({ prefix: "rs/" });
  if (!blobs.length) return { devices: 0 };
  const keys = await vapidKeys(store, webpush);
  webpush.setVapidDetails("mailto:noreply@quran-journal.app", keys.publicKey, keys.privateKey);
  let sent = 0, removed = 0, failed = 0;
  const one = async (b) => {
    const rec = await store.get(b.key, { type: "json" });
    if (!rec || !rec.sub) return;
    if (now.getTime() - (rec.upd || 0) > 180 * 86400000) { await store.delete(b.key); removed++; return; } // device gone quiet for 6 months
    const { today, due, events, zk } = dueReminders(rec, now);
    if (!due.length && !events.length && !zk.length) return;
    const text = RS_TEXT[rec.lang === "en" ? "en" : "ms"];
    rec.sent = { ...(rec.sent || {}) };
    rec.sentEv = [...(rec.sentEv || [])];
    for (const e of events) {
      const tx = text[e.k], body = typeof tx.body === "function" ? tx.body((e.x || []).map((k) => text.labels[k]).join(" & ")) : tx.body;
      try {
        await webpush.sendNotification(rec.sub, JSON.stringify({ title: tx.title, body, url: tx.url, tag: e.k }), { TTL: 2 * 3600, urgency: "normal" });
        sent++; rec.sentEv.push(e.t);
      } catch (err) {
        if (err && (err.statusCode === 404 || err.statusCode === 410)) { await store.delete(b.key); removed++; return; }
        failed++;
      }
    }
    rec.sentEv = rec.sentEv.slice(-60);
    rec.zsent = { ...(rec.zsent || {}) };
    for (const e of zk) {
      const tx = text[e.k], body = typeof tx.body === "function" ? tx.body(text.prayers[e.x] || "") : tx.body;
      try {
        await webpush.sendNotification(rec.sub, JSON.stringify({ title: tx.title, body, url: tx.url, tag: e.k }), { TTL: 2 * 3600, urgency: "normal" });
        sent++; rec.zsent[e.key] = e.v;
      } catch (err) {
        if (err && (err.statusCode === 404 || err.statusCode === 410)) { await store.delete(b.key); removed++; return; }
        failed++;
      }
    }
    for (const k of due) {
      try {
        await webpush.sendNotification(rec.sub, JSON.stringify({ ...text[k], tag: k }), { TTL: 3 * 3600, urgency: "normal" });
        sent++; rec.sent[k] = today;
      } catch (err) {
        if (err && (err.statusCode === 404 || err.statusCode === 410)) { await store.delete(b.key); removed++; return; }
        failed++;
      }
    }
    await store.setJSON(b.key, rec);
  };
  for (let i = 0; i < blobs.length; i += 10) await Promise.all(blobs.slice(i, i + 10).map(one));
  return { devices: blobs.length, sent, removed, failed };
}

/* ---------------- prayer times (JAKIM e-Solat) ---------------- */
const MONTHS = { jan: 1, feb: 2, mar: 3, mac: 3, apr: 4, may: 5, mei: 5, jun: 6, jul: 7, aug: 8, ogo: 8, ogos: 8, sep: 9, oct: 10, okt: 10, nov: 11, dec: 12, dis: 12 };
const pad = (n) => String(n).padStart(2, "0");
function esolatDate(s) {
  // "14-Nov-2026" (or Malay month abbreviations) -> "2026-11-14"; already-ISO passes through
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = String(s).match(/^(\d{1,2})-([A-Za-z]+)-(\d{4})$/);
  if (!m) return null;
  const mon = MONTHS[m[2].toLowerCase()] || MONTHS[m[2].toLowerCase().slice(0, 3)];
  return mon ? `${m[3]}-${pad(mon)}-${pad(m[1])}` : null;
}
const hm = (t) => { const m = String(t || "").match(/^(\d{1,2}):(\d{2})/); return m ? `${pad(m[1])}:${m[2]}` : null; };

export function parseEsolat(json) {
  const list = json && Array.isArray(json.prayerTime) ? json.prayerTime : null;
  if (!list || !list.length) return null;
  const days = list.map((d) => ({
    date: esolatDate(d.date), hijri: typeof d.hijri === "string" ? d.hijri : null,
    imsak: hm(d.imsak), fajr: hm(d.fajr), syuruk: hm(d.syuruk), dhuhr: hm(d.dhuhr), asr: hm(d.asr), maghrib: hm(d.maghrib), isha: hm(d.isha),
  })).filter((d) => d.date && d.fajr && d.maghrib && d.isha);
  return days.length ? days : null;
}
export function parseWaktuSolatApp(json) {
  // api.waktusolat.app v2 (mirror of JAKIM e-Solat data): unix timestamps per day
  if (!json || !Array.isArray(json.prayers) || !json.year) return null;
  const month = json.month_number || null;
  const t = (u) => (typeof u === "number" ? new Intl.DateTimeFormat("en-GB", { timeZone: DEFAULT_TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(u * 1000)) : null);
  const days = json.prayers.map((p) => {
    const date = month && p.day ? `${json.year}-${pad(month)}-${pad(p.day)}` : (typeof p.fajr === "number" ? localDate(new Date(p.fajr * 1000), DEFAULT_TZ) : null);
    return { date, hijri: typeof p.hijri === "string" ? p.hijri : null, imsak: p.imsak ? t(p.imsak) : null, fajr: t(p.fajr), syuruk: t(p.syuruk), dhuhr: t(p.dhuhr), asr: t(p.asr), maghrib: t(p.maghrib), isha: t(p.isha) };
  }).filter((d) => d.date && d.fajr && d.maghrib && d.isha);
  return days.length ? days : null;
}

const CODE_ABC = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
// Simple per-device limit (by hashed IP) so codes can't be guessed in bulk.
const ipOf = (req) => (req.headers.get("x-nf-client-connection-ip") || req.headers.get("x-forwarded-for") || "anon").split(",")[0].trim().slice(0, 64);
export async function rateLimit(req, store, bucket, max, windowMs, now = Date.now()) {
  const key = `rl/${bucket}/${crypto.createHash("sha256").update(ipOf(req)).digest("hex").slice(0, 24)}`;
  let r = null;
  try { r = await store.get(key, { type: "json" }); } catch (e) {}
  if (!r || !(r.reset > now)) r = { n: 0, reset: now + windowMs };
  r.n++;
  await store.setJSON(key, r);
  return r.n > max ? json({ error: "rate_limited", retryAfter: Math.ceil((r.reset - now) / 1000) }, 429) : null;
}
export async function handleTransfer(req, store, now = Date.now()) {
  const url = new URL(req.url);
  const limited = req.method === "POST" ? await rateLimit(req, store, "xfer-make", 10, 3600e3, now) : await rateLimit(req, store, "xfer-get", 20, 3600e3, now);
  if (limited) return limited;
  if (req.method === "POST") {
    let body; try { body = await req.json(); } catch (e) { return json({ error: "bad_json" }, 400); }
    const data = body && body.data;
    const raw = JSON.stringify(data || null);
    if (!data || !Array.isArray(data.entries) || raw.length > 400000) return json({ error: "invalid" }, 400);
    if (!data.entries.every(validEntry) || !(data.khatams || []).every(validKhatam)) return json({ error: "invalid" }, 400);
    let code = "";
    for (let i = 0; i < 8; i++) code += CODE_ABC[crypto.getRandomValues(new Uint8Array(1))[0] % CODE_ABC.length];
    const exp = now + 24 * 3600 * 1000;
    await store.setJSON(`transfer/${code}`, { data, exp });
    return json({ code, exp });
  }
  if (req.method === "GET") {
    const code = String(url.searchParams.get("code") || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (code.length !== 8) return json({ error: "bad_code" }, 400);
    const item = await store.get(`transfer/${code}`, { type: "json" });
    if (!item || item.exp < now) { if (item) await store.delete(`transfer/${code}`); return json({ error: "not_found" }, 404); }
    await store.delete(`transfer/${code}`); // one use only
    return json({ data: item.data });
  }
  return json({ error: "method" }, 405);
}

// Family challenge: a small group that sees each member's pages this week. Only names + weekly totals are shared.
const GROUP_MAX = 15;
const hashKey = (k) => crypto.createHash("sha256").update(String(k)).digest("hex");
const gName = (v, n = 30) => String(v || "").replace(/[\u0000-\u001f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, n);
const isWeek = (w) => typeof w === "string" && /^\d{4}-\d{2}-\d{2}$/.test(w);
// Weekly family totals for the streak, the 6-week chart, badges and "khatam together".
// cum grows by what each week adds, so it survives the 26-week trim; leaving members never lower a past week.
function recordWeek(g, week) {
  if (!isWeek(week)) return;
  const t = g.members.reduce((s, m) => s + (m.week === week ? m.pages || 0 : 0), 0);
  const all = g.members.length >= 2 && g.members.every((m) => m.week === week && m.pages > 0);
  g.hist = g.hist && typeof g.hist === "object" ? g.hist : {};
  const old = g.hist[week] ? g.hist[week].t || 0 : 0;
  g.cum = Math.max(0, (g.cum || 0) + t - old);
  g.hist[week] = { t, g: g.goal || 0, a: all || (g.hist[week] && g.hist[week].a) ? 1 : 0 };
  const keys = Object.keys(g.hist).sort();
  for (const k of keys.slice(0, Math.max(0, keys.length - 26))) delete g.hist[k];
}
const ownerOf = (g) => g.owner || (g.members[0] && g.members[0].id) || null;
function publicGroup(g) {
  return { name: g.name, goal: g.goal, created: g.created, owner: g.owner || (g.members[0] && g.members[0].id) || null, pic: g.pic || null, hist: g.hist || {}, cum: g.cum || 0, members: g.members.map(({ key, ...m }) => m) };
}
export async function handleGroup(req, store, now = Date.now()) {
  const url = new URL(req.url);
  const norm = (c) => String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (req.method === "GET") {
    const limited = await rateLimit(req, store, "group-get", 120, 3600e3, now);
    if (limited) return limited;
    const code = norm(url.searchParams.get("code"));
    if (code.length !== 6) return json({ error: "bad_code" }, 400);
    const g = await store.get(`group/${code}`, { type: "json" });
    return g ? json({ code, group: publicGroup(g) }) : json({ error: "not_found" }, 404);
  }
  if (req.method !== "POST") return json({ error: "method" }, 405);
  let b; try { b = await req.json(); } catch (e) { return json({ error: "bad_json" }, 400); }
  const me = b && b.me;
  const id = me && /^[a-z0-9]{8,24}$/.test(me.id) ? me.id : null;
  const key = me && typeof me.key === "string" && me.key.length >= 16 && me.key.length <= 64 ? me.key : null;
  if (!id || !key) return json({ error: "bad_member" }, 400);
  const name = gName(me.name) || "—";
  const stats = (m) => {
    if (isWeek(b.week)) { m.week = b.week; m.pages = Math.max(0, Math.min(5000, Math.floor(+b.pages || 0))); m.days = Math.max(0, Math.min(7, Math.floor(+b.days || 0))); if (b.mask !== undefined) m.mask = Math.max(0, Math.min(127, Math.floor(+b.mask || 0))); else delete m.mask; }
    m.name = name; m.ts = now;
    if (me.av !== undefined) { const av = cleanAv(me.av); if (av) m.av = av; else delete m.av; }
    return m;
  };
  if (b.op === "create" || b.op === "join") {
    const limited = await rateLimit(req, store, "group-" + b.op, b.op === "create" ? 10 : 20, 3600e3, now);
    if (limited) return limited;
  }
  if (b.op === "create") {
    let code = "";
    for (let t = 0; t < 5; t++) {
      code = ""; for (let i = 0; i < 6; i++) code += CODE_ABC[crypto.getRandomValues(new Uint8Array(1))[0] % CODE_ABC.length];
      if (!(await store.get(`group/${code}`, { type: "json" }))) break;
    }
    const g = { name: gName(b.name, 40) || "Keluarga", goal: Math.max(0, Math.min(5000, Math.floor(+b.goal || 0))), created: now, owner: id, members: [stats({ id, key: hashKey(key) })] };
    recordWeek(g, b.week);
    await store.setJSON(`group/${code}`, g);
    return json({ code, group: publicGroup(g) });
  }
  const code = norm(b.code);
  if (code.length !== 6) return json({ error: "bad_code" }, 400);
  const g = await store.get(`group/${code}`, { type: "json" });
  if (!g) return json({ error: "not_found" }, 404);
  const i = g.members.findIndex((m) => m.id === id);
  const mine = i >= 0 && g.members[i].key === hashKey(key);
  if (i >= 0 && !mine) return json({ error: "forbidden" }, 403);
  if (b.op === "join" || b.op === "update") {
    if (i < 0) {
      if (b.op === "update") return json({ error: "not_member" }, 403);
      if (g.members.length >= GROUP_MAX) return json({ error: "full" }, 409);
      g.members.push(stats({ id, key: hashKey(key) }));
    } else stats(g.members[i]);
    // Only the leader (the creator, or whoever took over) changes the goal; older apps may still send one.
    if (b.goal !== undefined && i >= 0 && ownerOf(g) === id) g.goal = Math.max(0, Math.min(5000, Math.floor(+b.goal || 0)));
    recordWeek(g, b.week);
  } else if (b.op === "rename" || b.op === "kick" || b.op === "pic") {
    if (!mine) return json({ error: "not_member" }, 403);
    if (ownerOf(g) !== id) return json({ error: "not_owner" }, 403);
    if (b.op === "rename") g.name = gName(b.groupName, 40) || g.name;
    else if (b.op === "pic") {
      const p = b.pic;
      g.pic = p && typeof p === "object" && /^[a-z]{3,10}$/.test(p.k) && /^[a-z]{3,10}$/.test(p.c || "asal") ? { k: p.k, c: p.c || "asal" } : null;
    } else {
      const t = g.members.findIndex((m) => m.id === b.target);
      if (t < 0 || g.members[t].id === id) return json({ error: "bad_target" }, 400);
      g.members.splice(t, 1);
    }
  } else if (b.op === "leave") {
    const lead = ownerOf(g);
    if (i >= 0) g.members.splice(i, 1);
    if (!g.members.length) { await store.delete(`group/${code}`); return json({ code, group: null }); }
    if (lead === id) g.owner = g.members[0].id; // leadership passes to the longest-standing member
  } else return json({ error: "op" }, 400);
  await store.setJSON(`group/${code}`, g);
  return json({ code, group: publicGroup(g) });
}

// Feedback from users (error in a text, suggestion, problem). Anyone can send; only the owner can read or delete.
const FB_KINDS = ["teks", "cadangan", "masalah", "lain"];
export async function handleFeedback(req, store, now = Date.now()) {
  const url = new URL(req.url);
  if (req.method === "POST") {
    const limited = await rateLimit(req, store, "feedback", 5, 3600e3, now);
    if (limited) return limited;
    let b; try { b = await req.json(); } catch (e) { return json({ error: "bad_json" }, 400); }
    const clip = (v, n) => String(v || "").replace(/[\u0000-\u0008\u000b-\u001f<>]/g, "").trim().slice(0, n);
    const msg = clip(b && b.msg, 1000);
    if (!b || !FB_KINDS.includes(b.kind) || msg.length < 3) return json({ error: "invalid" }, 400);
    const item = { id: now.toString(36) + crypto.randomBytes(3).toString("hex"), ts: now, kind: b.kind, msg, name: clip(b.name, 40), ctx: clip(b.ctx, 80), ver: clip(b.ver, 12), lang: b.lang === "en" ? "en" : "ms" };
    const all = (await store.get("feedback/all", { type: "json" })) || [];
    await store.setJSON("feedback/all", [item, ...all].slice(0, 300));
    return json({ ok: true });
  }
  if (!(await isOwner(req, store))) return json({ error: "forbidden" }, 403);
  const all = (await store.get("feedback/all", { type: "json" })) || [];
  if (req.method === "GET") return json({ items: all });
  if (req.method === "DELETE") {
    const id = String(url.searchParams.get("id") || "");
    const left = id === "all" ? [] : all.filter((x) => x.id !== id);
    await store.setJSON("feedback/all", left);
    return json({ items: left });
  }
  return json({ error: "method" }, 405);
}

/* ---------------- automatic error reports (no personal data) ----------------
   errlog/all = [{ id, m, s, n, first, last, v: { vernum: n }, p: { a|i|d: n }, c: { tab: n }, l: { ms|en: n }, w }] grouped by message + source.
   No IP, no user id, no text the user typed: only the error message, file:line of our own code, app version, platform and tab. */
export async function handleErrLog(req, store, now = Date.now()) {
  const url = new URL(req.url);
  if (req.method === "POST") {
    const limited = await rateLimit(req, store, "errlog", 20, 86400e3, now);
    if (limited) return limited;
    let b; try { b = await req.json(); } catch (e) { return json({ error: "bad_json" }, 400); }
    const clip = (v, n) => String(v || "").replace(/[\u0000-\u001f<>]/g, " ").trim().slice(0, n);
    const m = clip(b && b.m, 200), s = clip(b && b.s, 200);
    if (m.length < 2) return json({ error: "invalid" }, 400);
    const v = Number.isInteger(b.v) && b.v > 0 && b.v < 100000 ? String(b.v) : "?", p = ["a", "i", "d"].includes(b.p) ? b.p : "?";
    const c = /^[a-z0-9_-]{1,24}$/i.test(String(b.c || "")) ? String(b.c) : "-", l = b.l === "en" ? "en" : "ms";
    const id = crypto.createHash("sha1").update(m + "|" + s.replace(/:\d+:\d+/g, "")).digest("hex").slice(0, 12);
    const all = (await store.get("errlog/all", { type: "json" })) || [];
    let it = all.find((x) => x.id === id);
    if (!it) { it = { id, m, s, n: 0, first: now, last: now, v: {}, p: {}, c: {}, l: {} }; all.unshift(it); }
    const cap = (o, k) => { if (k in o || Object.keys(o).length < 20) o[k] = (o[k] || 0) + 1; };
    it.n += 1; it.last = now; it.s = s || it.s; cap(it.v, v); cap(it.p, p); cap(it.c, c); cap(it.l, l);
    all.sort((x, y) => y.last - x.last);
    await store.setJSON("errlog/all", all.slice(0, 120));
    return json({ ok: true });
  }
  if (!(await isOwner(req, store))) return json({ error: "forbidden" }, 403);
  const all = (await store.get("errlog/all", { type: "json" })) || [];
  if (req.method === "GET") return json({ items: all });
  if (req.method === "DELETE") {
    const id = String(url.searchParams.get("id") || "");
    const left = id === "all" ? [] : all.filter((x) => x.id !== id);
    await store.setJSON("errlog/all", left);
    return json({ items: left });
  }
  return json({ error: "method" }, 405);
}

/* ---------------- move to a new address: one-time snapshot of this phone's app data ---------------- */
const MIG_KEY_RE = /^(quran-journal|qn-|quran-note)[a-z0-9_.:-]{0,60}$/i;
export async function handleMigrate(req, store, now = Date.now()) {
  const url = new URL(req.url);
  const h = (c) => `mig/${crypto.createHash("sha256").update(String(c)).digest("hex")}`;
  if (req.method === "POST") {
    const limited = await rateLimit(req, store, "mig-make", 10, 3600e3, now);
    if (limited) return limited;
    const raw = await req.text();
    if (raw.length > 3000000) return json({ error: "too_large" }, 413);
    let b; try { b = JSON.parse(raw); } catch (e) { return json({ error: "bad_json" }, 400); }
    const snap = b && b.snap;
    if (!snap || typeof snap !== "object" || Array.isArray(snap)) return json({ error: "invalid" }, 400);
    const keys = Object.keys(snap);
    if (!keys.length || keys.length > 400 || !keys.every((k) => MIG_KEY_RE.test(k) && typeof snap[k] === "string")) return json({ error: "invalid" }, 400);
    let code = "";
    for (let i = 0; i < 24; i++) code += CODE_ABC[crypto.getRandomValues(new Uint8Array(1))[0] % CODE_ABC.length];
    await store.setJSON(h(code), { snap, exp: now + 24 * 3600e3 });
    return json({ code });
  }
  if (req.method === "GET") {
    const limited = await rateLimit(req, store, "mig-get", 30, 3600e3, now);
    if (limited) return limited;
    const code = String(url.searchParams.get("code") || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (code.length !== 24) return json({ error: "bad_code" }, 400);
    const item = await store.get(h(code), { type: "json" });
    if (!item || item.exp < now) { if (item) await store.delete(h(code)); return json({ error: "not_found" }, 404); }
    await store.delete(h(code)); // one use only
    return json({ snap: item.snap });
  }
  return json({ error: "method" }, 405);
}

/* ---------------- anonymous usage counts (on by default, can be turned off) ----------------
   usage/w/<monday> = { w, n, nw, inst, f: { feature: devices }, t: { feature: opens }, v: { build: devices }, l: { ms, en },
     p: { a|i|d: devices }, g: { "01".."16"|"MY"|"X"|"?": devices }, aw: { "0"|"1"|"2"|"4": devices }, vn: { vernum: devices },
     rd, pg, b: { "0"|"1"|"6"|"21": devices }, kh, st7, s: { sub|pag|zoh|asr|mag|isy: entries },
     r: { src: link opens }, rn: { src: new devices }, rn0 }
   No IDs and no IP: each device sends one tally a week (plus one count when it opens a shared link);
   the state comes from Netlify's geo lookup and only its code is counted. */
const usageWeek = (now) => { const d = new Date(now); const wd = (d.getUTCDay() + 6) % 7; d.setUTCDate(d.getUTCDate() - wd); return d.toISOString().slice(0, 10); };
export const USAGE_SRCS = ["ayat", "gambar", "invite", "journal", "sijil", "tahun", "family", "zikir"];
const USAGE_SLOTS = ["sub", "pag", "zoh", "asr", "mag", "isy"];
function geoOf(req, geo) {
  if (geo && typeof geo === "object") return geo;
  try { const h = req.headers.get("x-nf-geo"); return h ? JSON.parse(Buffer.from(h, "base64").toString("utf8")) : null; } catch { return null; }
}
export function usageGeoKey(geo) {
  const c = geo && geo.country && String(geo.country.code || "").toUpperCase();
  if (!c) return "?";
  if (c !== "MY") return "X";
  const s = String((geo.subdivision && geo.subdivision.code) || "").replace(/^MY-/i, "");
  return /^(0[1-9]|1[0-6])$/.test(s) ? s : "MY";
}
const bump = (o, k, by = 1) => { o[k] = (o[k] || 0) + by; };
const intIn = (v, lo, hi) => (Number.isInteger(v) && v >= lo && v <= hi ? v : null);
export async function handleUsage(req, store, now = Date.now(), geo = null) {
  if (req.method === "POST") {
    let b; try { b = await req.json(); } catch (e) { return json({ error: "bad_json" }, 400); }
    const w = usageWeek(now), key = `usage/w/${w}`;
    if (b && typeof b.click === "string") {
      if (!USAGE_SRCS.includes(b.click)) return json({ error: "invalid" }, 400);
      const limited = await rateLimit(req, store, "uclick", 30, 86400e3, now);
      if (limited) return limited;
      const agg = (await store.get(key, { type: "json" })) || { w, n: 0, nw: 0, inst: 0, f: {}, t: {}, v: {}, l: {} };
      agg.r = agg.r || {}; bump(agg.r, b.click);
      await store.setJSON(key, agg);
      return json({ ok: true });
    }
    const limited = await rateLimit(req, store, "usage", 6, 86400e3, now);
    if (limited) return limited;
    const c = b && b.c && typeof b.c === "object" && !Array.isArray(b.c) ? b.c : null;
    if (!c) return json({ error: "invalid" }, 400);
    const ent = Object.entries(c).filter(([k, v]) => /^[a-z0-9_-]{1,24}$/.test(k) && Number.isInteger(v) && v >= 1).slice(0, 60);
    const agg = (await store.get(key, { type: "json" })) || { w, n: 0, nw: 0, inst: 0, f: {}, t: {}, v: {}, l: {} };
    agg.n += 1;
    if (b.nw === 1) agg.nw += 1;
    if (b.inst === 1) agg.inst += 1;
    for (const [k, v] of ent) {
      if (!(k in agg.f) && Object.keys(agg.f).length >= 200) continue;
      agg.f[k] = (agg.f[k] || 0) + 1; agg.t[k] = (agg.t[k] || 0) + Math.min(9999, v);
    }
    const ver = /^[a-f0-9]{1,12}$/.test(String(b.v || "")) ? String(b.v) : "?";
    if (ver in agg.v || Object.keys(agg.v).length < 40) agg.v[ver] = (agg.v[ver] || 0) + 1;
    const lang = b.l === "en" ? "en" : "ms"; agg.l[lang] = (agg.l[lang] || 0) + 1;
    agg.g = agg.g || {}; bump(agg.g, usageGeoKey(geoOf(req, geo)));
    if (["a", "i", "d"].includes(b.p)) { agg.p = agg.p || {}; bump(agg.p, b.p); }
    const vn = intIn(b.vn, 1, 9999);
    if (vn !== null) { agg.vn = agg.vn || {}; if (vn in agg.vn || Object.keys(agg.vn).length < 40) bump(agg.vn, vn); }
    const aw = intIn(b.aw, 0, 52);
    if (aw !== null) {
      agg.aw = agg.aw || {}; bump(agg.aw, aw >= 4 ? "4" : aw >= 2 ? "2" : String(aw));
      if (b.nw === 1) {
        if (USAGE_SRCS.includes(b.src)) { agg.rn = agg.rn || {}; bump(agg.rn, b.src); }
        else agg.rn0 = (agg.rn0 || 0) + 1;
      }
    }
    if (b.rd === 1) {
      const pg = intIn(b.pg, 0, 5000) || 0;
      agg.rd = (agg.rd || 0) + 1; agg.pg = (agg.pg || 0) + pg;
      agg.b = agg.b || {}; bump(agg.b, pg === 0 ? "0" : pg <= 5 ? "1" : pg <= 20 ? "6" : "21");
      agg.kh = (agg.kh || 0) + (intIn(b.kh, 0, 20) || 0);
      if (b.st7 === 1) agg.st7 = (agg.st7 || 0) + 1;
      if (b.s && typeof b.s === "object" && !Array.isArray(b.s)) for (const k of USAGE_SLOTS) {
        const v = intIn(b.s[k], 1, 60);
        if (v) { agg.s = agg.s || {}; bump(agg.s, k, v); }
      }
    }
    await store.setJSON(key, agg);
    return json({ ok: true });
  }
  if (req.method !== "GET") return json({ error: "method" }, 405);
  if (new URL(req.url).searchParams.get("pub") === "1") {
    // public, rounded community count: devices that opened Zikir this or last week (hidden below 50)
    const cur = await store.get(`usage/w/${usageWeek(now)}`, { type: "json" }), prev = await store.get(`usage/w/${usageWeek(now - 7 * 86400e3)}`, { type: "json" });
    const z = Math.max((cur && cur.f && cur.f.zikir) || 0, (prev && prev.f && prev.f.zikir) || 0);
    return json({ zk: z >= 50 ? Math.floor(z / 10) * 10 : null });
  }
  if (!(await isOwner(req, store))) return json({ error: "forbidden" }, 403);
  const weeks = [];
  for (let i = 0; i < 12; i++) {
    const w = usageWeek(now - i * 7 * 86400e3);
    const g = await store.get(`usage/w/${w}`, { type: "json" });
    if (g) weeks.push(g);
  }
  return json({ weeks });
}

/* ---------------- personal accounts (passkey) ----------------
   Anyone can keep their own journal in the cloud, signed in with a passkey (fingerprint / Face ID).
   acct/u/<uid> user · acct/c/<credId> → uid · acct/r/<hash(recovery)> → uid · acct/s/<hash(token)> session · acct/d/<uid> journal */
const sha = (v) => crypto.createHash("sha256").update(String(v)).digest("hex");
const ACCT_SESSION_DAYS = 400;
function recoveryCode() {
  let c = ""; for (let i = 0; i < 16; i++) c += CODE_ABC[crypto.randomBytes(1)[0] % CODE_ABC.length];
  return c.match(/.{4}/g).join("-");
}
const normRecovery = (c) => String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
async function newSession(store, user, now, dev) {
  const token = crypto.randomBytes(32).toString("base64url"), h = sha(token);
  await store.setJSON(`acct/s/${h}`, { uid: user.uid, exp: now + ACCT_SESSION_DAYS * 86400e3, dev: cleanDev(dev), created: now, seen: now });
  user.sess = [...(user.sess || []), h].slice(-20);
  return token;
}
async function acctSession(req, store, now = Date.now()) {
  const m = /^Bearer (.+)$/.exec(req.headers.get("authorization") || "");
  if (!m || m[1].length > 100) return null;
  const s = await store.get(`acct/s/${sha(m[1])}`, { type: "json" });
  if (!s || s.exp < now) return null;
  if (now - (s.seen || 0) > 3600e3) { s.seen = now; await store.setJSON(`acct/s/${sha(m[1])}`, s); }
  const user = await store.get(`acct/u/${s.uid}`, { type: "json" });
  return user ? { user, hash: sha(m[1]) } : null;
}
const acctName = (v) => String(v || "").replace(/[\u0000-\u001f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 40);
export async function handleAccount(req, store, wa, now = Date.now()) {
  if (req.method === "GET" || req.method === "PUT") {
    const ses = await acctSession(req, store, now);
    if (!ses) return json({ error: "unauthorized" }, 401);
    const uid = ses.user.uid, current = (await store.get(`acct/d/${uid}`, { type: "json" })) || null;
    if (req.method === "GET") return json({ doc: current ? current.doc : null, version: current ? current.version : 0, name: ses.user.name, passkeys: ses.user.creds.length });
    const raw = await req.text();
    if (raw.length > MAX_DOC_BYTES) return json({ error: "too_large" }, 413);
    let body; try { body = JSON.parse(raw); } catch { return json({ error: "bad_json" }, 400); }
    const version = current ? current.version : 0;
    if (body.baseVersion !== version) return json({ error: "conflict", doc: current ? current.doc : null, version }, 409);
    const doc = cleanDoc(body.doc);
    if (!doc) return json({ error: "invalid_doc" }, 400);
    if (current && current.doc && doc.learn === undefined && current.doc.learn) doc.learn = current.doc.learn;
    else if (current && current.doc && doc.learn && !doc.learn.grp && current.doc.learn && current.doc.learn.grp) doc.learn.grp = current.doc.learn.grp; // older app without group sync
    await store.setJSON(`acct/d/${uid}`, { doc, version: version + 1, updatedAt: now });
    return json({ version: version + 1 });
  }
  if (req.method !== "POST") return json({ error: "method" }, 405);
  let body; try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  const act = body && body.action;
  if (act === "logout" || act === "delete" || act === "status" || act === "rename" || act === "devices" || act === "revoke" || act === "revoke-others") {
    const ses = await acctSession(req, store, now);
    if (!ses) return json({ error: "unauthorized" }, 401);
    const u = ses.user;
    if (act === "devices") return json({ devices: await listSessions(store, u.sess, "acct/s/", ses.hash) });
    if (act === "revoke") {
      const h = (u.sess || []).find((x) => x.slice(0, 12) === String(body.id || ""));
      if (!h || h === ses.hash) return json({ error: "not_found" }, 404);
      await store.delete(`acct/s/${h}`); u.sess = u.sess.filter((x) => x !== h); await store.setJSON(`acct/u/${u.uid}`, u);
      return json({ ok: true });
    }
    if (act === "revoke-others") {
      for (const h of u.sess || []) if (h !== ses.hash) await store.delete(`acct/s/${h}`);
      u.sess = [ses.hash];
      let recovery = null;
      if (body.rotate) { recovery = recoveryCode(); if (u.rec) await store.delete(`acct/r/${u.rec}`); u.rec = sha(normRecovery(recovery)); await store.setJSON(`acct/r/${u.rec}`, { uid: u.uid }); }
      await store.setJSON(`acct/u/${u.uid}`, u);
      return json({ ok: true, recovery });
    }
    if (act === "status") return json({ name: u.name, passkeys: u.creds.length, created: u.created });
    if (act === "rename") { u.name = acctName(body.name); await store.setJSON(`acct/u/${u.uid}`, u); return json({ ok: true, name: u.name }); }
    if (act === "logout") { await store.delete(`acct/s/${ses.hash}`); u.sess = (u.sess || []).filter((h) => h !== ses.hash); await store.setJSON(`acct/u/${u.uid}`, u); return json({ ok: true }); }
    // delete: the account, its passkeys, recovery code, sessions and cloud journal
    for (const c of u.creds) await store.delete(`acct/c/${sha(c.id)}`);
    for (const h of u.sess || []) await store.delete(`acct/s/${h}`);
    if (u.rec) await store.delete(`acct/r/${u.rec}`);
    await store.delete(`acct/d/${u.uid}`); await store.delete(`acct/u/${u.uid}`);
    return json({ ok: true, deleted: true });
  }
  if (act === "recover") {
    const limited = await rateLimit(req, store, "acct-recover", 10, 3600e3, now);
    if (limited) return limited;
    const code = normRecovery(body.code);
    if (code.length !== 16) return json({ error: "bad_code" }, 400);
    const map = await store.get(`acct/r/${sha(code)}`, { type: "json" });
    const user = map && (await store.get(`acct/u/${map.uid}`, { type: "json" }));
    if (!user) return json({ error: "not_found" }, 404);
    const token = await newSession(store, user, now, body.dev);
    await store.setJSON(`acct/u/${user.uid}`, user);
    return json({ token, name: user.name, passkeys: user.creds.length });
  }
  const rp = rpFrom(req);
  if (!rp) return json({ error: "bad_origin" }, 400);
  if (act === "register-options") {
    const limited = await rateLimit(req, store, "acct-reg", 20, 3600e3, now);
    if (limited) return limited;
    const ses = await acctSession(req, store, now); // signed in: add another passkey to this account
    const uid = ses ? ses.user.uid : crypto.randomBytes(16).toString("hex");
    const name = ses ? ses.user.name : acctName(body.name);
    const options = await wa.generateRegistrationOptions({
      rpName: "Quran Note", rpID: rp.rpID, userName: name || "Jurnal Quran Note", userDisplayName: name || "Jurnal Quran Note",
      userID: new TextEncoder().encode(uid), attestationType: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
      excludeCredentials: ses ? ses.user.creds.map((c) => ({ id: c.id, transports: c.transports })) : [],
    });
    const cid = await putChallenge(store, { type: "acct-reg", challenge: options.challenge, uid, name, add: !!ses });
    return json({ options, cid });
  }
  if (act === "register-verify") {
    const ch = await takeChallenge(store, body.cid, "acct-reg");
    if (!ch) return json({ error: "expired" }, 400);
    let v;
    try { v = await wa.verifyRegistrationResponse({ response: body.response, expectedChallenge: ch.challenge, expectedOrigin: rp.origin, expectedRPID: rp.rpID, requireUserVerification: false }); }
    catch (e) { return json({ error: "verify_failed" }, 400); }
    if (!v.verified || !v.registrationInfo) return json({ error: "verify_failed" }, 400);
    const c = v.registrationInfo.credential;
    const cred = { id: c.id, publicKey: b64u(c.publicKey), counter: c.counter, transports: c.transports || [], createdAt: now, rpID: rp.rpID };
    let user = await store.get(`acct/u/${ch.uid}`, { type: "json" }), recovery = null;
    if (ch.add) {
      const ses = await acctSession(req, store, now);
      if (!ses || ses.user.uid !== ch.uid || !user) return json({ error: "unauthorized" }, 401);
      user.creds = [...user.creds.filter((x) => x.id !== cred.id), cred].slice(-10);
      await store.setJSON(`acct/c/${sha(cred.id)}`, { uid: user.uid });
      await store.setJSON(`acct/u/${user.uid}`, user);
      return json({ ok: true, passkeys: user.creds.length });
    }
    if (user) return json({ error: "exists" }, 409);
    recovery = recoveryCode();
    user = { uid: ch.uid, name: ch.name || "", created: now, creds: [cred], rec: sha(normRecovery(recovery)), sess: [] };
    await store.setJSON(`acct/r/${user.rec}`, { uid: user.uid });
    await store.setJSON(`acct/c/${sha(cred.id)}`, { uid: user.uid });
    const token = await newSession(store, user, now, body.dev);
    await store.setJSON(`acct/u/${user.uid}`, user);
    return json({ token, recovery, name: user.name, passkeys: 1 });
  }
  if (act === "login-options") {
    const limited = await rateLimit(req, store, "acct-login", 60, 3600e3, now);
    if (limited) return limited;
    const options = await wa.generateAuthenticationOptions({ rpID: rp.rpID, userVerification: "preferred" });
    const cid = await putChallenge(store, { type: "acct-auth", challenge: options.challenge });
    return json({ options, cid });
  }
  if (act === "login-verify") {
    const ch = await takeChallenge(store, body.cid, "acct-auth");
    if (!ch) return json({ error: "expired" }, 400);
    const id = body.response && typeof body.response.id === "string" ? body.response.id : "";
    const map = id && (await store.get(`acct/c/${sha(id)}`, { type: "json" }));
    const user = map && (await store.get(`acct/u/${map.uid}`, { type: "json" }));
    const cred = user && user.creds.find((c) => c.id === id);
    if (!cred) return json({ error: "unknown_passkey" }, 401);
    let v;
    try {
      v = await wa.verifyAuthenticationResponse({ response: body.response, expectedChallenge: ch.challenge, expectedOrigin: rp.origin, expectedRPID: rp.rpID, requireUserVerification: false,
        credential: { id: cred.id, publicKey: unb64u(cred.publicKey), counter: cred.counter, transports: cred.transports } });
    } catch (e) { return json({ error: "verify_failed" }, 401); }
    if (!v.verified) return json({ error: "verify_failed" }, 401);
    cred.counter = v.authenticationInfo.newCounter;
    const token = await newSession(store, user, now, body.dev);
    await store.setJSON(`acct/u/${user.uid}`, user);
    return json({ token, name: user.name, passkeys: user.creds.length });
  }
  return json({ error: "action" }, 400);
}

export async function handleSolat(req, store, fetchImpl = fetch, now = new Date()) {
  const url = new URL(req.url);
  const zone = (url.searchParams.get("zone") || "").toUpperCase();
  if (!/^[A-Z]{3}\d{2}$/.test(zone)) return json({ error: "invalid_zone" }, 400);
  const body = await solatDays(store, zone, fetchImpl, now);
  if (!body) return json({ error: "unavailable" }, 502);
  return json(body, 200, { "cache-control": "public, max-age=1800" });
}
// Prayer times for a zone (cached per day): { zone, source, days: [{ date, fajr, dhuhr, asr, maghrib, isha, ... }] } or null
export async function solatDays(store, zone, fetchImpl = fetch, now = new Date()) {
  const today = localDate(now, DEFAULT_TZ);
  const key = `solat/${zone}/${today}`;
  const cached = await store.get(key, { type: "json" });
  if (cached) return cached;

  const get = async (u) => {
    const res = await fetchImpl(u, { headers: { accept: "application/json", "user-agent": "QuranNote/1.0 (+prayer times)" }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error("http " + res.status);
    return res.json();
  };
  let days = null, source = null;
  try {
    days = parseEsolat(await get(`https://www.e-solat.gov.my/index.php?r=esolatApi/takwimsolat&period=week&zone=${zone}`));
    if (days) source = "JAKIM e-Solat (e-solat.gov.my)";
  } catch (e) {}
  if (!days) {
    try {
      days = parseWaktuSolatApp(await get(`https://api.waktusolat.app/v2/solat/${zone}`));
      if (days) source = "waktusolat.app (data JAKIM e-Solat)";
    } catch (e) {}
  }
  if (!days) return null;
  days = days.filter((d) => d.date >= today).slice(0, 8);
  const body = { zone, source, days, fetchedAt: now.toISOString() };
  await store.setJSON(key, body);
  return body;
}

/* ---------------- weekly report (Sunday 9 pm) ---------------- */
// Pages each entry covers (same rule as the app): explicit from–to, otherwise continue from the previous entry; khatam starts a new round.
export function computeSpans(entries, khatams) {
  const ks = [...(khatams || [])].sort((a, b) => (a.date === b.date ? a.ts - b.ts : a.date.localeCompare(b.date)));
  const after = (e, k) => (e.date !== k.date ? e.date > k.date : e.ts > k.ts);
  const asc = [...entries].sort((a, b) => (a.date === b.date ? a.ts - b.ts : a.date.localeCompare(b.date)));
  const spans = {}; let ki = 0, prev = 0;
  for (const e of asc) {
    while (ki < ks.length && after(e, ks[ki])) { ki++; prev = 0; }
    let start = e.from ? e.from : prev + 1 <= e.page ? prev + 1 : e.page, end = e.page;
    if (start > end) [start, end] = [end, start];
    spans[e.id] = [start, end]; prev = Math.max(start, end);
  }
  return spans;
}
const isoAdd = (iso, n) => { const d = new Date(iso + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
export function weeklySummary(doc, today) {
  const spans = computeSpans(doc.entries, doc.khatams);
  const start = isoAdd(today, -6);
  let pages = 0; const days = new Set();
  for (const e of doc.entries) if (e.date >= start && e.date <= today) { const [a, b] = spans[e.id]; pages += b - a + 1; days.add(e.date); }
  const all = new Set(doc.entries.map((e) => e.date));
  let streak = 0, cur = all.has(today) ? today : isoAdd(today, -1);
  while (all.has(cur)) { streak++; cur = isoAdd(cur, -1); }
  return { pages, days: days.size, streak };
}
export async function runWeekly(store, webpush, now = new Date()) {
  const current = await store.get("journal", { type: "json" });
  if (!current || !current.doc) return { skipped: "no_data" };
  if (current.doc.settings?.weeklyReport === false) return { skipped: "off" };
  const tz = current.doc.settings?.tz || DEFAULT_TZ;
  const today = localDate(now, tz);
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(now);
  if (weekday !== "Sun" || localHour(now, tz) < 21) return { skipped: "not_time" };
  const log = (await store.get("weekly-log", { type: "json" })) || {};
  if (log.lastSent === today) return { skipped: "already_sent" };
  const w = weeklySummary(current.doc, today);
  const who = current.doc.settings?.name ? `${current.doc.settings.name}, minggu` : "Minggu";
  const body = w.pages > 0
    ? `${who} ini: ${w.pages} muka surat · ${w.days}/7 hari membaca${w.streak > 1 ? ` · streak ${w.streak} hari 🔥` : ""}. Teruskan minggu depan, insya-Allah.`
    : "Minggu ini belum ada bacaan direkodkan. Jom mulakan semula — satu muka surat pun memadai 🤍";
  const result = await sendToAll(store, webpush, { title: "Laporan mingguan · Quran Note", body, url: "/#stats" });
  await store.setJSON("weekly-log", { lastSent: today, ...w, ...result });
  return { today, ...w, ...result };
}

/* ---------------- passkeys (WebAuthn) for the owner ---------------- */
const b64u = (buf) => Buffer.from(buf).toString("base64url");
const unb64u = (s) => new Uint8Array(Buffer.from(s, "base64url"));
function rpFrom(req) {
  const origin = req.headers.get("origin") || "";
  let u; try { u = new URL(origin); } catch { return null; }
  const host = (req.headers.get("x-forwarded-host") || req.headers.get("host") || new URL(req.url).host || "").split(",")[0].trim();
  if (u.host !== host) return null; // only accept requests made from this site
  return { origin: u.origin, rpID: u.hostname };
}
async function putChallenge(store, data) {
  const cid = crypto.randomBytes(12).toString("hex");
  await store.setJSON(`pk-chal/${cid}`, { ...data, exp: Date.now() + 5 * 60 * 1000 });
  return cid;
}
async function takeChallenge(store, cid, type) {
  if (typeof cid !== "string" || !/^[a-f0-9]{24}$/.test(cid)) return null;
  const c = await store.get(`pk-chal/${cid}`, { type: "json" });
  await store.delete(`pk-chal/${cid}`);
  return c && c.type === type && c.exp > Date.now() ? c : null;
}

export async function handlePasskey(req, store, wa) {
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const rp = rpFrom(req);
  if (!rp) return json({ error: "bad_origin" }, 400);
  let body; try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  const creds = (await store.get("passkeys", { type: "json" })) || [];
  const auth = await store.get("auth", { type: "json" });

  if (body.action === "status") return json({ count: creds.length });

  if (body.action === "register-options" || body.action === "register-verify" || body.action === "remove-all") {
    if (!(await isOwner(req, store))) return json({ error: "unauthorized" }, 401);
  }
  if (body.action === "register-options") {
    const options = await wa.generateRegistrationOptions({
      rpName: "Quran Note", rpID: rp.rpID, userName: "pemilik", userDisplayName: "Pemilik Quran Note",
      userID: new TextEncoder().encode("quran-note-owner"), attestationType: "none",
      authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
      excludeCredentials: creds.map((c) => ({ id: c.id, transports: c.transports })),
    });
    const cid = await putChallenge(store, { type: "reg", challenge: options.challenge });
    return json({ options, cid });
  }
  if (body.action === "register-verify") {
    const ch = await takeChallenge(store, body.cid, "reg");
    if (!ch) return json({ error: "expired" }, 400);
    let v;
    try { v = await wa.verifyRegistrationResponse({ response: body.response, expectedChallenge: ch.challenge, expectedOrigin: rp.origin, expectedRPID: rp.rpID, requireUserVerification: false }); }
    catch (e) { return json({ error: "verify_failed" }, 400); }
    if (!v.verified || !v.registrationInfo) return json({ error: "verify_failed" }, 400);
    const c = v.registrationInfo.credential;
    const entry = { id: c.id, publicKey: b64u(c.publicKey), counter: c.counter, transports: c.transports || [], createdAt: Date.now(), rpID: rp.rpID };
    await store.setJSON("passkeys", [...creds.filter((x) => x.id !== c.id), entry].slice(-10));
    return json({ ok: true, count: Math.min(creds.length + 1, 10) });
  }
  if (body.action === "remove-all") {
    await store.setJSON("passkeys", []);
    return json({ ok: true, count: 0 });
  }
  if (body.action === "login-options") {
    if (!auth) return json({ error: "no_owner" }, 404);
    const mine = creds.filter((c) => c.rpID === rp.rpID);
    if (!mine.length) return json({ error: "no_passkey" }, 404);
    const options = await wa.generateAuthenticationOptions({ rpID: rp.rpID, userVerification: "preferred", allowCredentials: mine.map((c) => ({ id: c.id, transports: c.transports })) });
    const cid = await putChallenge(store, { type: "auth", challenge: options.challenge });
    return json({ options, cid });
  }
  if (body.action === "login-verify") {
    if (!auth) return json({ error: "no_owner" }, 404);
    const ch = await takeChallenge(store, body.cid, "auth");
    if (!ch) return json({ error: "expired" }, 400);
    const cred = creds.find((c) => body.response && c.id === body.response.id);
    if (!cred) return json({ error: "unknown_passkey" }, 401);
    let v;
    try {
      v = await wa.verifyAuthenticationResponse({ response: body.response, expectedChallenge: ch.challenge, expectedOrigin: rp.origin, expectedRPID: rp.rpID, requireUserVerification: false,
        credential: { id: cred.id, publicKey: unb64u(cred.publicKey), counter: cred.counter, transports: cred.transports } });
    } catch (e) { return json({ error: "verify_failed" }, 401); }
    if (!v.verified) return json({ error: "verify_failed" }, 401);
    cred.counter = v.authenticationInfo.newCounter;
    await store.setJSON("passkeys", creds);
    return json({ token: await ownerSession(store, auth, body.dev) });
  }
  return json({ error: "unknown_action" }, 400);
}

// ---------- Tazkirah groups (family / usrah): members see who has read today's tazkirah ----------
const TG_CODE = /^[A-HJ-NP-Z2-9]{8}$/;
const tgKey = (code) => `tg/${code}`;
const tgName = (v, max = 40) => (typeof v === "string" ? v.replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, max) : "");
const tgMember = (m) => (m && typeof m === "object" && typeof m.id === "string" && /^[a-z0-9]{8,32}$/.test(m.id) && tgName(m.name, 30) ? { id: m.id, name: tgName(m.name, 30) } : null);
function tgView(g, me) {
  return { code: g.code, name: g.name, members: g.members.map((m) => ({ id: m.id, name: m.name, d: m.d || null, tz: m.tz || null, me: m.id === me || undefined })) };
}
export async function handleTGroup(req, store, now = Date.now()) {
  if (req.method !== "POST") return json({ error: "method" }, 405);
  let body;
  try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  if (!body || typeof body !== "object") return json({ error: "bad_json" }, 400);
  const rl = await rateLimit(req, store, "tgroup", 120, 10 * 60 * 1000, now); if (rl) return rl;
  const op = body.op, member = tgMember(body.member);
  if (op === "create") {
    const rl2 = await rateLimit(req, store, "tgroup-create", 10, 60 * 60 * 1000, now); if (rl2) return rl2;
    const name = tgName(body.name);
    if (!name || !member) return json({ error: "invalid" }, 400);
    const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let code = "";
    for (let i = 0; i < 8; i++) code += abc[crypto.randomInt(abc.length)];
    const g = { code, name, members: [member], created: now, upd: now };
    await store.setJSON(tgKey(code), g);
    return json(tgView(g, member.id));
  }
  const code = typeof body.code === "string" ? body.code.toUpperCase().trim() : "";
  if (!TG_CODE.test(code)) return json({ error: "invalid" }, 400);
  const g = await store.get(tgKey(code), { type: "json" });
  if (!g) return json({ error: "not_found" }, 404);
  const meId = member ? member.id : typeof body.me === "string" ? body.me : "";
  const i = g.members.findIndex((m) => m.id === meId);
  if (op === "get") { if (i < 0) return json({ error: "not_member" }, 403); return json(tgView(g, meId)); }
  if (op === "join") {
    if (!member) return json({ error: "invalid" }, 400);
    if (i >= 0) g.members[i].name = member.name;
    else { if (g.members.length >= 30) return json({ error: "full" }, 409); g.members.push(member); }
    g.upd = now; await store.setJSON(tgKey(code), g);
    return json(tgView(g, member.id));
  }
  if (i < 0) return json({ error: "not_member" }, 403);
  if (op === "read") {
    const d = typeof body.d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.d) ? body.d : null, tz = typeof body.tz === "string" && /^[a-z0-9_-]{1,24}$/.test(body.tz) ? body.tz : null;
    if (!d || !tz) return json({ error: "invalid" }, 400);
    g.members[i].d = d; g.members[i].tz = tz; g.upd = now;
    await store.setJSON(tgKey(code), g);
    return json(tgView(g, meId));
  }
  if (op === "leave") {
    g.members.splice(i, 1); g.upd = now;
    if (g.members.length) await store.setJSON(tgKey(code), g); else await store.delete(tgKey(code));
    return json({ ok: true });
  }
  return json({ error: "invalid" }, 400);
}

// ---------- Reminders before the adhan (checked every 5 minutes) ----------
export function cleanAzan(a) {
  if (!a || typeof a !== "object" || !a.on) return null;
  const pr = (Array.isArray(a.pr) ? a.pr : []).filter((p) => ZK_PR.includes(p)).slice(0, 5);
  const zone = typeof a.zone === "string" && /^[A-Z]{3}\d{2}$/.test(a.zone) ? a.zone : null;
  if (!zone || (!pr.length && !a.jm)) return null;
  return { pr, off: [5, 10, 15, 20].includes(a.off) ? a.off : 10, at: !!a.at, jm: !!a.jm, zone };
}
// "Between the adhan and the iqamah" du'a reminders: which prayers, and the device's prayer zone.
export function cleanDua(d) {
  if (!d || typeof d !== "object") return null;
  const pr = (Array.isArray(d.pr) ? d.pr : []).filter((p) => ZK_PR.includes(p)).slice(0, 5);
  const zone = typeof d.zone === "string" && /^[A-Z]{3}\d{2}$/.test(d.zone) ? d.zone : null;
  return pr.length && zone ? { pr: [...new Set(pr)], zone } : null;
}
// Devices with adhan or du'a reminders, so the 5-minute check reads only those records.
async function azIndex(store, key, on) {
  const idx = (await store.get("az/idx", { type: "json" })) || { keys: [] };
  const has = idx.keys.includes(key);
  if (on === has) return;
  idx.keys = on ? [...idx.keys, key].slice(-5000) : idx.keys.filter((k) => k !== key);
  await store.setJSON("az/idx", idx);
}
const hmMin = (t) => { const m = /^(\d{1,2}):(\d{2})/.exec(t || ""); return m ? +m[1] * 60 + +m[2] : null; };
export function dueAzan(rec, day, now = new Date()) {
  const a = rec.az; if (!a || !day) return [];
  const tz = rec.tz || DEFAULT_TZ, today = localDate(now, tz), m = Math.floor(localHour(now, tz) * 60 + 1e-6), dow = new Date(today + "T00:00:00Z").getUTCDay(), zs = rec.zsent || {}, out = [];
  for (const p of ZK_PR) {
    const t = hmMin(day[p]); if (t == null) continue;
    const jum = p === "dhuhr" && dow === 5 && a.jm;
    if (a.pr.includes(p) || jum) {
      const off = jum ? 30 : a.off;
      if (m >= t - off && m < t && zs["a_" + p] !== today) out.push({ k: jum ? "azj" : "az", key: "a_" + p, v: today, x: p, n: t - m, t });
    }
    if (a.at && a.pr.includes(p) && m >= t && m - t <= 20 && zs["z_" + p] !== today) out.push({ k: "aznow", key: "z_" + p, v: today, x: p, t });
  }
  return out;
}
// Du'a reminders due in this 5-minute check: just after the adhan, and the device's timed du'a events.
export function dueDua(rec, day, now = new Date()) {
  const tz = rec.tz || DEFAULT_TZ, today = localDate(now, tz), m = Math.floor(localHour(now, tz) * 60 + 1e-6), zs = rec.zsent || {}, out = [];
  if (rec.du && day) for (const p of rec.du.pr) {
    const t = hmMin(day[p]); if (t == null) continue;
    if (m >= t + 1 && m - t <= 15 && zs["d_" + p] !== today) out.push({ k: "dazan", key: "d_" + p, v: today, x: p });
  }
  const t = now.getTime(), sentEv = rec.sentEv || [];
  for (const e of rec.ev || []) if (DUA_EV.includes(e.k) && e.t <= t && t - e.t <= 20 * 60000 && !sentEv.includes(e.k + ":" + e.t)) out.push({ k: e.k, ev: e.k + ":" + e.t });
  return out;
}
export async function runAzanReminders(store, webpush, now = new Date(), fetchImpl = fetch) {
  const idx = (await store.get("az/idx", { type: "json" })) || { keys: [] };
  if (!idx.keys.length) return { devices: 0 };
  const keys = await vapidKeys(store, webpush);
  webpush.setVapidDetails("mailto:noreply@quran-journal.app", keys.publicKey, keys.privateKey);
  const zones = new Map(), gone = [];
  let sent = 0, failed = 0;
  for (const key of idx.keys) {
    const rec = await store.get(key, { type: "json" });
    if (!rec || !rec.sub || !(rec.az || rec.du || hasDuaEv(rec))) { gone.push(key); continue; }
    const today = localDate(now, rec.tz || DEFAULT_TZ), zone = (rec.az || rec.du || {}).zone;
    let day = null;
    if (zone) {
      if (!zones.has(zone)) { let d = null; try { d = await solatDays(store, zone, fetchImpl, now); } catch (e) {} zones.set(zone, d); }
      const zd = zones.get(zone); day = zd && zd.days ? zd.days.find((d) => d.date === today) : null;
    }
    const due = rec.az ? dueAzan(rec, day, now) : [], dua = dueDua(rec, day, now);
    if (!due.length && !dua.length) continue;
    const text = RS_TEXT[rec.lang === "en" ? "en" : "ms"];
    rec.zsent = { ...(rec.zsent || {}) };
    rec.sentEv = [...(rec.sentEv || [])];
    let dead = false;
    for (const e of dua) {
      const tx = text[e.k], title = typeof tx.title === "function" ? tx.title(text.prayers[e.x] || "") : tx.title;
      try {
        await webpush.sendNotification(rec.sub, JSON.stringify({ title, body: tx.body, url: tx.url, tag: e.k }), { TTL: 20 * 60, urgency: "high" });
        sent++; if (e.ev) rec.sentEv.push(e.ev); else rec.zsent[e.key] = e.v;
      } catch (err) {
        if (err && (err.statusCode === 404 || err.statusCode === 410)) { await store.delete(key); gone.push(key); dead = true; break; }
        failed++;
      }
    }
    rec.sentEv = rec.sentEv.slice(-80);
    if (dead) continue;
    for (const e of due) {
      const h = Math.floor(e.t / 60), mm = String(e.t % 60).padStart(2, "0"), time = `${h % 12 || 12}:${mm} ${text.ampm(h)}`, name = text.prayers[e.x];
      const tx = text[e.k];
      try {
        await webpush.sendNotification(rec.sub, JSON.stringify({ title: tx.title(name, e.n), body: tx.body(time, rec.az.zone), url: tx.url, tag: "az-" + e.x }), { TTL: 20 * 60, urgency: "high" });
        sent++; rec.zsent[e.key] = e.v;
      } catch (err) {
        if (err && (err.statusCode === 404 || err.statusCode === 410)) { await store.delete(key); gone.push(key); dead = true; break; }
        failed++;
      }
    }
    if (!dead) await store.setJSON(key, rec);
  }
  if (gone.length) { const fresh = (await store.get("az/idx", { type: "json" })) || { keys: [] }; fresh.keys = fresh.keys.filter((k) => !gone.includes(k)); await store.setJSON("az/idx", fresh); }
  return { devices: idx.keys.length, sent, failed, removed: gone.length };
}
