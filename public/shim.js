// Relie l'application au serveur SLORY : comptes, sauvegarde, cercle, IA, dictée.
(() => {
  const call = async (path, method = "GET", body) => {
    const r = await fetch("/api/" + path, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(d.error || "Erreur"), { status: r.status });
    return d;
  };
  const stretch = async (email, password) => {
    const enc = new TextEncoder(), key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode("slory:" + email.trim().toLowerCase()), iterations: 210000 }, key, 256);
    return [...new Uint8Array(bits)].map(x => x.toString(16).padStart(2, "0")).join("");
  };
  const invite = new URLSearchParams(location.search).get("cercle") || "";
  let ready, me;
  const signedIn = new Promise(ok => (ready = ok));
  const sample = async () => {};
  sample.json = async prompt => {
    try {
      const { text } = await call("ai", "POST", { prompt });
      return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    } catch (e) { throw { code: e.status === 429 ? "rate_limited" : "upstream_error", reason: e.status === 429 ? "usage_limit" : undefined }; }
  };
  const doc = path => ({
    get: async () => { const { data } = await call("doc?path=" + encodeURIComponent(path)); return { exists: !!data, data: () => data }; },
    set: v => call("doc?path=" + encodeURIComponent(path), "PUT", v),
    delete: () => call("doc?path=" + encodeURIComponent(path), "DELETE"),
  });
  const collection = () => ({
    onSnapshot(next, fail) {
      let last = "";
      const poll = async () => {
        if (document.hidden && last) return;
        try {
          const rows = await call("circle"), s = JSON.stringify(rows);
          if (s !== last) { last = s; next({ docs: rows.map(r => ({ id: r.id, data: () => r.data })), metadata: { fromCache: false } }); }
        } catch (e) { fail?.(e); }
      };
      poll(); setInterval(poll, 5000);
    },
  });
  const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
  let rec, onFinal, onPartial, onState;
  const dictation = Rec && {
    active: () => !!rec,
    onFinal: f => ((onFinal = f), () => {}), onPartial: f => ((onPartial = f), () => {}), onState: f => ((onState = f), () => {}),
    async start({ language } = {}) {
      rec = new Rec(); rec.lang = language || ""; rec.interimResults = true; rec.continuous = true;
      let reason = "stopped";
      rec.onresult = e => { let live = ""; for (let i = e.resultIndex; i < e.results.length; i++) { const t = e.results[i][0].transcript; e.results[i].isFinal ? onFinal?.({ text: t.trim() }) : (live += t); } if (live) onPartial?.({ text: live }); };
      rec.onerror = e => (reason = e.error);
      rec.onend = () => { rec = null; onState?.({ state: "idle", reason }); };
      rec.start(); onState?.({ state: "listening" });
    },
    async stop() { rec?.stop(); },
  };
  const downloads = { async save({ filename, data }) { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([data])); a.download = filename; a.click(); } };
  window.claude = { use: async name => {
    if (name === "sample") { await signedIn; return sample; }
    if (name === "db") { await signedIn; return { doc, collection }; }
    if (name === "user") { await signedIn; return { id: async () => me.id }; }
    return { dictation: dictation || null, downloads }[name] || null;
  } };

  const head = '<img src="emblem.png" alt="" width="190"><img src="name.png" alt="SLORY" width="200">';
  // Le code de secours n'est montré qu'une fois.
  const showCode = code => new Promise(ok => {
    const box = document.createElement("form");
    box.id = "gate";
    box.innerHTML = head + '<p>Voici ton code de secours. Note-le ou fais une capture d\'écran : sans lui, un mot de passe oublié ne peut pas être retrouvé.</p><p class="code"></p><button>J\'ai noté mon code</button>';
    box.querySelector(".code").textContent = code;
    box.onsubmit = e => { e.preventDefault(); box.remove(); ok(); };
    document.body.append(box);
  });
  const MODES = {
    login: ["Apprends à communiquer dans la vraie vie.", "Se connecter", "Mot de passe (8 caractères)"],
    signup: ["Crée ton compte gratuit.", "Créer mon compte", "Mot de passe (8 caractères)"],
    reset: ["Mot de passe oublié : utilise ton code de secours.", "Changer mon mot de passe", "Nouveau mot de passe"],
  };
  const gate = (mode = invite ? "signup" : "login") => {
    document.getElementById("gate")?.remove();
    const [intro, action, hint] = MODES[mode];
    const box = document.createElement("form");
    box.id = "gate";
    box.innerHTML = head + `<p>${intro}</p><input type="email" name="email" placeholder="Adresse e-mail" autocomplete="email" required>`
      + (mode === "reset" ? '<input name="code" placeholder="Code de secours" autocomplete="off" required>' : "")
      + `<input type="password" name="password" placeholder="${hint}" minlength="8" autocomplete="${mode === "login" ? "current-password" : "new-password"}" required>`
      + (mode === "signup" ? '<label><input type="checkbox" name="age" required><span>J\'ai au moins 15 ans et j\'accepte la <a href="confidentialite.html">politique de confidentialité</a>.</span></label>' : "")
      + `<button>${action}</button>`
      + (mode !== "login" ? '<button type="button" data-go="login">J\'ai déjà un compte</button>' : '<button type="button" data-go="signup">Créer un compte</button><button type="button" data-go="reset">Mot de passe oublié ?</button>')
      + '<p role="alert"></p><a href="confidentialite.html">Confidentialité</a>';
    box.querySelectorAll("[data-go]").forEach(b => (b.onclick = () => gate(b.dataset.go)));
    box.onsubmit = async e => {
      e.preventDefault();
      try {
        const out = await call(mode, "POST", { email: box.email.value, password: await stretch(box.email.value, box.password.value), circle: invite, age: box.age?.checked, code: box.code?.value });
        box.remove();
        if (out.code) await showCode(out.code);
        await start();
      } catch (err) { box.querySelector("[role=alert]").textContent = err.message; if (!box.isConnected) document.body.append(box); }
    };
    document.body.append(box);
  };
  const canPush = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const subscription = async () => (await (await navigator.serviceWorker.ready).pushManager.getSubscription());
  const push = {
    supported: canPush,
    async load() {
      const sub = await subscription();
      if (!sub) return { on: false };
      const { prefs } = await call("push/get", "POST", { endpoint: sub.endpoint });
      return { on: !!prefs, prefs: prefs || undefined };
    },
    async save(prefs) {
      if ((await Notification.requestPermission()) !== "granted") throw new Error("Notifications refusées. Autorise-les dans les réglages du téléphone.");
      const { key } = await call("push/key");
      const bytes = Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
      const reg = await navigator.serviceWorker.ready;
      const sub = (await reg.pushManager.getSubscription()) || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes }));
      await call("push", "POST", { ...prefs, endpoint: sub.endpoint, tz: Intl.DateTimeFormat().resolvedOptions().timeZone });
    },
    async off() {
      const sub = await subscription();
      if (!sub) return;
      await call("push", "DELETE", { endpoint: sub.endpoint });
      await sub.unsubscribe();
    },
  };
  async function start() {
    me = await call("me");
    if (invite && invite !== me.circle) { if (confirm("Rejoindre le cercle de la personne qui t'a invité ?")) { await call("join", "POST", { circle: invite }); me = await call("me"); } }
    // Données locales d'un autre compte sur cet appareil : on les efface.
    if (localStorage.getItem("slory-user") !== me.id) { const had = localStorage.getItem("slory-user"); localStorage.setItem("slory-user", me.id); if (had) { localStorage.removeItem("slory-v1"); location.reload(); } }
    window.SLORY_INVITE = location.origin + "/?cercle=" + me.circle + "#cercle";
    window.SLORY_ACCOUNT = {
      push,
      leave: async () => { await call("leave", "POST", {}); location.href = "/#cercle"; location.reload(); },
      newCode: async password => (await call("code", "POST", { password: await stretch(me.email, password) })).code,
      logout: async () => { if (canPush) await push.off().catch(() => {}); await call("logout", "POST", {}); localStorage.removeItem("slory-v1"); localStorage.removeItem("slory-user"); location.href = "/"; },
      remove: async () => { if (!confirm("Supprimer définitivement ton compte et tes données ?")) return; await call("account", "DELETE", {}); localStorage.removeItem("slory-v1"); localStorage.removeItem("slory-user"); location.href = "/"; },
    };
    ready();
    window.render?.();
  }
  // Serveur injoignable mais déjà connecté sur cet appareil : on ouvre l'entraînement local.
  const offline = () => { window.SLORY_OFFLINE = true; window.render?.(); };
  // L'application (et son animation) se charge tout de suite, devant l'écran de connexion.
  const boot = () => new Promise(ok => { const s = document.createElement("script"); s.src = "app.js"; s.onload = s.onerror = ok; document.body.append(s); });
  addEventListener("DOMContentLoaded", () => boot().then(start).catch(err => {
    const unreachable = !err.status || err.status >= 500 || err.status === 429;
    if (unreachable && localStorage.getItem("slory-user")) offline(); else gate();
  }));
  // Pas de zoom : pincement (iPhone ignore la balise), double toucher, Ctrl + molette ou + / -.
  const stop = e => e.preventDefault();
  for (const type of ["gesturestart", "gesturechange", "dblclick"]) document.addEventListener(type, stop, { passive: false });
  document.addEventListener("touchmove", e => { if (e.touches.length > 1) e.preventDefault(); }, { passive: false });
  addEventListener("wheel", e => { if (e.ctrlKey || e.metaKey) e.preventDefault(); }, { passive: false });
  addEventListener("keydown", e => { if ((e.ctrlKey || e.metaKey) && ["+", "-", "=", "0"].includes(e.key)) e.preventDefault(); });
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js");
})();
