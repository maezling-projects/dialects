// 見本データ用の短い音声（単音の WAV）を作る。開発用。
// 使い方: node tools/make-sample-audio.mjs sample-data/regions/nagoya
import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

const regionDir = process.argv[2];
if (!regionDir) {
  console.error("使い方: node tools/make-sample-audio.mjs <地域のフォルダ>");
  process.exit(1);
}

function toneWav(freq, seconds = 0.6, rate = 16000) {
  const n = Math.floor(seconds * rate);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write("WAVE", 8);
  buf.write("fmt ", 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const env = Math.min(1, i / 400, (n - i) / 400);
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 8000 * env), 44 + i * 2);
  }
  return buf;
}

const entriesDir = path.join(regionDir, "entries");
const audioDir = path.join(regionDir, "audio");
await mkdir(audioDir, { recursive: true });
let count = 0;
for (const name of await readdir(entriesDir)) {
  if (!name.endsWith(".json")) continue;
  const entry = JSON.parse(await readFile(path.join(entriesDir, name), "utf8"));
  for (const [i, rec] of (entry.recordings ?? []).entries()) {
    await writeFile(path.join(audioDir, rec.file), toneWav(440 + 110 * i));
    count++;
  }
}
console.log(`${count} 個の見本音声を作りました`);
