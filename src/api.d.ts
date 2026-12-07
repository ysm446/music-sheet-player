// electron/preload.cts が公開する API の型。

export interface ScoreFile {
  name: string;
  format: "xml" | "mxl";
  data: Uint8Array;
  /** パートごとの楽器の種類（MusicXML の instrument-sound。例: strings.violin）。指定がなければ空文字。 */
  partSounds: string[];
}

export interface SoundFontFile {
  name: string;
  data: Uint8Array;
}

declare global {
  interface Window {
    api: {
      openScore(): Promise<ScoreFile | null>;
      initialScore(): Promise<ScoreFile | null>;
      loadDefaultSoundFont(): Promise<SoundFontFile | null>;
      openSoundFont(): Promise<SoundFontFile | null>;
      onScoreLoading(callback: (name: string) => void): void;
      onScoreLoaded(callback: (file: ScoreFile) => void): void;
      onScoreError(callback: (message: string) => void): void;
      onZoom(callback: (action: "in" | "out" | "reset") => void): void;
    };
  }
}
