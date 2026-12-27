const $ = id => document.getElementById(id);
const el = (tag, text, click) => { const e = document.createElement(tag); if (text != null) e.textContent = text; if (click) e.onclick = click; return e; };
async function run(body) {
  const r = await fetch("/api/admin", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, key: $("k").value }) });
  const d = await r.json();
  if (!r.ok) { $("m").textContent = d.error; return null; }
  $("m").textContent = "";
  return d;
}
async function act(body) {
  const d = await run(body);
  if (d) draw(d);
}
function draw(d) {
  const list = $("list");
  list.replaceChildren(el("h2", d.reports.length + " signalement(s)"));
  for (const r of d.reports) {
    const a = el("article");
    a.append(el("p", r.name + " · " + new Date(r.t).toLocaleString("fr-FR")), el("p", r.text));
    if (r.audio) a.append(el("button", "Écouter le vocal", async () => { const x = await run({ action: "audio", audio: r.audio }); if (x?.data?.startsWith("data:")) new Audio(x.data).play(); }));
    a.append(
      el("button", "Supprimer le message", () => act({ action: "remove", user: r.by, post: r.post, audio: r.audio })),
      el("button", "Suspendre le compte", () => confirm("Suspendre ce compte et effacer ses données ?") && act({ action: "suspend", user: r.by })),
      el("button", "Classer", () => act({ action: "dismiss", report: r.id })));
    list.append(a);
  }
  if (d.suspended.length) list.append(el("h2", "Comptes suspendus"));
  for (const u of d.suspended) {
    const a = el("article", u.email + " ");
    a.append(el("button", "Rétablir", () => act({ action: "restore", user: u.id })));
    list.append(a);
  }
}
$("f").onsubmit = e => { e.preventDefault(); act({}); };
