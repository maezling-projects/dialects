"use strict";

(async () => {
  const list = document.getElementById("regions");
  try {
    const res = await fetch("regions.json", { cache: "no-cache" });
    if (!res.ok) throw new Error(res.status);
    const { regions } = await res.json();
    for (const r of regions) {
      const li = document.createElement("li");
      const a = document.createElement("a");
      a.href = `${r.id}/`;
      a.className = "region-card";
      const h = document.createElement("h2");
      h.textContent = r.title;
      const p = document.createElement("p");
      p.textContent = r.description;
      const n = document.createElement("p");
      n.className = "meta";
      n.textContent = `${r.count} 語`;
      a.append(h, p, n);
      li.append(a);
      list.append(li);
    }
  } catch {
    const err = document.getElementById("error");
    err.textContent = "一覧を読み込めませんでした。";
    err.hidden = false;
  }
})();
