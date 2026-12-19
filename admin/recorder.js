// 提示画面の録音機能。マイクの音を 48000 Hz・16 ビット・モノラルの WAV として残す。
// 録っている間も数秒ごとにブラウザの保存領域（IndexedDB）へ書き込み、途中で閉じても、それまでの分を取り出せるようにする。
// 持ち出し用ファイルにもそのまま埋め込むので、ES モジュールにせず、ほかのファイルに頼らない。
(() => {
  "use strict";

  const RATE = 48000;
  const PIECE_SEC = 3; // この長さごとに書き込む
  const MIC_KEY = "dialects-mic";

  // 0.1 秒ずつ渡す。マイクが外れても時間が進むよう、入力がないときは無音を渡す。
  const WORKLET = `registerProcessor("dialects-tap", class extends AudioWorkletProcessor {
    constructor() { super(); this.b = new Float32Array(${RATE / 10}); this.n = 0; }
    process(inputs) {
      const x = inputs[0][0];
      for (let i = 0, len = x ? x.length : 128; i < len; i++) {
        this.b[this.n++] = x ? x[i] : 0;
        if (this.n === this.b.length) {
          this.port.postMessage({ b: this.b, at: Date.now() }, [this.b.buffer]);
          this.b = new Float32Array(${RATE / 10}); this.n = 0;
        }
      }
      return true;
    }
  });`;

  // ---------- 保存領域 ----------

  let dbPromise = null;
  function db() {
    dbPromise ??= new Promise((ok, ng) => {
      const r = indexedDB.open("dialects-recordings", 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore("sessions", { keyPath: "id" });
        r.result.createObjectStore("chunks"); // キーは [録音の id, 番号]
      };
      r.onsuccess = () => ok(r.result);
      r.onerror = () => ng(r.error);
    }).catch((e) => {
      dbPromise = null;
      throw e;
    });
    return dbPromise;
  }

  async function tx(mode, work) {
    const d = await db();
    return new Promise((ok, ng) => {
      const t = d.transaction(["sessions", "chunks"], mode, { durability: "strict" });
      const req = work(t.objectStore("sessions"), t.objectStore("chunks"));
      t.oncomplete = () => ok(req?.result);
      t.onabort = t.onerror = () => ng(t.error);
    });
  }

  const rangeOf = (id) => IDBKeyRange.bound([id, 0], [id, Infinity]);

  // ---------- 録音 ----------

  const rec = {
    status: "off", // off / opening / ready / error
    error: "",
    device: "",
    devices: [],
    level: 0, // 直近の最大振幅（ゆっくり下がる）
    heard: false, // 声と思われる大きさの音が入ったか
    clipped: false,
    free: null, // 空き容量（バイト）
    settings: null, // マイクに実際に効いている設定
    clips: [], // 音が割れた時刻（直近30秒、performance.now()）
  };
  // 声が入っているかの判定。テスト録音で測った雑音と声の大きさ（dB）を基準にする。
  const TEST_ID = "test";
  let calib = null; // { noise, voice }
  let levels = []; // 0.1 秒ごとの音量（dB）。直近10秒
  let testLevels = null; // テスト録音の間の音量
  let lastVoice = 0; // 最後に声が入った時刻（performance.now()）
  let deadSec = 0; // テストのときの雑音よりもはるかに静かな状態が続いた秒数
  let written = 0; // 書き込み済みの長さ（サンプル数）
  let stream = null, ctx = null, node = null, source = null;
  let opening = 0;
  let lastAt = 0, lastArr = 0, zeroSec = 0, mutedAt = 0;
  let rejoined = false; // マイクをつなぎ直した直後か
  let writeError = false;
  let cur = null; // 録音中の { session, pieces, held, seq, origin, count }
  let queue = []; // まだ書き込めていない [{ id, n, blob, session }]
  let draining = null;
  let wake = null;

  function explain(e) {
    if (e?.name === "NotAllowedError") return "マイクの使用が許可されていません。アドレスバーの左にあるマークからマイクを「許可」にし、［マイクを確かめ直す］を押してください。Windows の「設定」→「プライバシーとセキュリティ」→「マイク」が切れていることもあります。";
    if (e?.name === "NotFoundError") return "マイクが見つかりません。つながっているか確かめてください。";
    if (e?.name === "NotReadableError") return "マイクを使えません。ほかのアプリがマイクを独占していないか確かめてください。";
    return `録音の準備ができませんでした（${e?.message || e}）。`;
  }

  function release() {
    if (node) node.port.onmessage = null;
    for (const t of stream?.getTracks() ?? []) t.stop();
    source?.disconnect();
    ctx?.close().catch(() => {});
    stream = ctx = node = source = null;
  }

  async function open(label = localStorage.getItem(MIC_KEY)) {
    const turn = ++opening;
    release();
    Object.assign(rec, { status: "opening", error: "", level: 0, heard: false, clipped: false });
    zeroSec = deadSec = 0;
    mutedAt = 0;
    levels = [];
    rec.clips = [];
    let s = null, c = null;
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) throw new Error("このブラウザでは録音できません。Edge か Chrome で開いてください");
      // 会話の研究用に、声を加工する機能はすべて切る。
      const want = (id) => ({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false, ...(id ? { deviceId: { exact: id } } : {}) } });
      s = await navigator.mediaDevices.getUserMedia(want());
      const inputs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput" && d.label && d.deviceId !== "communications");
      const chosen = label && inputs.find((d) => d.label === label);
      if (chosen && s.getAudioTracks()[0].label !== label) {
        for (const t of s.getTracks()) t.stop();
        s = await navigator.mediaDevices.getUserMedia(want(chosen.deviceId));
      }
      // 書き込めることを、始める前に確かめる。
      await tx("readwrite", (_, chunks) => (chunks.put(new Blob(["x"]), ["test", 0]), chunks.delete(["test", 0])));
      const est = await navigator.storage?.estimate?.().catch(() => null);
      c = new AudioContext({ sampleRate: RATE });
      // 持ち出し用ファイル（file://）では blob: の部品は読めないので、data: で渡す。
      await c.audioWorklet.addModule(`data:text/javascript;charset=utf-8,${encodeURIComponent(WORKLET)}`);
      if (turn !== opening) throw new Error("stale");
      rejoined = true;
      stream = s;
      ctx = c;
      source = c.createMediaStreamSource(s);
      node = new AudioWorkletNode(c, "dialects-tap", { channelCount: 1, channelCountMode: "explicit" });
      node.port.onmessage = (ev) => onChunk(ev.data);
      source.connect(node).connect(c.destination); // 出力は無音。つながないと動かない
      c.resume().catch(() => {});
      const track = s.getAudioTracks()[0];
      const { sampleRate, channelCount, echoCancellation, noiseSuppression, autoGainControl } = track.getSettings?.() ?? {};
      rec.settings = { sampleRate, channelCount, echoCancellation, noiseSuppression, autoGainControl };
      // 別のマイクに替わったら、前のマイクで測った基準は使えない。
      if (track.label !== rec.device) calib = null;
      Object.assign(rec, { status: "ready", device: track.label, devices: inputs.map((d) => d.label), free: est?.quota ? est.quota - est.usage : null });
    } catch (e) {
      for (const t of s?.getTracks() ?? []) t.stop();
      c?.close().catch(() => {});
      if (turn === opening) Object.assign(rec, { status: "error", error: explain(e) });
    }
  }

  function onChunk({ b, at }) {
    const now = performance.now();
    let peak = 0, sum = 0;
    const pcm = new Int16Array(b.length);
    for (let i = 0; i < b.length; i++) {
      const v = b[i], a = v < 0 ? -v : v;
      if (a > peak) peak = a;
      sum += v * v;
      pcm[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32768)));
    }
    rec.level = Math.max(peak, rec.level * 0.8);
    if (peak > 0.01) rec.heard = true;
    if (peak > 0.99) {
      rec.clipped = true;
      rec.clips = [...rec.clips.filter((t) => now - t < 30000), now];
    }
    listen(Math.max(-100, 10 * Math.log10(sum / b.length + 1e-12)), now, b.length / RATE);
    zeroSec = peak < 1 / 32768 ? zeroSec + b.length / RATE : 0;
    if (cur) {
      // 途中で音が来なくなった間は、無音で埋めて時刻のずれを防ぐ。
      // 画面側の遅れや時計の修正と取り違えないよう、2つの時計の両方で空いたときだけ。つなぎ直したときは短くても埋める。
      const gap = Math.min(now - lastArr, at - lastAt) / 1000 - b.length / RATE;
      if (lastArr && gap > (rejoined ? 0.02 : 1)) {
        (cur.session.gaps ??= []).push({ at: cur.frames / RATE, seconds: Number(gap.toFixed(2)) });
        for (let left = Math.round(Math.min(gap, 1800) * RATE); left > 0; left -= RATE * 10) push(new Int16Array(Math.min(left, RATE * 10)));
      }
      push(pcm);
      // 録音の先頭にあたる時刻。届くのが一番早かったときを採る（最初の10秒）。
      if (cur.count++ < 100) cur.origin = Math.min(cur.origin, now - (cur.frames / RATE) * 1000);
    }
    rejoined = false;
    lastAt = at;
    lastArr = now;
  }

  /**
   * 声が入っているかを見る。大きさだけでは、送信機の電源が切れて受信機が雑音を出し続けるときに
   * 見分けられないので、直近10秒のいちばん静かな所より十分大きい（音量が揺れている）ことも条件にする。
   */
  function listen(db, now, sec) {
    levels.push(db);
    if (levels.length > 100) levels.shift();
    testLevels?.push(db);
    const floor = calib ? Math.max(-60, calib.noise + 6, calib.voice - 20) : -50;
    if (db > floor && db > Math.min(...levels) + 8) lastVoice = now;
    deadSec = calib && calib.noise > -80 && db < calib.noise - 12 ? deadSec + sec : 0;
  }

  function push(pcm) {
    cur.pieces.push(pcm);
    cur.held += pcm.length;
    cur.frames += pcm.length;
    if (cur.held >= PIECE_SEC * RATE) flush();
  }

  function flush() {
    if (!cur?.held) return;
    cur.session.frames = cur.frames;
    queue.push({ id: cur.session.id, n: cur.seq++, frames: cur.frames, blob: new Blob(cur.pieces), session: cur.session });
    cur.pieces = [];
    cur.held = 0;
    drain();
  }

  // 順に書き込む。失敗した分はメモリに残し、次のときにやり直す。
  function drain() {
    draining ??= (async () => {
      try {
        while (queue.length) {
          const q = queue[0];
          await tx("readwrite", (sessions, chunks) => {
            chunks.put(q.blob, [q.id, q.n]);
            sessions.put(q.session);
          });
          queue.shift();
          if (cur?.session.id === q.id) written = q.frames;
        }
        writeError = false;
      } catch (e) {
        console.error(e);
        writeError = true;
      } finally {
        draining = null;
      }
    })();
    return draining;
  }

  const live = () => rec.status === "ready" && performance.now() - lastArr < 1000;

  async function keepAwake() {
    try {
      if (cur && document.visibilityState === "visible") wake = await navigator.wakeLock?.request("screen");
    } catch {
      // 使えなくても録音は続ける。
    }
  }
  document.addEventListener("visibilitychange", keepAwake);

  // 自動再生の制限で止まっているときは、最初の操作で動かす。
  const nudge = () => ctx?.state === "suspended" && ctx.resume().catch(() => {});
  document.addEventListener("pointerdown", nudge, true);
  document.addEventListener("keydown", nudge, true);

  function start(info) {
    cur = { session: { ...info, rate: RATE, frames: 0, saved: false }, pieces: [], held: 0, frames: 0, seq: 0, origin: Infinity, count: 0 };
    zeroSec = deadSec = written = 0;
    lastVoice = performance.now();
    keepAwake();
  }

  /**
   * テスト録音。本番と同じ道筋（マイク→書き込み→WAV）を通して短く録り、聞き返せるようにする。
   * 戻り値：{ wav, noise, voice, ok }。途中でマイクが替わったり閉じられたりしたら null。
   */
  async function test(sec, onTime) {
    if (cur) return null;
    await remove(TEST_ID);
    calib = null;
    testLevels = [];
    start({ id: TEST_ID, file: "test.wav", started_at: new Date().toISOString() });
    const me = cur, until = performance.now() + (sec + 3) * 1000;
    while (cur === me && me.frames < sec * RATE && performance.now() < until) {
      onTime?.(me.frames / RATE);
      await new Promise((r) => setTimeout(r, 100));
    }
    const got = testLevels.sort((a, b) => a - b);
    testLevels = null;
    if (cur !== me) return null;
    await stop();
    const blob = me.frames >= sec * RATE ? await wav(TEST_ID) : null;
    await remove(TEST_ID);
    if (!blob) return null;
    const noise = got[Math.floor(got.length * 0.1)], voice = got[Math.floor(got.length * 0.85)];
    const ok = voice > -50 && voice - noise >= 8;
    if (ok) calib = { noise, voice };
    return { wav: blob, noise: Math.round(noise), voice: Math.round(voice), ok };
  }

  async function stop() {
    if (!cur) return;
    flush();
    cur = null;
    wake?.release().catch(() => {});
    wake = null;
    await (draining ?? null);
    if (queue.length) await drain();
  }

  /** performance.now() の時刻が、録音の何秒目にあたるか。 */
  const position = (t) => (cur && Number.isFinite(cur.origin) ? Math.max(0, Number(((t - cur.origin) / 1000).toFixed(3))) : null);

  /** 提示の記録を録音と一緒に残す（閉じてしまっても組で取り出せるように）。 */
  function setLog(id, log) {
    if (cur?.session.id !== id) return;
    if (cur.session.gaps) log.recording.gaps = cur.session.gaps; // 無音で埋めた所
    cur.session.log = JSON.parse(JSON.stringify(log));
    const session = { ...cur.session };
    tx("readwrite", (sessions) => sessions.put(session)).catch(() => (writeError = true));
  }

  /** 録音中に知らせるべき問題。なければ空。 */
  function problem() {
    if (writeError) return "録音をパソコンに書き込めません。空き容量を確かめてください。";
    if (rec.status === "error") return rec.error;
    if (rec.status === "opening") return "マイクをつなぎ直しています…";
    const track = stream?.getAudioTracks()[0];
    if (!track || track.readyState === "ended") return "マイクが外れました。録音されていません。";
    if (performance.now() - lastArr > 2000) return "マイクから音が届いていません。録音されていません。";
    mutedAt = track.muted ? mutedAt || performance.now() : 0;
    if (mutedAt && performance.now() - mutedAt > 1000) return "マイクが消音になっています。";
    if (deadSec > 8 || zeroSec > 20) return "マイクの音が途切れています。マイクの電源・充電を確かめてください。";
    if (cur && cur.frames - written > 20 * RATE) return "録音の書き込みが止まっています。空き容量を確かめてください。";
    return "";
  }

  /** 録音中に、声が入っていない状態が続いている秒数。 */
  const silence = () => (cur ? Math.max(0, (performance.now() - lastVoice) / 1000) : 0);
  /** 「沈黙しているだけ」と答えたとき。声が入らないままなら、2分後にもう一度知らせる。 */
  const allowSilence = () => (lastVoice = performance.now() + 80000);

  // ---------- 取り出し ----------

  const list = async () => ((await tx("readonly", (sessions) => sessions.getAll())) ?? []).filter((s) => s.id !== cur?.session.id && s.id !== TEST_ID).sort((a, b) => b.started_at.localeCompare(a.started_at));

  /** WAV にする。提示の記録も「dlog」という部分に入れておく（再生するアプリは読み飛ばす）。 */
  async function wav(id, log) {
    const session = await tx("readonly", (sessions) => sessions.get(id));
    const waiting = queue.filter((q) => q.id === id);
    if (!session && !waiting.length) return null;
    const stored = (await tx("readonly", (_, chunks) => chunks.getAll(rangeOf(id)))) ?? [];
    const parts = [...stored, ...waiting.map((q) => q.blob)];
    const size = parts.reduce((n, p) => n + p.size, 0);
    if (!size) return null;
    const note = new TextEncoder().encode(JSON.stringify(log ?? session?.log ?? {}));
    const noteLen = note.length + (note.length % 2);
    const head = new DataView(new ArrayBuffer(12 + 24 + 8 + noteLen + 8));
    const tag = (o, s) => [...s].forEach((c, i) => head.setUint8(o + i, c.charCodeAt(0)));
    tag(0, "RIFF");
    head.setUint32(4, head.byteLength - 8 + size, true);
    tag(8, "WAVEfmt ");
    head.setUint32(16, 16, true);
    head.setUint16(20, 1, true);
    head.setUint16(22, 1, true);
    head.setUint32(24, RATE, true);
    head.setUint32(28, RATE * 2, true);
    head.setUint16(32, 2, true);
    head.setUint16(34, 16, true);
    tag(36, "dlog");
    head.setUint32(40, note.length, true);
    new Uint8Array(head.buffer).set(note, 44);
    tag(44 + noteLen, "data");
    head.setUint32(48 + noteLen, size, true);
    return new Blob([head.buffer, ...parts], { type: "audio/wav" });
  }

  async function markSaved(id) {
    const s = await tx("readonly", (sessions) => sessions.get(id));
    if (s) await tx("readwrite", (sessions) => sessions.put({ ...s, saved: true }));
  }

  const remove = (id) => tx("readwrite", (sessions, chunks) => (chunks.delete(rangeOf(id)), sessions.delete(id)));

  globalThis.DialectRecorder = {
    state: rec, open, start, stop, test, live, silence, allowSilence, position, setLog, problem, list, wav, markSaved, remove,
    close: () => {
      opening++;
      if (cur?.session.id === TEST_ID) cur = null;
      release();
      rec.status = "off";
    },
    choose: (label) => (localStorage.setItem(MIC_KEY, label), open(label)),
    recording: () => Boolean(cur) && cur.session.id !== TEST_ID,
    seconds: () => (cur ? cur.frames / RATE : 0),
    savedSeconds: () => written / RATE,
  };
})();
