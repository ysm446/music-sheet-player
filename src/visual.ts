/**
 * 楽器の動きの表示（楽譜の下のパネル）。いまは擦弦楽器の弦の動きだけ。
 * 物理モデル音源（AudioWorklet）から届いた弦の形を、楽器の弦の本数ぶん並べて描く。
 * 左端がナット、右端が駒。
 */
import type { Engine } from "./player";
import type { StringSnapshot } from "./worklet/messages";

/** 擦弦楽器の弦。上から高い順に、弦の名前と開放弦の音高（MIDI ノート番号）。 */
const BOWED_STRINGS: Partial<Record<Engine, ReadonlyArray<readonly [string, number]>>> = {
  violin: [["E", 76], ["A", 69], ["D", 62], ["G", 55]],
  viola: [["A", 69], ["D", 62], ["G", 55], ["C", 48]],
  cello: [["A", 57], ["D", 50], ["G", 43], ["C", 36]],
  // 物理モデルが C1 まで鳴らすので、5 弦の楽器として描く。
  contrabass: [["G", 43], ["D", 38], ["A", 33], ["E", 28], ["C", 24]],
};

/** 動きを表示できる音源かどうか。 */
export function canVisualize(engine: Engine): boolean {
  return engine in BOWED_STRINGS;
}

/** 表示の色。テーマごとに変える（src/theme.ts）。 */
export interface VisualColors {
  /** 弦の色（上の弦から順に）。 */
  strings: readonly string[];
  /** 半音ごとの線、オクターブの線、ナットと駒の線。 */
  guide: string;
  guideStrong: string;
  frame: string;
  /** パネルの背景（開放弦の輪の内側を塗る色）。 */
  background: string;
}
const NOTE_NAMES = ["C", "C♯", "D", "E♭", "E", "F", "F♯", "G", "A♭", "A", "B♭", "B"];

/** 弦の形が届かなくなってから、鳴り終わったとみなすまでの時間（ミリ秒）。 */
const EXPIRE_MS = 150;
/** 振れ幅の包絡（点線）が 1 回の描画ごとに縮む割合。 */
const ENVELOPE_DECAY = 0.985;
/** 弦の変位（StringSnapshot.shape の値）がこの大きさのとき、弦の間隔の半分まで振れるように描く。 */
const FULL_SCALE = 0.3;
/** 弓を離したあとの余韻は、振れ幅がこれより小さくなったら描かない（音源の中では、聞こえない大きさでしばらく鳴り続ける）。 */
const RELEASED_FLOOR = 0.004;

const PAD_LEFT = 56;
const PAD_RIGHT = 28;
const PAD_TOP = 14;
const PAD_BOTTOM = 10;

/** 鳴っている音 1 つ。 */
interface Sounding {
  key: number;
  /** 割り当てた弦（上から 0）。 */
  string: number;
  snapshot: StringSnapshot;
  seen: number;
  /** 弦の各点の、最近の振れ幅の上端と下端。 */
  upper: Float32Array;
  lower: Float32Array;
}

export class StringPanel {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private strings: ReadonlyArray<readonly [string, number]> = [];
  private sounding = new Map<number, Sounding>();
  private colors: VisualColors = { strings: ["#888"], guide: "#ccc", guideStrong: "#aaa", frame: "#888", background: "#fff" };

