import type { OpenSheetMusicDisplay } from "opensheetmusicdisplay";

/**
 * ペダル記号（Ped. ／ ＊ や、線で書かれたペダル）から、ダンパーペダルを踏む／離すイベントを作る。
 * 楽譜上の位置は OSMD の絶対タイムスタンプ（全音符単位、反復展開前）で持ち、
 * 演奏の走査（反復を展開した順）に合わせて演奏時刻のイベントに直す。
 * ペダル記号は、記号が付いた譜表ではなくパート（楽器）全体に効かせる。
 */

/** 踏み替えのとき、離してから踏み直すまでの時間（秒）。この間に前の響きが消える。 */
const REPEDAL_GAP = 0.08;
const EPS = 1e-6;

/** ペダルの操作。time は曲頭からの秒。 */
export interface PedalEvent {
  time: number;
  partIndex: number;
  down: boolean;
}

interface Interval {
  start: number;
  end: number;
}

/** 区間の端。同じ位置では、終わりを始まりより先に並べる（踏み替え）。 */
interface Edge {
  time: number;
  start: boolean;
}

interface PartPedal {
  intervals: Interval[];
  edges: Edge[];
  down: boolean;
  /** 最後に出したイベントの時刻。イベントの順序が入れ替わらないようにする。 */
  lastTime: number;
  lastUp: number;
}

export class Pedals {
  private parts = new Map<number, PartPedal>();
  readonly events: PedalEvent[] = [];

  constructor(osmd: OpenSheetMusicDisplay) {
    const sheet = osmd.Sheet;
    const partOfStaff = sheet.Staves.map((staff) => sheet.Instruments.indexOf(staff.ParentInstrument));

    for (const measure of sheet.SourceMeasures) {
      measure.StaffLinkedExpressions.forEach((expressions, staffIndex) => {
        const partIndex = partOfStaff[staffIndex];
        if (partIndex === undefined || partIndex < 0) return;
        for (const multi of expressions) {
          const pedal = multi.PedalStart;
          if (!pedal) continue;
          const start = multi.AbsoluteTimestamp.RealValue;
          // 終わりの記号がないペダルは、曲の終わりまで踏んだままにする。
          const end = pedal.ParentEndMultiExpression?.AbsoluteTimestamp.RealValue ?? Infinity;
          if (end <= start + EPS) continue;
          const part = this.part(partIndex);
          // ピアノの上下段に同じ記号がある場合などの重複を除く
          if (part.intervals.some((x) => Math.abs(x.start - start) < EPS && Math.abs(x.end - end) < EPS)) continue;
          part.intervals.push({ start, end });
        }
      });
    }

    for (const part of this.parts.values()) {
      for (const interval of part.intervals) {
        part.edges.push({ time: interval.start, start: true });
        if (Number.isFinite(interval.end)) part.edges.push({ time: interval.end, start: false });
      }
      part.edges.sort((a, b) => a.time - b.time || Number(a.start) - Number(b.start));
    }
  }

  private part(partIndex: number): PartPedal {
    let part = this.parts.get(partIndex);
    if (!part) {
      part = { intervals: [], edges: [], down: false, lastTime: 0, lastUp: -Infinity };
      this.parts.set(partIndex, part);
    }
    return part;
  }

  private emit(partIndex: number, part: PartPedal, down: boolean, time: number): void {
    if (part.down === down) return;
    // 離した直後に踏む場合（踏み替え）は、少し間を空ける。
    let at = down && time < part.lastUp + REPEDAL_GAP ? part.lastUp + REPEDAL_GAP : time;
    at = Math.max(at, part.lastTime);
    part.down = down;
    part.lastTime = at;
    if (!down) part.lastUp = at;
    this.events.push({ time: at, partIndex, down });
  }

  /**
   * 楽譜上の区間 [source, source + length) を、演奏時刻 seconds から演奏する。
   * continuous が false のときは、曲頭や反復で別の場所から飛んできたことを表す。
   */
  advance(source: number, length: number, seconds: number, secondsPerWhole: number, continuous: boolean): void {
    for (const [partIndex, part] of this.parts) {
      if (!continuous) {
        // 飛んだ先の直前の状態に合わせる（ペダルの途中に飛び込む、途中から抜けるなど）。
        const before = part.intervals.some((x) => x.start < source - EPS && x.end > source - EPS);
        this.emit(partIndex, part, before, seconds);
      }
      for (const edge of part.edges) {
        if (edge.time < source - EPS) continue;
        if (edge.time >= source + length - EPS) break;
        const time = seconds + Math.max(0, edge.time - source) * secondsPerWhole;
        // 踏んだまま次のペダルが始まる場合も、いったん離して踏み直す。
        if (edge.start) this.emit(partIndex, part, false, time);
        this.emit(partIndex, part, edge.start, time);
      }
    }
  }

  /** 曲の終わりで、踏んだままのペダルを離す。 */
  finish(seconds: number): void {
    for (const [partIndex, part] of this.parts) this.emit(partIndex, part, false, seconds);
    this.events.sort((a, b) => a.time - b.time);
  }
}
