# Dialects — 設計と進捗

方言の音声付き語彙集。大学の授業で学生が調査・作成し、話者と地域社会に還元するために GitHub Pages で公開する。最初の地域は名古屋。

## 構成

| 置き場所 | 中身 | 公開 |
| --- | --- | --- |
| `maezling-projects/dialects`（このリポジトリ） | 閲覧サイト・作業者画面・ビルドスクリプトのソース | 公開（コードは MIT） |
| `maezling-projects/dialects-data`（非公開） | 項目・話者・MP3 | 非公開 |
| Google ドライブ | 録音の原本 WAV | 非公開（研究用に保存） |

データ用リポジトリの更新時と毎日1回、GitHub Actions が `tools/build.mjs` を実行する。公開条件を満たすものだけを公開リポジトリの `gh-pages` ブランチへ出力する。

## データ形式（データ用リポジトリ）

```
regions/<region>/region.json         地域の設定（名前、公開猶予月数など）
regions/<region>/speakers/<id>.json  話者（氏名・連絡先は持たない）
regions/<region>/entries/<id>.json   項目（1項目1ファイル。同時編集で衝突しにくくするため）
regions/<region>/audio/<file>.mp3    音声
```

項目の例は `sample-data/` を参照。

## 公開の条件（build.mjs）

- 項目：`review` が `approved`、かつ公開できる録音が1つ以上ある
- 録音：`approved` が true、録音日から `publish_delay_months`（名古屋は1か月）が過ぎている、話者が撤回していない
- 話者の属性：年代は常に表示。性別・生育地は `*_public` が true のときだけ表示
- 内部用の欄（`internal_notes`, `source` など）は出力しない

## 決定事項

- 説明文は CC BY-NC 4.0。音声は独自の利用条件（再配布・転載・AI 学習は禁止）
- 撤回されたら公開を止める。原本 WAV の消去は、話者が希望した場合だけ
- サイトはビルド不要の素の HTML/CSS/JS（長く保守しやすくするため）

## 進捗

- [x] 同意書類・ライセンスの文書（Claude Docs）
- [x] 段階1：データ形式、見本データ、ビルドスクリプト、閲覧サイト
- [x] 段階2a：作業者画面（ログイン、項目の作成・編集・削除、重複の警告、同時保存のやり直し）
- [x] 提示セット（admin/sessions.html）：話者ごとに見せる語・例文を選んで並べ、全画面で1枚ずつ提示。合図音（1000 Hz・0.3 秒、t=0）と表示時刻の記録 JSON、印刷、持ち出し用の単一 HTML（オフライン用）。セットは dialects-data の regions/<地域>/sessions/ に保存（公開しない）
- [x] 話者の管理（admin/speakers.html）：番号・年代・性別/生育地と公開可否・撤回。氏名は持たない
- [ ] 段階2b の残り：公開の承認（録音の approved、項目の review）
- [x] 段階3：音声の切り出し（admin/cut.html, wav.js）。WAV は File.slice で部分読み込み（60 分 690 MB の全体走査は約 6 秒）。1000 Hz の合図音を Goertzel で検出し、候補が複数あればファイル更新時刻（≒録音終了）から推定して選ぶ。提示記録の表示時刻から区間を出し、声のある所を自動で仮選択。選んだ範囲をモノラル・128 kbps の MP3（lamejs、LGPL、assets/vendor）にして audio/ に送り、項目の recordings に approved:false で追加（clip に元ファイル名と秒を残す）。未確認の録音は取り消せる。対応形式：PCM 8/16/24/32 ビット、浮動小数点 32/64 ビット
- [x] 発音の目印：提示画面で M キーを押すと記録に `mark` イベントが残る（会話全体を録る聴き取り向け）。切り出し画面は最初の目印を開き、直後の話し声を仮選択。25 秒を超えて表示した語は「表示していた間」の帯から全体を開ける
- [x] 例文の読み仮名と改行（assets/text.js）：`[人](しと)` と `人(しと)` をルビに、`[語]` は一語として扱う。改行位置は Intl.Segmenter＋見出し語・助詞などの規則で決め、<wbr> と word-break: keep-all で折り返す。提示画面は1枚ごとに文字の大きさを合わせる（present.js の fit）
- [ ] 段階4：データ用リポジトリ、Actions、gh-pages への公開
