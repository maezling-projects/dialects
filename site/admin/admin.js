import { GitHub, GitHubError } from "../assets/github.js";

const OWNER = "maezling-projects";
const REPO = "dialects-data";
const TOKEN_KEY = "dialects-token";

const $ = (id) => document.getElementById(id);

const state = {
  gh: null,
  login: "",
  regionId: "",
  region: null,
  entries: new Map(), // id -> { data, sha }
  editingId: null,
  loadedAt: null,
};

// ---------- 文字の正規化 ----------

function toHiragana(s) {
  return (s ?? "").replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
}

function norm(s) {
  return toHiragana((s ?? "").normalize("NFKC")).replace(/\s+/g, "").toLowerCase();
}

// ---------- 表示の補助 ----------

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

function statusLabel(d) {
  if (d.review === "approved") return "確認済み";
  if ((d.recordings ?? []).length > 0) return "録音あり";
  return d.record_target ? "項目のみ（録音対象）" : "項目のみ";
}

function describeError(e) {
  if (e instanceof GitHubError) {
    if (e.status === 401) return "トークンが無効か、期限が切れています。ログインし直してください。";
    if (e.status === 403) return "権限がありません。トークンの設定（Contents の Read and write）を確認してください。";
    if (e.status === 404) return "データが見つかりません。トークンの設定か、担当教員の承認待ちでないかを確認してください。";
    if (e.status >= 500) return `GitHub 側で一時的な不具合が起きました（${e.status}）。少し待ってから、もう一度操作してください。`;
    return `GitHub からエラーが返りました（${e.status}${e.message ? "：" + e.message : ""}）`;
  }
  return `通信できませんでした（${e.message}）`;
}

// ---------- ログイン ----------

async function tryLogin(token, remember) {
  const gh = new GitHub(token, OWNER, REPO);
  const user = await gh.user();
  let info;
  try {
    info = await gh.repoInfo();
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) {
      throw new Error(
        "データ用のリポジトリを開けません。トークンの Resource owner が maezling-projects か、dialects-data を選んだか、担当教員の承認待ちでないかを確認してください。",
      );
    }
    throw e;
  }
  if (!info.permissions?.push) throw new Error("書き込み権限がありません。チームに追加されているか、担当教員に確認してください。");
  state.gh = gh;
  state.login = user.login;
  sessionStorage.setItem(TOKEN_KEY, token);
  if (remember) localStorage.setItem(TOKEN_KEY, token);
  $("who-name").textContent = `${user.login} でログイン中`;
  $("who").hidden = false;
  $("login").hidden = true;
  $("app").hidden = false;
  await loadRegions();
}

function logout() {
  sessionStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(TOKEN_KEY);
  location.reload();
}

// ---------- 読み込み ----------

async function loadRegions() {
  const res = await state.gh.request("GET", `/repos/${OWNER}/${REPO}/contents/regions?ref=${state.gh.branch}`);
  const ids = res.filter((x) => x.type === "dir").map((x) => x.name).sort();
  const sel = $("region");
  sel.replaceChildren(...ids.map((id) => el("option", { value: id }, id)));
  sel.hidden = ids.length < 2;
  const saved = localStorage.getItem("dialects-region");
  state.regionId = ids.includes(saved) ? saved : ids[0];
  sel.value = state.regionId;
  await loadRegion();
}

async function loadRegion() {
  const base = `regions/${state.regionId}`;
  const { data } = await state.gh.readJson(`${base}/region.json`);
  state.region = data;
  $("list-title").textContent = `項目の一覧（${data.name}）`;
  const pos = $("f-pos");
  const current = pos.value;
  pos.replaceChildren(el("option", { value: "" }, "（未定）"), ...data.parts_of_speech.map((p) => el("option", { value: p }, p)));
  pos.value = current;
  await loadEntries();
}

async function loadEntries() {
  showMsg("list-count", "読み込み中…");
  const files = await state.gh.listJson(`regions/${state.regionId}/entries`);
  state.entries = new Map(files.map((f) => [f.data.id, { data: f.data, sha: f.sha }]));
  state.loadedAt = new Date();
  renderList();
  checkDuplicate();
}

