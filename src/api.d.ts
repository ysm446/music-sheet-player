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
      openScore(): Promise<ScoreFile | null>;
      initialScore(): Promise<ScoreFile | null>;
      onScoreLoading(callback: (name: string) => void): void;
      onScoreLoaded(callback: (file: ScoreFile) => void): void;
      onScoreError(callback: (message: string) => void): void;
      onZoom(callback: (action: "in" | "out" | "reset") => void): void;
      /** メニューでテーマ（配色）が選ばれたとき。 */
      onTheme(callback: (id: string) => void): void;
      /** いまのテーマをメニューに伝える（選択の印を合わせるため）。 */
      setTheme(id: string): void;
    };
  }
}
