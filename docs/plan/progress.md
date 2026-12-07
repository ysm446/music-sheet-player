# progress — 進捗と注意点

作成日時: 2026-12-02 23:35
更新日時: 2026-12-03 00:25

## 完了

- 方針決定: Electron デスクトップアプリ、楽譜表示あり、SoundFont（サンプル音源）方式。
- 最小構成（plan.md 優先順位 1）: MusicXML 読み込み → OSMD で表示 → spessasynth で再生 → カーソル追従。
- `.mscz` 対応（優先順位 2）: MuseScore 4 CLI で MXL に変換して読み込む。
- 再生操作（優先順位 3）: 再生・一時停止・停止、シーク、テンポ倍率、パートのミュート。
- コマンドライン引数で楽譜を指定して起動できる（`electron . path/to/score.mscz`）。
- メニューバー（最近開いたファイル、表示倍率）、楽譜の表示倍率変更（既定 70%、localStorage に保存）、テンポの BPM 表示。最近開いたファイルは userData の `recent-files.json` に保存。
- `start.bat` で起動できる（Shift-JIS で保存）。
- 強弱記号をベロシティに反映（`src/dynamics.ts`）。値は MuseScore の既定に近い（p=49, mf=80, f=96 など）。ヘアピンは次の強弱記号まで線形に変化。`samples/test-dynamics.musicxml` と、それを MuseScore で `.mscz` にしたもので確認済み。
- 動作確認: `samples/test-duet.mscz` で、変換・表示・発音（出力レベルを計測）・カーソル位置・総時間（9.6 秒）を確認済み。

## 未着手

- 表現（優先順位 4）
  - 長い音符の途中での強弱変化（ヘアピン中の持続音。現在は鳴り始めの強さのまま）
  - スタッカート、アクセント、フェルマータ
  - リピート・D.S.・Coda の動作確認（OSMD のイテレーターに任せている）
  - 曲中のテンポ変化の確認、リタルダンド
  - 装飾音（現在は鳴らさない）
- 楽譜クリックでその位置から再生。
- 配布用パッケージ（優先順位 5）。

## 注意点

- `.mscz` の変換には MuseScore 4 のインストールが必要（`MUSESCORE_PATH` で場所を指定可）。
- spessasynth は予約済みイベントを `stopAll` で取り消せないため、予約は 0.15 秒先までに限り、停止時に予約区間の後へ All Sound Off を送っている（`src/player.ts`）。
- 8va などのオクターブ記号、移調楽器の実音化は実際の楽譜でまだ確認していない。
- MuseScore 4 の「Muse Sounds」は MuseScore 専用で、このアプリでは使えない。
