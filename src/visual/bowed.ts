/**
 * 擦弦楽器（バイオリン、ビオラ、チェロ、コントラバス）の弦の動きの表示。
 * 左に、楽器の弦の本数ぶん並べて描く。左端がナット、右端が駒。
 * 右に、倍音の強さ（縦の棒）と胴の特性（線）を描く。横軸は周波数（対数）、縦軸は強さ（dB）。
 * 棒の高さは「弦から胴に伝わる倍音の強さ × その周波数での胴の特性」で、線に沿って上下する。
 */
import { bodyResponse, type BowedInstrumentName } from "../bowed/model";
import type { BowedSnapshot, VisualSnapshot } from "../worklet/messages";
import { EXPIRE_MS, LABEL_FONT, noteName, type View, type VisualColors } from "./types";

/** 弦の名前と開放弦の音高（MIDI ノート番号）。上から高い順に並べる。 */
export type BowedStrings = ReadonlyArray<readonly [string, number]>;

/** 振れ幅の包絡（点線）が 1 回の描画ごとに縮む割合。 */
const ENVELOPE_DECAY = 0.985;
/** 弦の変位（BowedSnapshot.shape の値）がこの大きさのとき、弦の間隔の半分まで振れるように描く。 */
const FULL_SCALE = 0.3;
/** 弓を離したあとの余韻は、振れ幅がこれより小さくなったら描かない（音源の中では、聞こえない大きさでしばらく鳴り続ける）。 */
const RELEASED_FLOOR = 0.004;

/** 倍音の図: 幅がこれより狭いときは描かない。描くときは、全体の幅のこの割合を弦の図に使う。 */
const SPECTRUM_MIN_WIDTH = 720;
const STRINGS_SHARE = 0.58;
/** 倍音の図の横軸: 最低弦の開放の少し下から、その SPECTRUM_OCTAVES オクターブ上（SPECTRUM_TOP Hz まで）。 */
const SPECTRUM_BELOW = 0.75;
const SPECTRUM_OCTAVES = 7;
const SPECTRUM_TOP = 12000;
/** 胴の特性を求める点の数。幅の狭い共鳴（幅は周波数の 2% 前後）を取りこぼさない細かさにする。 */
const SPECTRUM_POINTS = 900;
/** 倍音の図の縦軸の幅（dB）。上端は、強く弾いた音のいちばん強い倍音が届くあたり。 */
const SPECTRUM_RANGE = 54;
/** 測ったところ、ベロシティ 115 のいちばん強い倍音は「振幅 × 胴の特性」で −4〜−10 dB。これを上端の少し下に置く。 */
const SPECTRUM_HEADROOM = 3;
const SPECTRUM_GRID = [50, 100, 200, 500, 1000, 2000, 5000, 10000];

const PAD_LEFT = 56;
const PAD_RIGHT = 28;
const PAD_TOP = 14;
const PAD_BOTTOM = 10;

/** 鳴っている音 1 つ。 */
interface Sounding {
  key: number;
  /** 割り当てた弦（上から 0）。 */
  string: number;
  snapshot: BowedSnapshot;
  seen: number;
  /** 弦の各点の、最近の振れ幅の上端と下端。 */
  upper: Float32Array;
  lower: Float32Array;
}

export class BowedView implements View {
  private strings: BowedStrings;
  private sounding = new Map<number, Sounding>();
  /** 倍音の図の周波数の範囲と、胴の特性（dB。最大を 0 とする）。 */
  private lowFreq: number;
  private highFreq: number;
  private bodyDb: Float32Array;
  /** 倍音の強さ（dB）に足して、図の上端を 0 にそろえる値。 */
  private levelOffset: number;

