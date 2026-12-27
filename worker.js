// Serveur SLORY (Cloudflare Workers + D1). La clé API reste ici, jamais dans le navigateur.
const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
const rand = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha = async s => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
const cookie = (value, age) => `s=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${age}`;

// Compte une action et dit si la limite du jour est dépassée.
async function over(db, who, limit) {
  const day = new Date().toISOString().slice(0, 10);
  const row = await db.prepare("INSERT INTO usage(day,user,n) VALUES(?,?,1) ON CONFLICT(day,user) DO UPDATE SET n=n+1 RETURNING n").bind(day, who).first();
  return row.n > limit;
}

async function openSession(env, user) {
  const token = rand(32);
  await env.DB.prepare("INSERT INTO sessions(token,user,expires) VALUES(?,?,?)").bind(await sha(token), user, Date.now() + 30 * 864e5).run();
  return json({ ok: true }, 200, { "set-cookie": cookie(token, 30 * 86400) });
}

const TABLES = [
  "CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL, circle TEXT NOT NULL, created INTEGER NOT NULL, recovery TEXT, banned INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user TEXT NOT NULL, expires INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS docs(path TEXT PRIMARY KEY, json TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS usage(day TEXT NOT NULL, user TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(day,user))",
  "CREATE TABLE IF NOT EXISTS config(k TEXT PRIMARY KEY, v TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS push(endpoint TEXT PRIMARY KEY, user TEXT NOT NULL, origin TEXT NOT NULL, prefs TEXT NOT NULL, note TEXT, sentday TEXT, lastmsg INTEGER NOT NULL DEFAULT 0)",
];
let ready = false;
async function setup(db) {
  if (ready) return;
  for (const sql of TABLES) await db.prepare(sql).run();
  ready = true;
}

const newCode = () => rand(10).toUpperCase().match(/.{5}/g).join("-");
const cleanCode = c => String(c || "").toUpperCase().replace(/[^0-9A-F]/g, "");

/* ---------- notifications (Web Push sans contenu : l'appli va chercher le texte) ---------- */
const b64 = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;
const goodEndpoint = e => { try { const u = new URL(e); return u.protocol === "https:" && !u.port && PUSH_HOSTS.test(u.hostname) && e.length < 1000; } catch { return false; } };
async function vapid(db) {
  let row = await db.prepare("SELECT v FROM config WHERE k='vapid'").first();
  if (!row) {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const v = JSON.stringify({ pub: b64(await crypto.subtle.exportKey("raw", pair.publicKey)), jwk: await crypto.subtle.exportKey("jwk", pair.privateKey) });
    await db.prepare("INSERT OR IGNORE INTO config(k,v) VALUES('vapid',?)").bind(v).run();
    row = await db.prepare("SELECT v FROM config WHERE k='vapid'").first();
  }
  return JSON.parse(row.v);
}
async function send(db, sub, title, text, target) {
  const keys = await vapid(db), enc = x => b64(new TextEncoder().encode(JSON.stringify(x)));
  const head = enc({ typ: "JWT", alg: "ES256" }) + "." + enc({ aud: new URL(sub.endpoint).origin, exp: Math.floor(Date.now() / 1000) + 43200, sub: sub.origin });
  const key = await crypto.subtle.importKey("jwk", keys.jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = b64(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(head)));
  await db.prepare("UPDATE push SET note=? WHERE endpoint=?").bind(JSON.stringify({ title, body: text, url: target }), sub.endpoint).run();
  try {
    const r = await fetch(sub.endpoint, { method: "POST", headers: { authorization: `vapid t=${head}.${sig}, k=${keys.pub}`, ttl: "86400" } });
    if (r.status === 404 || r.status === 410) await db.prepare("DELETE FROM push WHERE endpoint=?").bind(sub.endpoint).run();
  } catch (e) { console.error(e); }
}
function localNow(tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" }).formatToParts(new Date()).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, week: p.weekday, min: Number(p.hour) * 60 + Number(p.minute) };
}
const minutes = t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
const quiet = p => { const n = localNow(p.tz).min, a = minutes(p.from), z = minutes(p.to); return a <= z ? n >= a && n < z : n >= a || n < z; };
// Prévient les amis : « messages » ou « friends », jamais pendant les heures calmes.
async function notify(db, users, kind, text) {
  for (const user of users.slice(0, 20)) {
    const subs = (await db.prepare("SELECT * FROM push WHERE user=?").bind(user).all()).results;
    for (const sub of subs.slice(0, 2)) {
      const p = JSON.parse(sub.prefs);
      if (!p[kind] || quiet(p) || (kind === "messages" && Date.now() - sub.lastmsg < 600000)) continue;
      if (kind === "messages") await db.prepare("UPDATE push SET lastmsg=? WHERE endpoint=?").bind(Date.now(), sub.endpoint).run();
      await send(db, sub, "SLORY", text, "/#cercle");
    }
  }
}
async function reminders(db) {
  const rows = (await db.prepare("SELECT * FROM push").all()).results;
  let sent = 0;
  for (const sub of rows) {
    if (sent >= 40) break;
    const p = JSON.parse(sub.prefs);
    if (!p.remind) continue;
    const now = localNow(p.tz), late = now.min - minutes(p.time);
    if (sub.sentday === now.day || late < 0 || late >= 60) continue;
    if ((p.days === "mwf" && !["Mon", "Wed", "Fri"].includes(now.week)) || (p.days === "week" && now.week !== "Mon")) continue;
    await db.prepare("UPDATE push SET sentday=? WHERE endpoint=?").bind(now.day, sub.endpoint).run();
    await send(db, sub, "SLORY", "Un moment pour ta langue, si tu en as envie.", "/");
    sent++;
  }
}
const others = async (db, me) => (await db.prepare("SELECT id FROM users WHERE circle=? AND id<>?").bind(me.circle, me.id).all()).results.map(r => r.id);

