// electron/preload.cts が公開する API の型。

export interface ScoreFile {
  name: string;
  format: "xml" | "mxl";
  data: Uint8Array;
  /** パートごとの楽器の種類（MusicXML の instrument-sound。例: strings.violin）。指定がなければ空文字。 */
  partSounds: string[];
}

declare global {
  interface Window {
    api: {
      initialScore(): Promise<ScoreFile | null>;
      onScoreLoading(callback: (name: string) => void): void;
      onScoreLoaded(callback: (file: ScoreFile) => void): void;
      onScoreError(callback: (message: string) => void): void;
      onZoom(callback: (action: "in" | "out" | "reset") => void): void;
      /** メニューでテーマ（配色）が選ばれたとき。 */
      onTheme(callback: (id: string) => void): void;
      /** いまのテーマをメニューに伝える（選択の印を合わせるため）。 */
      setTheme(id: string): void;
      /** 保存してある設定をまとめて読む（起動時に 1 回。返事を待つ）。exists は、設定のファイルがあったかどうか。 */
      loadSettings(): { values: Record<string, string>; exists: boolean };
      /** 設定を 1 つ保存する。null は削除。 */
      setSetting(key: string, value: string | null): void;
      /** 設定のファイルがまだないときに、以前の保存先（localStorage）の設定を引き継ぐ。 */
      importSettings(values: Record<string, string>): void;
      /** スクリーンショット（F12）を保存したとき。保存できなかったときは null。 */
      onScreenshot(callback: (filePath: string | null) => void): void;
      /** 保存したスクリーンショットを、エクスプローラーで開く。 */
      revealScreenshot(filePath: string): void;    };
  }
}
