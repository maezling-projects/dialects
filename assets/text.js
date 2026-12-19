// 例文の読み仮名と改行位置。閲覧サイト・作業者画面・持ち出し用ファイルで共通に使う（ほかのファイルに頼らない）。
//
// 書き方：
//   [人](しと)        人の上に「しと」と振る。全角の ［人］（しと） でもよい
//   人(しと)          漢字のすぐ後の（かな）も、同じく読み仮名とみなす（以前の書き方）
//   [でらうみゃあ]    読み仮名は付けず、一語として途中で改行しない
(() => {
  "use strict";

  const MARK = /[[［]([^[\]［］]+)[\]］](?:[(（]([^()（）]+)[)）])?|([\p{Script=Han}々〆ヶ]+)[(（]([\p{Script=Hiragana}\p{Script=Katakana}ー]+)[)）]/gu;

  /** [{ text, ruby, keep }] に分ける。ruby は読み仮名、keep は［ ］で一語と示された部分。 */
  function parse(src) {
    const out = [];
    let pos = 0;
    for (const m of String(src ?? "").matchAll(MARK)) {
      if (m.index > pos) out.push({ text: src.slice(pos, m.index) });
      out.push({ text: m[1] ?? m[3], ruby: (m[2] ?? m[4] ?? "").trim(), keep: m[1] != null });
      pos = m.index + m[0].length;
    }
    if (pos < String(src ?? "").length) out.push({ text: src.slice(pos) });
    return out;
  }

  /** 記号を使わない1行の文字列：人（しと） */
  const flat = (src) => parse(src).map((p) => p.text + (p.ruby ? `（${p.ruby}）` : "")).join("");
  /** 検索用：もとの表記と、読み仮名に置きかえた表記の両方 */
  const searchText = (src) => {
    const parts = parse(src);
    return `${parts.map((p) => p.text).join("")}\n${parts.map((p) => p.ruby || p.text).join("")}`;
  };

  const HIRA = /[\p{Script=Hiragana}ー]/u;
  const CONTENT = /[\p{Script=Han}\p{Script=Katakana}々A-Za-z0-9０-９]/u;
  const NO_START = /[、。，．,.!?！？…・：；」』）)\]】〉》ーぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮ々]/u;
  const AFTER = /[、。，．!?！？…」』）)\s]/u;
  const PARTICLES = new Set(["は", "が", "を", "に", "で", "も", "と", "の", "へ", "から", "まで"]);
  // ひらがなどうしの間で切ってよい助詞。「で」「と」は語の一部（でしょ・とこ）と紛れるので入れない。
  const PARTICLES_HIRA = new Set(["は", "が", "を", "に", "も", "の", "へ", "から", "まで"]);
  // 用言などの後に付いて区切りになる形。この後に漢字・カタカナが来れば切れ目とみる。
  const ENDINGS = /(?:たら|だら|なら|ても|でも|たり|だり|けど|より|ので|のに|だで|だけ|ほど|とき|まま)$/u;
  const PRENOUN = new Set(["この", "その", "あの", "どの", "まー", "もう", "また", "すぐ"]);

  /** 見出し語・読みから、例文の中で途中改行を避ける形を作る（活用で末尾が変わる語は、その手前まで）。 */
  function protectedForms(words) {
    const forms = new Set();
    for (const w of words ?? []) {
      const s = String(w ?? "").trim();
      for (const v of [s.replace(/[(（][^()（）]*[)）]/g, ""), s.replace(/[()（）]/g, "")]) {
        if (v.length >= 2) forms.add(v);
        if (v.length >= 3 && HIRA.test(v.at(-1))) forms.add(v.slice(0, -1));
      }
    }
    return forms;
  }

  /** 改行してよい位置（読み仮名を除いた文字列での番号）。語の途中と思われる所は含めない。 */
  function breakPoints(parts, words) {
    const base = parts.map((p) => p.text).join("");
    const locked = new Set(); // この番号の直前では改行しない
    const lock = (a, b) => {
      for (let i = a + 1; i < b; i++) locked.add(i);
    };
    const points = new Set();
    let at = 0;
    for (const p of parts) {
      if (p.ruby || p.keep) lock(at, at + p.text.length);
      if (p.keep && !p.ruby && at > 0) points.add(at); // ［ ］の語は、前で改行してよい
      at += p.text.length;
    }
    for (const f of protectedForms(words)) {
      for (let i = base.indexOf(f); i >= 0; i = base.indexOf(f, i + 1)) {
        lock(i, i + f.length);
        if (f.length >= 3 && i > 0) points.add(i); // 見出し語の前は語の切れ目
      }
    }
    const segs = typeof Intl !== "undefined" && Intl.Segmenter
      ? [...new Intl.Segmenter("ja", { granularity: "word" }).segment(base)].map((s) => ({ i: s.index, s: s.segment }))
      : [...base].map((s, i) => ({ i, s }));
    const bySeg = new Map(segs.map((s, k) => [s.i, k]));
    for (let i = 1; i < base.length; i++) {
      const prev = base[i - 1], next = base[i];
      if (locked.has(i) || NO_START.test(next) || /[\s「『（(【〈《]/u.test(prev) && !/\s/u.test(prev)) {
        points.delete(i);
        continue;
      }
      if (AFTER.test(prev)) {
        points.add(i);
        continue;
      }
      const k = bySeg.get(i);
      if (k == null || k === 0) continue;
      const before = segs[k - 1].s;
      if (CONTENT.test(next) && HIRA.test(prev)) {
        // 「座り込む」「せこ道」のような複合語を切らないよう、短い断片や送り仮名1字の後では切らない。
        const particle = PARTICLES.has(before);
        const compound = /^\p{Script=Han}+\p{Script=Hiragana}$/u.test(before);
        const ending = ENDINGS.test(base.slice(0, i));
        const fragment = !CONTENT.test(before) && before.length <= 2 && !PRENOUN.has(before) && !ending;
        if (particle || (!compound && !fragment)) points.add(i);
      } else if (HIRA.test(next) && !/[はがをにでもとのへ]/u.test(next) && PARTICLES_HIRA.has(before) && k >= 2) {
        // ひらがなが続く所は、助詞の後だけ。方言の語が細切れに判定されたときは切らない。
        const w = segs[k - 2].s;
        if (CONTENT.test(w) || (w.length >= 2 && segs[k].s.length >= 2)) points.add(i);
      }
    }
    return points;
  }

  /**
   * 例文を画面用の部品にする。
   * wrap: true なら改行してよい所に <wbr> を入れる（CSS の word-break: keep-all と組み合わせる）。
   */
  function nodes(src, { wrap = false, words = [] } = {}) {
    const parts = parse(src);
    const points = wrap ? breakPoints(parts, words) : new Set();
    const out = [];
    let at = 0;
    for (const p of parts) {
      if (points.has(at)) out.push(document.createElement("wbr"));
      if (p.ruby) {
        const r = document.createElement("ruby");
        const rp = (s) => Object.assign(document.createElement("rp"), { textContent: s });
        const rt = Object.assign(document.createElement("rt"), { textContent: p.ruby });
        r.append(p.text, rp("（"), rt, rp("）"));
        out.push(r);
      } else {
        let from = 0;
        for (let i = 1; i < p.text.length; i++) {
          if (!points.has(at + i)) continue;
          out.push(p.text.slice(from, i), document.createElement("wbr"));
          from = i;
        }
        out.push(p.text.slice(from));
      }
      at += p.text.length;
    }
    return out;
  }

  /**
   * 話者番号の入力を番号の一覧にする。"S01 S02"、"S01、S02"、"S01-3"（S01〜S03）のどれでもよい。
   * 番号として読めないものがあれば null。空なら []。
   */
  function speakerIds(src) {
    const s = String(src ?? "").normalize("NFKC").toUpperCase().replace(/\s*[-~〜]\s*/g, "-").trim();
    const out = [];
    for (const part of s.split(/[\s,、・&+\/]+/).filter(Boolean)) {
      const m = part.match(/^([A-Z]+)(\d+)-([A-Z]*)(\d+)$/);
      if (m && (!m[3] || m[3] === m[1]) && Number(m[4]) > Number(m[2]) && Number(m[4]) - Number(m[2]) < 20) {
        for (let n = Number(m[2]); n <= Number(m[4]); n++) out.push(m[1] + String(n).padStart(m[2].length, "0"));
      } else if (/^[A-Z]+\d+$/.test(part)) out.push(part);
      else return null;
    }
    return [...new Set(out)];
  }

  globalThis.DialectText = { speakerIds, parse, flat, searchText, breakPoints, nodes };
})();
