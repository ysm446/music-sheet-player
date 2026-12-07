/**
 * 鍵盤楽器（ピアノ、チェンバロ）の弦の動きの表示。
 * 楽器を上から見た形に描く。下に鍵盤、その上に鍵ごとの弦が縦に並び、低い音ほど長い。弦は左右に振れる。
 */
import type { KeyboardSnapshot, VisualSnapshot } from "../worklet/messages";
import { EXPIRE_MS, LABEL_FONT, noteName, type View, type VisualColors } from "./types";

/** 鍵盤の範囲（MIDI ノート番号）。 */
export interface KeyboardRange {
  minKey: number;
  maxKey: number;
}

const PAD_X = 16;
const PAD_TOP = 18;
const PAD_BOTTOM = 8;
const KEYBOARD_HEIGHT = 20;
/** 鍵盤と弦の端の間隔。 */
const KEYBOARD_GAP = 6;
/** 最高音の弦の長さ（最低音の弦に対する比）と、音高による長さの変わり方。 */
const SHORTEST = 0.22;
const LENGTH_CURVE = 1.6;

/**
 * 弦の振れ幅の描き方。弦の変位（KeyboardSnapshot.shapes の値）の最大が FULL_SCALE のとき、いっぱいまで振れる。
 * 弱い音も見えるように、振れ幅は変位の COMPRESSION 乗に比例させる（1 本の弦の中では形を変えない）。
 */
const FULL_SCALE = 0.45;
const COMPRESSION = 0.6;
/** 離鍵したあとの余韻は、振れ幅がこれより小さくなったら描かない。 */
const RELEASED_FLOOR = 0.004;
/** ハンマー・爪が弦に当たった印を出しておく時間（ミリ秒）。 */
const STRIKE_MS = 180;

const BLACK_KEYS = new Set([1, 3, 6, 8, 10]);

/** 鳴っている鍵 1 つ。 */
interface Sounding {
  snapshot: KeyboardSnapshot;
  seen: number;
  /** 最後に打弦・撥弦された時刻。 */
  struck: number;
}

export class KeyboardView implements View {
  private range: KeyboardRange;
  private sounding = new Map<number, Sounding>();

  constructor(range: KeyboardRange) {
    this.range = range;
  }

  push(snapshots: VisualSnapshot[], now: number): void {
    for (const snapshot of snapshots) {
      if (snapshot.kind !== "keyboard") continue;
      const previous = this.sounding.get(snapshot.key);
      if (snapshot.released && peakOf(snapshot) < RELEASED_FLOOR) {
        this.sounding.delete(snapshot.key);
        continue;
      }
      const struck = previous && previous.snapshot.strike === snapshot.strike ? previous.struck : now;
      this.sounding.set(snapshot.key, { snapshot, seen: now, struck });
    }
  }

