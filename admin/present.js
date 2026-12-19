// 提示画面：録音のとき、話者に語と例文を1枚ずつ大きく見せ、見せた時刻を記録する。
// 作業者用ページから使うほか、「持ち出し用ファイル」（1つの HTML）にそのまま埋め込んで、
// インターネットのない場所でも使えるようにしてある。そのため ES モジュールにせず、外部のファイルも読まない。
//
// 使い方：Presenter.open({ title, speaker, setId, cards: [{ entry, target, main, sub, gloss, text }] })
// main：大きく見せる文字（語なら読み）、sub：下に括弧で添える見出し語、text：記録に残す文字（省くと main）
// 持ち出し用ファイルでは window.PRESENT_DATA があれば読み込み後すぐに開始画面を出す。

(function () {
  "use strict";

  const Rec = window.DialectRecorder;
  const LOG_KEY = "dialects-present-log";

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k === "class") node.className = v;
      else if (k.startsWith("data-") || k.startsWith("aria-")) node.setAttribute(k, v);
      else node[k] = v;
    }
    for (const c of children) if (c != null) node.append(c);
    return node;
  }

  function pad(n, w = 2) {
    return String(n).padStart(w, "0");
  }

  function stamp(d) {
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  }

  function safeName(s) {
    return String(s || "").replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 40);
  }

  function download(name, blob) {
    const url = URL.createObjectURL(blob);
    const a = el("a", { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 600000); // 長い録音は書き出しに時間がかかる
  }

  function clock(sec) {
    const s = Math.floor(sec);
    return s >= 3600 ? `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`;
  }

  // 録音の頭に入れる合図音（1000 Hz、0.3 秒）。あとで録音と記録の時刻を合わせる目印にする。
  function beep() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = 1000;
      const t = ctx.currentTime + 0.05;
      gain.gain.setValueAtTime(0, t);
      gain.gain.linearRampToValueAtTime(0.4, t + 0.01);
      gain.gain.setValueAtTime(0.4, t + 0.29);
      gain.gain.linearRampToValueAtTime(0, t + 0.3);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.32);
      osc.onended = () => ctx.close();
      return 50; // 鳴り始めまでのおおよその遅れ（ミリ秒）
    } catch {
      return null;
    }
  }

  let root = null;
  let data = null;
  let index = -1; // -1：開始画面、cards.length：終了画面
  let running = false;
  let t0 = 0;
  const usedSets = new Set(); // このページで一度始めたセット。次は前の人の番号を出さない
  let marks = 0; // いま出している1枚に付けた目印の数
  let log = null;
  let saved = true;
  let saving = false;
  let timer = null;

  function persist() {
    if (log.recording && Rec.recording()) {
      log.recording.t0_at = Rec.position(t0);
      Rec.setLog(log.recording.id, log);
    }
    try {
      localStorage.setItem(LOG_KEY, JSON.stringify(log));
    } catch {
      // 保存できなくても提示は続ける（終了時にファイルとして保存する）。
    }
  }

  function record(ev, t) {
    if (!log) return;
    const now = new Date();
    t ??= Number(((performance.now() - t0) / 1000).toFixed(3));
    log.events.push({ t, at: now.toISOString(), ...ev });
    saved = false;
    persist();
  }

  /** 録音（あれば）と記録を保存する。録音の WAV には記録も入っている。 */
  async function saveLog() {
    if (!log || saving) return;
    saving = true;
    try {
      if (log.recording) {
        if (Rec.recording()) {
          persist();
          await Rec.stop();
        }
        const wav = await Rec.wav(log.recording.id, log);
        if (wav) {
          download(log.recording.file, wav);
          await Rec.markSaved(log.recording.id);
        } else alert("録音が見つかりませんでした。提示の記録だけを保存します。");
      }
    } catch (e) {
      alert(`録音を保存できませんでした（${e?.message || e}）。録音はこのパソコンのブラウザに残っています。この画面を閉じずに、もう一度保存してください。`);
      return;
    } finally {
      saving = false;
    }
    const who = log.speaker ? `${safeName(log.speaker.replace(/,\s*/g, "+"))}_` : "";
    const name = `提示記録_${who}${safeName(log.title || log.set_id)}_${stamp(new Date(log.started_at))}.json`;
    download(name, new Blob([JSON.stringify(log, null, 2) + "\n"], { type: "application/json" }));
    saved = true;
    // 保存したことを残しておく（次に開いたとき、保存し忘れた前回分として出さないため）。
    log.downloaded = true;
    persist();
    render();
  }

  function onBeforeUnload(ev) {
    if (log && !saved) {
      ev.preventDefault();
      ev.returnValue = "";
    }
  }

  // ---------- 録音 ----------

  /** 開始画面の「録音」の欄。音量計と状態は tick() が書きかえる。 */
  function recordField() {
    const box = el("input", { type: "checkbox", checked: data.options.record, id: "pr-record" });
    box.addEventListener("change", () => {
      data.options.record = box.checked;
      if (box.checked) Rec.open();
      else Rec.close();
      render();
    });
    const retry = el("button", { type: "button", class: "pr-link", id: "pr-mic-retry", hidden: true, onclick: () => Rec.open() }, "マイクを確かめ直す");
    const field = el("div", { class: "pr-field pr-record" },
      el("label", { class: "pr-check" }, box, " この画面で録音する"),
      data.options.record
        ? el("div", { class: "pr-mic" },
            el("div", { class: "pr-meter", "aria-hidden": "true" }, el("div", {})),
            el("select", { id: "pr-mic", "aria-label": "マイク", hidden: true, onchange: (ev) => Rec.choose(ev.target.value) }))
        : null,
      el("p", { id: "pr-mic-msg", class: "pr-mic-msg" }), retry,
      el("details", { id: "pr-kept", class: "pr-kept", hidden: true }));
    showKept(field.querySelector("#pr-kept"));
    return field;
  }

  /** このパソコンのブラウザに残っている録音の一覧。 */
  async function showKept(box) {
    let items = [];
    try {
      items = await Rec.list();
    } catch {
      return;
    }
    const unsaved = items.filter((s) => !s.saved).length;
    box.hidden = !items.length;
    box.open = unsaved > 0;
    box.replaceChildren(
      el("summary", {}, `このパソコンに残っている録音：${items.length} 件${unsaved ? `（まだ保存していないもの ${unsaved} 件）` : ""}`),
      el("ul", {}, ...items.map((s) => {
        const save = el("button", { type: "button", class: "pr-link" }, s.saved ? "もう一度保存" : "保存");
        save.addEventListener("click", async () => {
          try {
            const wav = await Rec.wav(s.id);
            if (!wav) return alert("この録音には音声が入っていません。");
            download(s.file, wav);
            await Rec.markSaved(s.id);
            showKept(box);
          } catch (e) {
            alert(`保存できませんでした（${e?.message || e}）。`);
          }
        });
        const del = el("button", { type: "button", class: "pr-link" }, "消す");
        del.addEventListener("click", async () => {
          if (!confirm(`「${s.file}」をこのパソコンのブラウザから消します。元に戻せません。\n${s.saved ? "保存した WAV ファイルが提出先に入っていることを確かめましたか？" : "この録音は、まだファイルに保存していません。本当に消しますか？"}`)) return;
          await Rec.remove(s.id).catch((e) => alert(`消せませんでした（${e?.message || e}）。`));
          showKept(box);
        });
        return el("li", {}, `${s.file}（${clock(s.frames / s.rate)}${s.saved ? "" : "・未保存"}） `, save, " ", del);
      })),
    );
  }

  function micMessage() {
    const r = Rec.state;
    if (!data.options.record) return ["この画面では録音しません。ほかのアプリで録音を始めてから［開始］を押してください。", "warn"];
    if (r.status === "opening") return ["マイクを準備しています。「マイクの使用」を求める表示が出たら［許可］を押してください。", ""];
    if (r.status === "error") return [r.error, "warn"];
    if (!Rec.live()) return ["画面のどこかをクリックすると、マイクの確認が始まります。", "warn"];
    if (r.clipped) return ["音が大きすぎて割れています。マイクから少し離すか、Windows のマイクの音量を下げてください。", "warn"];
    return r.heard ? ["声が入っています。［開始］を押すと録音が始まります。", "ok"] : ["何か話して、緑の棒が動くのを確かめてください。", ""];
  }

  /** 音量計・録音時間・警告を書きかえる。 */
  function tick() {
    if (!root) return;
    if (index < 0 && !running) {
      const msg = root.querySelector("#pr-mic-msg");
      if (!msg) return;
      const [text, kind] = micMessage();
      if (msg.textContent !== text) msg.textContent = text;
      msg.className = `pr-mic-msg ${kind}`;
      root.querySelector("#pr-mic-retry").hidden = !(data.options.record && Rec.state.status === "error");
      const bar = root.querySelector(".pr-meter > div");
      if (bar) bar.style.width = `${Rec.live() ? Math.max(0, Math.min(100, (20 * Math.log10(Rec.state.level + 1e-6) + 60) / 0.6)) : 0}%`;
      const sel = root.querySelector("#pr-mic");
      if (sel && Rec.state.status === "ready" && sel.dataset.now !== Rec.state.device) {
        sel.replaceChildren(...Rec.state.devices.map((d) => el("option", { value: d }, d)));
        sel.value = sel.dataset.now = Rec.state.device;
        sel.hidden = false;
      }
      return;
    }
    const on = Rec.recording();
    let box = root.querySelector(".pr-rec");
    if (!on) return box?.remove();
    if (!box) root.append((box = el("p", { class: "pr-rec" })));
    const label = `録音中 ${clock(Rec.seconds())}`;
    if (box.textContent !== label) box.textContent = label;
    const problem = Rec.problem();
    let alertBox = root.querySelector(".pr-alert");
    if (!problem) return alertBox?.remove();
    if (!alertBox) {
      alertBox = el("div", { class: "pr-alert", role: "alert" }, el("span", {}),
        el("button", { type: "button", class: "pr-secondary", onclick: () => Rec.open() }, "マイクをつなぎ直す"));
      root.append(alertBox);
    }
    if (alertBox.firstChild.textContent !== problem) alertBox.firstChild.textContent = problem;
  }

  /** 始める前の確認。録音できないときは先へ進まない。 */
  async function micReady() {
    if (!data.options.record) return true;
    for (let i = 0; i < 20 && ["ready", "opening"].includes(Rec.state.status) && !Rec.live(); i++) await new Promise((r) => setTimeout(r, 100));
    if (!Rec.live()) {
      root?.querySelector("#pr-speaker-msg")?.replaceChildren("録音の準備ができていないので、まだ始められません。上の「この画面で録音する」の所の表示を確かめてください。");
      return false;
    }
    if (!Rec.state.heard && !confirm("マイクにまだ声が入っていません。録音できていないおそれがあります。このまま始めますか？")) return false;
    const free = Rec.state.free;
    return !(free != null && free < 1e9 && !confirm(`パソコンの空きが少なく、録音が途中で止まるおそれがあります（録音できるのは約 ${Math.floor(free / 5.76e6)} 分）。このまま始めますか？`));
  }

  function startScreen() {
    const beepBox = el("input", { type: "checkbox", checked: data.options.beep, id: "pr-beep" });
    const glossBox = el("input", { type: "checkbox", checked: data.options.gloss, id: "pr-gloss" });
    beepBox.addEventListener("change", () => (data.options.beep = beepBox.checked));
    glossBox.addEventListener("change", () => (data.options.gloss = glossBox.checked));
    const speaker = el("input", { id: "pr-speaker", class: "pr-speaker", value: data.speaker || "", placeholder: "例：S01", autocomplete: "off" });
    speaker.addEventListener("input", () => {
      data.speaker = speaker.value;
      root.querySelector("#pr-speaker-msg").textContent = "";
    });
    speaker.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.isComposing) begin();
    });
    const start = el("button", { type: "button", class: "pr-primary" }, "開始");
    start.addEventListener("click", begin);
    const close = data.standalone ? null : el("button", { type: "button", class: "pr-secondary" }, "閉じる");
    close?.addEventListener("click", closePresenter);
    const prev = log && !saved
      ? el("p", { class: "pr-warn" }, "前回の記録がまだ保存されていません。",
          el("button", { type: "button", class: "pr-link", onclick: saveLog }, "前回の記録を保存する"))
      : null;
    return el(
      "div",
      { class: "pr-panel" },
      el("h1", {}, data.title || "提示セット"),
      el("p", { class: "pr-meta" }, `${data.cards.length} 枚`),
      prev,
      recordField(),
      el("div", { class: "pr-field" },
        el("label", { htmlFor: "pr-speaker" }, "話者番号"), speaker,
        el("span", { class: "pr-hint" }, "お名前は入れないでください。同席の方も発音するときは「S01 S02」のように並べます。"),
        el("p", { id: "pr-speaker-msg", class: "pr-error", role: "alert" })),
      el(
        "ol",
        { class: "pr-steps" },
        el("li", {}, data.options.record ? "スマートフォンで、予備の録音を始めてください。" : "録音を始めてください（パソコンとスマートフォンの両方）。"),
        el("li", {}, `［開始］を押すと、${data.options.record ? "パソコンの録音が自動で始まり、" : ""}画面がいっぱいに広がって、合図の音が鳴ってから1枚目が出ます。`),
        el("li", {}, "次へ：→ キー・スペース・画面の右半分をクリック。戻る：← キー・画面の左半分をクリック。"),
        el("li", {}, "語や例文を発音してもらう直前に M キーを押すと、目印が付きます（画面の左下に小さく出ます）。言い直しのたびに押せます。あとで音声を切り出すとき、その位置をすぐに開けます。"),
        el("li", {}, data.options.record ? "終わったら［録音を止めて保存］を押してください。録音が止まり、録音（WAV）と、どの語を何秒に見せたかの記録が保存されます。「複数のファイルのダウンロード」を求める表示が出たら［許可］を押してください。" : "終わったら［記録を保存］を押してください。どの語を何秒に見せたかのファイルが保存されます。"),
      ),
      el("label", { class: "pr-check" }, beepBox, " 合図の音を鳴らす（録音と記録の時刻を合わせるため。ふつうは入れたまま）"),
      el("label", { class: "pr-check" }, glossBox, " 共通語の意味・訳も小さく表示する"),
      el("div", { class: "pr-actions pr-start" }, start, close),
    );
  }

  /** 例文は読み仮名を振り、語の途中で改行しないようにする。語を単独で示すときはそのまま。 */
  function mainNodes(card) {
    if (card.target === "headword") return [card.main];
    return DialectText.nodes(card.main, { wrap: true, words: card.words });
  }

  // 文字の大きさと折り返し方を、1枚ごとに画面に合わせる。--fit は標準の大きさに対する割合。
  // 例文：語の途中で切らずに収まる大きさを探す。そのためにかなり小さくなるときは、
  //       大きさを優先し、横幅いっぱいまで使って折り返す（fill）。
  // 語を単独で示すとき：必ず1行にする。横幅に入りきらない長い語だけ縮める（--word）。
  //       高さが足りないときは、意味だけを小さくする。
  function fit() {
    const card = root?.querySelector(".pr-card");
    const main = card?.querySelector(".pr-main");
    if (!main) return;
    const largest = (min, ok) => {
      for (let k = 100; k > min; k -= 2) {
        card.style.setProperty("--fit", k / 100);
        if (ok()) return k;
      }
      card.style.setProperty("--fit", min / 100);
      return ok() ? min : 0;
    };
    const tall = () => card.scrollHeight <= root.clientHeight;
    if (card.classList.contains("pr-head")) {
      card.style.setProperty("--word", 1);
      const ratio = Math.min(1, ...[...card.querySelectorAll(".pr-main, .pr-alt")].map((p) => p.clientWidth / p.scrollWidth));
      if (ratio < 1) card.style.setProperty("--word", Math.floor(ratio * 98) / 100);
      largest(50, tall);
      return;
    }
    main.classList.add("fill");
    const filled = largest(45, tall);
    main.classList.remove("fill");
    const whole = largest(45, () => tall() && main.scrollWidth <= main.clientWidth + 1);
    if (whole && (whole >= 74 || whole >= filled - 10)) return;
    main.classList.add("fill");
    card.style.setProperty("--fit", (filled || 45) / 100);
  }

  function cardScreen(card) {
    const isHead = card.target === "headword";
    return el(
      "div",
      { class: `pr-card ${isHead ? "pr-head" : "pr-example"}` },
      el("p", { class: "pr-main", lang: "ja" }, ...mainNodes(card)),
      card.sub ? el("p", { class: "pr-alt", lang: "ja" }, `（${card.sub}）`) : null,
      data.options.gloss && card.gloss ? el("p", { class: "pr-gloss" }, card.gloss) : null,
      el("p", { class: "pr-mark", hidden: marks === 0 }, `目印 ${marks}`),
      el("p", { class: "pr-count" }, `${index + 1} / ${data.cards.length}`),
    );
  }

  function readyScreen() {
    return el("div", { class: "pr-card" }, el("p", { class: "pr-sub" }, "はじめます"));
  }

  function endScreen() {
    const withRec = Boolean(log?.recording);
    const saveBtn = el("button", { type: "button", class: "pr-primary" }, withRec ? (saved ? "もう一度保存" : "録音を止めて保存") : saved ? "記録を保存しました（もう一度保存）" : "記録を保存");
    saveBtn.addEventListener("click", saveLog);
    // 録音を止めた後は、戻っても録音されないので出さない。
    const back = withRec && !Rec.recording() ? null : el("button", { type: "button", class: "pr-secondary" }, "最後の1枚に戻る");
    back?.addEventListener("click", () => go(data.cards.length - 1));
    const close = el("button", { type: "button", class: "pr-secondary" }, data.standalone ? "最初の画面に戻る" : "閉じる");
    close.addEventListener("click", closePresenter);
    return el(
      "div",
      { class: "pr-panel" },
      el("h1", {}, "おわりです"),
      el("p", {}, "ご協力ありがとうございました。"),
      withRec
        ? el("p", { class: "pr-meta" }, ...(saved
            ? [`録音「${log.recording.file}」と提示の記録を保存しました。「ダウンロード」フォルダーにあるか確かめてください。`]
            : ["まだ録音中です。お話が終わったら［録音を止めて保存］を押してください。"]))
        : el("p", { class: "pr-meta" }, saved ? "記録は保存済みです。録音を止めてかまいません。" : "［記録を保存］を押してから、録音を止めてください。"),
      el("div", { class: "pr-actions" }, saveBtn, back, close),
    );
  }

  function render() {
    if (!root) return;
    let body;
    if (index < 0 && running) body = readyScreen();
    else if (index < 0) body = startScreen();
    else if (index >= data.cards.length) body = endScreen();
    else body = cardScreen(data.cards[index]);
    const bar = running && !document.fullscreenElement && index >= 0 && index < data.cards.length
      ? el("div", { class: "pr-bar" },
          el("button", { type: "button", class: "pr-link", onclick: () => root.requestFullscreen?.().catch(() => {}) }, "全画面に戻す"),
          el("button", { type: "button", class: "pr-link", onclick: finish }, "終了する"))
      : null;
    root.replaceChildren(...[body, bar].filter(Boolean));
    fit();
    tick();
  }

  function go(i) {
    if (!running) return;
    index = Math.max(0, Math.min(i, data.cards.length));
    marks = 0;
    if (index < data.cards.length) {
      const c = data.cards[index];
      record({ type: "show", index, entry: c.entry, target: c.target, text: c.text ?? c.main });
    } else {
      record({ type: "end" });
    }
    render();
  }

  // 発音の直前に付ける目印。画面は切り替えず、時刻だけを残す。
  function mark() {
    if (!running || index < 0 || index >= data.cards.length) return;
    const c = data.cards[index];
    record({ type: "mark", index, entry: c.entry, target: c.target });
    marks++;
    const m = root.querySelector(".pr-mark");
    if (!m) return;
    m.textContent = `目印 ${marks}`;
    m.hidden = false;
  }

  let starting = false;
  async function begin() {
    if (starting || running) return;
    starting = true;
    try {
      await beginNow();
    } finally {
      starting = false;
    }
  }

  async function beginNow() {
    const ids = DialectText.speakerIds(data.speaker);
    if (!ids?.length) {
      root.querySelector("#pr-speaker-msg").textContent = ids ? "話者番号を入れてください。" : "話者番号は「S01」のように、英字と数字で入れてください。";
      root.querySelector("#pr-speaker").focus();
      return;
    }
    if (log && !saved && !confirm("前回の記録がまだ保存されていません。保存せずに新しく始めますか？")) return;
    if (!(await micReady()) || !root) return;
    root.requestFullscreen?.().catch(() => {});
    const started = new Date();
    log = {
      format: "dialects-present-log",
      version: 1,
      set_id: data.setId || null,
      title: data.title || "",
      speaker: ids.join(", "),
      started_at: started.toISOString(),
      beep: data.options.beep,
      beep_note: data.options.beep ? "t=0 は合図音の鳴り始め（1000 Hz、0.3 秒）" : "合図音なし。t=0 は［開始］を押した時刻",
      cards: data.cards.map(({ entry, target, main, text }) => ({ entry, target, text: text ?? main })),
      events: [],
    };
    if (data.options.record) {
      const id = `${started.getTime()}-${Math.random().toString(36).slice(2, 6)}`;
      const day = `${pad(started.getMonth() + 1)}${pad(started.getDate())}`;
      const file = `${day}_${ids.join("+")}_PC_${pad(started.getHours())}${pad(started.getMinutes())}.wav`;
      // t0_at：記録の t=0 が録音の何秒目か（合図音が聞こえなくても合わせられるように）
      log.recording = { id, file, device: Rec.state.device, t0_at: null };
      Rec.start({ id, file, title: log.title, started_at: log.started_at });
    }
    // t=0 は合図音の鳴り始め。音を準備してから時刻を取る（準備に時間がかかることがあるため）。
    const delay = data.options.beep ? beep() : null;
    t0 = performance.now() + (delay ?? 0);
    running = true;
    if (data.setId) usedSets.add(data.setId);
    record({ type: "start" }, 0);
    // 合図音が鳴り終わってから1枚目を出す。
    index = -1;
    render();
    setTimeout(() => go(0), data.options.beep ? 800 : 300);
  }

  function finish() {
    if (index < data.cards.length) go(data.cards.length);
  }

  function onKey(ev) {
    if (!root || index < 0 || !running) return;
    if (ev.target instanceof HTMLButtonElement && (ev.key === " " || ev.key === "Enter")) return;
    // 日本語入力がオンだと key が "Process" になるので、キーの位置（code）でも見る。
    if ((ev.code === "KeyM" || ev.key === "m" || ev.key === "M") && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
      ev.preventDefault();
      if (!ev.repeat) mark();
      return;
    }
    const next = ["ArrowRight", "ArrowDown", "PageDown", " ", "Enter"];
    const prev = ["ArrowLeft", "ArrowUp", "PageUp", "Backspace"];
    if (next.includes(ev.key)) {
      ev.preventDefault();
      if (index < data.cards.length) go(index + 1);
    } else if (prev.includes(ev.key)) {
      ev.preventDefault();
      go(index - 1);
    } else if (ev.key === "Home") {
      go(0);
    } else if (ev.key === "End") {
      go(data.cards.length - 1);
    }
  }

  function onClick(ev) {
    if (!running || index < 0 || index >= data.cards.length) return;
    if (ev.target.closest("button, .pr-alert")) return;
    if (ev.clientX > window.innerWidth / 2) go(index + 1);
    else go(index - 1);
  }

  function closePresenter() {
    if (!data.standalone && log && !saved && !confirm("記録がまだ保存されていません。閉じると、このパソコンのブラウザに残るだけになります。閉じますか？")) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    running = false;
    if (Rec.recording()) {
      persist();
      Rec.stop().then(() => {
        const box = root?.querySelector("#pr-kept");
        if (box) showKept(box);
      });
    }
    if (data.standalone) {
      // 持ち出し用ファイルでは閉じる先がないので、開始画面に戻る。
      index = -1;
      data.speaker = ""; // 次の人に使うとき、前の人の番号が残らないように
      render();
      root.querySelector("#pr-speaker")?.focus();
      return;
    }
    Rec.close();
    clearInterval(timer);
    document.documentElement.style.overflow = "";
    root?.remove();
    root = null;
    document.removeEventListener("keydown", onKey);
    document.removeEventListener("fullscreenchange", render);
    if (typeof data?.onClose === "function") data.onClose();
  }

  function open(input) {
    if (root) closePresenter();
    data = {
      title: input.title,
      speaker: usedSets.has(input.setId) ? "" : input.speaker,
      setId: input.setId,
      cards: input.cards,
      options: { beep: true, gloss: true, record: true, ...(input.options || {}) },
      onClose: input.onClose,
      standalone: Boolean(input.standalone),
    };
    try {
      const prev = JSON.parse(localStorage.getItem(LOG_KEY) || "null");
      // 保存し忘れた前回の記録があれば、開始画面から保存できるようにする。
      if (prev && prev.format === "dialects-present-log" && !prev.downloaded) {
        log = prev;
        saved = false;
      } else {
        log = null;
        saved = true;
      }
    } catch {
      log = null;
      saved = true;
    }
    index = -1;
    running = false;
    root = el("div", { class: "pr-root", tabIndex: -1 });
    root.addEventListener("click", onClick);
    document.body.append(root);
    document.documentElement.style.overflow = "hidden";
    document.addEventListener("keydown", onKey);
    document.addEventListener("fullscreenchange", render);
    if (data.options.record) Rec.open();
    timer = setInterval(tick, 100);
    render();
    const field = root.querySelector("#pr-speaker");
    if (field && !field.value) field.focus();
    else root.focus();
  }

  window.addEventListener("beforeunload", onBeforeUnload);
  window.addEventListener("resize", fit);
  window.Presenter = { open, mainNodes };

  if (window.PRESENT_DATA) {
    const start = () => open({ ...window.PRESENT_DATA, standalone: true });
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
    else start();
  }
})();
