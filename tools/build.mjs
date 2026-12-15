// データ用リポジトリの内容から、公開してよいものだけを取り出して公開サイトを作る。
// 使い方: node tools/build.mjs --data <データのフォルダ> --out <出力先> [--today YYYY-MM-DD]
import { readdir, readFile, writeFile, mkdir, copyFile, cp, rm, access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) args[argv[i].replace(/^--/, "")] = argv[i + 1];
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (!args.data || !args.out) {
  console.error("使い方: node tools/build.mjs --data <データのフォルダ> --out <出力先> [--today YYYY-MM-DD]");
  process.exit(1);
}
const today = args.today ?? new Date().toISOString().slice(0, 10);

async function readJsonDir(dir) {
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const items = [];
  for (const name of names.filter((n) => n.endsWith(".json")).sort()) {
    items.push(JSON.parse(await readFile(path.join(dir, name), "utf8")));
  }
  return items;
}

async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** 録音日に月数を足した日付（YYYY-MM-DD）。月末は繰り下げる（例: 11/30 + 3か月 = 2/28）。 */
function addMonths(dateStr, months) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
}

function publicSpeaker(s) {
  const out = { age_group: s.age_group };
  if (s.gender_public && s.gender) out.gender = s.gender;
  if (s.birthplace_public && s.birthplace) out.birthplace = s.birthplace;
  return out;
}

async function buildRegion(regionDir, outDir, warnings) {
  const region = JSON.parse(await readFile(path.join(regionDir, "region.json"), "utf8"));
  const delay = region.publish_delay_months ?? 3;
  const speakers = new Map((await readJsonDir(path.join(regionDir, "speakers"))).map((s) => [s.id, s]));
  const entries = await readJsonDir(path.join(regionDir, "entries"));

  const audioOut = path.join(outDir, "audio");
  await mkdir(audioOut, { recursive: true });

  const published = [];
  const stats = { entries: entries.length, published: 0, recordings: 0, held: 0 };
  for (const entry of entries) {
    if (entry.review !== "approved") continue;
    const recordings = [];
    // 項目の中で同じ話者には同じ番号を振る（話者 ID そのものは公開しない）。
    const speakerNo = new Map();
    for (const rec of entry.recordings ?? []) {
      const speaker = speakers.get(rec.speaker);
      if (!speaker) {
        warnings.push(`${region.id}/${entry.id}: 話者 ${rec.speaker} が見つかりません`);
        continue;
      }
      if (!rec.approved || speaker.withdrawn) continue;
      if (today < addMonths(rec.recorded_on, delay)) {
        stats.held++;
        continue;
      }
      const src = path.join(regionDir, "audio", rec.file);
      if (!(await exists(src))) {
        warnings.push(`${region.id}/${entry.id}: 音声ファイル ${rec.file} がありません`);
        continue;
      }
      await copyFile(src, path.join(audioOut, rec.file));
      if (!speakerNo.has(rec.speaker)) speakerNo.set(rec.speaker, speakerNo.size + 1);
      recordings.push({
        target: rec.target,
        file: `audio/${rec.file}`,
        speaker: publicSpeaker(speaker),
        speaker_no: speakerNo.get(rec.speaker),
      });
    }
    if (recordings.length === 0) continue;
    published.push({
      id: entry.id,
      headword: entry.headword,
      reading: entry.reading,
      accent: entry.accent || undefined,
      pos: entry.pos || undefined,
      meaning: entry.meaning,
      usage: entry.usage || undefined,
      notes: entry.notes || undefined,
      examples: (entry.examples ?? []).map(({ id, text, translation }) => ({ id, text, translation })),
      recordings,
    });
    stats.recordings += recordings.length;
  }
  stats.published = published.length;

  published.sort((a, b) => a.reading.localeCompare(b.reading, "ja"));
  const data = {
    region: {
      id: region.id,
      name: region.name,
      title: region.title,
      description: region.description,
      publisher: region.publisher,
      parts_of_speech: region.parts_of_speech,
    },
    built_on: today,
    entries: published,
  };
  await writeFile(path.join(outDir, "data.json"), JSON.stringify(data));
  return { region, stats };
}

const outRoot = path.resolve(args.out);
await rm(outRoot, { recursive: true, force: true });
await mkdir(outRoot, { recursive: true });
await cp(path.join(root, "site", "assets"), path.join(outRoot, "assets"), { recursive: true });
await cp(path.join(root, "site", "admin"), path.join(outRoot, "admin"), { recursive: true });
await copyFile(path.join(root, "site", "index.html"), path.join(outRoot, "index.html"));
await writeFile(path.join(outRoot, ".nojekyll"), "");

const regionsDir = path.join(path.resolve(args.data), "regions");
const warnings = [];
const regions = [];
for (const id of (await readdir(regionsDir)).sort()) {
  const regionDir = path.join(regionsDir, id);
  if (!(await exists(path.join(regionDir, "region.json")))) continue;
  const outDir = path.join(outRoot, id);
  await mkdir(outDir, { recursive: true });
  for (const page of ["index.html", "terms.html"]) {
    await copyFile(path.join(root, "site", "region", page), path.join(outDir, page));
  }
  const { region, stats } = await buildRegion(regionDir, outDir, warnings);
  regions.push({ id: region.id, name: region.name, title: region.title, description: region.description, count: stats.published });
  console.log(`${region.id}: 項目 ${stats.entries} 件中 ${stats.published} 件を公開（録音 ${stats.recordings} 件、猶予期間中 ${stats.held} 件）`);
}
await writeFile(path.join(outRoot, "regions.json"), JSON.stringify({ built_on: today, regions }));

for (const w of warnings) console.warn(`警告: ${w}`);
console.log(`出力先: ${outRoot}`);
