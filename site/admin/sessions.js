// 提示セット：録音のとき話者に見せる語と例文を、話者ごとに選んで並べる。
// セットはデータ用リポジトリの regions/<地域>/sessions/<id>.json に保存する（公開サイトには出ない）。
import { GitHub, GitHubError } from "../assets/github.js";

const OWNER = "maezling-projects";
const REPO = "dialects-data";
const TOKEN_KEY = "dialects-token";

const $ = (id) => document.getElementById(id);

const state = {
  gh: null,
  login: "",
  regionId: "",
  entries: new Map(), // id -> entry
  sets: new Map(), // id -> { data, sha }
  current: null, // 編集中のセット { id|null, title, speaker, items: [{ entry, targets: [] }] }
  dirty: false,
};

// ---------- 補助 ----------

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k.startsWith("data-") || k.startsWith("aria-")) node.setAttribute(k, v);
    else node[k] = v;
  }
  for (const c of children) if (c != null) node.append(c);
  return node;
}

function showMsg(id, text, kind = "") {
  const m = $(id);
  m.textContent = text;
  m.className = `msg ${kind}`;
}

function norm(s) {
  return (s ?? "")
    .normalize("NFKC")
    .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60))
    .replace(/\s+/g, "")
    .toLowerCase();
}

function describeError(e) {
  if (e instanceof GitHubError) {
    if (e.status === 401) return "トークンが無効か、期限が切れています。ログインし直してください。";
    if (e.status === 403) return "権限がありません。トークンの設定（Contents の Read and write）を確認してください。";
    if (e.status === 404) return "データが見つかりません。";
    if (e.status >= 500) return `GitHub 側で一時的な不具合が起きました（${e.status}）。少し待ってから、もう一度操作してください。`;
    return `GitHub からエラーが返りました（${e.status}${e.message ? "：" + e.message : ""}）`;
  }
  return e?.message ?? String(e);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function markDirty() {
  state.dirty = true;
  showMsg("set-msg", "保存していない変更があります。");
}

// ---------- 読み込み ----------

async function init() {
  const token = sessionStorage.getItem(TOKEN_KEY) ?? localStorage.getItem(TOKEN_KEY);
  if (!token) {
    $("need-login").hidden = false;
    return;
  }
  const gh = new GitHub(token, OWNER, REPO);
  try {
    const user = await gh.user();
    await gh.repoInfo();
    state.gh = gh;
    state.login = user.login;
  } catch (e) {
    $("need-login").hidden = false;
    showMsg("login-msg", `${describeError(e)}「項目の入力」の画面でログインし直してください。`, "error");
    return;
  }
  $("who-name").textContent = `${state.login} でログイン中`;
  $("who").hidden = false;
  $("app").hidden = false;
  await loadRegions();
}

async function loadRegions() {
  const res = await state.gh.request("GET", `/repos/${OWNER}/${REPO}/contents/regions?ref=${state.gh.branch}`);
  const ids = res.filter((x) => x.type === "dir").map((x) => x.name).sort();
  const sel = $("region");
  sel.replaceChildren(...ids.map((id) => el("option", { value: id }, id)));
  sel.hidden = ids.length < 2;
  const saved = localStorage.getItem("dialects-region");
  state.regionId = ids.includes(saved) ? saved : ids[0];
  sel.value = state.regionId;
  await loadAll();
}

async function loadAll() {
  showMsg("sets-msg", "読み込み中…");
  const base = `regions/${state.regionId}`;
  const [entries, sets] = await Promise.all([state.gh.listJson(`${base}/entries`), state.gh.listJson(`${base}/sessions`)]);
  state.entries = new Map(entries.map((f) => [f.data.id, f.data]));
  state.sets = new Map(sets.map((f) => [f.data.id, { data: f.data, sha: f.sha }]));
  showMsg("sets-msg", "");
  renderSetList();
  if (state.current) {
    renderItems();
    renderPicker();
  }
}

// ---------- セットの一覧 ----------

function renderSetList() {
  const sets = [...state.sets.values()].map((s) => s.data).sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""));
  $("set-list").replaceChildren(
    ...sets.map((s) => {
      const n = cardsOf(s).length;
      const b = el(
        "button",
        { type: "button", class: `set-link${state.current?.id === s.id ? " selected" : ""}` },
        el("span", { class: "set-name" }, s.title || "（名前なし）"),
        el("span", { class: "set-info" }, `${s.speaker ? `${s.speaker}・` : ""}${n} 枚・${s.updated_by ?? s.created_by ?? ""}`),
      );
      b.addEventListener("click", () => openSet(s.id));
      return el("li", {}, b);
    }),
  );
  if (sets.length === 0) $("set-list").append(el("li", { class: "hint-text" }, "まだありません。"));
}

