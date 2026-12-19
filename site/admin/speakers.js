// 話者：話者番号と、公開に同意を得た属性を管理する。氏名・連絡先はここに入れない。
import { GitHub, GitHubError } from "../assets/github.js";
import { readWavInfo } from "./wav.js";

const OWNER = "maezling-projects";
const REPO = "dialects-data";
const TOKEN_KEY = "dialects-token";
const AGES = ["10代", "20代", "30代", "40代", "50代", "60代", "70代", "80代", "90代", "100歳以上"];

const $ = (id) => document.getElementById(id);
const state = { gh: null, login: "", regionId: "", speakers: new Map(), counts: new Map(), editing: null };

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else node[k] = v;
  }
  for (const c of children) if (c != null) node.append(c);
  return node;
}

function showMsg(id, text, kind = "") {
  $(id).textContent = text;
  $(id).className = `msg ${kind}`;
}

function describeError(e) {
  if (e instanceof GitHubError) {
    if (e.status === 401) return "トークンが無効か、期限が切れています。ログインし直してください。";
    if (e.status === 403) return "権限がありません。";
    if (e.status >= 500) return `GitHub 側で一時的な不具合が起きました（${e.status}）。少し待ってから、もう一度操作してください。`;
    return `GitHub からエラーが返りました（${e.status}${e.message ? "：" + e.message : ""}）`;
  }
  return e?.message ?? String(e);
}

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
  $("f-age").replaceChildren(el("option", { value: "" }, "（選ぶ）"), ...AGES.map((a) => el("option", {}, a)));
  const res = await gh.request("GET", `/repos/${OWNER}/${REPO}/contents/regions?ref=${gh.branch}`);
  const ids = res.filter((x) => x.type === "dir").map((x) => x.name).sort();
  $("region").replaceChildren(...ids.map((id) => el("option", { value: id }, id)));
  $("region").hidden = ids.length < 2;
  const saved = localStorage.getItem("dialects-region");
  state.regionId = ids.includes(saved) ? saved : ids[0];
  $("region").value = state.regionId;
  $("region").addEventListener("change", () => {
    state.regionId = $("region").value;
    localStorage.setItem("dialects-region", state.regionId);
    closeEditor();
    load();
  });
  $("new").addEventListener("click", () => openEditor(null));
  $("from-log").addEventListener("change", async () => {
    const f = $("from-log").files[0];
    $("from-log").value = "";
    if (f) await openLog(f);
  });
  $("cancel").addEventListener("click", closeEditor);
  $("form").addEventListener("submit", save);
  await load();
}

async function load() {
  showMsg("list-msg", "読み込み中…");
  const base = `regions/${state.regionId}`;
  const [speakers, entries] = await Promise.all([state.gh.listJson(`${base}/speakers`), state.gh.listJson(`${base}/entries`)]);
  state.speakers = new Map(speakers.map((f) => [f.data.id, { data: f.data, sha: f.sha }]));
  state.counts = new Map();
  for (const f of entries) for (const r of f.data.recordings ?? []) state.counts.set(r.speaker, (state.counts.get(r.speaker) ?? 0) + 1);
  showMsg("list-msg", state.speakers.size ? "" : "まだ登録されていません。");
  render();
}

function render() {
  const rows = [...state.speakers.values()].map((s) => s.data).sort((a, b) => a.id.localeCompare(b.id, "ja", { numeric: true }));
  // 録音に使われているのに登録されていない番号も出す。
  for (const id of state.counts.keys()) if (!state.speakers.has(id)) rows.push({ id, missing: true });
  $("speakers-table").tBodies[0].replaceChildren(
    ...rows.map((s) => {
      const pub = (v, ok) => (v ? `${v}${ok ? "" : "（非公開）"}` : "—");
      const tr = el(
        "tr",
        { className: `${s.withdrawn ? "withdrawn" : ""}${state.editing === s.id ? " selected" : ""}` },
        el("td", {}, el("b", {}, s.id)),
        el("td", {}, s.missing ? "—" : s.age_group || "—"),
        el("td", {}, s.missing ? "—" : pub(s.gender, s.gender_public)),
        el("td", {}, s.missing ? "—" : pub(s.birthplace, s.birthplace_public)),
        el("td", {}, String(state.counts.get(s.id) ?? 0)),
        el("td", {}, s.missing ? "未登録" : s.withdrawn ? "撤回" : ""),
      );
      tr.addEventListener("click", () => openEditor(s.missing ? null : s.id, s.missing ? s.id : ""));
      return tr;
    }),
  );
}

function nextId() {
  const nums = [...state.speakers.keys()].map((id) => Number(/^S(\d+)$/.exec(id)?.[1] ?? 0));
  return `S${String(Math.max(0, ...nums) + 1).padStart(2, "0")}`;
}