  constructor(strings: BowedStrings, instrument: BowedInstrumentName, bodySeed = 0) {
    this.strings = strings;
    const lowestOpen = 440 * 2 ** ((strings[strings.length - 1][1] - 69) / 12);
    this.lowFreq = lowestOpen * SPECTRUM_BELOW;
    this.highFreq = Math.min(SPECTRUM_TOP, this.lowFreq * 2 ** SPECTRUM_OCTAVES);
    const ratio = this.highFreq / this.lowFreq;
    const frequencies = Array.from({ length: SPECTRUM_POINTS }, (_, i) => this.lowFreq * ratio ** (i / (SPECTRUM_POINTS - 1)));
    const response = bodyResponse(instrument, frequencies, bodySeed);
    const peak = response.reduce((a, b) => Math.max(a, b), 1e-9);
    this.levelOffset = 20 * Math.log10(peak) + SPECTRUM_HEADROOM;
    this.bodyDb = response.map((value) => 20 * Math.log10(Math.max(value / peak, 1e-9)));
  }

  push(snapshots: VisualSnapshot[], now: number): void {
    for (const snapshot of snapshots) {
      if (snapshot.kind !== "bowed") continue;
      if (snapshot.released && !snapshot.shape.some((y) => Math.abs(y) > RELEASED_FLOOR)) {
        this.sounding.delete(snapshot.key);
        continue;
      }
      let note = this.sounding.get(snapshot.key);
      // 指で弦長を変えて移ってきた音は、移る前の音と同じ弦に描く。
      const moved = snapshot.movedFrom === undefined ? undefined : this.sounding.get(snapshot.movedFrom);
      if (moved && moved !== note) {
        this.sounding.delete(moved.key);
        moved.key = snapshot.key;
        this.sounding.set(snapshot.key, moved);
        note = moved;
      }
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

  draw(ctx: CanvasRenderingContext2D, width: number, height: number, colors: VisualColors, now: number): void {
    const count = this.strings.length;
    const spectrum = width >= SPECTRUM_MIN_WIDTH;
    const stringsWidth = spectrum ? Math.round(width * STRINGS_SHARE) : width;
    const nutX = PAD_LEFT;
    const bridgeX = stringsWidth - PAD_RIGHT;
    const span = bridgeX - nutX;
    const rowHeight = (height - PAD_TOP - PAD_BOTTOM) / count;
    const rowY = (string: number) => PAD_TOP + (string + 0.5) * rowHeight;
    const top = rowY(0) - rowHeight * 0.35;
    const bottom = rowY(count - 1) + rowHeight * 0.35;

    // 半音ごとの指の位置（2 オクターブぶん）。オクターブの位置は少し濃くする。
    ctx.lineWidth = 1;
    for (let semitone = 1; semitone <= 24; semitone++) {
      const x = Math.round(nutX + (1 - 2 ** (-semitone / 12)) * span) + 0.5;
      ctx.strokeStyle = semitone % 12 === 0 ? colors.guideStrong : colors.guide;
      ctx.beginPath();
      ctx.moveTo(x, top);
      ctx.lineTo(x, bottom);
      ctx.stroke();
    }
    // ナットと駒
    ctx.strokeStyle = colors.frame;
    for (const x of [nutX, bridgeX]) {
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, top - 4);
      ctx.lineTo(Math.round(x) + 0.5, bottom + 4);
      ctx.stroke();
    }

    const byString = new Map<number, Sounding>();
    for (const note of this.sounding.values()) {
      if (now - note.seen > EXPIRE_MS) this.sounding.delete(note.key);
      else byString.set(note.string, note);
    }

    ctx.font = LABEL_FONT;
    ctx.textBaseline = "middle";
    const amplitude = (rowHeight * 0.5) / FULL_SCALE;
    for (let string = 0; string < count; string++) {
      const [name, open] = this.strings[string];
      const color = colors.strings[string % colors.strings.length];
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
        ctx.fillStyle = colors.background;
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.fillStyle = color;
      }
      ctx.textAlign = "center";
      ctx.fillText(noteName(note.key), Math.max(nutX + 12, fingerX), y0 - rowHeight * 0.36);
    }

    if (spectrum) this.drawSpectrum(ctx, stringsWidth + 24, width - 18, height, colors, byString);
  }

