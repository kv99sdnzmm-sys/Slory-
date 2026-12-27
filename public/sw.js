// Permet l'installation et un affichage de secours hors connexion (jamais les données).
const C = "slory-6";
// Tout est mis de côté à l'installation pour que « Sans IA » marche sans connexion.
const FILES = ["/", "voice.js", "shim.js", "app.js", "emblem.png", "name.png", "logo192.png", "manifest.webmanifest", "confidentialite.html"];
self.addEventListener("install", e => e.waitUntil(caches.open(C).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener("activate", e => e.waitUntil(caches.keys().then(k => Promise.all(k.filter(x => x !== C).map(x => caches.delete(x)))).then(() => clients.claim())));
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin || u.pathname.startsWith("/api/") || u.pathname.startsWith("/admin")) return;
  const saved = () => caches.match(e.request, { ignoreSearch: true });
  // Si le serveur ne répond plus ou renvoie une erreur, on sert la copie gardée.
  e.respondWith(fetch(e.request).then(async r => {
    if (r.ok) { const copy = r.clone(); caches.open(C).then(c => c.put(e.request, copy)); return r; }
    return r.status >= 429 ? (await saved()) || r : r;
  }).catch(saved));
});
// Notifications : le texte est demandé au serveur au moment de l'affichage.
self.addEventListener("push", e => e.waitUntil((async () => {
  let n = { title: "SLORY", body: "Du nouveau dans SLORY.", url: "/" };
  try {
    const sub = await self.registration.pushManager.getSubscription();
    const r = await fetch("/api/notice", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ endpoint: sub.endpoint }) });
    if (r.ok) n = await r.json();
  } catch {}
  await self.registration.showNotification(n.title, { body: n.body, icon: "logo192.png", data: n.url });
})()));
self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil(clients.openWindow(e.notification.data || "/"));
});
