fetch("/api/info").then(r => r.json()).then(d => { if (d.contact) document.getElementById("c").textContent = d.contact; });