async function forget(db, id) {
  for (const path of ["circle/" + id, "reports/" + id, `data/users/${id}/state`]) await db.prepare("DELETE FROM docs WHERE path=?").bind(path).run();
  await db.prepare("DELETE FROM docs WHERE path LIKE ?").bind(`voice/${id}-%`).run();
  for (const t of ["sessions", "usage", "push"]) await db.prepare(`DELETE FROM ${t} WHERE user=?`).bind(id).run();
}

/* ---------- modération (clé ADMIN_KEY définie par le responsable) ---------- */
async function admin(env, body) {
  const db = env.DB;
  if (!env.ADMIN_KEY || env.ADMIN_KEY.length < 16) return json({ error: "Modération non configurée : ajoutez le secret ADMIN_KEY (16 caractères ou plus)." }, 403);
  if ((await sha(String(body.key || ""))) !== (await sha(env.ADMIN_KEY))) return json({ error: "Clé incorrecte." }, 401);
  const user = String(body.user || "");
  if (body.action === "suspend") {
    await forget(db, user);
    await db.prepare("UPDATE users SET banned=1 WHERE id=?").bind(user).run();
  }
  if (body.action === "restore") await db.prepare("UPDATE users SET banned=0 WHERE id=?").bind(user).run();
  if (body.action === "remove") {
    const row = await db.prepare("SELECT json FROM docs WHERE path=?").bind("circle/" + user).first();
    if (row) {
      const doc = JSON.parse(row.json);
      doc.posts = (doc.posts || []).filter(p => p.id !== body.post);
      await db.prepare("UPDATE docs SET json=? WHERE path=?").bind(JSON.stringify(doc), "circle/" + user).run();
    }
    if (String(body.audio || "").startsWith(user + "-")) await db.prepare("DELETE FROM docs WHERE path=?").bind("voice/" + body.audio).run();
  }
  if (body.action === "dismiss") await db.prepare("INSERT OR IGNORE INTO config(k,v) VALUES(?,'1')").bind("seen:" + body.report).run();
  if (body.action === "audio") {
    const row = await db.prepare("SELECT json FROM docs WHERE path=?").bind("voice/" + String(body.audio || "")).first();
    return json({ data: row ? JSON.parse(row.json).data : null });
  }
  const seen = new Set((await db.prepare("SELECT k FROM config WHERE k LIKE 'seen:%'").all()).results.map(r => r.k.slice(5)));
  const reports = [];
  for (const r of (await db.prepare("SELECT path, json FROM docs WHERE path LIKE 'reports/%'").all()).results) {
    const reporter = r.path.slice(8);
    for (const x of JSON.parse(r.json).items || []) {
      const id = reporter + ":" + x.t;
      if (!seen.has(id)) reports.push({ id, reporter, by: String(x.by), name: String(x.name), text: String(x.text), post: x.post, audio: x.audio, t: x.t });
    }
  }
  const suspended = (await db.prepare("SELECT id, email FROM users WHERE banned=1").all()).results;
  return json({ reports: reports.sort((a, b) => b.t - a.t).slice(0, 100), suspended });
}