  /** 倍音の強さ（縦の棒。弦の色）と胴の特性（線）を、x0〜x1 の範囲に描く。 */
  private drawSpectrum(
    ctx: CanvasRenderingContext2D,
    x0: number,
    x1: number,
    height: number,
    colors: VisualColors,
    byString: Map<number, Sounding>,
  ): void {
    const top = PAD_TOP + 2;
    const bottom = height - 22;
    const octaves = Math.log2(this.highFreq / this.lowFreq);
    const xOf = (frequency: number) => x0 + (Math.log2(frequency / this.lowFreq) / octaves) * (x1 - x0);
    const yOf = (db: number) => top + (Math.min(SPECTRUM_RANGE, Math.max(0, -db)) / SPECTRUM_RANGE) * (bottom - top);

    // 周波数の目盛り
    ctx.lineWidth = 1;
    ctx.font = LABEL_FONT;
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (const frequency of SPECTRUM_GRID) {
      if (frequency < this.lowFreq || frequency > this.highFreq) continue;
      const x = Math.round(xOf(frequency)) + 0.5;
      ctx.strokeStyle = colors.guide;
      ctx.beginPath();
      ctx.moveTo(x, top);
      ctx.lineTo(x, bottom);
      ctx.stroke();
      ctx.fillStyle = colors.frame;
      ctx.fillText(frequency >= 1000 ? `${frequency / 1000}k` : String(frequency), x, bottom + 5);
    }
    ctx.textAlign = "right";
    ctx.fillText("Hz", x1 + 14, bottom + 5);
    ctx.strokeStyle = colors.frame;
    ctx.beginPath();
    ctx.moveTo(x0, Math.round(bottom) + 0.5);
    ctx.lineTo(x1, Math.round(bottom) + 0.5);
    ctx.stroke();

    // 倍音。その周波数での胴の特性を掛けた強さ。
    const bodyAt = (frequency: number): number => {
      const position = (Math.log2(frequency / this.lowFreq) / octaves) * (SPECTRUM_POINTS - 1);
      const index = Math.min(SPECTRUM_POINTS - 2, Math.max(0, Math.floor(position)));
      const t = Math.min(1, Math.max(0, position - index));
      return this.bodyDb[index] + (this.bodyDb[index + 1] - this.bodyDb[index]) * t;
    };
    ctx.lineCap = "round";
    ctx.lineWidth = 2.5;
    for (const [string, note] of byString) {
      const { frequency, harmonics } = note.snapshot;
      ctx.strokeStyle = colors.strings[string % colors.strings.length];
      ctx.globalAlpha = 0.85;
      ctx.beginPath();
      for (let k = 0; k < harmonics.length; k++) {
        const f = frequency * (k + 1);
        if (f > this.highFreq) break;
        if (f < this.lowFreq || harmonics[k] <= 0) continue;
        const db = 20 * Math.log10(harmonics[k]) + bodyAt(f) + this.levelOffset;
        if (db <= -SPECTRUM_RANGE) continue;
        const x = xOf(f);
        ctx.moveTo(x, bottom - 1.5);
        ctx.lineTo(x, yOf(db));
      }
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.lineCap = "butt";

    // 胴の特性
    ctx.strokeStyle = colors.frame;
    ctx.lineWidth = 1;
    ctx.lineJoin = "round";
    ctx.beginPath();
    for (let i = 0; i < SPECTRUM_POINTS; i++) {
      const x = x0 + (i / (SPECTRUM_POINTS - 1)) * (x1 - x0);
      if (i === 0) ctx.moveTo(x, yOf(this.bodyDb[i]));
      else ctx.lineTo(x, yOf(this.bodyDb[i]));
    }
    ctx.stroke();
  }
}
