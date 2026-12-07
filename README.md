# Music Sheet Player

MuseScore の楽譜ファイル（`.mscz`）や MusicXML を開き、楽譜を表示しながら SoundFont（録音サンプル音源）で演奏する Windows 向けデスクトップアプリです。

## 必要なもの

- Node.js（開発・起動用）
- MuseScore 4（任意）
  - `.mscz` を開くときの変換に使います。
  - 付属の音源 `MS Basic.sf3` を、既定の SoundFont として自動で読み込みます。
  - MuseScore がない場合は、MusicXML（`.mxl` / `.musicxml`）を開き、「音源を選ぶ」から `.sf2` / `.sf3` を指定してください。

## 使い方

`start.bat` をダブルクリックすると、必要に応じて依存パッケージを入れ、ビルドして起動します。楽譜ファイルを `start.bat` にドラッグすると、その楽譜を開いた状態で起動します。

`start.bat` は cmd で日本語を正しく読めるよう Shift-JIS（CP932）で保存しています。VS Code では `.vscode/settings.json` で Shift-JIS として開く設定にしています。

コマンドで起動する場合:

```powershell
npm install
npm run dev          # ビルドして起動
npm start            # ビルド済みのものを起動
npx electron . path/to/score.mscz   # 楽譜を指定して起動
```

- 「楽譜を開く」で `.mscz` / `.mxl` / `.musicxml` / `.xml` を選ぶ。
- 「ファイル > 最近開いたファイル」から、最近開いた楽譜を開ける。
- ▶ 再生 / 一時停止、■ 停止、シークバー。
- テンポは BPM（♩ = 4 分音符 1 拍）で設定する。範囲は楽譜のテンポの 25〜200%。「楽譜どおり」で元に戻る。
- 「表示 − / ＋」（Ctrl+- / Ctrl+= / Ctrl+0）で楽譜の表示倍率を変えられる。
- 左のパート一覧のチェックを外すとミュートできる。
- `samples/test/` に動作確認用の楽譜があります。
- `samples/vivaldi_summer_third_movement/` に、ヴィヴァルディ「夏」第 3 楽章の楽譜（バイオリンとピアノ版、合奏版）があります。

## 環境変数

| 変数 | 内容 |
|---|---|
| `MUSESCORE_PATH` | MuseScore 本体（`MuseScore4.exe`）の場所を指定する |
| `SOUNDFONT_PATH` | 起動時に読み込む SoundFont を指定する |

## 構成

```
electron/   メインプロセス（ファイル選択、.mscz 変換、SoundFont 読み込み）
src/        画面（楽譜表示: OpenSheetMusicDisplay、再生: spessasynth_lib）
  score.ts    楽譜 → 演奏イベント列（秒単位）への変換
  player.ts   SoundFont シンセへのノート予約、再生制御
  main.ts     UI とカーソル追従
docs/plan/  目的・計画・進捗
```

ルールは [AGENTS.md](AGENTS.md) を参照。
