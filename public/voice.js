// Voix : le téléphone enregistre, coupe aux silences, et le serveur transcrit (Whisper).
// Même interface que la dictée attendue par l'application.
window.SLORY_VOICE = (() => {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) return null;
  let session = null, onFinal, onPartial, onState;
  const say = text => window.toast?.(text);
  const note = text => { const el = document.getElementById("livenow"); if (el) el.textContent = text; };
  const base64 = blob => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(",")[1] || ""); r.onerror = no; r.readAsDataURL(blob); });

  function transcribe(s, blob) {
    // Les envois se suivent pour garder l'ordre des phrases.
    s.queue = s.queue.then(async () => {
      note("⏳ Je traduis ce que j'ai entendu…");
      try {
        const res = await fetch("/api/transcribe", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ audio: await base64(blob), language: s.language }) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw Object.assign(new Error(data.error), { status: res.status });
        s.fails = 0;
        const text = String(data.text || "").trim();
        note(text ? "" : "Je n'ai pas compris. Rapproche le téléphone.");
        if (text) s.final?.({ text });
      } catch (e) {
        s.fails++;
        const why = e.status === 429 ? "Limite vocale du jour atteinte. Reviens demain." : e.status === 401 ? "Reconnecte-toi à SLORY." : navigator.onLine === false ? "Pas de connexion internet." : "La voix n'a pas pu être écrite (erreur " + (e.status || "réseau") + ").";
        note(why); say(why);
        if (e.status === 429 || e.status === 401 || s.fails >= 3) { s.reason = "service"; finish(s); }
      }
    });
  }

  // Un morceau = un enregistrement ; il n'est envoyé que si quelqu'un a parlé.
  function segment(s) {
    const chunks = [], rec = new MediaRecorder(s.stream, { audioBitsPerSecond: 32000 });
    const info = { voiced: 0, silent: 0, age: 0 };
    rec.ondataavailable = e => e.data.size && chunks.push(e.data);
    rec.onstop = () => {
      const heard = info.voiced >= 3 || !s.meter || s.context.state !== "running";
      if (heard && chunks.length) transcribe(s, new Blob(chunks, { type: rec.mimeType }));
      if (s.open) segment(s); else s.closed();
    };
    s.rec = rec; s.info = info; rec.start();
  }

  function tick(s) {
    const i = s.info;
    if (!s.open || !i || s.rec.state !== "recording") return;
    i.age++;
    if (s.meter && s.context.state === "running") {
      const d = new Uint8Array(s.meter.fftSize);
      s.meter.getByteTimeDomainData(d);
      const level = Math.sqrt(d.reduce((a, v) => a + (v - 128) ** 2, 0) / d.length) / 128;
      // Le bruit de fond est appris en continu (descend vite, monte lentement).
      s.floor = level < s.floor ? level : s.floor * 0.99 + level * 0.01;
      if (level > Math.max(0.012, s.floor * 2.5)) { i.voiced++; i.silent = 0; if (i.voiced === 3) note("🎙 J'entends une voix…"); }
      else i.silent++;
      // Fin de phrase après 1,2 s de silence ; 14 s au plus ; on jette le silence toutes les 8 s.
      if ((i.voiced >= 3 && i.silent >= 12) || i.age >= 140 || (i.voiced < 3 && i.age >= 80)) s.rec.stop();
    } else if (i.age >= 60) s.rec.stop();
  }

  function finish(s) {
    if (!s.open) return;
    s.open = false; clearInterval(s.timer);
    if (session === s) session = null;
    const closed = new Promise(ok => (s.closed = ok));
    if (s.rec?.state === "recording") s.rec.stop(); else s.closed();
    closed.then(() => {
      s.stream.getTracks().forEach(t => t.stop());
      s.context?.close().catch(() => {});
      s.state?.({ state: "transcribing" });
      s.queue.then(() => s.state?.({ state: "idle", reason: s.reason }));
    });
  }

  return {
    active: () => !!session,
    onFinal: f => ((onFinal = f), () => {}), onPartial: f => ((onPartial = f), () => {}), onState: f => ((onState = f), () => {}),
    async start({ language } = {}) {
      if (session) return;
      // Créé tout de suite, pendant le toucher : l'iPhone l'exige.
      const context = AC ? new AC() : null;
      context?.resume().catch(() => {});
      const s = session = { open: false, queue: Promise.resolve(), fails: 0, reason: "stopped", floor: 0.05, context, language: language || "", final: onFinal, state: onState };
      try {
        s.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      } catch (e) {
        session = null; context?.close().catch(() => {});
        say("Micro refusé. Autorise le micro pour SLORY dans les réglages du téléphone.");
        throw e;
      }
      // Arrêt demandé pendant la demande d'autorisation.
      if (session !== s) { s.stream.getTracks().forEach(t => t.stop()); context?.close().catch(() => {}); return; }
      if (context) { s.meter = context.createAnalyser(); s.meter.fftSize = 1024; context.createMediaStreamSource(s.stream).connect(s.meter); }
      s.open = true; segment(s); s.timer = setInterval(() => tick(s), 100);
      s.state?.({ state: "listening" });
    },
    async stop() { const s = session; if (!s) return; session = null; finish(s); },
  };
})();
