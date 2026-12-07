/** 楽器の動きの表示（楽譜の下のパネル）で、楽器の種類ごとの描画が共通で使う型。 */
import type { VisualSnapshot } from "../worklet/messages";

/** 表示の色。テーマごとに変える（src/theme.ts）。 */
export interface VisualColors {
  /** 弦などに使う色（擦弦楽器では上の弦から順に）。 */
  strings: readonly string[];
  /** 目盛りの線、強い目盛りの線、枠の線。 */
  guide: string;
  guideStrong: string;
  frame: string;
  /** パネルの背景。 */
  background: string;
}

/** 楽器の種類ごとの描画。 */
export interface View {
  /** 音源から届いた状態を反映する。now は performance.now() の値。 */
  push(snapshots: VisualSnapshot[], now: number): void;
  /** 幅 width、高さ height（CSS ピクセル）の領域に描く。 */
  draw(ctx: CanvasRenderingContext2D, width: number, height: number, colors: VisualColors, now: number): void;
}

/** 状態が届かなくなってから、鳴り終わったとみなすまでの時間（ミリ秒）。 */
export const EXPIRE_MS = 150;

const NOTE_NAMES = ["C", "C♯", "D", "E♭", "E", "F", "F♯", "G", "A♭", "A", "B♭", "B"];

/** MIDI ノート番号の音名（例: 60 → C4）。 */
export function noteName(key: number): string {
  return `${NOTE_NAMES[key % 12]}${Math.floor(key / 12) - 1}`;
}

export const LABEL_FONT = '11px "Segoe UI", "Yu Gothic UI", sans-serif';