function confirmDiscard() {
  return !state.dirty || confirm("保存していない変更があります。破棄してよろしいですか？");
}

function openSet(id) {
  if (!confirmDiscard()) return;
  const s = state.sets.get(id);
  state.current = structuredClone(s.data);
  state.dirty = false;
  showEditor();
}

function newSet() {
  if (!confirmDiscard()) return;
  state.current = { id: null, title: "", speaker: "", items: [] };
  state.dirty = false;
  showEditor();
  $("s-title").focus();
}

// 開いているセットの項目と順番を引き継いで、新しいセットを作る（保存するまでは一覧に出ない）。
function copySet() {
  if (!state.current) return;
  if (state.dirty && !confirm("保存していない変更は、コピーのほうだけに入ります（元のセットは最後に保存した内容のままです）。コピーしますか？")) return;
  readForm();
  const { title, items } = state.current;
  state.current = { id: null, title: `${title} のコピー`, speaker: "", items: structuredClone(items) };
  state.dirty = true;
  showEditor();
  showMsg("set-msg", "コピーを作りました。名前や項目を直してから「保存」を押してください。", "ok");
  $("s-title").focus();
  $("s-title").select();
}

function showEditor() {
  $("editor").hidden = false;
  $("s-title").value = state.current.title ?? "";
  $("s-speaker").value = state.current.speaker ?? "";
  $("set-editor-title").textContent = state.current.id ? "提示セットを編集" : "新しい提示セット";
  $("delete-set").hidden = !state.current.id;
  $("copy-set").hidden = !state.current.id;
  showMsg("set-msg", "");
  renderSetList();
  renderItems();
  renderPicker();
}

// ---------- 見せる順番 ----------

function targetsOf(entry) {
  return ["headword", ...(entry.examples ?? []).map((x) => x.id)];
}

function addItem(entryId) {
  const e = state.entries.get(entryId);
  if (!e || state.current.items.some((i) => i.entry === entryId)) return;
  state.current.items.push({ entry: entryId, targets: targetsOf(e) });
  markDirty();
  renderItems();
  renderPicker();
}

function moveItem(i, d) {
  const items = state.current.items;
  const j = i + d;
  if (j < 0 || j >= items.length) return;
  [items[i], items[j]] = [items[j], items[i]];
  markDirty();
  renderItems();
}

function removeItem(i) {
  state.current.items.splice(i, 1);
  markDirty();
  renderItems();
  renderPicker();
}

function toggleTarget(item, target, on) {
  const e = state.entries.get(item.entry);
  const set = new Set(item.targets);
  if (on) set.add(target);
  else set.delete(target);
  // 並びは項目の中の順（見出し語→例文1→例文2…）にそろえる。
  item.targets = targetsOf(e ?? { examples: [] }).filter((t) => set.has(t));
  markDirty();
  updateCount();
}

function renderItems() {
  const items = state.current.items;
  $("items").replaceChildren(
    ...items.map((item, i) => {
      const e = state.entries.get(item.entry);
      if (!e) {
        return el(
          "li",
          { class: "set-item missing" },
          el("span", {}, `項目 ${item.entry} は削除されたため、見せません。`),
          el("button", { type: "button", class: "link danger-text", onclick: () => removeItem(i) }, "外す"),
        );
      }
      const checks = targetsOf(e).map((t) => {
        const ex = t === "headword" ? null : e.examples.find((x) => x.id === t);
        const box = el("input", { type: "checkbox", checked: item.targets.includes(t) });
        box.addEventListener("change", () => toggleTarget(item, t, box.checked));
        return el("label", { class: "target" }, box, " ", ...(t === "headword" ? [el("b", {}, e.headword)] : ["例文：", ...DialectText.nodes(ex.text)]));
      });
      const tools = el(
        "span",
        { class: "item-tools" },
        el("button", { type: "button", class: "icon-btn", title: "上へ", "aria-label": "上へ", disabled: i === 0, onclick: () => moveItem(i, -1) }, "↑"),
        el("button", { type: "button", class: "icon-btn", title: "下へ", "aria-label": "下へ", disabled: i === items.length - 1, onclick: () => moveItem(i, 1) }, "↓"),
        el("button", { type: "button", class: "link danger-text", onclick: () => removeItem(i) }, "外す"),
      );
      return el("li", { class: "set-item" }, el("div", { class: "targets" }, ...checks), tools);
    }),
  );
  $("items-empty").hidden = items.length > 0;
  updateCount();
}

function updateCount() {
  $("card-count").textContent = `（${cardsOf(state.current).length} 枚）`;
}

// ---------- 項目を追加する ----------

