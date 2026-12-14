# Dialects

方言の音声付き語彙集のサイトと、その作業環境のソースです。

- このリポジトリのプログラムは MIT ライセンスです（[LICENSE](LICENSE)）。
- 語彙集の説明文は CC BY-NC 4.0、音声は独自の利用条件で公開しています（各語彙集の「利用条件」ページを参照）。語彙集のデータはこのリポジトリには含まれません。

## 手元で見本を表示する

```
node tools/make-sample-audio.mjs sample-data/regions/nagoya
node tools/build.mjs --data sample-data --out dist --today 2026-12-14
cd dist && python -m http.server 8765
```

ブラウザで http://localhost:8765/nagoya/ を開きます。設計と進捗は [PROGRESS.md](PROGRESS.md) を参照してください。