// ---------- 一覧 ----------

function renderList() {
  const q = norm($("filter").value);
  const rows = [...state.entries.values()]
    .map((e) => e.data)
    .filter((d) => !q || norm([d.headword, d.reading, d.source, d.created_by, d.meaning].join(" ")).includes(q));
  if ($("sort").value === "kana") {
    rows.sort((a, b) => (a.reading || a.headword).localeCompare(b.reading || b.headword, "ja"));
  } else {
    rows.sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? "") || b.id.localeCompare(a.id));
  }
  $("entries-body").replaceChildren(
    ...rows.map((d) => {
      const tr = el(
        "tr",
        { tabIndex: 0, "data-id": d.id, class: d.id === state.editingId ? "selected" : "" },
        el("td", { class: "hw" }, d.headword),
        el("td", {}, d.reading ?? ""),
        el("td", {}, d.pos ?? ""),
        el("td", { class: "src" }, d.source ?? ""),
        el("td", {}, statusLabel(d)),
        el("td", {}, d.created_by ?? ""),
      );
      tr.addEventListener("click", () => startEdit(d.id));
      tr.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") startEdit(d.id);
      });
      return tr;
    }),
  );
  const time = state.loadedAt?.toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" }) ?? "";
  const total = state.entries.size;
  $("list-count").textContent = `${rows.length === total ? `${total} 件` : `${total} 件中 ${rows.length} 件`}（${time} 時点）`;
  $("list-count").className = "count";
}

// ---------- 入力欄 ----------

function exampleRow(ex = { id: "", text: "", translation: "" }) {
  const li = el("li", { "data-id": ex.id });
  const text = el("input", { value: ex.text ?? "", placeholder: "例文（方言）", "aria-label": "例文" });
  const tr = el("input", { value: ex.translation ?? "", placeholder: "共通語訳", "aria-label": "共通語訳" });
  const rm = el("button", { type: "button", class: "link danger-text" }, "この例文を消す");
  rm.addEventListener("click", () => li.remove());
  // 読み仮名などの記号を使ったときだけ、見え方を下に出す。
  const preview = el("p", { class: "ruby-preview", lang: "ja" });
  const update = () => {
    const marked = DialectText.parse(text.value).some((p) => p.ruby || p.keep);
    preview.hidden = !marked;
    if (marked) preview.replaceChildren("見え方：", ...DialectText.nodes(text.value));
  };
  text.addEventListener("input", update);
  update();
  li.append(text, preview, tr, rm);
  return li;
}

function readExamples(existing) {
  const used = new Set(existing.map((x) => x.id));
  let n = Math.max(0, ...existing.map((x) => Number(String(x.id).replace(/\D/g, "")) || 0));
  const out = [];
  for (const li of $("f-examples").children) {
    const [text, translation] = [...li.querySelectorAll("input")].map((i) => i.value.trim());
    if (!text && !translation) continue;
    let id = li.dataset.id;
    if (!id) {
      do id = `ex${++n}`;
      while (used.has(id));
      used.add(id);
    }
    out.push({ id, text, translation });
  }
  return out;
}

function fillForm(d) {
  $("f-headword").value = d?.headword ?? "";
  $("f-reading").value = d?.reading ?? "";
  $("f-pos").value = d?.pos ?? "";
  $("f-meaning").value = d?.meaning ?? "";
  $("f-source").value = d?.source ?? "";
  $("f-usage").value = d?.usage ?? "";
  $("f-notes").value = d?.notes ?? "";
  $("f-target").checked = Boolean(d?.record_target);
  $("f-examples").replaceChildren(...(d?.examples ?? []).map(exampleRow));
}

function startEdit(id) {
  const e = state.entries.get(id);
  if (!e) return;
  state.editingId = id;
  fillForm(e.data);
  $("editor-title").textContent = `項目を編集（${id}）`;
  $("cancel").hidden = false;
  $("delete").hidden = false;
  $("keep-wrap").hidden = true;
  showMsg("form-msg", "");
  checkDuplicate();
  renderList();
  $("f-headword").focus();
}