function renderPicker() {
  const q = norm($("pick-filter").value);
  const onlyTarget = $("pick-target").checked;
  const inSet = new Set(state.current.items.map((i) => i.entry));
  const rows = [...state.entries.values()]
    .filter((d) => !onlyTarget || d.record_target)
    .filter((d) => !q || norm([d.headword, d.reading, d.meaning, d.source].join(" ")).includes(q))
    .sort((a, b) => (a.reading || a.headword).localeCompare(b.reading || b.headword, "ja"));
  $("pick-body").replaceChildren(
    ...rows.map((d) => {
      const added = inSet.has(d.id);
      const btn = el("button", { type: "button", class: "secondary small", disabled: added }, added ? "追加済み" : "追加");
      btn.addEventListener("click", () => addItem(d.id));
      return el(
        "tr",
        {},
        el("td", {}, btn),
        el("td", { class: "hw" }, d.headword),
        el("td", {}, d.reading ?? ""),
        el("td", {}, String((d.examples ?? []).length)),
        el("td", {}, d.created_by ?? ""),
      );
    }),
  );
  if (rows.length === 0) {
    $("pick-body").append(
      el("tr", {}, el("td", { colSpan: 5, class: "hint-text" }, onlyTarget ? "「録音対象」の印が付いた項目がありません。印を付けるか、「録音対象だけ」を外してください。" : "項目がありません。")),
    );
  }
}

// ---------- 提示する内容 ----------

function cardsOf(set) {
  const cards = [];
  for (const item of set?.items ?? []) {
    const e = state.entries.get(item.entry);
    if (!e) continue;
    for (const t of item.targets) {
      if (t === "headword") {
        // 見出し語は語源的な漢字表記のことがあるので、話者には読みを主に見せる。
        const main = e.reading || e.headword;
        cards.push({ entry: e.id, target: t, main, sub: main !== e.headword ? e.headword : "", text: e.headword, gloss: e.meaning ?? "" });
      } else {
        const ex = (e.examples ?? []).find((x) => x.id === t);
        if (ex) cards.push({ entry: e.id, target: t, main: ex.text, sub: "", gloss: ex.translation ?? "", words: [e.headword, e.reading].filter(Boolean) });
      }
    }
  }
  return cards;
}

function readForm() {
  state.current.title = $("s-title").value.trim();
  state.current.speaker = $("s-speaker").value.trim();
}

function presentData() {
  readForm();
  return {
    title: state.current.title,
    speaker: state.current.speaker,
    setId: state.current.id,
    cards: cardsOf(state.current),
  };
}

function present() {
  const d = presentData();
  if (d.cards.length === 0) {
    showMsg("set-msg", "見せる語・例文がありません。", "error");
    return;
  }
  window.Presenter.open(d);
}

function printCards() {
  const d = presentData();
  if (d.cards.length === 0) {
    showMsg("set-msg", "見せる語・例文がありません。", "error");
    return;
  }
  const foot = `${d.title}${d.speaker ? `（${d.speaker}）` : ""}`;
  $("print-cards").replaceChildren(
    ...d.cards.map((c, i) => {
      const card = el(
        "section",
        { class: `print-card ${c.target === "headword" ? "pr-head" : "pr-example"}` },
        el("p", { class: "pr-main" }, ...window.Presenter.mainNodes(c)),
        c.sub ? el("p", { class: "pr-alt" }, `（${c.sub}）`) : null,
        c.gloss ? el("p", { class: "pr-gloss" }, c.gloss) : null,
        el("p", { class: "print-foot" }, `${foot}　${i + 1} / ${d.cards.length}`),
      );
      // 長い語も1行に収まるよう、字数から文字の大きさを決める（present.css）。
      if (c.target === "headword") card.style.setProperty("--chars", Math.max([...c.main].length, [...c.sub].length + 2));
      return card;
    }),
  );
  window.print();
}

