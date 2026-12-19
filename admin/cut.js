// 音声の切り出し：会話全体の WAV から、語・例文を読んだ部分を選んで MP3 にし、データ用リポジトリに登録する。
// WAV はこのパソコンの中で読むだけで、送るのは切り出した MP3 だけ。
import { GitHub, GitHubError, bytesToBase64 } from "../assets/github.js";
import { FRAME_SEC, readWavInfo, readMono, scanWav, findBeeps, findSpeech } from "./wav.js";

const OWNER = "maezling-projects";
const REPO = "dialects-data";
const TOKEN_KEY = "dialects-token";
const MP3_RATES = [48000, 44100, 32000, 24000, 22050, 16000];

const $ = (id) => document.getElementById(id);

const state = {
  gh: null,
  login: "",
  regionId: "",
  entries: new Map(), // id -> { data, sha }
  sets: new Map(), // id -> data
  speakers: [], // [{ id, ... }]
  file: null,
  info: null,
  scan: null, // { peak, tone }
  beeps: [],
  beepTime: null, // 録音の中で、記録の t=0 にあたる時刻（秒）
  anchors: [], // 語の位置から時刻を合わせたときの手がかり [{ key, hi, lo }]
  log: null,
  logFromWav: false, // log が WAV に入っていたものか
  cards: [], // [{ entry, target, text, occ: [{ t, tEnd }], points: [{ kind, t, show }] }]
  cur: -1,
  occIndex: 0, // 開いている位置（points の番号）
  win: null, // { start, end, samples, buffer }
  view: null, // { a, b }（録音の中の秒）
  sel: null, // { a, b }
  playhead: null,
  busy: false,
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
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/** 秒を「分:秒.小数」で表す。 */
function fmtTime(sec) {
  if (sec == null || !Number.isFinite(sec)) return "—";
  const sign = sec < 0 ? "-" : "";
  sec = Math.abs(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = (sec % 60).toFixed(2).padStart(5, "0");
  return `${sign}${h ? `${h}:${String(m).padStart(2, "0")}` : m}:${s}`;
}

function localDate(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function targetLabel(entry, target) {
  if (target === "headword") return "見出し語";
  const i = (entry?.examples ?? []).findIndex((x) => x.id === target);
  return i >= 0 ? `例文${i + 1}` : "例文";
}

/** 画面に出す語・例文。例文の読み仮名は文字の上に振る。 */
function targetNodes(text, target) {
  return target === "headword" ? [text] : DialectText.nodes(text);
}

function targetText(entry, target) {
  if (!entry) return null;
  if (target === "headword") return entry.headword;
  return entry.examples?.find((x) => x.id === target)?.text ?? null;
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
  bindEvents();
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
  await loadData();
}

async function loadData() {
  showMsg("open-msg", "データを読み込み中…");
  const base = `regions/${state.regionId}`;
  const [entries, sets, speakers] = await Promise.all([
    state.gh.listJson(`${base}/entries`),
    state.gh.listJson(`${base}/sessions`),
    state.gh.listJson(`${base}/speakers`),
  ]);
  state.entries = new Map(entries.map((f) => [f.data.id, { data: f.data, sha: f.sha }]));
  state.sets = new Map(sets.map((f) => [f.data.id, f.data]));
  state.speakers = speakers.map((f) => f.data).sort((a, b) => a.id.localeCompare(b.id));
  $("speaker-list").replaceChildren(...state.speakers.map((s) => el("option", { value: s.id }, `${s.id}（${s.age_group ?? ""}）`)));
  const sets_ = [...state.sets.values()].sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""));
  $("set-select").replaceChildren(el("option", { value: "" }, "（選ばない）"), ...sets_.map((s) => el("option", { value: s.id }, s.title || s.id)));
  showMsg("open-msg", "録音の WAV ファイルと、提示の記録を選んでください。");
  if (state.cards.length) {
    renderCards();
    renderRecs();
  }
}

// ---------- ファイルを開く ----------

let scanAbort = null;

async function openWav(file) {
  scanAbort?.abort();
  stop();
  state.file = null;
  state.info = null;
  state.scan = null;
  state.win = null;
  state.sel = null;
  state.beepTime = null;
  try {
    const info = await readWavInfo(file);
    state.file = file;
    state.info = info;
  } catch (e) {
    showMsg("open-msg", describeError(e), "error");
    return;
  }
  const info = state.info;
  showMsg("open-msg", `${file.name}：長さ ${fmtTime(info.duration)}、${info.sampleRate} Hz、${info.channels === 1 ? "モノラル" : `${info.channels} チャンネル`}。全体を調べています…`);
  const bar = $("scan-bar");
  bar.hidden = false;
  scanAbort = new AbortController();
  try {
    state.scan = await scanWav(file, info, (p) => (bar.firstElementChild.style.width = `${(p * 100).toFixed(1)}%`), scanAbort.signal);
  } catch (e) {
    if (e.name !== "AbortError") showMsg("open-msg", describeError(e), "error");
    return;
  } finally {
    bar.hidden = true;
  }
  state.beeps = findBeeps(state.scan.tone);
  showMsg("open-msg", `${file.name}：長さ ${fmtTime(info.duration)}。`);
  if (!$("rec-date").value) $("rec-date").value = localDate(new Date(file.lastModified));
  if (info.log?.format === "dialects-present-log") {
    if (state.log?.started_at !== info.log.started_at) {
      $("log-file").value = "";
      useLog(info.log);
      state.logFromWav = true;
      return;
    }
  } else if (state.logFromWav) {
    // 前に開いた WAV の記録は、この録音のものではない。
    state.log = null;
    state.logFromWav = false;
    state.cards = [];
    state.cur = -1;
    $("rec-date").value = localDate(new Date(file.lastModified));
  }
  chooseBeep();
  startWork();
}

async function openLog(file) {
  let log;
  try {
    log = JSON.parse(await file.text());
    if (log.format !== "dialects-present-log") throw new Error();
  } catch {
    showMsg("open-msg", "提示の記録のファイルではありません。「提示記録_」で始まるファイルを選んでください。", "error");
    return;
  }
  useLog(log);
}

function useLog(log) {
  state.log = log;
  state.logFromWav = false;
  $("set-select").value = "";
  const cards = log.cards.map((c) => ({ entry: c.entry, target: c.target, text: c.text, occ: [], points: [] }));
  const ev = [...log.events].sort((a, b) => a.t - b.t);
  ev.forEach((e, i) => {
    const c = cards[e.index];
    if (!c) return;
    if (e.type === "show") {
      // 次のスライドに移るか終わるまで。途中の目印・保留・警告では区切らない。
      const next = ev.slice(i + 1).find((x) => x.type === "show" || x.type === "end");
      const show = { t: e.t, tEnd: next ? next.t : Math.max(e.t, ev.at(-1).t) + 30 };
      c.occ.push(show);
      c.points.push({ kind: "show", t: e.t, show });
    } else if (e.type === "mark" && c.occ.length) {
      c.points.push({ kind: "mark", t: e.t, show: c.occ.at(-1) });
    } else if (e.type === "hold") {
      // held：保留のまま終わった。heldOnce：保留にした後、もう一度見せた。
      c.held = e.on;
      c.heldOnce ||= e.on;
    }
  });
  state.cards = cards;
  setSpeakers(log.speaker);
  if (log.started_at) $("rec-date").value = localDate(new Date(log.started_at));
  chooseBeep();
  startWork();
}

const INFO_LABELS = { age_group: "年代", gender: "性別", birthplace: "生育地" };
const INFO_STATES = { heard: "未入力", unknown: "わからない", declined: "答えない", known: "前に記録済み" };

/** 調査中に伺った、話者の方のこと。押すと、伺ったあたりを開く。 */
function renderInfo() {
  const box = $("info-line");
  const info = Object.entries(state.log?.info ?? {});
  box.hidden = !info.length;
  if (!info.length) return;
  box.replaceChildren(
    el("span", {}, "話者の情報："),
    ...info.flatMap(([id, items]) =>
      Object.entries(INFO_LABELS).map(([key, label]) => {
        const v = items[key];
        const text = `${info.length > 1 ? `${id} ` : ""}${label}：${v ? (v.state === "done" ? v.value : INFO_STATES[v.state]) : "伺っていない"}`;
        const at = v?.t != null && state.beepTime != null ? state.beepTime + v.t : null;
        if (at == null || !state.info || at < 0 || at > state.info.duration) return el("span", { class: "info-item" }, text);
        // ［聞いた］を押すのは答えを聞いた後なので、少し前から開く。
        const b = el("button", { type: "button", class: `secondary small${v.state === "heard" ? " on" : ""}`, title: "伺ったあたりを開く" }, `▶ ${text}`);
        b.addEventListener("click", async () => {
          stop();
          state.sel = null;
          await loadWindow(at - 20, at + 10);
          drawOverview();
          playRange(state.win.start, state.win.end);
          showMsg("reg-msg", `${label}を伺ったあたりです。内容は「話者」の画面で入力してください。`);
        });
        return b;
      }),
    ),
    el("span", { class: "hint-text" }, "（「話者」の画面の「記録から取り込む」でこの録音を選ぶと、入力欄に入ります）"),
  );
}

/** 記録にある話者番号を入れる。複数いるときは空にして、押して選べるようにする。 */
function setSpeakers(src) {
  const ids = DialectText.speakerIds(src) ?? [];
  $("speaker").value = ids.length === 1 ? ids[0] : "";
  $("speaker-quick").hidden = ids.length < 2;
  $("speaker-quick").replaceChildren(
    "読み上げた方：",
    ...ids.map((id) => {
      const b = el("button", { type: "button", class: "secondary small" }, id);
      b.addEventListener("click", () => {
        $("speaker").value = id;
        onSpeakerChange();
      });
      return b;
    }),
  );
}

function onSpeakerChange() {
  const now = $("speaker").value.trim().toUpperCase();
  for (const b of $("speaker-quick").querySelectorAll("button")) b.classList.toggle("on", b.textContent === now);
  if (state.cards.length) renderCards();
}

function openSetCards(id) {
  const set = state.sets.get(id);
  if (!set) return;
  state.log = null;
  state.logFromWav = false;
  $("log-file").value = "";
  const cards = [];
  for (const item of set.items) {
    const e = state.entries.get(item.entry)?.data;
    for (const t of item.targets) cards.push({ entry: item.entry, target: t, text: targetText(e, t) ?? "", occ: [], points: [] });
  }
  state.cards = cards;
  setSpeakers(set.speaker);
  chooseBeep();
  startWork();
}

// ---------- 語の位置で時刻を合わせる ----------
// 合図音が録音に入っていないとき（提示より後に録音を始めたときなど）に使う。
// 語を読むのは、その語を出してから次に進むまでの間なので、読んだ位置が1か所分かるごとに、
// 記録の t=0 がとりうる範囲 lo〜hi が決まる。何か所か合わせると、重なりが狭まって正確になる。

const anchorKey = () => `dialects-align:${state.log.started_at}:${state.file.name}:${state.file.size}`;

function anchorRange(list) {
  return { lo: Math.max(...list.map((x) => x.lo)), hi: Math.min(...list.map((x) => x.hi)) };
}

function saveAnchors() {
  try {
    if (state.anchors.length) localStorage.setItem(anchorKey(), JSON.stringify(state.anchors));
    else localStorage.removeItem(anchorKey());
  } catch {
    // 残せなくても作業は続けられる。
  }
}

function applyAnchors() {
  const { lo, hi } = anchorRange(state.anchors);
  // 語が出てから読み始めるまで、早くても1秒あまりかかるとみる。
  state.beepTime = Math.max(Math.min(lo, hi), hi - 1.5);
  const before = state.beepTime < 0 ? `録音は、提示の開始から約 ${fmtTime(-state.beepTime).replace(/\..*/, "")} 後に始まっています。` : "";
  $("beep-info").textContent = `語の位置で合わせました（${state.anchors.length} か所）。${before}${state.anchors.length < 3 ? "ほかの語でも合わせると、より正確になります。" : ""}`;
  $("align-reset").hidden = false;
  $("beep-select").hidden = true;
  drawOverview();
  drawWave();
}

/** 選んだ範囲を、いま開いている語を読んだ所とみて手がかりに加える。quiet は登録のついでに加えるとき。 */
function addAnchor(sel, quiet = false) {
  const p = state.cards[state.cur]?.points[state.occIndex];
  if (!p || !state.log) return false;
  const isMark = p.kind === "mark";
  const add = { key: `${p.kind}${p.t}`, hi: sel.a - p.t + (isMark ? 0.5 : 0), lo: sel.a - (isMark ? Math.min(p.t + 10, p.show.tEnd) : p.show.tEnd) };
  // 登録のついでのときは、次の語に進んでからの言い直しかもしれないので、上限だけを使う。
  if (quiet) add.lo = anchorRange(state.anchors).lo;
  let list = [...state.anchors.filter((x) => x.key !== add.key), add];
  const { lo, hi } = anchorRange(list);
  if (lo > hi + 0.5) {
    if (quiet) return false;
    if (!confirm("この位置は、前に合わせた語と食い違います（順番や間隔が記録と合いません）。\n前に合わせた分を取り消して、この語だけで合わせ直しますか？")) return false;
    list = [add];
  }
  state.anchors = list;
  saveAnchors();
  applyAnchors();
  return true;
}

function clearAnchors() {
  state.anchors = [];
  saveAnchors();
  $("align-reset").hidden = true;
}

function onAlign() {
  if (!state.log) return showMsg("reg-msg", "先に、提示の記録を選んでください。", "error");
  if (!state.sel) return showMsg("reg-msg", "先に、この語を読んでいる所を波形の上でドラッグして選んでください。", "error");
  if (!addAnchor(state.sel)) return;
  renderCards();
  showMsg("reg-msg", "この語の位置に合わせました。左の一覧でほかの語を開くと、その近くが出ます。", "ok");
}

/** この語を出していた時間が、すべて録音の外なら true。 */
function isOutside(card) {
  if (state.beepTime == null || !state.info || !card.occ.length) return false;
  return card.occ.every((o) => state.beepTime + o.tEnd < -2 || state.beepTime + o.t > state.info.duration + 2);
}

/** 合図音の候補から、記録に合うものを選ぶ。 */
function chooseBeep() {
  const sel = $("beep-select");
  if (!state.scan) return;
  const usesBeep = state.log ? state.log.beep !== false : false;
  $("beep-here").textContent = state.log && !usesBeep ? "再生位置を［開始］の時刻にする" : "再生位置を合図音にする";
  $("beep-here").hidden = !state.log;
  $("align").hidden = !state.log;
  $("align-reset").hidden = true;
  state.anchors = [];
  sel.hidden = true;
  if (!state.log) {
    state.beepTime = null;
    $("beep-info").textContent = state.cards.length
      ? "提示の記録がないので、語・例文の位置は上の帯をクリックして自分で探してください。"
      : "";
    return;
  }
  // 提示画面で録った WAV なら、記録の t=0 の位置が分かっている。近くに合図音があればそれに合わせる。
  const known = state.info.log?.started_at === state.log.started_at ? state.info.log.recording?.t0_at : null;
  if (known != null) {
    const near = usesBeep ? state.beeps.find((b) => Math.abs(b.time - known) < 1) : null;
    if (near) setBeep(near.time, "自動で見つけた位置");
    else {
      setBeep(known, "録音と一緒に残した時刻");
      $("beep-info").textContent = `［開始］を押した位置：${fmtTime(known)}（録音と一緒に残した時刻）`;
    }
    return;
  }
  try {
    state.anchors = JSON.parse(localStorage.getItem(anchorKey()) || "[]");
  } catch {
    state.anchors = [];
  }
  if (state.anchors.length) return applyAnchors();
  if (!usesBeep || state.beeps.length === 0) {
    state.beepTime = null;
    $("beep-info").textContent = usesBeep
      ? "合図音が見つかりませんでした。提示より後に録音を始めたときは、左の一覧で語を選び、帯をクリックしてその語を読んでいる所を探し、波形で選んで「この語の位置で合わせる」を押してください。合図音の「ピッ」が聞こえるときは、その位置で右のボタンを押してください。"
      : "この記録には合図音がありません。左の一覧で語を選び、帯をクリックしてその語を読んでいる所を探し、波形で選んで「この語の位置で合わせる」を押してください。";
    return;
  }
  // ファイルの更新時刻 ≒ 録音を止めた時刻から、合図音のおおよその位置を見積もる。
  const est = state.info.duration - (state.file.lastModified - Date.parse(state.log.started_at)) / 1000;
  let best = 0;
  if (Number.isFinite(est) && est > -60 && est < state.info.duration + 60) {
    state.beeps.forEach((b, i) => {
      if (Math.abs(b.time - est) < Math.abs(state.beeps[best].time - est)) best = i;
    });
  }
  sel.replaceChildren(...state.beeps.map((b, i) => el("option", { value: i }, `候補${i + 1}：${fmtTime(b.time)}`)));
  sel.value = String(best);
  sel.hidden = state.beeps.length < 2;
  setBeep(state.beeps[best].time, "自動で見つけた位置");
}

function setBeep(time, how) {
  state.beepTime = time;
  $("beep-info").textContent = `合図音：${fmtTime(time)}（${how}）`;
  drawOverview();
}

function startWork() {
  if (!state.info || !state.cards.length) {
    if (state.info && !state.cards.length) {
      // 記録もセットもないときも、聞くことはできるようにする。
      $("work").hidden = false;
      renderCards();
      if (!state.win) loadWindow(0, Math.min(20, state.info.duration));
    }
    return;
  }
  $("work").hidden = false;
  renderCards();
  selectCard(Math.max(0, state.cur < state.cards.length ? state.cur : 0));
}

// ---------- 語・例文の一覧 ----------

function recordingsOf(card) {
  const e = state.entries.get(card.entry)?.data;
  return (e?.recordings ?? []).filter((r) => r.target === card.target);
}

function markCount(card) {
  return card.points.filter((p) => p.kind === "mark").length;
}

function renderCards() {
  const speaker = $("speaker").value.trim().toUpperCase();
  renderInfo();
  $("cards-count").textContent = state.cards.length ? `${state.cards.length} 件` : "";
  $("cards").replaceChildren(
    ...state.cards.map((c, i) => {
      const e = state.entries.get(c.entry)?.data;
      const recs = recordingsOf(c);
      const mine = recs.filter((r) => r.speaker === speaker).length;
      const missing = targetText(e, c.target) == null;
      const b = el(
        "button",
        { type: "button", class: `cut-card${i === state.cur ? " selected" : ""}${missing ? " missing" : ""}` },
        el("span", { class: "cut-card-text" }, ...(missing ? [`${DialectText.flat(c.text)}（項目か例文が削除されています）`] : targetNodes(targetText(e, c.target), c.target))),
        el(
          "span",
          { class: "cut-card-info" },
          `${targetLabel(e, c.target)}${c.occ.length > 1 ? `・${c.occ.length} 回表示` : ""}${markCount(c) ? `・目印 ${markCount(c)}` : ""}${c.occ.length ? `・表示 ${Math.round(c.occ.reduce((n, o) => n + o.tEnd - o.t, 0))} 秒` : ""}`,
          c.held ? el("span", { class: "badge warn" }, "保留のまま") : c.heldOnce ? el("span", { class: "badge" }, "後でもう一度見せた") : null,
          mine ? el("span", { class: "badge done" }, `この話者 登録済み${mine > 1 ? ` ${mine}` : ""}`) : null,
          isOutside(c) ? el("span", { class: "badge" }, "録音の範囲外") : null,
          recs.length > mine ? el("span", { class: "badge" }, `ほかの話者 ${recs.length - mine}`) : null,
        ),
      );
      b.addEventListener("click", () => selectCard(i));
      return el("li", {}, b);
    }),
  );
}

// pointIndex を省くと、最初の目印（なければ最初の表示）を開く。
async function selectCard(i, pointIndex = null) {
  if (i < 0 || i >= state.cards.length) return;
  stop();
  state.cur = i;
  const c = state.cards[i];
  const occIndex = pointIndex ?? Math.max(0, c.points.findIndex((p) => p.kind === "mark"));
  state.occIndex = occIndex;
  const e = state.entries.get(c.entry)?.data;
  $("cur-title").replaceChildren(...targetNodes(targetText(e, c.target) ?? c.text, c.target));
  const sub = [`${e ? e.headword : c.entry} の${targetLabel(e, c.target)}`];
  if (e && c.text && targetText(e, c.target) !== c.text) sub.push(`調査のときの表示：${c.target === "headword" ? c.text : DialectText.flat(c.text)}`);
  $("cur-sub").textContent = sub.join("　");
  renderCards();
  $("cards").children[i]?.firstElementChild.scrollIntoView({ block: "nearest" });
  renderOcc();
  renderRecs();
  showMsg("reg-msg", "");
  const p = c.points[occIndex];
  if (p && isOutside(c)) {
    state.sel = null;
    drawWave();
    showMsg("reg-msg", "この語は、録音していない間に出していました。この録音には入っていないようです。");
  } else if (p && state.beepTime != null) {
    const a = state.beepTime + p.t;
    const end = state.beepTime + p.show.tEnd + 1.5;
    if (p.kind === "mark") {
      await loadWindow(a - 2, Math.min(end, a + 20));
      autoSelect(a, true);
    } else {
      // 長く話していたときは初めの 90 秒を開く。続きは「表示していた間」の帯から開ける。
      // 語の位置から合わせたときは、合わせ方の幅だけ前から開く。
      const early = state.anchors.length ? Math.min(6, Math.max(0.5, state.beepTime - anchorRange(state.anchors).lo)) : 0.5;
      await loadWindow(a - early, Math.min(end, a + 90));
      autoSelect(a, false);
    }
  } else if (!state.win) {
    await loadWindow(0, Math.min(20, state.info.duration));
  } else {
    state.sel = null;
    drawWave();
  }
  drawOverview();
}

function renderOcc() {
  const c = state.cards[state.cur];
  const box = $("occ");
  if (!c || c.points.length < 2) {
    box.replaceChildren();
    return;
  }
  box.replaceChildren(
    el("span", {}, "開く位置："),
    ...c.points.map((p, k) => {
      const nth = c.points.slice(0, k + 1).filter((x) => x.kind === p.kind).length;
      const label = p.kind === "mark" ? `目印 ${nth}` : c.occ.length > 1 ? `${nth}回目の表示` : "表示の初め";
      const b = el("button", { type: "button", class: `secondary small${k === state.occIndex ? " on" : ""}` }, label);
      b.addEventListener("click", () => selectCard(state.cur, k));
      return b;
    }),
  );
}

/** 表示した時刻のあとで、最初に声が出ている所を選んでおく。 */
function autoSelect(shownAt, isMark) {
  const w = state.win;
  const segs = findSpeech(w.samples, state.info.sampleRate);
  const rel = shownAt - w.start;
  // 目印のときは、その前から続いている会話を選ばない（押すのが少し遅れた場合だけ、0.5 秒前の話し始めまで認める）。
  const s = (isMark && segs.find((x) => x.start > rel - 0.5)) || segs.find((x) => x.end > rel + 0.2) || segs[0];
  state.sel = s ? { a: clamp(w.start + s.start - 0.15, w.start, w.end), b: clamp(w.start + s.end + 0.2, w.start, w.end) } : null;
  drawWave();
}

// ---------- 波形 ----------

async function loadWindow(a, b) {
  const info = state.info;
  a = clamp(a, 0, info.duration);
  b = clamp(b, 0, info.duration);
  if (b - a < 1) b = Math.min(info.duration, a + 1);
  const { samples, start } = await readMono(state.file, info, a, b);
  state.win = { start, end: start + samples.length / info.sampleRate, samples, buffer: null };
  state.view = { a: state.win.start, b: state.win.end };
  $("zoom").textContent = "選んだ所を拡大";
  if (state.sel && (state.sel.a < state.win.start || state.sel.b > state.win.end)) state.sel = null;
  drawWave();
}

function canvasSize(cv) {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(100, Math.round(cv.clientWidth * dpr));
  const h = Math.round(cv.clientHeight * dpr);
  if (cv.width !== w) cv.width = w;
  if (cv.height !== h) cv.height = h;
  return { w, h, dpr };
}

function drawWave() {
  const cv = $("wave");
  const { w, h, dpr } = canvasSize(cv);
  const g = cv.getContext("2d");
  g.fillStyle = "#fffdf9";
  g.fillRect(0, 0, w, h);
  const win = state.win;
  if (!win) return;
  const { a, b } = state.view;
  const x = (t) => ((t - a) / (b - a)) * w;
  if (state.sel) {
    g.fillStyle = "rgba(196, 98, 45, 0.18)";
    g.fillRect(x(state.sel.a), 0, x(state.sel.b) - x(state.sel.a), h);
    g.fillStyle = "#c4622d";
    g.fillRect(x(state.sel.a) - dpr, 0, 2 * dpr, h);
    g.fillRect(x(state.sel.b) - dpr, 0, 2 * dpr, h);
  }
  // 表示した時刻の印
  if (state.beepTime != null) {
    g.font = `${11 * dpr}px sans-serif`;
    state.cards.forEach((c, i) =>
      c.occ.forEach((o) => {
        const t = state.beepTime + o.t;
        if (t < a || t > b) return;
        g.fillStyle = i === state.cur ? "#1d6b2f" : "#9a8f84";
        g.fillRect(x(t), 0, dpr, h);
        g.fillText(`${i + 1}`, x(t) + 3 * dpr, 12 * dpr);
      }),
    );
    state.cards.forEach((c, i) =>
      c.points.forEach((p) => {
        const t = state.beepTime + p.t;
        if (p.kind !== "mark" || t < a || t > b) return;
        g.fillStyle = i === state.cur ? "#7a3fa0" : "#9a8f84";
        g.fillRect(x(t), 0, 2 * dpr, h);
        g.fillText("目印", x(t) + 4 * dpr, h - 5 * dpr);
      }),
    );
  }
  const sr = state.info.sampleRate;
  const s = win.samples;
  const mid = h / 2;
  g.fillStyle = "#5b4636";
  for (let px = 0; px < w; px++) {
    const i0 = Math.floor((a + ((b - a) * px) / w - win.start) * sr);
    const i1 = Math.max(i0 + 1, Math.floor((a + ((b - a) * (px + 1)) / w - win.start) * sr));
    let lo = 0, hi = 0;
    for (let i = Math.max(0, i0); i < Math.min(s.length, i1); i++) {
      const v = s[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    g.fillRect(px, mid - hi * mid * 0.95, 1, Math.max(1, (hi - lo) * mid * 0.95));
  }
  if (state.playhead != null && state.playhead >= a && state.playhead <= b) {
    g.fillStyle = "#1a4fa0";
    g.fillRect(x(state.playhead), 0, 2 * dpr, h);
  }
  $("view-info").textContent = `${fmtTime(a)} 〜 ${fmtTime(b)}`;
  $("sel-info").textContent = state.sel ? `選んだ範囲：${fmtTime(state.sel.a)} 〜 ${fmtTime(state.sel.b)}（${(state.sel.b - state.sel.a).toFixed(2)} 秒）` : "範囲が選ばれていません";
}

/** いま開いている位置の、表示していた間（録音の中の秒）。短いか、分からなければ null。 */
function currentSpan() {
  const p = state.cards[state.cur]?.points[state.occIndex];
  if (!p || state.beepTime == null || !state.info) return null;
  const a = clamp(state.beepTime + p.show.t, 0, state.info.duration);
  const b = clamp(state.beepTime + p.show.tEnd, 0, state.info.duration);
  return b - a > 25 ? { a, b } : null;
}

function drawOverview() {
  if (!state.info) return;
  drawStrip($("overview"), 0, state.info.duration);
  const span = currentSpan();
  $("span-box").hidden = !span;
  if (!span) return;
  $("span-info").textContent = `この語・例文を表示していた間：${fmtTime(span.a)} 〜 ${fmtTime(span.b)}（クリックすると、その近くを下に開きます）`;
  drawStrip($("span"), span.a, span.b);
}

/** 録音の t0〜t1 秒を、音の大きさの帯として描く。 */
function drawStrip(cv, t0, t1) {
  const { w, h, dpr } = canvasSize(cv);
  const g = cv.getContext("2d");
  g.fillStyle = "#f6f1ea";
  g.fillRect(0, 0, w, h);
  if (!state.scan) return;
  const { peak } = state.scan;
  const x = (t) => ((t - t0) / (t1 - t0)) * w;
  if (state.win) {
    g.fillStyle = "rgba(196, 98, 45, 0.25)";
    g.fillRect(x(state.win.start), 0, Math.max(2 * dpr, x(state.win.end) - x(state.win.start)), h);
  }
  g.fillStyle = "#8c7b6b";
  const first = t0 / FRAME_SEC;
  const per = (Math.min(peak.length, t1 / FRAME_SEC) - first) / w;
  for (let px = 0; px < w; px++) {
    let m = 0;
    for (let i = Math.floor(first + px * per), j = Math.max(i + 1, Math.floor(first + (px + 1) * per)); i < j; i++) if (peak[i] > m) m = peak[i];
    const hh = Math.max(1, m * (h - 4));
    g.fillRect(px, (h - hh) / 2, 1, hh);
  }
  if (state.beepTime != null) {
    for (const c of state.cards)
      for (const p of c.points) {
        const isMark = p.kind === "mark";
        g.fillStyle = isMark ? "#7a3fa0" : "rgba(29, 107, 47, 0.6)";
        const len = (isMark ? 14 : 8) * dpr;
        g.fillRect(x(state.beepTime + p.t), h - len, (isMark ? 2 : 1) * dpr, len);
      }
    g.fillStyle = "#b3261e";
    g.fillRect(x(state.beepTime) - dpr, 0, 2 * dpr, h);
  }
  if (state.playhead != null) {
    g.fillStyle = "#1a4fa0";
    g.fillRect(x(state.playhead), 0, dpr, h);
  }
}

// マウスで範囲を選ぶ
let drag = null;

function timeAt(ev) {
  const r = $("wave").getBoundingClientRect();
  const { a, b } = state.view;
  return clamp(a + ((ev.clientX - r.left) / r.width) * (b - a), state.win.start, state.win.end);
}

function onWaveDown(ev) {
  if (!state.win) return;
  const cv = $("wave");
  cv.setPointerCapture(ev.pointerId);
  const r = cv.getBoundingClientRect();
  const px = (t) => r.left + ((t - state.view.a) / (state.view.b - state.view.a)) * r.width;
  const t = timeAt(ev);
  let mode = "new";
  if (state.sel && Math.abs(ev.clientX - px(state.sel.a)) < 8) mode = "a";
  else if (state.sel && Math.abs(ev.clientX - px(state.sel.b)) < 8) mode = "b";
  drag = { mode, anchor: t, x0: ev.clientX, moved: false };
}

function onWaveMove(ev) {
  const cv = $("wave");
  if (!drag) {
    if (!state.sel || !state.win) return;
    const r = cv.getBoundingClientRect();
    const px = (t) => r.left + ((t - state.view.a) / (state.view.b - state.view.a)) * r.width;
    const near = Math.abs(ev.clientX - px(state.sel.a)) < 8 || Math.abs(ev.clientX - px(state.sel.b)) < 8;
    cv.style.cursor = near ? "ew-resize" : "crosshair";
    return;
  }
  if (Math.abs(ev.clientX - drag.x0) > 3) drag.moved = true;
  if (!drag.moved) return;
  const t = timeAt(ev);
  if (drag.mode === "new") state.sel = { a: Math.min(drag.anchor, t), b: Math.max(drag.anchor, t) };
  else {
    const other = drag.mode === "a" ? state.sel.b : state.sel.a;
    state.sel = { a: Math.min(other, t), b: Math.max(other, t) };
    drag.mode = t < other ? "a" : "b";
  }
  drawWave();
}

function onWaveUp(ev) {
  if (!drag) return;
  const d = drag;
  drag = null;
  if (!d.moved) playRange(timeAt(ev), state.win.end);
  else if (state.sel && state.sel.b - state.sel.a < 0.02) state.sel = null;
  drawWave();
}

function onStripClick(ev, t0, t1) {
  const r = ev.currentTarget.getBoundingClientRect();
  const t = t0 + ((ev.clientX - r.left) / r.width) * (t1 - t0);
  stop();
  loadWindow(t - 3, t + 17).then(() => {
    state.playhead = clamp(t, 0, state.info.duration);
    drawWave();
    drawOverview();
  });
}

// ---------- 再生 ----------

let ctx = null;
let src = null;
let raf = 0;

function audioCtx() {
  ctx ??= new (window.AudioContext || window.webkitAudioContext)();
  if (ctx.state === "suspended") ctx.resume();
  return ctx;
}

function playRange(a, b) {
  stop();
  const w = state.win;
  if (!w || b - a < 0.01) return;
  const c = audioCtx();
  if (!w.buffer) {
    w.buffer = c.createBuffer(1, Math.max(1, w.samples.length), state.info.sampleRate);
    w.buffer.copyToChannel(w.samples, 0);
  }
  src = c.createBufferSource();
  src.buffer = w.buffer;
  src.connect(c.destination);
  const begun = c.currentTime;
  src.start(0, a - w.start, b - a);
  const me = src;
  src.onended = () => {
    if (src === me) stop();
  };
  const tick = () => {
    state.playhead = a + (c.currentTime - begun);
    drawWave();
    drawOverview();
    raf = requestAnimationFrame(tick);
  };
  tick();
}

function stop() {
  cancelAnimationFrame(raf);
  if (src) {
    const s = src;
    src = null;
    try {
      s.stop();
    } catch {
      // すでに止まっている
    }
  }
}

function playSel() {
  if (src) return stop();
  if (state.sel) playRange(state.sel.a, state.sel.b);
}

// ---------- MP3 にする ----------

async function makeMp3(sel) {
  const sr0 = state.info.sampleRate;
  const w = state.win;
  let x = w.samples.slice(Math.round((sel.a - w.start) * sr0), Math.round((sel.b - w.start) * sr0));
  let sr = sr0;
  if (!MP3_RATES.includes(sr)) {
    // MP3 にできない周波数（96 kHz など）は 48 kHz に変換する。
    sr = 48000;
    const off = new OfflineAudioContext(1, Math.ceil((x.length * sr) / sr0), sr);
    const buf = off.createBuffer(1, x.length, sr0);
    buf.copyToChannel(x, 0);
    const s = off.createBufferSource();
    s.buffer = buf;
    s.connect(off.destination);
    s.start();
    x = (await off.startRendering()).getChannelData(0).slice();
  }
  // 音量をそろえる（最大で 10 倍まで）。
  if ($("normalize").checked) {
    let pk = 0;
    for (const v of x) if (Math.abs(v) > pk) pk = Math.abs(v);
    const gain = pk > 0 ? Math.min(0.89 / pk, 10) : 1;
    for (let i = 0; i < x.length; i++) x[i] *= gain;
  }
  // 端のプツッという音を防ぐため、前後 15 ミリ秒を滑らかにする。
  const fade = Math.min(Math.round(sr * 0.015), Math.floor(x.length / 2));
  for (let i = 0; i < fade; i++) {
    x[i] *= i / fade;
    x[x.length - 1 - i] *= i / fade;
  }
  const pcm = new Int16Array(x.length);
  for (let i = 0; i < x.length; i++) pcm[i] = clamp(Math.round(x[i] * 32767), -32768, 32767);
  const enc = new window.lamejs.Mp3Encoder(1, sr, 128);
  const parts = [];
  for (let i = 0; i < pcm.length; i += 1152) {
    const out = enc.encodeBuffer(pcm.subarray(i, i + 1152));
    if (out.length) parts.push(new Uint8Array(out));
  }
  const end = enc.flush();
  if (end.length) parts.push(new Uint8Array(end));
  const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    bytes.set(p, o);
    o += p.length;
  }
  return bytes;
}

// ---------- 登録 ----------

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function nextRecId(recs) {
  const nums = recs.map((r) => Number(/^r(\d+)$/.exec(r.id)?.[1] ?? 0));
  return `r${Math.max(0, ...nums) + 1}`;
}

async function register() {
  if (state.busy) return;
  const card = state.cards[state.cur];
  const sel = state.sel;
  const speaker = $("speaker").value.trim().toUpperCase();
  const date = $("rec-date").value;
  const cur = card && state.entries.get(card.entry);
  if (!card) return showMsg("reg-msg", "左の一覧から語・例文を選んでください。", "error");
  if (!cur || targetText(cur.data, card.target) == null) return showMsg("reg-msg", "この項目（または例文）は削除されているため、登録できません。", "error");
  if (!sel) return showMsg("reg-msg", "波形をドラッグして、登録する範囲を選んでください。", "error");
  const len = sel.b - sel.a;
  if (len < 0.2 || len > 30) return showMsg("reg-msg", "範囲は 0.2〜30 秒にしてください。", "error");
  if (!/^[A-Z0-9_-]+$/.test(speaker)) return showMsg("reg-msg", "話者番号を入れてください（例：S01）。お名前は入れないでください。", "error");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return showMsg("reg-msg", "録音日を入れてください。", "error");
  if (state.speakers.length && !state.speakers.some((s) => s.id === speaker)) {
    if (!confirm(`話者 ${speaker} はまだ「話者」に登録されていません。このまま登録しますか？`)) return;
  }
  if (recordingsOf(card).some((r) => r.speaker === speaker)) {
    if (!confirm(`この話者（${speaker}）の「${targetText(cur.data, card.target)}」の音声は、すでに登録されています。もう1つ登録しますか？`)) return;
  }
  state.busy = true;
  $("register").disabled = true;
  const label = targetLabel(cur.data, card.target);
  const dir = `regions/${state.regionId}/audio`;
  const file = `${card.entry}-${speaker}-${stamp()}-${Math.random().toString(36).slice(2, 6)}.mp3`;
  let uploaded = null;
  try {
    showMsg("reg-msg", "MP3 に変換しています…");
    const bytes = await makeMp3(sel);
    showMsg("reg-msg", "送信しています…");
    uploaded = await state.gh.writeFile(`${dir}/${file}`, bytesToBase64(bytes), null, `音声を追加: ${cur.data.headword} ${label} ${speaker} (${card.entry})`);
    const path = `regions/${state.regionId}/entries/${card.entry}.json`;
    let latest = { data: cur.data, sha: cur.sha };
    for (let attempt = 0; ; attempt++) {
      const recs = latest.data.recordings ?? [];
      const rec = {
        id: nextRecId(recs),
        target: card.target,
        speaker,
        recorded_on: date,
        file,
        approved: false,
        clip: { source: state.file.name, start: Number(sel.a.toFixed(3)), end: Number(sel.b.toFixed(3)) },
        added_by: state.login,
        added_at: new Date().toISOString(),
      };
      const data = { ...latest.data, recordings: [...recs, rec] };
      try {
        const sha = await state.gh.writeJson(path, data, latest.sha, `録音を追加: ${data.headword} ${label} ${speaker} (${card.entry})`);
        state.entries.set(card.entry, { data, sha });
        break;
      } catch (e) {
        // 409：ほかの人の保存と重なった。最新を読み直して、録音を足し直す。
        if (!(e instanceof GitHubError) || e.status !== 409 || attempt >= 6) throw e;
        await sleep(400 + Math.random() * 800);
        latest = await state.gh.readJson(path);
      }
    }
    uploaded = null;
    if (state.anchors.length && card === state.cards[state.cur]) addAnchor(sel, true);
    showMsg("reg-msg", `登録しました（${speaker}・${len.toFixed(1)} 秒）。`, "ok");
    renderCards();
    renderRecs();
  } catch (e) {
    showMsg("reg-msg", `登録できませんでした。${describeError(e)}`, "error");
    // 項目に書き込めなかったときは、送った音声ファイルを消しておく。
    if (uploaded) state.gh.deleteFile(`${dir}/${file}`, uploaded, `音声を取り消し: ${file}`).catch(() => {});
  } finally {
    state.busy = false;
    $("register").disabled = false;
  }
}

function renderRecs() {
  const card = state.cards[state.cur];
  const list = $("recs");
  if (!card) return list.replaceChildren();
  const recs = recordingsOf(card);
  if (!recs.length) return list.replaceChildren(el("li", { class: "hint-text" }, "まだありません。"));
  list.replaceChildren(
    ...recs.map((r) => {
      const play = el("button", { type: "button", class: "secondary small" }, "▶ 聞く");
      play.addEventListener("click", () => playRemote(r, play));
      const del = r.approved ? null : el("button", { type: "button", class: "link danger-text" }, "取り消す");
      del?.addEventListener("click", () => removeRec(card, r));
      return el(
        "li",
        {},
        play,
        el("span", { class: "rec-info" }, `${r.speaker}・${r.recorded_on}${r.added_by ? `・${r.added_by}` : ""}`),
        el("span", { class: `badge${r.approved ? " done" : ""}` }, r.approved ? "確認済み" : "未確認"),
        del,
      );
    }),
  );
}

let remoteAudio = null;

async function playRemote(rec, btn) {
  stop();
  remoteAudio?.pause();
  btn.disabled = true;
  try {
    const res = await fetch(`https://api.github.com/repos/${OWNER}/${REPO}/contents/regions/${state.regionId}/audio/${encodeURIComponent(rec.file)}?ref=${state.gh.branch}`, {
      headers: { Authorization: `Bearer ${state.gh.token}`, Accept: "application/vnd.github.raw", "X-GitHub-Api-Version": "2022-11-28" },
      cache: "no-store",
    });
    if (!res.ok) throw new GitHubError(res.status, res.statusText);
    const url = URL.createObjectURL(await res.blob());
    remoteAudio = new Audio(url);
    remoteAudio.onended = () => URL.revokeObjectURL(url);
    await remoteAudio.play();
  } catch (e) {
    showMsg("reg-msg", `再生できませんでした。${describeError(e)}`, "error");
  } finally {
    btn.disabled = false;
  }
}

async function removeRec(card, rec) {
  if (state.busy) return;
  if (!confirm(`${rec.speaker} の音声（${rec.recorded_on}）を取り消します。よろしいですか？`)) return;
  state.busy = true;
  const path = `regions/${state.regionId}/entries/${card.entry}.json`;
  try {
    let latest = await state.gh.readJson(path);
    for (let attempt = 0; ; attempt++) {
      const data = { ...latest.data, recordings: (latest.data.recordings ?? []).filter((r) => r.id !== rec.id) };
      try {
        const sha = await state.gh.writeJson(path, data, latest.sha, `録音を取り消し: ${data.headword} ${rec.speaker} (${card.entry})`);
        state.entries.set(card.entry, { data, sha });
        break;
      } catch (e) {
        if (!(e instanceof GitHubError) || e.status !== 409 || attempt >= 6) throw e;
        await sleep(400 + Math.random() * 800);
        latest = await state.gh.readJson(path);
      }
    }
    try {
      const meta = await state.gh.request("GET", `/repos/${OWNER}/${REPO}/contents/regions/${state.regionId}/audio/${encodeURIComponent(rec.file)}?ref=${state.gh.branch}`);
      await state.gh.deleteFile(`regions/${state.regionId}/audio/${rec.file}`, meta.sha, `音声を取り消し: ${rec.file}`);
    } catch {
      // 音声ファイルが残っても、項目から外れていれば公開されない。
    }
    showMsg("reg-msg", "取り消しました。", "ok");
    renderCards();
    renderRecs();
  } catch (e) {
    showMsg("reg-msg", `取り消せませんでした。${describeError(e)}`, "error");
  } finally {
    state.busy = false;
  }
}

// ---------- 画面の操作 ----------

function bindEvents() {
  $("region").addEventListener("change", async () => {
    state.regionId = $("region").value;
    localStorage.setItem("dialects-region", state.regionId);
    await loadData();
  });
  $("wav-file").addEventListener("change", () => {
    const f = $("wav-file").files[0];
    if (f) openWav(f);
  });
  $("log-file").addEventListener("change", () => {
    const f = $("log-file").files[0];
    if (f) openLog(f);
  });
  $("set-select").addEventListener("change", () => {
    if ($("set-select").value) openSetCards($("set-select").value);
  });
  $("beep-select").addEventListener("change", () => {
    clearAnchors();
    setBeep(state.beeps[Number($("beep-select").value)].time, "自動で見つけた位置");
    selectCard(state.cur, state.occIndex);
  });
  $("beep-here").addEventListener("click", () => {
    if (state.playhead == null) return showMsg("reg-msg", "先に波形をクリックして、合図音の位置を再生してください。", "error");
    clearAnchors();
    setBeep(state.playhead, "手動で合わせた位置");
    selectCard(state.cur, state.occIndex);
  });
  $("align").addEventListener("click", onAlign);
  $("align-reset").addEventListener("click", () => {
    clearAnchors();
    chooseBeep();
    renderCards();
    drawOverview();
    drawWave();
  });
  const wave = $("wave");
  wave.addEventListener("pointerdown", onWaveDown);
  wave.addEventListener("pointermove", onWaveMove);
  wave.addEventListener("pointerup", onWaveUp);
  wave.addEventListener("pointercancel", () => (drag = null));
  $("overview").addEventListener("click", (ev) => state.info && onStripClick(ev, 0, state.info.duration));
  $("span").addEventListener("click", (ev) => {
    const s = currentSpan();
    if (s) onStripClick(ev, s.a, s.b);
  });
  $("play-sel").addEventListener("click", playSel);
  $("stop").addEventListener("click", stop);
  $("zoom").addEventListener("click", () => {
    if (!state.win) return;
    const zoomed = state.view.a > state.win.start || state.view.b < state.win.end;
    if (zoomed || !state.sel) {
      state.view = { a: state.win.start, b: state.win.end };
      $("zoom").textContent = "選んだ所を拡大";
    } else {
      state.view = { a: Math.max(state.win.start, state.sel.a - 0.5), b: Math.min(state.win.end, state.sel.b + 0.5) };
      $("zoom").textContent = "全体を表示";
    }
    drawWave();
  });
  $("ext-before").addEventListener("click", () => state.win && loadWindow(state.win.start - 5, state.win.end).then(drawOverview));
  $("ext-after").addEventListener("click", () => state.win && loadWindow(state.win.start, state.win.end + 5).then(drawOverview));
  $("register").addEventListener("click", register);
  $("next-card").addEventListener("click", () => selectCard(Math.min(state.cards.length - 1, state.cur + 1)));
  $("speaker").addEventListener("input", onSpeakerChange);
  document.addEventListener("keydown", (ev) => {
    if (ev.target.closest?.("input, textarea, select") || $("work").hidden) return;
    if (ev.key === " ") {
      ev.preventDefault();
      playSel();
    }
  });
  window.addEventListener("resize", () => {
    drawWave();
    drawOverview();
  });
}

init();