function startNew({ keep = false } = {}) {
  const source = $("f-source").value;
  const pos = $("f-pos").value;
  state.editingId = null;
  fillForm(null);
  if (keep) {
    $("f-source").value = source;
    $("f-pos").value = pos;
  }
  $("editor-title").textContent = "新しい項目";
  $("cancel").hidden = true;
  $("delete").hidden = true;
  $("keep-wrap").hidden = false;
  checkDuplicate();
  renderList();
}

function duplicates() {
  const hw = norm($("f-headword").value);
  const rd = norm($("f-reading").value);
  if (!hw && !rd) return [];
  return [...state.entries.values()]
    .map((e) => e.data)
    .filter((d) => d.id !== state.editingId)
    .filter((d) => {
      const keys = [norm(d.headword), norm(d.reading)].filter(Boolean);
      return (hw && keys.includes(hw)) || (rd && keys.includes(rd));
    });
}

function checkDuplicate() {
  const dups = duplicates();
  const box = $("dup");
  box.hidden = dups.length === 0;
  box.textContent = dups.length
    ? `同じ見出し・読みの項目がすでにあります：${dups.map((d) => `${d.headword}（${d.id}、${d.created_by ?? "入力者不明"}）`).join("、")}`
    : "";
}

// ---------- 保存・削除 ----------

function nextId() {
  const nums = [...state.entries.keys()].map((id) => Number(id)).filter(Number.isFinite);
  return String(Math.max(0, ...nums) + 1).padStart(4, "0");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function createEntry(fields) {
  const now = new Date().toISOString();
  for (let attempt = 0; attempt < 8; attempt++) {
    const id = nextId();
    const data = {
      id,
      ...fields,
      accent: "",
      recordings: [],
      review: "draft",
      internal_notes: "",
      created_by: state.login,
      created_at: now,
      updated_by: state.login,
      updated_at: now,
    };
    try {
      const sha = await state.gh.writeJson(`regions/${state.regionId}/entries/${id}.json`, data, null, `項目を追加: ${data.headword} (${id})`);
      state.entries.set(id, { data, sha });
      return data;
    } catch (e) {
      // 422: 同じ番号のファイルをほかの人が先に作った。409: 同時に保存が重なった。どちらも読み直してやり直す。
      if (!(e instanceof GitHubError) || ![409, 422].includes(e.status)) throw e;
      await sleep(400 + Math.random() * 800);
      await loadEntries();
    }
  }
  throw new Error("保存が混み合っています。少し待ってから、もう一度保存してください。");
}

async function updateEntry(id, fields) {
  const cur = state.entries.get(id);
  const data = { ...cur.data, ...fields, updated_by: state.login, updated_at: new Date().toISOString() };
  const path = `regions/${state.regionId}/entries/${id}.json`;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const sha = await state.gh.writeJson(path, data, cur.sha, `項目を更新: ${data.headword} (${id})`);
      state.entries.set(id, { data, sha });
      return data;
    } catch (e) {
      if (!(e instanceof GitHubError) || e.status !== 409) throw e;
      // 409 は、ほかの人の変更と重なったか、別の項目の保存と同時だったか。読み直して区別する。
      const latest = await state.gh.readJson(path);
      if (latest.sha !== cur.sha) {
        throw new Error("ほかの人がこの項目を先に変更しました。「最新の状態にする」を押してから、もう一度編集してください。");
      }
      await sleep(400 + Math.random() * 800);
    }
  }
  throw new Error("保存が混み合っています。少し待ってから、もう一度保存してください。");
}

function readFields(existingExamples) {
  return {
    headword: $("f-headword").value.trim(),
    reading: toHiragana($("f-reading").value.trim()),
    pos: $("f-pos").value,
    meaning: $("f-meaning").value.trim(),
    source: $("f-source").value.trim(),
    usage: $("f-usage").value.trim(),
    notes: $("f-notes").value.trim(),
    record_target: $("f-target").checked,
    examples: readExamples(existingExamples),
  };
}

