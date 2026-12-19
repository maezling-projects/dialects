// WAV ファイルを、全体をメモリに読み込まずに少しずつ読む。
// 長時間の会話録音（数百 MB〜）を扱うため、File.slice で必要な所だけ読む。

/** ヘッダーを読む。{ format, channels, sampleRate, bits, blockAlign, dataOffset, frames, duration } */
export async function readWavInfo(file) {
  const head = new DataView(await file.slice(0, 12).arrayBuffer());
  const tag = (dv, o) => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
  if (head.byteLength < 12 || tag(head, 0) !== "RIFF" || tag(head, 8) !== "WAVE") {
    throw new Error("WAV ファイルではありません。サウンド レコーダーの録音形式が WAV になっていたか確かめてください。");
  }
  let pos = 12;
  let fmt = null;
  let log = null; // 提示画面で録った WAV には、提示の記録が入っている
  while (pos + 8 <= file.size) {
    const ch = new DataView(await file.slice(pos, pos + 8).arrayBuffer());
    const id = tag(ch, 0);
    let size = ch.getUint32(4, true);
    if (id === "fmt ") {
      const dv = new DataView(await file.slice(pos + 8, pos + 8 + Math.min(size, 40)).arrayBuffer());
      let format = dv.getUint16(0, true);
      if (format === 0xfffe && size >= 26) format = dv.getUint16(24, true); // WAVE_FORMAT_EXTENSIBLE
      fmt = {
        format,
        channels: dv.getUint16(2, true),
        sampleRate: dv.getUint32(4, true),
        blockAlign: dv.getUint16(12, true),
        bits: dv.getUint16(14, true),
      };
    } else if (id === "dlog") {
      try {
        log = JSON.parse(await file.slice(pos + 8, pos + 8 + size).text());
      } catch {
        log = null;
      }
    } else if (id === "data") {
      if (!fmt) throw new Error("WAV ファイルの形式情報が読めませんでした。");
      // 録音が途中で止まったファイルでは data の長さが 0 や実際より大きいことがある。
      const rest = file.size - (pos + 8);
      if (size === 0 || size > rest) size = rest;
      const supported = (fmt.format === 1 && [8, 16, 24, 32].includes(fmt.bits)) || (fmt.format === 3 && [32, 64].includes(fmt.bits));
      if (!supported) throw new Error(`この WAV の形式（形式 ${fmt.format}、${fmt.bits} ビット）には対応していません。`);
      const frames = Math.floor(size / fmt.blockAlign);
      return { ...fmt, log, dataOffset: pos + 8, frames, duration: frames / fmt.sampleRate };
    }
    pos += 8 + size + (size % 2);
  }
  throw new Error("WAV ファイルに音声のデータが見つかりませんでした。");
}

/** バイト列を、チャンネルを平均したモノラルの Float32Array にする。 */
function toMono(buf, info, frames) {
  const ch = info.channels;
  const out = new Float32Array(frames);
  const n = frames * ch;
  const add = (src, scale) => {
    for (let i = 0, f = 0; i < n; f++) {
      let s = 0;
      for (let c = 0; c < ch; c++) s += src[i++];
      out[f] = (s / ch) * scale;
    }
  };
  if (info.format === 3 && info.bits === 32) add(new Float32Array(buf, 0, n), 1);
  else if (info.format === 3) add(new Float64Array(buf, 0, n), 1);
  else if (info.bits === 16) add(new Int16Array(buf, 0, n), 1 / 32768);
  else if (info.bits === 32) add(new Int32Array(buf, 0, n), 1 / 2147483648);
  else if (info.bits === 8) {
    const b = new Uint8Array(buf, 0, n);
    for (let i = 0, f = 0; i < n; f++) {
      let s = 0;
      for (let c = 0; c < ch; c++) s += b[i++] - 128;
      out[f] = s / ch / 128;
    }
  } else {
    // 24 ビット
    const b = new Uint8Array(buf, 0, n * 3);
    for (let i = 0, f = 0, k = 0; i < n; f++) {
      let s = 0;
      for (let c = 0; c < ch; c++, i++, k += 3) {
        let v = b[k] | (b[k + 1] << 8) | (b[k + 2] << 16);
        if (v & 0x800000) v -= 0x1000000;
        s += v;
      }
      out[f] = s / ch / 8388608;
    }
  }
  return out;
}

