# plan — 実装方針と優先順位

作成日時: 2026-12-02 23:35
更新日時: 2026-12-02 23:35

## 技術構成

| 役割 | 採用 | 理由 |
|---|---|---|
| デスクトップ化 | Electron | Node.js だけで開発できる（Rust 不要）。楽譜表示・音声再生の Web ライブラリをそのまま使える |
| 画面 | Vite + TypeScript | 高速なビルドと型チェック |
| 楽譜表示 | OpenSheetMusicDisplay (OSMD) | MusicXML を描画でき、再生カーソル API がある |
| 音源再生 | spessasynth_lib | SoundFont（sf2/sf3）を Web Audio で鳴らせる。GM 全楽器対応 |
| `.mscz` 読み込み | MuseScore 4 の CLI（`MuseScore4.exe -o out.mxl in.mscz`）で MusicXML に変換 | `.mscz` 独自形式を自前で解析するより確実 |

## 音源（SoundFont）

- 既定では MuseScore 4 付属の `C:\Program Files\MuseScore 4\sound\MS Basic.sf3`（MIT ライセンス）を読み込む。
- 見つからない場合や、より高音質な音源を使いたい場合は、ユーザーが `.sf2` / `.sf3` を選べる。
- SoundFont はサイズが大きい（約 50MB）ため、リポジトリには含めない。

## 再生の仕組み

1. OSMD で MusicXML を読み込み、描画する。
2. OSMD のカーソルで楽譜を先頭から走査し、各ステップの音符（音高・長さ・パート）とテンポから、秒単位の演奏イベント列を作る。
3. 演奏イベントを spessasynth のシンセサイザーに noteOn / noteOff で送る。パートごとに MIDI チャンネルを割り当て、楽器名から GM プログラムを決める。
4. 再生時刻に合わせて OSMD のカーソルを進める。

## 優先順位

1. 最小構成: MusicXML を開く → 楽譜表示 → SoundFont で再生 → カーソル追従
2. `.mscz` 対応（MuseScore CLI 変換）
3. 再生操作: 一時停止・停止、テンポ変更、パートのミュート
4. 表現: 強弱記号（ベロシティ）、タイ、反復記号（リピート）、テンポ変更
5. 配布用パッケージ（インストーラー）作成