async function save(ev) {
  ev.preventDefault();
  const editing = state.editingId ? state.entries.get(state.editingId) : null;
  const fields = readFields(editing?.data.examples ?? []);
  if (!fields.headword) {
    showMsg("form-msg", "見出し語を入力してください。", "error");
    return;
  }
  const dups = duplicates();
  if (dups.length && !confirm(`同じ見出し・読みの項目がすでにあります（${dups.map((d) => d.headword).join("、")}）。それでも保存しますか？`)) {
    return;
  }
  const btn = $("save");
  btn.disabled = true;
  showMsg("form-msg", "保存中…");
  try {
    if (editing) {
      const d = await updateEntry(state.editingId, fields);
      // 保存したら編集を終え、新しい項目の入力に戻る（入力欄を残すと、次の入力で既存の項目を書き換えてしまう）。
      startNew();
      showMsg("form-msg", `保存しました：${d.headword}（${d.id}）。続けて新しい項目を入力できます。`, "ok");
      $("f-headword").focus();
    } else {
      const d = await createEntry(fields);
      startNew({ keep: $("keep").checked });
      showMsg("form-msg", `追加しました：${d.headword}（${d.id}）。続けて次の項目を入力できます。`, "ok");
      $("f-headword").focus();
    }
  } catch (e) {
    showMsg("form-msg", e instanceof GitHubError ? describeError(e) : e.message, "error");
  } finally {
    btn.disabled = false;
  }
}

async function remove() {
  const id = state.editingId;
  const cur = state.entries.get(id);
  if (!cur) return;
  if ((cur.data.recordings ?? []).length > 0) {
    alert("録音が登録されている項目は削除できません。担当教員に相談してください。");
    return;
  }
  if (!confirm(`「${cur.data.headword}」（${id}）を削除します。よろしいですか？`)) return;
  try {
    await state.gh.deleteFile(`regions/${state.regionId}/entries/${id}.json`, cur.sha, `項目を削除: ${cur.data.headword} (${id})`);
    state.entries.delete(id);
    startNew();
    showMsg("form-msg", `削除しました：${cur.data.headword}（${id}）`, "ok");
  } catch (e) {
    showMsg("form-msg", e instanceof GitHubError && e.status === 409
      ? "ほかの人がこの項目を先に変更しました。「最新の状態にする」を押してから、もう一度操作してください。"
      : describeError(e), "error");
  }
}

// ---------- 起動 ----------

$("login-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const token = $("token").value.trim();
  showMsg("login-msg", "確認中…");
  try {
    await tryLogin(token, $("remember").checked);
  } catch (e) {
    showMsg("login-msg", e instanceof GitHubError ? describeError(e) : e.message, "error");
  }
});
$("logout").addEventListener("click", logout);
$("entry-form").addEventListener("submit", save);
$("cancel").addEventListener("click", () => {
  startNew();
  showMsg("form-msg", "");
});
$("delete").addEventListener("click", remove);
$("add-example").addEventListener("click", () => {
  const row = exampleRow();
  $("f-examples").append(row);
  row.querySelector("input").focus();
});
$("f-headword").addEventListener("input", checkDuplicate);
$("f-reading").addEventListener("input", checkDuplicate);
$("f-reading").addEventListener("blur", () => {
  $("f-reading").value = toHiragana($("f-reading").value);
});
$("filter").addEventListener("input", renderList);
$("sort").addEventListener("change", renderList);
$("reload").addEventListener("click", async () => {
  try {
    await loadEntries();
  } catch (e) {
    showMsg("list-count", describeError(e), "error");
  }
});
$("region").addEventListener("change", async () => {
  state.regionId = $("region").value;
  localStorage.setItem("dialects-region", state.regionId);
  startNew();
  await loadRegion();
});

(async () => {
  const token = sessionStorage.getItem(TOKEN_KEY) ?? localStorage.getItem(TOKEN_KEY);
  if (token) {
    try {
      await tryLogin(token, false);
      return;
    } catch (e) {
      showMsg("login-msg", e instanceof GitHubError ? describeError(e) : e.message, "error");
    }
  }
  $("login").hidden = false;
})();
