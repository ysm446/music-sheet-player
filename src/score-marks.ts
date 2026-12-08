/**
 * OSMD が描かない記号を、描いた後の SVG に描き足す。
 *
 * OSMD は、スピッカートを読み込むが、描く処理を持っていない（スタッカートやテヌートは描く）。
 * ここでは、スピッカートの付いた音符の、符頭の側（符幹の反対側）に、くさび形の印を足す。
 * 印は音符のグループ（vf-stavenote）の中に入れるので、3D 表示（src/score3d.ts）でも音符と一緒に動く。
 * 印には種類ごとのクラス（msp-<種類>）を付けておき、表示するかどうかは、そのクラスで切り替える。
 *
 * OSMD は描き直すたびに SVG を作り直すので、render() のたびに呼ぶ。
 */
import { ArticulationEnum, type OpenSheetMusicDisplay } from "opensheetmusicdisplay";

/** 描き足す記号の種類。設定のウインドウの項目と、3D 表示の層の名前を兼ねる。 */
export const SCORE_MARKS = [{ id: "spiccato", label: "スピッカートの印", title: "スピッカート（弓を弦の上で跳ねさせる奏法）の付いた音符に、くさび形の印を描く" }] as const;
export type ScoreMark = (typeof SCORE_MARKS)[number]["id"];

/** 描き足した図形に付けるクラス。 */
export const MARK_CLASS = "msp-mark";
export const markClass = (mark: ScoreMark): string => `msp-${mark}`;

const SVG_NS = "http://www.w3.org/2000/svg";
/** 五線の線の間隔（SVG の単位）。 */
const SPACE = 10;
/** くさびの大きさ（幅の半分と、高さの半分）。 */
const WEDGE_HALF_WIDTH = 1.9;
const WEDGE_HALF_HEIGHT = 3.6;

/** VexFlow の音符のうち、ここで使うもの。 */
interface VexNote {
  getStemDirection(): number;
  getYs(): number[];
  getNoteHeadBeginX(): number;
  getNoteHeadEndX(): number;
  getStave(): { getYForLine(line: number): number } | undefined;
}

/** OSMD が描いた楽譜に、スピッカートの印を描き足す。 */
export function drawScoreMarks(osmd: OpenSheetMusicDisplay, container: HTMLElement): void {
  for (const old of container.querySelectorAll(`.${MARK_CLASS}`)) old.remove();
  if (!osmd.GraphicSheet) return;
  for (const row of osmd.GraphicSheet.MeasureList) {
    for (const measure of row) {
      if (!measure) continue;
      for (const entry of measure.staffEntries) {
        for (const voiceEntry of entry.graphicalVoiceEntries) {
          const marks = voiceEntry.parentVoiceEntry?.Articulations ?? [];
          if (!marks.some((mark) => mark.articulationEnum === ArticulationEnum.spiccato)) continue;
          // 和音でも、印は 1 つ。
          const note = voiceEntry.notes[0] as unknown as { vfnote?: [VexNote, number]; getSVGId?: () => string } | undefined;
          const vexNote = note?.vfnote?.[0];
          const id = note?.getSVGId?.();
          if (!vexNote || !id) continue;
          const group = container.querySelector(`#${CSS.escape(`vf-${id}`)}`) ?? container.querySelector(`#${CSS.escape(id)}`);
          if (!group) continue;
          try {
            group.append(wedge(vexNote, group));
          } catch {
            // 位置が取れない音符（描かれていない音符など）には、印を付けない。
          }
        }
      }
    }
  }
}

/** 符頭の側（符幹の反対側）に置く、符頭のほうを向いたくさび。 */
function wedge(note: VexNote, group: Element): SVGPathElement {
  const ys = note.getYs();
  const stemUp = note.getStemDirection() > 0;
  // SVG は y が下向き。符幹が上向きなら、いちばん下の符頭の下に置く。
  const direction = stemUp ? 1 : -1;
  const headY = stemUp ? Math.max(...ys) : Math.min(...ys);
  const x = (note.getNoteHeadBeginX() + note.getNoteHeadEndX()) / 2;
  let y = headY + direction * SPACE;
  // 五線の中では、線に重ならないよう、線と線の間に置く。
  const stave = note.getStave();
  if (stave) {
    const top = stave.getYForLine(0);
    const position = (y - top) / SPACE;
    const onLine = Math.abs(position - Math.round(position)) < 0.25;
    if (onLine && position > -0.25 && position < 4.25) y += (direction * SPACE) / 2;
  }
  if (![x, y].every(Number.isFinite)) throw new Error("no position");
  const tip = y - direction * WEDGE_HALF_HEIGHT;
  const end = y + direction * WEDGE_HALF_HEIGHT;
  const path = document.createElementNS(SVG_NS, "path");
  const f = (value: number): string => value.toFixed(2);
  path.setAttribute("d", `M${f(x)} ${f(tip)}L${f(x - WEDGE_HALF_WIDTH)} ${f(end)}L${f(x + WEDGE_HALF_WIDTH)} ${f(end)}Z`);
  path.setAttribute("class", `${MARK_CLASS} ${markClass("spiccato")}`);
  // 色は符頭に合わせる。
  const head = group.querySelector(".vf-notehead");
  const fill = head ? getComputedStyle(head).fill : "";
  path.setAttribute("fill", fill && fill !== "none" ? fill : "#000000");
  path.setAttribute("stroke", "none");
  return path;
}
