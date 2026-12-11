/**
 * 楽器の動きの表示（楽譜の下のパネル）。
 * 物理モデル音源（AudioWorklet）から届いた楽器の状態を、楽器の種類ごとの描き方で描く。
 * 見た目だけのアニメーションではなく、音源が計算している状態をそのまま描く。
 */
import type { Engine } from "../player";
import type { VisualSnapshot } from "../worklet/messages";
import { BowedView } from "./bowed";
import { FluteView } from "./flute";
import { KeyboardView } from "./keyboard";
import type { View, VisualColors } from "./types";

export type { VisualColors } from "./types";

const BOWED_NOTE = "左の図は弦（左がナット、右が駒）。右の図は倍音の強さ（縦の棒）と胴の響きやすさ（線）";
const STROBE_NOTE = "ゆっくり動いて見えるように、振動を間引いて表示しています";

/** 音源ごとの描き方と、パネルに出す説明。 */
const VIEWS: Record<Engine, { create: (seed: number) => View; note: string }> = {
  violin: { create: (seed) => new BowedView([["E", 76], ["A", 69], ["D", 62], ["G", 55]], "violin", seed), note: BOWED_NOTE },
  violin2: { create: (seed) => new BowedView([["E", 76], ["A", 69], ["D", 62], ["G", 55]], "violin2", seed), note: BOWED_NOTE },
  violin3: { create: (seed) => new BowedView([["E", 76], ["A", 69], ["D", 62], ["G", 55]], "violin3", seed), note: BOWED_NOTE },
  violin4: { create: (seed) => new BowedView([["E", 76], ["A", 69], ["D", 62], ["G", 55]], "violin4", seed), note: BOWED_NOTE },
  viola: { create: (seed) => new BowedView([["A", 69], ["D", 62], ["G", 55], ["C", 48]], "viola", seed), note: BOWED_NOTE },
  viola2: { create: (seed) => new BowedView([["A", 69], ["D", 62], ["G", 55], ["C", 48]], "viola2", seed), note: BOWED_NOTE },
  viola3: { create: (seed) => new BowedView([["A", 69], ["D", 62], ["G", 55], ["C", 48]], "viola3", seed), note: BOWED_NOTE },
  viola4: { create: (seed) => new BowedView([["A", 69], ["D", 62], ["G", 55], ["C", 48]], "viola4", seed), note: BOWED_NOTE },
  cello: { create: (seed) => new BowedView([["A", 57], ["D", 50], ["G", 43], ["C", 36]], "cello", seed), note: BOWED_NOTE },
  cello2: { create: (seed) => new BowedView([["A", 57], ["D", 50], ["G", 43], ["C", 36]], "cello2", seed), note: BOWED_NOTE },
  cello3: { create: (seed) => new BowedView([["A", 57], ["D", 50], ["G", 43], ["C", 36]], "cello3", seed), note: BOWED_NOTE },
  cello4: { create: (seed) => new BowedView([["A", 57], ["D", 50], ["G", 43], ["C", 36]], "cello4", seed), note: BOWED_NOTE },
  // 物理モデルが C1 まで鳴らすので、5 弦の楽器として描く。
  contrabass: { create: (seed) => new BowedView([["G", 43], ["D", 38], ["A", 33], ["E", 28], ["C", 24]], "contrabass", seed), note: BOWED_NOTE },
  contrabass2: { create: (seed) => new BowedView([["G", 43], ["D", 38], ["A", 33], ["E", 28], ["C", 24]], "contrabass2", seed), note: BOWED_NOTE },
  contrabass3: { create: (seed) => new BowedView([["G", 43], ["D", 38], ["A", 33], ["E", 28], ["C", 24]], "contrabass3", seed), note: BOWED_NOTE },
  contrabass4: { create: (seed) => new BowedView([["G", 43], ["D", 38], ["A", 33], ["E", 28], ["C", 24]], "contrabass4", seed), note: BOWED_NOTE },
  piano: { create: () => new KeyboardView({ minKey: 21, maxKey: 108 }), note: "上から見た弦。下が鍵盤、奥が駒。丸はハンマーが打った位置" },
  piano2: { create: () => new KeyboardView({ minKey: 21, maxKey: 108 }), note: "上から見た弦。下が鍵盤、奥が駒。丸はハンマーが打った位置" },
  harpsichord: { create: () => new KeyboardView({ minKey: 29, maxKey: 89 }), note: "上から見た弦。下が鍵盤、奥が駒。丸は爪がはじいた位置" },
  harpsichord2: { create: () => new KeyboardView({ minKey: 29, maxKey: 89 }), note: "上から見た弦。下が鍵盤、奥が駒。丸は爪がはじいた位置" },
  flute: { create: () => new FluteView(), note: "左が歌口。管の中の圧力（上が高い、下が低い）と、歌口での息の流れ" },
};

/** パネルに出す説明。 */
export function visualNote(engine: Engine): string {
  return `${VIEWS[engine].note}。${STROBE_NOTE}`;
}

export class InstrumentPanel {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private view?: View;
  private colors: VisualColors = { strings: ["#888"], guide: "#ccc", guideStrong: "#aaa", frame: "#888", background: "#fff" };

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d")!;
    const loop = () => {
      this.draw();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  setColors(colors: VisualColors): void {
    this.colors = colors;
  }

  /** 表示する楽器（音源）を決める。null なら何も描かない。 */
  setInstrument(engine: Engine | null, seed = 0): void {
    this.view = engine ? VIEWS[engine].create(seed) : undefined;
  }

  /** 音源から届いた状態を反映する。 */
  push(snapshots: VisualSnapshot[]): void {
    this.view?.push(snapshots, performance.now());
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
    this.view?.draw(ctx, width, height, this.colors, performance.now());
  }
}
