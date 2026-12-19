"use strict";

const KANA_ROWS = [
  ["あ", "あいうえお"], ["か", "かきくけこ"], ["さ", "さしすせそ"], ["た", "たちつてと"], ["な", "なにぬねの"],
  ["は", "はひふへほ"], ["ま", "まみむめも"], ["や", "やゆよ"], ["ら", "らりるれろ"], ["わ", "わをん"],
];
const SMALL_KANA = { ぁ: "あ", ぃ: "い", ぅ: "う", ぇ: "え", ぉ: "お", っ: "つ", ゃ: "や", ゅ: "ゆ", ょ: "よ", ゎ: "わ" };

/** カタカナをひらがなに、全角英数を半角に、大文字を小文字にそろえる（検索用）。 */
function normalize(s) {
  return (s ?? "")
    .normalize("NFKC")
    .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60))
    .toLowerCase();
}

/** 読みの最初の文字が属する五十音の行（"あ"〜"わ"）。濁点・半濁点・小書きは無視する。 */
function kanaRow(reading) {
  let c = normalize(reading).normalize("NFD").replace(/[゙゚]/g, "").charAt(0);
  c = SMALL_KANA[c] ?? c;
  const row = KANA_ROWS.find(([, chars]) => chars.includes(c));
  return row ? row[0] : null;
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k.startsWith("aria-") || k === "role") node.setAttribute(k, v);
    else node[k] = v;
  }
  for (const c of children) if (c != null && c !== false) node.append(c);
  return node;
}

function speakerLabel(sp) {
  return [sp.age_group, sp.gender, sp.birthplace].filter(Boolean).join("・");
}

// 再生は1つずつ。別のボタンを押すと前の再生は止まる。
const player = new Audio();
let playingButton = null;
function setPlaying(button) {
  if (playingButton) {
    playingButton.classList.remove("playing");
    playingButton.setAttribute("aria-pressed", "false");
  }
  playingButton = button;
  if (button) {
    button.classList.add("playing");
    button.setAttribute("aria-pressed", "true");
  }
}
player.addEventListener("ended", () => setPlaying(null));
// 再生中に別の音声へ切り替えたときも pause が遅れて届くので、本当に止まっているときだけ表示を戻す。
player.addEventListener("pause", () => {
  if (player.paused) setPlaying(null);
});

function playButtons(recordings, label, numbered) {
  if (recordings.length === 0) return null;
  return el(
    "ul",
    { class: "recordings" },
    ...recordings.map((rec) => {
      // 項目に話者が複数いるときは番号を付ける。番号は項目の中で共通なので、見出し語と例文で同じ人に同じ番号が付く。
      // （公開する属性が年代だけだと、話者の表示が同じになることもあるため）
      const speaker = `話者${numbered ? rec.speaker_no : ""}：${speakerLabel(rec.speaker)}`;
      const button = el(
        "button",
        { type: "button", class: "play", "aria-pressed": "false", "aria-label": `${label}を再生（${speaker}）` },
        el("span", { class: "icon", "aria-hidden": "true" }),
        "再生",
      );
      button.addEventListener("click", () => {
        if (playingButton === button) {
          player.pause();
          return;
        }
        player.src = rec.file;
        player.play().then(() => setPlaying(button), () => setPlaying(null));
      });
      return el("li", {}, button, el("span", { class: "speaker" }, speaker));
    }),
  );
}

function renderEntry(entry) {
  const byTarget = (t) =>
    entry.recordings.filter((r) => r.target === t).sort((a, b) => (a.speaker_no ?? 0) - (b.speaker_no ?? 0));
  const numbered = new Set(entry.recordings.map((r) => r.speaker_no)).size > 1;
  const head = el(
    "div",
    { class: "entry-head" },
    el("h2", { class: "headword", lang: "ja" }, entry.headword),
    entry.reading !== entry.headword ? el("span", { class: "reading" }, entry.reading) : null,
    entry.accent ? el("span", { class: "accent", title: "アクセント" }, entry.accent) : null,
    entry.pos ? el("span", { class: "pos" }, entry.pos) : null,
  );
  const examples = entry.examples
    .map((ex) => {
      const recs = byTarget(ex.id);
      return el(
        "li",
        { class: "example" },
        el("p", { class: "example-text", lang: "ja" }, ...DialectText.nodes(ex.text)),
        ex.translation ? el("p", { class: "translation" }, ex.translation) : null,
        playButtons(recs, "例文", numbered),
      );
    });
  return el(
    "li",
    { class: "entry", id: `e${entry.id}` },
    head,
    el("p", { class: "meaning" }, entry.meaning),
    playButtons(byTarget("headword"), entry.headword, numbered),
    entry.usage ? el("div", { class: "usage" }, el("h3", {}, "使い方"), el("p", {}, entry.usage)) : null,
    examples.length ? el("div", { class: "examples" }, el("h3", {}, "例文"), el("ul", {}, ...examples)) : null,
    entry.notes ? el("div", { class: "notes" }, el("h3", {}, "補足"), el("p", {}, entry.notes)) : null,
  );
}

(async () => {
  let data;
  try {
    const res = await fetch("data.json", { cache: "no-cache" });
    if (!res.ok) throw new Error(res.status);
    data = await res.json();
  } catch {
    const err = document.getElementById("error");
    err.textContent = "データを読み込めませんでした。時間をおいて、もう一度開いてください。";
    err.hidden = false;
    return;
  }

  const { region, entries } = data;
  document.title = region.title;
  document.getElementById("title").textContent = region.title;
  document.getElementById("description").textContent = region.description;
  document.getElementById("credit").textContent = `${region.title}（${region.publisher}）　最終更新：${data.built_on}`;

  for (const e of entries) {
    e._row = kanaRow(e.reading);
    e._text = normalize([e.headword, e.reading, e.meaning, e.usage, e.notes, ...e.examples.flatMap((x) => [DialectText.searchText(x.text), x.translation])].join("\n"));
  }

  const posSelect = document.getElementById("pos");
  const usedPos = new Set(entries.map((e) => e.pos).filter(Boolean));
  for (const p of region.parts_of_speech.filter((p) => usedPos.has(p))) posSelect.append(el("option", { value: p }, p));

  const kanaNav = document.getElementById("kana");
  const usedRows = new Set(entries.map((e) => e._row));
  let row = "";
  const rowButtons = [["", "すべて"], ...KANA_ROWS.map(([r]) => [r, r])].map(([value, label]) => {
    const b = el("button", { type: "button", "aria-pressed": String(value === ""), disabled: value !== "" && !usedRows.has(value) }, label);
    b.addEventListener("click", () => {
      row = value;
      for (const x of rowButtons) x.setAttribute("aria-pressed", String(x === b));
      render();
    });
    kanaNav.append(b);
    return b;
  });

  const q = document.getElementById("q");
  const list = document.getElementById("entries");
  const count = document.getElementById("count");

  function render() {
    const terms = normalize(q.value).split(/\s+/).filter(Boolean);
    const pos = posSelect.value;
    const shown = entries.filter(
      (e) => (!row || e._row === row) && (!pos || e.pos === pos) && terms.every((t) => e._text.includes(t)),
    );
    list.replaceChildren(...shown.map(renderEntry));
    count.textContent = shown.length === entries.length ? `${entries.length} 語` : `${entries.length} 語中 ${shown.length} 語`;
  }

  q.addEventListener("input", render);
  posSelect.addEventListener("change", render);
  render();
})();