function openEditor(id, presetId = "") {
  const d = id ? state.speakers.get(id).data : null;
  state.editing = id;
  $("editor").hidden = false;
  $("ed-title").textContent = d ? `話者 ${d.id}` : "話者を追加";
  $("f-id").value = d?.id ?? (presetId || nextId());
  $("f-id").readOnly = Boolean(d);
  $("f-age").value = d?.age_group ?? "";
  $("f-gender").value = d?.gender ?? "";
  $("f-gender-public").checked = Boolean(d?.gender_public);
  $("f-birthplace").value = d?.birthplace ?? "";
  $("f-birthplace-public").checked = Boolean(d?.birthplace_public);
  $("f-notes").value = d?.internal_notes ?? "";
  $("f-withdrawn").checked = Boolean(d?.withdrawn);
  showMsg("form-msg", "");
  render();
}

// ---------- 調査の記録から取り込む ----------

const STATE_TEXT = { heard: "聞いたが未入力（録音を確かめてください）", unknown: "わからない", declined: "答えない", known: "前に記録済み" };

async function openLog(file) {
  $("log-result").replaceChildren();
  let log = null;
  try {
    log = /\.wav$/i.test(file.name) ? (await readWavInfo(file)).log : JSON.parse(await file.text());
  } catch {
    // 下でまとめて知らせる。
  }
  if (log?.format !== "dialects-present-log") return showMsg("list-msg", "調査の記録が入っていません。提示画面で録音した WAV か、「提示記録_」で始まるファイルを選んでください。", "error");
  const people = Object.entries(log.info ?? {});
  if (!people.length) return showMsg("list-msg", "この記録には、話者の情報が入っていません（この機能ができる前の記録です）。", "error");
  showMsg("list-msg", "");
  $("log-result").replaceChildren(
    ...people.map(([id, info]) => {
      const show = (label, v) => `${label}：${v ? v.value || STATE_TEXT[v.state] : "伺っていない"}`;
      const b = el("button", { type: "button", className: "secondary small" }, `${id} の入力欄に入れる`);
      b.addEventListener("click", () => fillFromLog(id, info));
      return el("li", {}, b, ` ${show("年代", info.age_group)}／${show("性別", info.gender)}／${show("生育地", info.birthplace)}`);
    }),
  );
}

/** 空いている欄だけに入れる。登録済みの内容と違うときは、書きかえずに知らせる。 */
function fillFromLog(id, info) {
  openEditor(state.speakers.has(id) ? id : null, id);
  const diff = [];
  for (const [key, field, label] of [["age_group", "f-age", "年代"], ["gender", "f-gender", "性別"], ["birthplace", "f-birthplace", "生育地"]]) {
    const v = info[key]?.value;
    if (!v) continue;
    if (!$(field).value) $(field).value = v;
    else if ($(field).value !== v) diff.push(`${label}（記録では「${v}」）`);
  }
  showMsg("form-msg", `記録の内容を入れました。公開の同意は同意書を見て付け、「保存」を押してください。${diff.length ? `登録済みの内容と違うため、書きかえていない欄があります：${diff.join("、")}` : ""}`, diff.length ? "error" : "ok");
}

function closeEditor() {
  state.editing = null;
  $("editor").hidden = true;
  render();
}

async function save(ev) {
  ev.preventDefault();
  const id = $("f-id").value.trim().toUpperCase();
  if (!/^[A-Z0-9_-]+$/.test(id)) return showMsg("form-msg", "話者番号は英数字で入れてください（例：S01）。", "error");
  if (!$("f-age").value) return showMsg("form-msg", "年代を選んでください。", "error");
  const cur = state.editing ? state.speakers.get(state.editing) : null;
  if (!cur && state.speakers.has(id)) return showMsg("form-msg", `${id} はすでに登録されています。`, "error");
  const now = new Date().toISOString();
  const data = {
    ...(cur?.data ?? { created_by: state.login, created_at: now }),
    id,
    age_group: $("f-age").value,
    gender: $("f-gender").value,
    gender_public: $("f-gender-public").checked && Boolean($("f-gender").value),
    birthplace: $("f-birthplace").value.trim(),
    birthplace_public: $("f-birthplace-public").checked && Boolean($("f-birthplace").value.trim()),
    withdrawn: $("f-withdrawn").checked,
    internal_notes: $("f-notes").value.trim(),
    updated_by: state.login,
    updated_at: now,
  };
  if (data.withdrawn && !cur?.data.withdrawn && !confirm(`${id} を「撤回」にします。この話者の録音は公開されなくなります。よろしいですか？`)) return;
  $("save").disabled = true;
  try {
    const sha = await state.gh.writeJson(`regions/${state.regionId}/speakers/${id}.json`, data, cur?.sha ?? null, `${cur ? "話者を更新" : "話者を追加"}: ${id}`);
    state.speakers.set(id, { data, sha });
    state.editing = id;
    $("f-id").readOnly = true;
    $("ed-title").textContent = `話者 ${id}`;
    showMsg("form-msg", "保存しました。", "ok");
    showMsg("list-msg", "");
    render();
  } catch (e) {
    const msg =
      e instanceof GitHubError && (e.status === 409 || e.status === 422)
        ? "ほかの人が先に保存しました。ページを読み込み直してから、もう一度入力してください。"
        : describeError(e);
    showMsg("form-msg", msg, "error");
  } finally {
    $("save").disabled = false;
  }
}

init();