/** 秒で指定した範囲をモノラルで読む。範囲はファイルの長さに収める。 */
export async function readMono(file, info, startSec, endSec) {
  const f0 = Math.max(0, Math.floor(startSec * info.sampleRate));
  const f1 = Math.min(info.frames, Math.ceil(endSec * info.sampleRate));
  if (f1 <= f0) return { samples: new Float32Array(0), start: f0 / info.sampleRate };
  const a = info.dataOffset + f0 * info.blockAlign;
  const buf = await file.slice(a, a + (f1 - f0) * info.blockAlign).arrayBuffer();
  return { samples: toMono(buf, info, f1 - f0), start: f0 / info.sampleRate };
}

export const FRAME_SEC = 0.01;

/**
 * ファイル全体を一度だけ読み、10 ミリ秒ごとの最大振幅と、1000 Hz の音の割合を求める。
 * 戻り値 { peak: Float32Array, tone: Float32Array }（どちらも 10 ミリ秒ごと）
 */
export async function scanWav(file, info, onProgress, signal) {
  const sr = info.sampleRate;
  const frameLen = Math.round(sr * FRAME_SEC);
  const nFrames = Math.floor(info.frames / frameLen);
  const peak = new Float32Array(nFrames);
  const tone = new Float32Array(nFrames);
  const coeff = 2 * Math.cos((2 * Math.PI * 1000) / sr);
  const framesPerChunk = frameLen * 1000; // 10 秒ずつ
  for (let fi = 0; fi < nFrames; fi += 1000) {
    if (signal?.aborted) throw new DOMException("中止しました", "AbortError");
    const count = Math.min(1000, nFrames - fi);
    const a = info.dataOffset + fi * frameLen * info.blockAlign;
    const buf = await file.slice(a, a + count * frameLen * info.blockAlign).arrayBuffer();
    const x = toMono(buf, info, Math.min(framesPerChunk, count * frameLen));
    for (let k = 0; k < count; k++) {
      let s1 = 0, s2 = 0, energy = 0, pk = 0;
      const base = k * frameLen;
      for (let i = 0; i < frameLen; i++) {
        const v = x[base + i];
        const s0 = v + coeff * s1 - s2;
        s2 = s1;
        s1 = s0;
        energy += v * v;
        const av = v < 0 ? -v : v;
        if (av > pk) pk = av;
      }
      const power = s1 * s1 + s2 * s2 - coeff * s1 * s2; // 1000 Hz 成分の強さ
      peak[fi + k] = pk;
      // 純音なら 1 に近くなる。小さすぎる音（無音）は 0 にする。
      tone[fi + k] = energy > frameLen * 1e-6 ? (2 * power) / (frameLen * energy) : 0;
    }
    onProgress?.((fi + count) / nFrames);
    // 画面が固まらないように、ときどき制御を返す。
    await new Promise((r) => setTimeout(r, 0));
  }
  return { peak, tone };
}

/** 合図音（1000 Hz、約 0.3 秒）らしい所を探す。[{ time, length }]（秒）を時刻順に返す。 */
export function findBeeps(tone) {
  const out = [];
  let run = 0;
  for (let i = 0; i <= tone.length; i++) {
    if (i < tone.length && tone[i] > 0.6) {
      run++;
      continue;
    }
    // 0.15〜0.6 秒続いたものを合図音とみなす（話し声が重なって途切れることもある）。
    if (run >= 15 && run <= 60) out.push({ time: (i - run) * FRAME_SEC, length: run * FRAME_SEC });
    run = 0;
  }
  return out;
}

/**
 * 区間の中から、声が出ている所を探す。[{ start, end }]（samples の先頭からの秒）。
 * 小さな途切れ（gap 秒未満）はつなげる。
 */
export function findSpeech(samples, sampleRate, gap = 0.45) {
  const len = Math.round(sampleRate * FRAME_SEC);
  const n = Math.floor(samples.length / len);
  if (n === 0) return [];
  const rms = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    let e = 0;
    for (let i = k * len, j = i + len; i < j; i++) e += samples[i] * samples[i];
    rms[k] = Math.sqrt(e / len);
  }
  const sorted = Float32Array.from(rms).sort();
  const floor = sorted[Math.floor(n * 0.1)];
  const top = sorted[Math.floor(n * 0.98)];
  const th = Math.max(floor * 3, floor + (top - floor) * 0.12, 0.002);
  const segs = [];
  let cur = null;
  for (let k = 0; k < n; k++) {
    if (rms[k] < th) continue;
    const t = k * FRAME_SEC;
    if (cur && t - cur.end <= gap) cur.end = t + FRAME_SEC;
    else {
      cur = { start: t, end: t + FRAME_SEC };
      segs.push(cur);
    }
  }
  return segs.filter((s) => s.end - s.start >= 0.2);
}