// 持ち出し用ファイル：提示画面と、このセットの内容だけを1つの HTML にまとめる。
async function exportFile() {
  const d = presentData();
  if (d.cards.length === 0) {
    showMsg("set-msg", "見せる語・例文がありません。", "error");
    return;
  }
  try {
    const [text, recorder, present, css] = await Promise.all(
      ["../assets/text.js", "recorder.js", "present.js", "present.css"].map(async (f) => {
        const res = await fetch(f, { cache: "no-cache" });
        if (!res.ok) throw new Error(`${f} を読めませんでした（${res.status}）`);
        return res.text();
      }),
    );
    const js = `${text}\n${recorder}\n${present}`;
    const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
    // </script> などが紛れても壊れないよう、JSON の < はエスケープする。
    const json = JSON.stringify({ ...d, exported_at: new Date().toISOString() }).replace(/</g, "\\u003c");
    const html = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(d.title || "提示セット")}</title>
<style>
html, body { margin: 0; height: 100%; background: #fffdf8; }
${css.replace(/<\/style/gi, "<\\/style")}
</style>
</head>
<body>
<script>window.PRESENT_DATA = ${json};</script>
<script>
${js.replace(/<\/script/gi, "<\\/script")}
</script>
</body>
</html>
`;
    const name = `提示_${(d.title || "セット").replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 40)}.html`;
    const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    const a = el("a", { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    showMsg("set-msg", `「${name}」を保存しました。録音に使うパソコンに入れておいてください。`, "ok");
  } catch (e) {
    showMsg("set-msg", describeError(e), "error");
  }
}

// ---------- 保存・削除 ----------

function newId() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${Math.random().toString(36).slice(2, 6)}`;
}

async function saveSet() {
  readForm();
  const cur = state.current;
  if (!cur.title) {
    showMsg("set-msg", "セットの名前を入力してください。", "error");
    $("s-title").focus();
    return;
  }
  const btn = $("save-set");
  btn.disabled = true;
  showMsg("set-msg", "保存中…");
  const now = new Date().toISOString();
  const isNew = !cur.id;
  const prev = isNew ? null : state.sets.get(cur.id);
  const data = {
    id: cur.id ?? newId(),
    title: cur.title,
    speaker: cur.speaker,
    items: cur.items.map(({ entry, targets }) => ({ entry, targets })),
    created_by: prev?.data.created_by ?? state.login,
    created_at: prev?.data.created_at ?? now,
    updated_by: state.login,
    updated_at: now,
  };
  const path = `regions/${state.regionId}/sessions/${data.id}.json`;
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        const sha = await state.gh.writeJson(path, data, prev?.sha ?? null, `${isNew ? "提示セットを追加" : "提示セットを更新"}: ${data.title}`);
        state.sets.set(data.id, { data, sha });
        break;
      } catch (e) {
        if (!(e instanceof GitHubError) || e.status !== 409 || attempt >= 7) throw e;
        if (prev) {
          const latest = await state.gh.readJson(path);
          if (latest.sha !== prev.sha) throw new Error("ほかの人がこのセットを先に変更しました。ページを読み込み直してから、もう一度編集してください。");
        }
        await sleep(400 + Math.random() * 800);
      }
    }
    state.current = structuredClone(data);
    state.dirty = false;
    showEditor();
    showMsg("set-msg", `保存しました：${data.title}`, "ok");
  } catch (e) {
    showMsg("set-msg", describeError(e), "error");
  } finally {
    btn.disabled = false;
  }
}

async function deleteSet() {
  const cur = state.sets.get(state.current?.id);
  if (!cur) return;
  if (!confirm(`提示セット「${cur.data.title}」を削除します。よろしいですか？（項目そのものは消えません）`)) return;
  try {
    await state.gh.deleteFile(`regions/${state.regionId}/sessions/${cur.data.id}.json`, cur.sha, `提示セットを削除: ${cur.data.title}`);
    state.sets.delete(cur.data.id);
    state.current = null;
    state.dirty = false;
    $("editor").hidden = true;
    renderSetList();
    showMsg("sets-msg", `削除しました：${cur.data.title}`, "ok");
  } catch (e) {
    showMsg("set-msg", describeError(e), "error");
  }
}

// ---------- 起動 ----------

$("logout").addEventListener("click", () => {
  sessionStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(TOKEN_KEY);
  location.href = "./";
});
$("new-set").addEventListener("click", newSet);
$("save-set").addEventListener("click", saveSet);
$("copy-set").addEventListener("click", copySet);
$("present").addEventListener("click", present);
$("print").addEventListener("click", printCards);
$("export").addEventListener("click", exportFile);
$("delete-set").addEventListener("click", deleteSet);
$("s-title").addEventListener("input", markDirty);
$("s-speaker").addEventListener("input", markDirty);
$("pick-filter").addEventListener("input", renderPicker);
$("pick-target").addEventListener("change", renderPicker);
$("region").addEventListener("change", async () => {
  if (!confirmDiscard()) {
    $("region").value = state.regionId;
    return;
  }
  state.regionId = $("region").value;
  localStorage.setItem("dialects-region", state.regionId);
  state.current = null;
  state.dirty = false;
  $("editor").hidden = true;
  await loadAll();
});
window.addEventListener("beforeunload", (ev) => {
  if (state.dirty) {
    ev.preventDefault();
    ev.returnValue = "";
  }
});

init().catch((e) => {
  $("need-login").hidden = false;
  showMsg("login-msg", describeError(e), "error");
});