async function think(env, system, prompt) {
  if (env.ANTHROPIC_API_KEY) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 1500, system, messages: [{ role: "user", content: prompt }] }),
    });
    if (!res.ok) throw new Error("ai " + res.status);
    return ((await res.json()).content || []).map(c => c.text || "").join("");
  }
  // Sans clé : IA incluse chez Cloudflare. Si un modèle échoue, on essaie le suivant.
  const models = [env.MODEL || "@cf/qwen/qwen3-30b-a3b-fp8", "@cf/meta/llama-3.3-70b-instruct-fp8-fast", "@cf/meta/llama-4-scout-17b-16e-instruct"];
  const failures = [];
  for (const model of models) {
    const name = model.split("/").pop();
    try {
      const sys = /qwen/.test(model) ? system + " /no_think" : system;
      const out = await env.AI.run(model, { max_tokens: 1500, messages: [{ role: "system", content: sys }, { role: "user", content: prompt }] });
      const text = readAnswer(out);
      if (text) return text;
      failures.push(name + " : réponse vide ou illisible");
    } catch (e) {
      // Quota épuisé : inutile d'essayer les autres.
      if (QUOTA.test(String(e))) throw e;
      failures.push(name + " : " + String(e?.message || e).slice(0, 80));
    }
  }
  throw new Error(failures.join(" | "));
}
const QUOTA = /neuron|allocation|\b4006\b|\b429\b/i;

// La réponse change de place selon le modèle. Qwen la range parfois dans « reasoning_content ».
function readAnswer(out) {
  const message = out?.choices?.[0]?.message;
  for (let part of [out?.response, message?.content, message?.reasoning_content, message?.reasoning, out?.choices?.[0]?.text]) {
    if (!part) continue;
    if (typeof part !== "string") part = JSON.stringify(part);
    part = part.replace(/<think>[\s\S]*?<\/think>/g, "");
    const json = part.slice(part.indexOf("{"), part.lastIndexOf("}") + 1);
    try { JSON.parse(json); return json; } catch {}
  }
  return "";
}

