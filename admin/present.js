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
  // マイクのテスト：idle / running / done / passed
  let mic = { step: "idle" };
  let stage = ""; // index が -1 の間の画面：""（「はじめます」）／"info"（話者の方のこと）
  let infoOpen = false; // 話者の情報の欄を、カードの上に開いているか
  let held = new Set(); // 「後でもう一度」にした1枚の番号
  let seen = new Set(); // 見せた1枚の番号
  let single = false; // 確認の画面から、1枚だけ見せに戻っているか
  let lastAlert = "";

  function persist() {
    if (log.recording && Rec.recording()) {
      log.recording.t0_at = Rec.position(t0) ?? log.recording.t0_at;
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

  const TEST_SEC = 8;

  function stopPlayback() {
    mic.audio?.pause();
    if (mic.url) URL.revokeObjectURL(mic.url);
  }

  function resetTest() {
    stopPlayback();
    mic = { step: "idle" };
  }

  function playTest() {
    mic.audio.currentTime = 0;
    mic.audio.play().catch(() => {});
  }

  async function runTest() {
    if (!Rec.live()) return;
    stopPlayback();
    const me = (mic = { step: "running", device: Rec.state.device, left: TEST_SEC });
    renderTest();
    let result = null, error = "";
    try {
      result = await Rec.test(TEST_SEC, (sec) => {
        const left = Math.ceil(TEST_SEC - sec);
        if (left === me.left) return;
        me.left = left;
        if (mic === me) renderTest();
      });
    } catch (e) {
      error = `テスト録音を保存できませんでした（${e?.message || e}）。パソコンの空き容量を確かめてください。`;
    }
    if (mic !== me) return;
    if (!result) mic = { step: "idle", error: error || "テスト録音が途中で止まりました。マイクを確かめて、もう一度押してください。" };
    else {
      const url = URL.createObjectURL(result.wav);
      mic = { step: "done", device: me.device, result, url, audio: new Audio(url) };
      if (result.ok) playTest();
    }
    renderTest();
  }

  /** マイクのテストの欄。ここを終えないと始められない。 */
  function renderTest() {
    const box = root?.querySelector("#pr-test");
    if (!box) return;
    const btn = (text, onclick, cls = "pr-secondary") => el("button", { type: "button", class: `${cls} pr-small`, onclick }, text);
    let body;
    if (mic.step === "running") {
      body = [el("p", { class: "pr-test-now" }, `録音中…… あと ${mic.left} 秒`), el("p", {}, "話者の方が座る位置から、ふつうの声で話してください。例：「今日は方言の調査をします。よろしくお願いします。」")];
    } else if (mic.step === "done" && !mic.result.ok) {
      body = [el("p", { class: "pr-mic-msg warn" }, mic.result.voice <= -50 ? "声がほとんど入っていません。マイクの電源・充電・選んだマイクを確かめて、もう一度テストしてください。" : "声と周りの雑音の区別がつきません。マイクを近づけるか、静かな所で、もう一度テストしてください。"),
        el("div", { class: "pr-test-btns" }, btn("もう一度テスト", runTest, "pr-primary"), btn("録った音を聞く", playTest))];
    } else if (mic.step === "done") {
      body = [el("p", {}, el("b", {}, "録った音を再生しています。"), "話した声がはっきり聞こえましたか？"),
        el("div", { class: "pr-test-btns" },
          btn("はっきり聞こえた", () => {
            mic.audio.pause();
            mic.step = "passed";
            mic.at = new Date().toISOString();
            renderTest();
            root.querySelector("#pr-speaker-msg")?.replaceChildren();
          }, "pr-primary"),
          btn("もう一度聞く", playTest), btn("聞こえない・おかしい（録り直す）", runTest))];
    } else if (mic.step === "passed") {
      body = [el("p", { class: "pr-mic-msg ok" }, "✓ テスト済み。声が録れることを確かめました。　", btn("もう一度テスト", runTest, "pr-link"))];
    } else {
      body = [mic.error ? el("p", { class: "pr-mic-msg warn" }, mic.error) : null,
        el("div", { class: "pr-test-btns" }, btn(`マイクをテストする（${TEST_SEC} 秒）`, runTest, "pr-primary"), el("span", {}, "短く録音して、その場で聞き返します。"))];
    }
    box.replaceChildren(...body.filter(Boolean));
  }

  /** 開始画面の「録音」の欄。音量計と状態は tick() が書きかえる。 */
  function recordField() {
    const box = el("input", { type: "checkbox", checked: data.options.record, id: "pr-record" });
    box.addEventListener("change", () => {
      data.options.record = box.checked;
      resetTest();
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
            el("select", { id: "pr-mic", "aria-label": "マイク", hidden: true, onchange: (ev) => (resetTest(), renderTest(), Rec.choose(ev.target.value)) }))
        : null,
      el("p", { id: "pr-mic-msg", class: "pr-mic-msg" }), retry,
      data.options.record ? el("div", { id: "pr-test", class: "pr-test" }) : null,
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
    if (r.settings?.autoGainControl || r.settings?.noiseSuppression || r.settings?.echoCancellation) return ["このマイクでは、声を自動で加工する機能が切れません。録音はできますが、できれば別のマイクを使ってください。", "warn"];
    return r.heard ? ["マイクに音が入っています。", "ok"] : ["何か話して、緑の棒が動くのを確かめてください。", ""];
  }

  const meterWidth = () => `${Rec.live() ? Math.max(0, Math.min(100, (20 * Math.log10(Rec.state.level + 1e-6) + 60) / 0.6)) : 0}%`;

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
      if (bar) bar.style.width = meterWidth();
      // テストの後で別のマイクに替わっていたら、やり直してもらう。
      if (["done", "passed"].includes(mic.step) && Rec.live() && Rec.state.device !== mic.device) {
        resetTest();
        renderTest();
      }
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
    let alertBox = root.querySelector(".pr-alert");
    if (!on) {
      box?.remove();
      alertBox?.remove();
      return;
    }
    if (!box) root.append((box = el("p", { class: "pr-rec" }, el("span", {}), el("span", { class: "pr-mini", "aria-hidden": "true" }, el("span", {})), el("span", {}))));
    const quiet = Rec.silence();
    const clips = Rec.state.clips.filter((t) => performance.now() - t < 30000).length;
    const put = (node, text) => node.textContent !== text && (node.textContent = text);
    put(box.children[0], `録音中 ${clock(Rec.seconds())}`);
    box.children[1].firstChild.style.width = meterWidth();
    // 小さく知らせるだけのもの（話者の方の気を散らさないように）。
    const soft = quiet > 20 ? `声が入っていません（${Math.floor(quiet)} 秒）` : clips >= 5 ? "音が大きすぎます。マイクを少し離してください" : "";
    put(box.children[2], soft || `保存済み ${clock(Rec.savedSeconds())}`);
    box.classList.toggle("soft", Boolean(soft));

    const problem = Rec.problem();
    const kind = problem ? "mic" : quiet > 40 ? "quiet" : "";
    if (kind !== lastAlert) {
      lastAlert = kind;
      // 何が起きていたかを、後から確かめられるように残す。
      record(kind ? { type: "alert", kind, text: problem || "声が入っていない" } : { type: "alert_end" });
    }
    if (alertBox && alertBox.dataset.kind !== kind) {
      alertBox.remove();
      alertBox = null;
    }
    if (!kind) return;
    if (!alertBox) {
      const reopen = el("button", { type: "button", class: "pr-secondary", onclick: () => Rec.open() }, "マイクをつなぎ直す");
      const allow = kind === "quiet" ? el("button", { type: "button", class: "pr-secondary", onclick: () => Rec.allowSilence() }, "沈黙しているだけ") : null;
      alertBox = el("div", { class: `pr-alert ${kind}`, role: "alert", "data-kind": kind }, el("span", {}), reopen, allow);
      root.append(alertBox);
    }
    put(alertBox.firstChild, problem || "しばらく声が入っていません。マイクの電源・充電を確かめてください。");
  }

  /** 始める前の確認。録音できないときは先へ進まない。 */
  async function micReady() {
    if (!data.options.record) return true;
    for (let i = 0; i < 20 && ["ready", "opening"].includes(Rec.state.status) && !Rec.live(); i++) await new Promise((r) => setTimeout(r, 100));
    if (!Rec.live()) {
      root?.querySelector("#pr-speaker-msg")?.replaceChildren("録音の準備ができていないので、まだ始められません。上の「この画面で録音する」の所の表示を確かめてください。");
      return false;
    }
    if (mic.step !== "passed") {
      const skip = el("button", { type: "button", class: "pr-link" }, "テストをせずに始める");
      skip.addEventListener("click", () => {
        if (!confirm("録音できていないおそれがあります。予備の録音が動いていることを確かめましたか？\nテストをしなかったことは、記録に残ります。")) return;
        mic.skip = true;
        begin();
      });
      if (!mic.skip) {
        root?.querySelector("#pr-speaker-msg")?.replaceChildren(mic.step === "done" && mic.result.ok ? "テスト録音を聞いて、［はっきり聞こえた］を押してください。　" : "先に［マイクをテストする］を押して、声が録れることを確かめてください。　", skip);
        return false;
      }
    }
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
        el("li", {}, `［開始］を押すと、${data.options.record ? "パソコンの録音が自動で始まり、" : ""}合図の音が鳴って、話者の方のこと（年代など）を伺う画面が出ます。そのあと1枚目に進みます。`),
        el("li", {}, "次へ：→ キー・スペース・画面の右半分をクリック。戻る：← キー・画面の左半分をクリック。"),
        el("li", {}, el("b", {}, "M"), " キー＝発音してもらう直前に押す目印。", el("b", {}, "H"), " キー＝「後でもう一度」。", el("b", {}, "I"), " キー＝話者の情報の欄を開く・閉じる。画面の左下のボタンでもできます。"),
        el("li", {}, data.options.record ? "最後に、伺い忘れや「後でもう一度」にした語が出ます。確かめてから［録音を止めて保存］を押してください。「複数のファイルのダウンロード」を求める表示が出たら［許可］を押してください。" : "最後に、伺い忘れや「後でもう一度」にした語が出ます。確かめてから［記録を保存］を押してください。"),
      ),
      el("label", { class: "pr-check" }, beepBox, " 合図の音を鳴らす（録音と記録の時刻を合わせるため。ふつうは入れたまま）"),
      el("label", { class: "pr-check" }, glossBox, " 共通語の意味・訳も小さく表示する"),
      el("div", { class: "pr-actions pr-start" }, start, close),
    );
  }

  // ---------- 話者の情報 ----------
  // 聞くことと入力することを分ける。話が続いているときは［聞いた］だけを押しておけば、時刻が残り、
  // 後で録音のその辺りを聞いて入力できる。

  const INFO = [
    { key: "age_group", label: "年代", ask: "お年はおいくつぐらいですか（年代でかまいません）", options: ["10代", "20代", "30代", "40代", "50代", "60代", "70代", "80代", "90代", "100歳以上"] },
    { key: "gender", label: "性別", ask: "性別（差し支えなければ）", options: ["女性", "男性", "その他"] },
    { key: "birthplace", label: "生育地", ask: "お育ちになったのは、どちらですか" },
  ];
  const INFO_STATES = { heard: "聞いた（入力は後で）", unknown: "わからない", declined: "答えない", known: "前に記録済み" };

  const speakers = () => Object.keys(log?.info ?? {});
  const infoList = (test) => speakers().flatMap((id) => INFO.filter((f) => test(log.info[id][f.key])).map((f) => ({ id, ...f, ...log.info[id][f.key] })));
  const toAsk = () => infoList((v) => !v);
  const toType = () => infoList((v) => v?.state === "heard");
  const infoName = (x) => (speakers().length > 1 ? `${x.id} の${x.label}` : x.label);

  function setInfo(id, key, state, value = "") {
    const old = log.info[id][key];
    const now = Number(((performance.now() - t0) / 1000).toFixed(3));
    if (!state) delete log.info[id][key];
    // 時刻は、初めに聞いたときのものを残す。録音を止めた後に入れたものには付けない。
    else log.info[id][key] = { state, value, t: old?.t ?? (log.recording && !Rec.recording() ? null : now) };
    saved = false;
    persist();
    updateTools();
  }

  function infoFields() {
    return el("div", { class: "pr-info" }, ...speakers().map((id) => el("section", {},
      speakers().length > 1 ? el("h2", {}, id) : null,
      ...INFO.map((f) => {
        const row = el("div", { class: "pr-info-row" });
        const draw = () => {
          const now = log.info[id][f.key];
          const set = (state, value) => {
            setInfo(id, f.key, state, value);
            draw();
          };
          const input = f.options
            ? el("select", { "aria-label": f.label }, el("option", { value: "" }, "（選ぶ）"), ...f.options.map((o) => el("option", {}, o)))
            : el("input", { "aria-label": f.label, placeholder: "例：名古屋市中区", autocomplete: "off" });
          input.value = now?.value ?? "";
          input.addEventListener("change", () => {
            const v = input.value.trim();
            set(v ? "done" : "", v);
          });
          row.className = `pr-info-row ${now?.state ?? "none"}`;
          row.replaceChildren(
            el("p", { class: "pr-info-ask" }, f.ask),
            el("div", { class: "pr-info-set" }, input,
              ...Object.entries(INFO_STATES).map(([k, text]) => el("button", { type: "button", class: `pr-chip${now?.state === k ? " on" : ""}`, "aria-pressed": String(now?.state === k), onclick: () => set(now?.state === k ? "" : k) }, text)),
              el("span", { class: "pr-info-state" }, now?.state === "done" ? "✓ 入力済み" : "")),
          );
        };
        draw();
        return row;
      }),
    )));
  }

  /** 1枚目の前に出す画面。話者の方と一緒に見ながら伺う。 */
  function infoScreen() {
    return el("div", { class: "pr-panel pr-first" },
      el("h1", {}, "はじめに、少しお聞かせください"),
      el("p", { class: "pr-meta" }, "差し支えない範囲でかまいません。"),
      infoFields(),
      el("div", { class: "pr-actions" }, el("button", { type: "button", class: "pr-primary", onclick: () => go(0) }, "1枚目へ進む"),
        el("span", { class: "pr-hint" }, "空いたままでも進めます。最後にもう一度出ます。お名前は入れないでください。")));
  }

  function toggleInfo() {
    if (!log) return;
    document.activeElement?.blur(); // 入力中の文字を確定させる
    infoOpen = !infoOpen;
    render();
  }

  function infoOverlay() {
    return el("div", { class: "pr-over" }, el("div", { class: "pr-panel" },
      el("h2", {}, "話者の方のこと"), infoFields(),
      el("div", { class: "pr-actions" }, el("button", { type: "button", class: "pr-primary", onclick: toggleInfo }, "閉じる"))));
  }

  // ---------- 1枚ごとの操作 ----------

  /** 画面の左下の小さなボタン。キーを忘れても使えるように。 */
  function toolBar() {
    const btn = (id, onclick) => el("button", { type: "button", id, class: "pr-tool", onclick, onmousedown: (ev) => ev.preventDefault() });
    return el("div", { class: "pr-tools" }, btn("pr-t-mark", mark), btn("pr-t-hold", hold), btn("pr-t-info", toggleInfo));
  }

  function updateTools() {
    const put = (id, text, on) => {
      const b = root?.querySelector(id);
      if (!b) return;
      b.textContent = text;
      b.classList.toggle("on", on);
    };
    put("#pr-t-mark", marks ? `目印 ${marks}` : "目印 [M]", marks > 0);
    put("#pr-t-hold", held.has(index) ? "✓ 後でもう一度" : "後でもう一度 [H]", held.has(index));
    const left = toAsk().length, all = speakers().length * INFO.length;
    put("#pr-t-info", `話者の情報 ${all - left}/${all} [I]`, false);
  }

  function hold() {
    if (!running || index < 0 || index >= data.cards.length) return;
    const on = !held.has(index);
    if (on) held.add(index);
    else held.delete(index);
    const c = data.cards[index];
    record({ type: "hold", index, entry: c.entry, target: c.target, on });
    updateTools();
  }

  /** 確認の画面から、保留にした1枚をもう一度見せる。次へ進むと確認の画面に戻る。 */
  function showAgain(i) {
    held.delete(i);
    record({ type: "hold", index: i, entry: data.cards[i].entry, target: data.cards[i].target, on: false });
    go(i);
    single = true;
  }

  const next = () => go(single ? data.cards.length : index + 1);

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
      toolBar(),
      el("p", { class: "pr-count" }, `${index + 1} / ${data.cards.length}`),
    );
  }

  /** 終わる前に確かめること。話者の方がいるうちに伺うものと、後でできるものを分ける。 */
  function checkList() {
    const ask = toAsk(), type = toType();
    const unseen = data.cards.map((_, i) => i).filter((i) => !seen.has(i));
    const name = (i) => DialectText.flat(data.cards[i].main);
    const live = !log.recording || Rec.recording();
    const item = (cls, title, ...body) => el("section", { class: `pr-check-item ${cls}` }, el("h2", {}, title), ...body);
    const list = [];
    if (live && unseen.length) list.push(item("ask", `まだ見せていない語・例文が ${unseen.length} 枚あります`, el("button", { type: "button", class: "pr-secondary pr-small", onclick: () => go(unseen[0]) }, "続きから見せる")));
    if (live && held.size) list.push(item("ask", "「後でもう一度」にした語・例文", el("div", { class: "pr-test-btns" }, ...[...held].sort((a, b) => a - b).map((i) => el("button", { type: "button", class: "pr-secondary pr-small", onclick: () => showAgain(i) }, name(i))))));
    if (ask.length) list.push(item("ask", "まだ伺っていないこと", el("p", {}, `${ask.map(infoName).join("、")}　`, el("button", { type: "button", class: "pr-secondary pr-small", onclick: toggleInfo }, "伺って入力する"))));
    if (type.length) list.push(item("", "伺ったが、まだ入力していないこと（後で録音を聞いて入力できます）", el("p", {}, `${type.map(infoName).join("、")}　`, el("button", { type: "button", class: "pr-link", onclick: toggleInfo }, "今入力する"))));
    return { list, open: list.some((x) => x.classList.contains("ask")) };
  }

  function readyScreen() {
    return el("div", { class: "pr-card" }, el("p", { class: "pr-sub" }, "はじめます"));
  }

  function endScreen() {
    const withRec = Boolean(log?.recording);
    const saveBtn = el("button", { type: "button", class: "pr-primary" }, withRec ? (Rec.recording() ? "録音を止めて保存" : saved ? "もう一度保存" : "保存し直す") : saved ? "記録を保存しました（もう一度保存）" : "記録を保存");
    const { list, open: left } = checkList();
    const live = !withRec || Rec.recording();
    saveBtn.addEventListener("click", () => {
      if (live && left && !saved && !confirm(`まだ確かめていないことが残っています。${withRec ? "録音を止めて" : ""}終わりにしますか？`)) return;
      saveLog();
    });
    // 録音を止めた後は、戻っても録音されないので出さない。
    const back = withRec && !Rec.recording() ? null : el("button", { type: "button", class: "pr-secondary" }, "最後の1枚に戻る");
    back?.addEventListener("click", () => go(data.cards.length - 1));
    const close = el("button", { type: "button", class: "pr-secondary" }, data.standalone ? "最初の画面に戻る" : "閉じる");
    close.addEventListener("click", closePresenter);
    return el(
      "div",
      { class: "pr-panel" },
      el("h1", {}, live && left ? "あと少しだけ、お願いします" : "おわりです"),
      live && left ? null : el("p", {}, "ご協力ありがとうございました。"),
      ...list,
      withRec
        ? el("p", { class: "pr-meta" }, ...(saved
            ? [`録音「${log.recording.file}」と提示の記録を保存しました。「ダウンロード」フォルダーにあるか確かめてください。`]
            : Rec.recording()
              ? ["まだ録音中です。お話が終わったら［録音を止めて保存］を押してください。"]
              : ["保存した後に変えたことがあります。［保存し直す］を押してください。"]))
        : el("p", { class: "pr-meta" }, saved ? "記録は保存済みです。録音を止めてかまいません。" : "［記録を保存］を押してから、録音を止めてください。"),
      el("div", { class: "pr-actions" }, saveBtn, back, close),
    );
  }

  function render() {
    if (!root) return;
    let body;
    if (index < 0 && running) body = stage === "info" ? infoScreen() : readyScreen();
    else if (index < 0) body = startScreen();
    else if (index >= data.cards.length) body = endScreen();
    else body = cardScreen(data.cards[index]);
    const bar = running && !document.fullscreenElement && index >= 0 && index < data.cards.length
      ? el("div", { class: "pr-bar" },
          el("button", { type: "button", class: "pr-link", onclick: () => root.requestFullscreen?.().catch(() => {}) }, "全画面に戻す"),
          el("button", { type: "button", class: "pr-link", onclick: finish }, "終了する"))
      : null;
    root.replaceChildren(...[body, bar, infoOpen ? infoOverlay() : null].filter(Boolean));
    root.scrollTop = 0;
    renderTest();
    updateTools();
    fit();
    tick();
  }

  function go(i) {
    if (!running) return;
    index = Math.max(0, Math.min(i, data.cards.length));
    marks = 0;
    single = false;
    infoOpen = false;
    if (index < data.cards.length) {
      seen.add(index);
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
    updateTools();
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
      info: Object.fromEntries(ids.map((id) => [id, {}])),
      events: [],
    };
    held = new Set();
    seen = new Set();
    single = infoOpen = false;
    stage = lastAlert = "";
    if (data.options.record) {
      const id = `${started.getTime()}-${Math.random().toString(36).slice(2, 6)}`;
      const day = `${pad(started.getMonth() + 1)}${pad(started.getDate())}`;
      const file = `${day}_${ids.join("+")}_PC_${pad(started.getHours())}${pad(started.getMinutes())}.wav`;
      // t0_at：記録の t=0 が録音の何秒目か（合図音が聞こえなくても合わせられるように）
      log.recording = { id, file, device: Rec.state.device, t0_at: null, settings: Rec.state.settings, test: mic.step === "passed" ? { at: mic.at, voice_db: mic.result.voice, noise_db: mic.result.noise } : null };
      Rec.start({ id, file, title: log.title, started_at: log.started_at });
      resetTest(); // 次の方のときは、もう一度テストする
    }
    // t=0 は合図音の鳴り始め。音を準備してから時刻を取る（準備に時間がかかることがあるため）。
    const delay = data.options.beep ? beep() : null;
    t0 = performance.now() + (delay ?? 0);
    running = true;
    if (data.setId) usedSets.add(data.setId);
    record({ type: "start" }, 0);
    // 合図音が鳴り終わってから、話者の方のことを伺う画面を出す。
    index = -1;
    render();
    setTimeout(() => {
      if (!running || index >= 0) return;
      stage = "info";
      record({ type: "info" });
      render();
    }, data.options.beep ? 800 : 300);
  }

  function finish() {
    if (index < data.cards.length) go(data.cards.length);
  }

  function onKey(ev) {
    if (!root || !running || (index < 0 && stage !== "info")) return;
    if (ev.target instanceof HTMLButtonElement && (ev.key === " " || ev.key === "Enter")) return;
    if (ev.target.closest?.("input, select, textarea")) return;
    if (index < 0) {
      if (["ArrowRight", "PageDown"].includes(ev.key)) go(0);
      return;
    }
    const plain = !ev.ctrlKey && !ev.altKey && !ev.metaKey;
    if (plain && !ev.repeat && (ev.code === "KeyI" || ev.key === "i" || ev.key === "I")) {
      ev.preventDefault();
      return toggleInfo();
    }
    if (infoOpen) return;
    if (plain && !ev.repeat && (ev.code === "KeyH" || ev.key === "h" || ev.key === "H")) {
      ev.preventDefault();
      return hold();
    }
    // 日本語入力がオンだと key が "Process" になるので、キーの位置（code）でも見る。
    if ((ev.code === "KeyM" || ev.key === "m" || ev.key === "M") && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
      ev.preventDefault();
      if (!ev.repeat) mark();
      return;
    }
    const forward = ["ArrowRight", "ArrowDown", "PageDown", " ", "Enter"];
    const prev = ["ArrowLeft", "ArrowUp", "PageUp", "Backspace"];
    if (forward.includes(ev.key)) {
      ev.preventDefault();
      if (index < data.cards.length) next();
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
    if (infoOpen || ev.target.closest("button, .pr-alert, .pr-tools, .pr-over")) return;
    if (ev.clientX > window.innerWidth / 2) next();
    else go(index - 1);
  }

  function closePresenter() {
    if (!data.standalone && log && !saved && !confirm("記録がまだ保存されていません。閉じると、このパソコンのブラウザに残るだけになります。閉じますか？")) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    running = false;
    infoOpen = false;
    resetTest();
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
    resetTest();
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