  draw(ctx: CanvasRenderingContext2D, width: number, height: number, colors: VisualColors, now: number): void {
    const { minKey, maxKey } = this.range;
    const count = maxKey - minKey + 1;
    const slot = (width - 2 * PAD_X) / count;
    const keyX = (key: number) => PAD_X + (key - minKey + 0.5) * slot;
    const keyboardTop = height - PAD_BOTTOM - KEYBOARD_HEIGHT;
    // 弦の鍵盤側の端と、いちばん長い弦の長さ。
    const near = keyboardTop - KEYBOARD_GAP;
    const longest = near - PAD_TOP;
    const lengthOf = (key: number) => longest * (SHORTEST + (1 - SHORTEST) * ((maxKey - key) / (count - 1)) ** LENGTH_CURVE);

    for (const [key, note] of this.sounding) if (now - note.seen > EXPIRE_MS) this.sounding.delete(key);

    // 鳴っていない弦と、駒（弦の奥の端をつなぐ線）
    ctx.lineWidth = 1;
    ctx.strokeStyle = colors.guide;
    ctx.beginPath();
    for (let key = minKey; key <= maxKey; key++) {
      if (this.sounding.has(key)) continue;
      const x = Math.round(keyX(key)) + 0.5;
      ctx.moveTo(x, near);
      ctx.lineTo(x, near - lengthOf(key));
    }
    ctx.stroke();
    ctx.strokeStyle = colors.frame;
    ctx.beginPath();
    for (let key = minKey; key <= maxKey; key++) {
      if (key === minKey) ctx.moveTo(keyX(key) - slot / 2, near - lengthOf(key));
      ctx.lineTo(keyX(key), near - lengthOf(key));
    }
    ctx.lineTo(keyX(maxKey) + slot / 2, near - lengthOf(maxKey));
    ctx.moveTo(PAD_X, near + 0.5);
    ctx.lineTo(width - PAD_X, near + 0.5);
    ctx.stroke();

    // 鍵盤。押している鍵は弦と同じ色にする。
    const gap = slot >= 4 ? 1 : 0;
    for (let key = minKey; key <= maxKey; key++) {
      const black = BLACK_KEYS.has(key % 12);
      const note = this.sounding.get(key);
      const x = PAD_X + (key - minKey) * slot;
      const keyHeight = black ? KEYBOARD_HEIGHT * 0.62 : KEYBOARD_HEIGHT;
      if (note && !note.snapshot.released) {
        ctx.fillStyle = colorOf(key, colors);
        ctx.fillRect(x, keyboardTop, slot - gap, keyHeight);
      } else if (black) {
        ctx.fillStyle = colors.frame;
        ctx.fillRect(x, keyboardTop, slot - gap, keyHeight);
      } else {
        ctx.strokeStyle = colors.guideStrong;
        ctx.strokeRect(x + 0.5, keyboardTop + 0.5, slot - gap, keyHeight - 1);
      }
    }

    // 鳴っている弦
    const reach = Math.max(6, Math.min(26, slot * 1.4));
    ctx.font = LABEL_FONT;
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    ctx.lineJoin = "round";
    for (const [key, note] of this.sounding) {
      if (key < minKey || key > maxKey) continue;
      const { shapes, position, released } = note.snapshot;
      const color = colorOf(key, colors);
      const length = lengthOf(key);
      // 同じ鍵の弦（1〜3 本）は、少しずつ横にずらして描く。
      const spread = Math.min(3, slot * 0.22);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.3;
      ctx.shadowColor = color;
      ctx.shadowBlur = 4;
      for (let s = 0; s < shapes.length; s++) {
        const shape = shapes[s];
        const x0 = keyX(key) + (s - (shapes.length - 1) / 2) * spread;
        let peak = 0;
        for (const y of shape) peak = Math.max(peak, Math.abs(y));
        const gain = peak > 1e-9 ? (reach * Math.min(1.15, (peak / FULL_SCALE) ** COMPRESSION)) / peak : 0;
        ctx.beginPath();
        for (let i = 0; i < shape.length; i++) {
          const x = x0 + shape[i] * gain;
          const y = near - (i / (shape.length - 1)) * length;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
      ctx.shadowBlur = 0;

      // ハンマー・爪が当たった位置。当たった直後だけ出して、小さくしながら消す。
      const age = (now - note.struck) / STRIKE_MS;
      if (age < 1) {
        ctx.fillStyle = colors.frame;
        ctx.globalAlpha = 1 - age;
        ctx.beginPath();
        ctx.arc(keyX(key), near - position * length, 2 + 3 * (1 - age), 0, 2 * Math.PI);
        ctx.fill();
        ctx.globalAlpha = 1;
      }
      if (!released && slot >= 9) {
        ctx.fillStyle = color;
        ctx.fillText(noteName(key), keyX(key), near - length - 5);
      }
    }
  }
}

/** 弦の色。オクターブごとに変える。 */
function colorOf(key: number, colors: VisualColors): string {
  return colors.strings[Math.floor(key / 12) % colors.strings.length];
}

function peakOf(snapshot: KeyboardSnapshot): number {
  let peak = 0;
  for (const shape of snapshot.shapes) for (const y of shape) peak = Math.max(peak, Math.abs(y));
  return peak;
}