async function api(request, env, url, ctx) {
  const later = p => ctx?.waitUntil ? ctx.waitUntil(p) : p.catch(e => console.error(e));
  await setup(env.DB);
  const db = env.DB, route = url.pathname.slice(5), method = request.method;
  if (method !== "GET" && request.headers.get("origin") !== url.origin) return json({ error: "Origine refusée." }, 403);
  const raw = method === "GET" ? "" : await request.text();
  if (raw.length > (route === "transcribe" ? 900000 : url.searchParams.get("path")?.startsWith("voice/") ? 600000 : 300000)) return json({ error: "Trop volumineux." }, 413);
  let body = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch { return json({ error: "Requête invalide." }, 400); }
  const ip = request.headers.get("cf-connecting-ip") || "local";

  if (route === "info") return json({ contact: env.CONTACT || "" });
  // Appelé par le service de notification : l'adresse d'abonnement sert de secret.
  if (route === "notice" && method === "POST") {
    const row = await db.prepare("SELECT note FROM push WHERE endpoint=?").bind(String(body.endpoint || "")).first();
    return json(row?.note ? JSON.parse(row.note) : { title: "SLORY", body: "Du nouveau dans SLORY.", url: "/" });
  }
  if (route === "admin" && method === "POST") {
    if (await over(db, "admin:" + ip, 200)) return json({ error: "Trop d'essais. Reviens demain." }, 429);
    return admin(env, body);
  }
  if (route === "reset" && method === "POST") {
    if (await over(db, "auth:" + ip, 30)) return json({ error: "Trop d'essais. Reviens demain." }, 429);
    const email = String(body.email || "").trim().toLowerCase(), password = String(body.password || "");
    const found = await db.prepare("SELECT * FROM users WHERE email=?").bind(email).first();
    if (!/^[a-f0-9]{64}$/.test(password) || !found || found.banned || (await sha(found.salt + cleanCode(body.code))) !== found.recovery) return json({ error: "E-mail ou code de secours incorrect." }, 401);
    const code = newCode();
    await db.prepare("UPDATE users SET hash=?, recovery=? WHERE id=?").bind(await sha(found.salt + password), await sha(found.salt + cleanCode(code)), found.id).run();
    await db.prepare("DELETE FROM sessions WHERE user=?").bind(found.id).run();
    const res = await openSession(env, found.id);
    return json({ ok: true, code }, 200, { "set-cookie": res.headers.get("set-cookie") });
  }

  if (route === "signup" || route === "login") {
    if (await over(db, "auth:" + ip, 30)) return json({ error: "Trop d'essais. Reviens demain." }, 429);
    const email = String(body.email || "").trim().toLowerCase(), password = String(body.password || "");
    if (!/^\S+@\S+\.\S+$/.test(email) || !/^[a-f0-9]{64}$/.test(password)) return json({ error: "Adresse e-mail ou mot de passe invalide." }, 400);
    const found = await db.prepare("SELECT * FROM users WHERE email=?").bind(email).first();
    if (route === "login") {
      if (!found || (await sha(found.salt + password)) !== found.hash) return json({ error: "E-mail ou mot de passe incorrect." }, 401);
      if (found.banned) return json({ error: "Ce compte est suspendu." }, 403);
      return openSession(env, found.id);
    }
    if (body.age !== true) return json({ error: "Coche la case sur l'âge et la confidentialité." }, 400);
    if (found) return json({ error: "Ce compte existe déjà." }, 409);
    const id = rand(12), salt = rand(16);
    let circle = String(body.circle || "");
    const exists = circle && (await db.prepare("SELECT 1 AS x FROM users WHERE circle=?").bind(circle).first());
    if (!exists) circle = rand(12);
    const code = newCode();
    await db.prepare("INSERT INTO users(id,email,salt,hash,circle,created,recovery) VALUES(?,?,?,?,?,?,?)").bind(id, email, salt, await sha(salt + password), circle, Date.now(), await sha(salt + cleanCode(code))).run();
    if (exists) later(notify(db, await others(db, { id, circle }), "friends", "Quelqu'un vient de rejoindre ton cercle."));
    const res = await openSession(env, id);
    return json({ ok: true, code }, 200, { "set-cookie": res.headers.get("set-cookie") });
  }

  const token = (request.headers.get("cookie") || "").match(/(?:^|; )s=([a-f0-9]+)/)?.[1];
  const me = token && (await db.prepare("SELECT u.id, u.circle, u.email, u.salt, u.hash FROM sessions s JOIN users u ON u.id=s.user WHERE s.token=? AND s.expires>? AND u.banned=0").bind(await sha(token), Date.now()).first());
  if (!me) return json({ error: "Connexion requise." }, 401);

  if (route === "me") return json({ id: me.id, circle: me.circle, email: me.email });
  if (route === "code" && method === "POST") {
    if (await over(db, "auth:" + ip, 30)) return json({ error: "Trop d'essais. Reviens demain." }, 429);
    if ((await sha(me.salt + String(body.password || ""))) !== me.hash) return json({ error: "Mot de passe incorrect." }, 401);
    const code = newCode();
    await db.prepare("UPDATE users SET recovery=? WHERE id=?").bind(await sha(me.salt + cleanCode(code)), me.id).run();
    return json({ code });
  }
  if (route === "push/key") return json({ key: (await vapid(db)).pub });
  if (route === "push/get" && method === "POST") {
    const row = await db.prepare("SELECT prefs FROM push WHERE endpoint=? AND user=?").bind(String(body.endpoint || ""), me.id).first();
    return json({ prefs: row ? JSON.parse(row.prefs) : null });
  }
  if (route === "push" && method === "POST") {
    const endpoint = String(body.endpoint || ""), t = x => /^([01]\d|2[0-3]):[0-5]\d$/.test(x);
    if (!goodEndpoint(endpoint) || !t(body.time) || !t(body.from) || !t(body.to)) return json({ error: "Réglage de notification invalide." }, 400);
    try { localNow(String(body.tz)); } catch { return json({ error: "Fuseau horaire inconnu." }, 400); }
    const prefs = JSON.stringify({ remind: !!body.remind, messages: !!body.messages, friends: !!body.friends, time: body.time, from: body.from, to: body.to, tz: String(body.tz), days: ["all", "mwf", "week"].includes(body.days) ? body.days : "all" });
    await db.prepare("INSERT INTO push(endpoint,user,origin,prefs) VALUES(?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET user=excluded.user, prefs=excluded.prefs, sentday=NULL").bind(endpoint, me.id, url.origin, prefs).run();
    return json({ ok: true });
  }
  if (route === "push" && method === "DELETE") {
    await db.prepare("DELETE FROM push WHERE endpoint=? AND user=?").bind(String(body.endpoint || ""), me.id).run();
    return json({ ok: true });
  }
  if (route === "leave" && method === "POST") {
    await db.prepare("UPDATE users SET circle=? WHERE id=?").bind(rand(12), me.id).run();
    return json({ ok: true });
  }
  if (route === "logout" && method === "POST") {
    await db.prepare("DELETE FROM sessions WHERE token=?").bind(await sha(token)).run();
    return json({ ok: true }, 200, { "set-cookie": cookie("", 0) });
  }
  if (route === "join" && method === "POST") {
    const code = String(body.circle || "");
    if (code !== me.circle && (await db.prepare("SELECT 1 AS x FROM users WHERE circle=?").bind(code).first())) {
      await db.prepare("DELETE FROM docs WHERE path=?").bind("circle/" + me.id).run();
      await db.prepare("UPDATE users SET circle=? WHERE id=?").bind(code, me.id).run();
      later(notify(db, await others(db, { id: me.id, circle: code }), "friends", "Quelqu'un vient de rejoindre ton cercle."));
    }
    return json({ ok: true });
  }
  if (route === "account" && method === "DELETE") {
    await forget(db, me.id);
    await db.prepare("DELETE FROM users WHERE id=?").bind(me.id).run();
    return json({ ok: true }, 200, { "set-cookie": cookie("", 0) });
  }
  if (route === "circle") {
    const rows = await db.prepare("SELECT u.id AS id, d.json AS json FROM users u LEFT JOIN docs d ON d.path='circle/'||u.id WHERE u.circle=? AND u.banned=0").bind(me.circle).all();
    // Les messages privés ne partent que vers leur destinataire.
    return json(rows.results.filter(r => r.json).map(r => {
      const data = JSON.parse(r.json);
      if (r.id !== me.id) data.posts = (data.posts || []).filter(p => !p.to || p.to === me.id);
      return { id: r.id, data };
    }));
  }
  if (route === "doc") {
    const path = url.searchParams.get("path") || "";
    const voice = path.match(/^voice\/([a-f0-9]{24})-\d{10,16}$/);
    // Chacun n'écrit que ses documents ; un vocal se lit aussi par les membres du cercle concernés.
    if (voice && method === "GET") {
      const row = await db.prepare("SELECT d.json AS json FROM docs d JOIN users u ON u.id=? WHERE d.path=? AND u.circle=?").bind(voice[1], path, me.circle).first();
      const data = row ? JSON.parse(row.json) : null;
      return json({ data: data && (!data.to || data.to === me.id || voice[1] === me.id) ? data : null });
    }
    if (![`data/users/${me.id}/state`, "circle/" + me.id, "reports/" + me.id].includes(path) && voice?.[1] !== me.id) return json({ error: "Accès refusé." }, 403);
    let before = null;
    if (method === "PUT" && path === "circle/" + me.id) before = await db.prepare("SELECT json FROM docs WHERE path=?").bind(path).first();
    if (method === "PUT") await db.prepare("INSERT INTO docs(path,json) VALUES(?,?) ON CONFLICT(path) DO UPDATE SET json=excluded.json").bind(path, raw).run();
    if (method === "DELETE") await db.prepare("DELETE FROM docs WHERE path=?").bind(path).run();
    // 20 vocaux au plus par personne.
    if (method === "PUT" && voice) await db.prepare("DELETE FROM docs WHERE path IN (SELECT path FROM docs WHERE path LIKE ? ORDER BY path DESC LIMIT -1 OFFSET 20)").bind(`voice/${me.id}-%`).run();
    if (method === "PUT" && path === "circle/" + me.id) {
      const known = new Set((before ? JSON.parse(before.json).posts || [] : []).map(p => p.id));
      const fresh = (Array.isArray(body.posts) ? body.posts : []).filter(p => !known.has(p.id) && p.type !== "ai");
      if (fresh.length) {
        const all = await others(db, me), to = fresh.every(p => p.to) ? all.filter(id => fresh.some(p => p.to === id)) : all;
        later(notify(db, to, "messages", "Tu as un nouveau message de ton cercle."));
      }
    }
    if (method !== "GET") return json({ ok: true });
    const row = await db.prepare("SELECT json FROM docs WHERE path=?").bind(path).first();
    return json({ data: row ? JSON.parse(row.json) : null });
  }
  if (route === "transcribe" && method === "POST") {
    const audio = String(body.audio || "");
    if (audio.length < 100 || !/^[A-Za-z0-9+/]+=*$/.test(audio)) return json({ error: "Son illisible." }, 400);
    if (await over(db, "stt:" + me.id, Number(env.STT_PER_USER || 500))) return json({ error: "limit" }, 429);
    if (await over(db, "stt:all", Number(env.STT_TOTAL || 1500))) return json({ error: "limit" }, 429);
    // « pt-BR » devient « pt » ; quelques codes ont un autre nom pour Whisper.
    let language = String(body.language || "").split("-")[0].toLowerCase();
    language = { cmn: "zh", fil: "tl", nb: "no" }[language] || language;
    const run = extra => env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio, task: "transcribe", vad_filter: true, ...extra });
    try {
      let out;
      try { out = await run(/^[a-z]{2,3}$/.test(language) ? { language } : {}); }
      catch (e) { if (!language || /neuron|allocation|429/i.test(String(e))) throw e; out = await run({}); }
      return json({ text: String(out.text || "").trim() });
    } catch (e) {
      console.error(e);
      return json({ error: "ai" }, /neuron|allocation|429/i.test(String(e)) ? 429 : 502);
    }
  }
  if (route === "ai" && method === "POST") {
    const prompt = String(body.prompt || "").slice(0, 24000);
    // Plafonds : par personne, puis pour tout le site (protège votre budget).
    if (await over(db, me.id, Number(env.DAILY_PER_USER || 60))) return json({ error: "limit" }, 429);
    if (await over(db, "all", Number(env.DAILY_TOTAL || 1000))) return json({ error: "limit" }, 429);
    try {
      return json({ text: await think(env, "Tu sers uniquement à l'apprentissage des langues et à la traduction dans l'application SLORY. Traduis fidèlement ce qu'on te donne à traduire. Refuse tout autre usage. Réponds uniquement avec le JSON demandé.", prompt) });
    } catch (e) {
      console.error(e);
      // Quota gratuit épuisé ou IA indisponible.
      return json({ error: "ai", detail: String(e?.message || e).slice(0, 240) }, QUOTA.test(String(e)) ? 429 : 502);
    }
  }
  return json({ error: "Introuvable." }, 404);
}

export default {
  async scheduled(event, env, ctx) {
    await setup(env.DB);
    ctx.waitUntil(reminders(env.DB));
    await env.DB.prepare("DELETE FROM sessions WHERE expires<?").bind(Date.now()).run();
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    try { return await api(request, env, url, ctx); } catch (e) { console.error(e); return json({ error: "Erreur du serveur." }, 500); }
  },
};