  setColors(colors: VisualColors): void {
    this.colors = colors;
  }

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d")!;
    const loop = () => {
      this.draw();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  /** 表示する楽器を決める。動きを表示できない音源や null なら、何も描かない。 */
  setInstrument(engine: Engine | null): void {
    this.strings = (engine && BOWED_STRINGS[engine]) || [];
    this.sounding.clear();
  }

  /** 音源から届いた弦の形を反映する。 */
  push(snapshots: StringSnapshot[]): void {
    if (this.strings.length === 0) return;
    const now = performance.now();
    for (const snapshot of snapshots) {
      if (snapshot.released && !snapshot.shape.some((y) => Math.abs(y) > RELEASED_FLOOR)) {
        this.sounding.delete(snapshot.key);
        continue;
      }
      let note = this.sounding.get(snapshot.key);
      if (!note) {
        const points = snapshot.shape.length;
        note = {
          key: snapshot.key,
          string: this.assignString(snapshot.key),
          snapshot,
          seen: now,
          upper: new Float32Array(points),
          lower: new Float32Array(points),
        };
        this.sounding.set(snapshot.key, note);
      }
      note.snapshot = snapshot;
      note.seen = now;
      for (let i = 0; i < snapshot.shape.length; i++) {
        const y = snapshot.shape[i];
        if (y > note.upper[i]) note.upper[i] = y;
        if (y < note.lower[i]) note.lower[i] = y;
      }
    }
  }

  /**
   * 音高から、弾く弦を決める。その音が出せる弦のうち、いちばん高い弦（指がナットに近い位置）を使う。
   * その弦でほかの音を弾いている最中（重音）なら、1 つ低い弦にする。余韻だけが残っている弦は譲ってもらう。
   */
  private assignString(key: number): number {
    const playable = this.strings.map((_, i) => i).filter((i) => this.strings[i][1] <= key);
    // 最低弦より低い音は、最低弦の開放として描く。
    if (playable.length === 0) return this.strings.length - 1;
    const holder = (string: number) => [...this.sounding.values()].find((note) => note.string === string);
    const chosen = playable.find((string) => !holder(string) || holder(string)!.snapshot.released) ?? playable[0];
    const previous = holder(chosen);
    if (previous) this.sounding.delete(previous.key);
    return chosen;
  }

  private draw(): void {
    const { canvas, ctx } = this;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    // 折りたたんでいる間は描かない。
    if (width === 0 || height === 0) return;
    const ratio = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const count = this.strings.length;
    if (count === 0) return;

    const nutX = PAD_LEFT;
    const bridgeX = width - PAD_RIGHT;
    const span = bridgeX - nutX;
    const rowHeight = (height - PAD_TOP - PAD_BOTTOM) / count;
    const rowY = (string: number) => PAD_TOP + (string + 0.5) * rowHeight;
    const top = rowY(0) - rowHeight * 0.35;
    const bottom = rowY(count - 1) + rowHeight * 0.35;

    // 半音ごとの指の位置（2 オクターブぶん）。オクターブの位置は少し濃くする。
    ctx.lineWidth = 1;
    for (let semitone = 1; semitone <= 24; semitone++) {
      const x = Math.round(nutX + (1 - 2 ** (-semitone / 12)) * span) + 0.5;
      ctx.strokeStyle = semitone % 12 === 0 ? this.colors.guideStrong : this.colors.guide;
      ctx.beginPath();
      ctx.moveTo(x, top);
      ctx.lineTo(x, bottom);
      ctx.stroke();
    }
    // ナットと駒
    ctx.strokeStyle = this.colors.frame;
    for (const x of [nutX, bridgeX]) {
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, top - 4);
      ctx.lineTo(Math.round(x) + 0.5, bottom + 4);
      ctx.stroke();
    }

    const now = performance.now();
    const byString = new Map<number, Sounding>();
    for (const note of this.sounding.values()) {
      if (now - note.seen > EXPIRE_MS) this.sounding.delete(note.key);
      else byString.set(note.string, note);
    }

    ctx.font = '11px "Segoe UI", "Yu Gothic UI", sans-serif';
    ctx.textBaseline = "middle";
    const amplitude = (rowHeight * 0.5) / FULL_SCALE;
    for (let string = 0; string < count; string++) {
      const [name, open] = this.strings[string];
      const color = this.colors.strings[string % this.colors.strings.length];
      const y0 = rowY(string);
      const note = byString.get(string);

      // 弦の名前
      ctx.fillStyle = color;
      ctx.fillRect(18, y0 - 1, 14, 2);
      ctx.textAlign = "left";
      ctx.fillText(name, 38, y0);

      ctx.strokeStyle = color;
      if (!note) {
        ctx.globalAlpha = 0.45;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(nutX, y0);
        ctx.lineTo(bridgeX, y0);
        ctx.stroke();
        ctx.globalAlpha = 1;
        continue;
      }

      const { shape } = note.snapshot;
      const points = shape.length;
      // 鳴っている弦長（開放弦に対する比）。指の位置から駒まで。
      const sounding = Math.min(1, 2 ** (-(note.key - open) / 12));
      const fingerX = bridgeX - sounding * span;
      const pointX = (i: number) => bridgeX - (i / (points - 1)) * sounding * span;
      const limit = rowHeight * 0.7;
      const pointY = (value: number) => y0 - Math.max(-limit, Math.min(limit, value * amplitude));

      // 振れ幅の包絡
      ctx.globalAlpha = 0.4;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      for (const edge of [note.upper, note.lower]) {
        ctx.beginPath();
        for (let i = 0; i < points; i++) {
          if (i === 0) ctx.moveTo(pointX(i), pointY(edge[i]));
          else ctx.lineTo(pointX(i), pointY(edge[i]));
          edge[i] *= ENVELOPE_DECAY;
        }
        ctx.stroke();
      }
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;

      // 弦: ナットから指までは動かない。指から駒までが振動する。
      ctx.lineWidth = 1.6;
      ctx.lineJoin = "round";
      ctx.shadowColor = color;
      ctx.shadowBlur = 6;
      ctx.beginPath();
      ctx.moveTo(nutX, y0);
      for (let i = points - 1; i >= 0; i--) ctx.lineTo(pointX(i), pointY(shape[i]));
      ctx.stroke();
      ctx.shadowBlur = 0;

      // 指の位置（開放弦は輪で描く）と音名
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(fingerX, y0, 3.5, 0, 2 * Math.PI);
      if (note.key > open) {
        ctx.fill();
      } else {
        ctx.fillStyle = this.colors.background;
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.fillStyle = color;
      }
      ctx.textAlign = "center";
      ctx.fillText(`${NOTE_NAMES[note.key % 12]}${Math.floor(note.key / 12) - 1}`, Math.max(nutX + 12, fingerX), y0 - rowHeight * 0.36);
    }
  }
}
