import type { OpenSheetMusicDisplay } from "opensheetmusicdisplay";

/**
 * 強弱記号（p, f, sfz など）とクレッシェンド／ディミヌエンドから、音符ごとのベロシティを決める。
 * 時刻は OSMD の楽譜上の絶対タイムスタンプ（全音符単位、反復展開前）。反復しても同じ箇所は同じ強さになる。
 * 強弱記号は、MuseScore と同じく、記号が付いた譜表ではなくパート（楽器）全体に効かせる。
 */

/** 強弱記号がまだ出てこないときの強さ（mf 相当）。 */
const DEFAULT_LEVEL = 80;
/** 終わりの強弱記号がないヘアピンで、どれだけ強さを変えるか。 */
const WEDGE_DEFAULT_CHANGE = 20;
/** ヘアピンの終わりからこの範囲（全音符単位）にある強弱記号を、ヘアピンの到達点とみなす。 */
const WEDGE_END_WINDOW = 0.5;
const EPS = 1e-6;

/** 強弱の変化点。level はそこから続く強さ、accent はその瞬間の音符だけに付く強さ。 */
interface DynamicPoint {
  time: number;
  level?: number;
  accent?: number;
}

interface Wedge {
  start: number;
  end: number;
  from: number;
  to: number;
}

interface Timeline {
  points: DynamicPoint[];
  wedges: Wedge[];
}

/**
 * OSMD の DynamicEnum の値 → 強さ。MuseScore の既定ベロシティに近い値にしている。
 * sf / fz などのアクセント系は、その音符だけ強くし、fp / sfp などは後の強さも変える。
 */
const DYNAMIC_TABLE: Record<number, { level?: number; accent?: number }> = {
  0: { level: 1 }, // pppppp
  1: { level: 5 }, // ppppp
  2: { level: 10 }, // pppp
  3: { level: 16 }, // ppp
  4: { level: 33 }, // pp
  5: { level: 49 }, // p
  6: { level: 64 }, // mp
  7: { level: 80 }, // mf
  8: { level: 96 }, // f
  9: { level: 112 }, // ff
  10: { level: 126 }, // fff
  11: { level: 127 }, // ffff
  12: { level: 127 }, // fffff
  13: { level: 127 }, // ffffff
  14: { accent: 112 }, // sf
  15: { accent: 126 }, // sff
  16: { accent: 112, level: 49 }, // sfp
  17: { accent: 112, level: 33 }, // sfpp
  18: { accent: 96, level: 49 }, // fp
  19: { accent: 112 }, // rf
  20: { accent: 112 }, // rfz
  21: { accent: 112 }, // sfz
  22: { accent: 126 }, // sffz
  23: { accent: 112 }, // fz
  25: { level: 88 }, // pf（poco forte）
  26: { accent: 112, level: 49 }, // sfzp
  27: { level: 1 }, // n（niente）
};
const DYNAMIC_OTHER = 24;

function clampVelocity(value: number): number {
  return Math.round(Math.min(127, Math.max(1, value)));
}

function levelAt(points: DynamicPoint[], time: number): number {
  let level = DEFAULT_LEVEL;
  for (const p of points) {
    if (p.time > time + EPS) break;
    if (p.level !== undefined) level = p.level;
  }
  return level;
}

function sortPoints(points: DynamicPoint[]): void {
  points.sort((a, b) => a.time - b.time);
}

export class Dynamics {
  private timelines = new Map<number, Timeline>();

  constructor(osmd: OpenSheetMusicDisplay) {
    const sheet = osmd.Sheet;
    const partOfStaff = sheet.Staves.map((staff) => sheet.Instruments.indexOf(staff.ParentInstrument));
    const rawWedges = new Map<number, { start: number; end: number; crescendo: boolean }[]>();

    for (const measure of sheet.SourceMeasures) {
      measure.StaffLinkedExpressions.forEach((expressions, staffIndex) => {
        const partIndex = partOfStaff[staffIndex];
        if (partIndex === undefined || partIndex < 0) return;
        const timeline = this.timeline(partIndex);

        for (const multi of expressions) {
          const time = multi.AbsoluteTimestamp.RealValue;
          const dynamic = multi.InstantaneousDynamic;
          if (dynamic) {
            const entry = DYNAMIC_TABLE[dynamic.DynEnum];
            if (entry) {
              timeline.points.push({ time, ...entry });
            } else if (dynamic.DynEnum === DYNAMIC_OTHER && dynamic.SoundDynamic > 0) {
              // MusicXML の <sound dynamics="…">（100 = ベロシティ 90）
              timeline.points.push({ time, level: clampVelocity(dynamic.SoundDynamic * 0.9) });
            }
          }
          const wedge = multi.StartingContinuousDynamic;
          const end = wedge?.EndMultiExpression?.AbsoluteTimestamp.RealValue;
          if (wedge && end !== undefined && end > time) {
            const list = rawWedges.get(partIndex) ?? [];
            list.push({ start: time, end, crescendo: wedge.DynamicType === 0 });
            rawWedges.set(partIndex, list);
          }
        }
      });
    }

    for (const [partIndex, timeline] of this.timelines) {
      sortPoints(timeline.points);
      // ピアノの上下段に同じ記号がある場合などの重複を除く
      timeline.points = timeline.points.filter(
        (p, i, all) => i === 0 || !(Math.abs(p.time - all[i - 1].time) < EPS && p.level === all[i - 1].level && p.accent === all[i - 1].accent),
      );

      const wedges = (rawWedges.get(partIndex) ?? []).sort((a, b) => a.start - b.start);
      for (const w of wedges) {
        if (timeline.wedges.some((x) => Math.abs(x.start - w.start) < EPS && Math.abs(x.end - w.end) < EPS)) continue;
        const from = levelAt(timeline.points, w.start);
        const target = timeline.points.find(
          (p) => p.level !== undefined && p.time >= w.end - EPS && p.time <= w.end + WEDGE_END_WINDOW,
        );
        // 終わりの記号がなければ、一定量だけ変える
        const to =
          target?.level !== undefined
            ? target.level
            : clampVelocity(from + (w.crescendo ? WEDGE_DEFAULT_CHANGE : -WEDGE_DEFAULT_CHANGE));
        // ヘアピンの終わりから次の強弱記号までは、到達した強さを保つ
        // （MuseScore はヘアピンを次の記号の手前の音符で終えるため、その間が空く）
        timeline.points.push({ time: w.end, level: to });
        sortPoints(timeline.points);
        timeline.wedges.push({ start: w.start, end: w.end, from, to });
      }
    }
  }

  private timeline(partIndex: number): Timeline {
    let t = this.timelines.get(partIndex);
    if (!t) {
      t = { points: [], wedges: [] };
      this.timelines.set(partIndex, t);
    }
    return t;
  }

  /** パートの、楽譜上の時刻 time にある音符のベロシティ。 */
  velocityAt(partIndex: number, time: number): number {
    const timeline = this.timelines.get(partIndex);
    if (!timeline) return DEFAULT_LEVEL;

    const accent = timeline.points.find((p) => p.accent !== undefined && Math.abs(p.time - time) < EPS);
    if (accent?.accent !== undefined) return accent.accent;

    const wedge = timeline.wedges.find((w) => w.start <= time + EPS && time < w.end - EPS);
    if (wedge) {
      const ratio = (time - wedge.start) / (wedge.end - wedge.start);
      return clampVelocity(wedge.from + (wedge.to - wedge.from) * ratio);
    }
    return clampVelocity(levelAt(timeline.points, time));
  }
}
