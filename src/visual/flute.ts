/**
 * フルートの管の中の動きの表示。
 * 管を横から見た形に描く。左が歌口、右が管の開いた端。管の中に、圧力の分布（上が高い、下が低い）を描く。
 * 物理モデルは音の高さを管の長さで変えるので、鳴っている空気の柱を歌口からその長さまで描き、
 * そこから先の音孔を開いた孔として描く。
 */
import type { FluteSnapshot, VisualSnapshot } from "../worklet/messages";
import { EXPIRE_MS, LABEL_FONT, noteName, type View, type VisualColors } from "./types";

const PAD_X = 40;
/** 管の左端（閉じた端）から歌口までの長さ。 */
const HEAD = 34;
/** 管いっぱいの長さで鳴る音（C4）。これより高い音は、空気の柱が短くなる。 */
const LOWEST_KEY = 60;
/** 管の中の圧力（FluteSnapshot.pressure の値）がこの大きさのとき、管の内側いっぱいまで描く。 */
const FULL_SCALE = 4.2;
/** 振れ幅の包絡（点線）が 1 回の描画ごとに縮む割合。 */
const ENVELOPE_DECAY = 0.985;
/** 音孔を描く数（半音ごと）。 */
const HOLES = 30;

export class FluteView implements View {
  private current?: FluteSnapshot;
  private seen = 0;
  private upper = new Float32Array(0);
  private lower = new Float32Array(0);

  push(snapshots: VisualSnapshot[], now: number): void {
    for (const snapshot of snapshots) {
      if (snapshot.kind !== "flute") continue;
      // 前の音の余韻と重なっている間は、新しい音を描く。
      if (this.current && now - this.seen <= EXPIRE_MS && snapshot.order < this.current.order) continue;
      if (!this.current || this.current.order !== snapshot.order || this.upper.length !== snapshot.pressure.length) {
        this.upper = new Float32Array(snapshot.pressure.length);
        this.lower = new Float32Array(snapshot.pressure.length);
      }
      this.current = snapshot;
      this.seen = now;
      for (let i = 0; i < snapshot.pressure.length; i++) {
        const p = snapshot.pressure[i];
        if (p > this.upper[i]) this.upper[i] = p;
        if (p < this.lower[i]) this.lower[i] = p;
      }
    }
  }

  draw(ctx: CanvasRenderingContext2D, width: number, height: number, colors: VisualColors, now: number): void {
    if (this.current && now - this.seen > EXPIRE_MS) this.current = undefined;
    const note = this.current;

    const left = PAD_X;
    const right = width - PAD_X;
    const mouth = left + HEAD;
    const full = right - mouth;
    const centerY = height / 2 + 6;
    const radius = Math.min(34, height * 0.22);
    const top = centerY - radius;
    const bottom = centerY + radius;
    // 鳴っている空気の柱の長さ。
    const column = note ? full * Math.min(1, 2 ** (-(note.key - LOWEST_KEY) / 12)) : full;
    const columnEnd = mouth + column;

    // 管
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = colors.frame;
    ctx.beginPath();
    ctx.moveTo(right, top);
    ctx.lineTo(left, top);
    ctx.lineTo(left, bottom);
    ctx.lineTo(right, bottom);
    ctx.stroke();
    ctx.lineWidth = 1;
    ctx.strokeStyle = colors.guide;
    ctx.beginPath();
    ctx.moveTo(left, centerY + 0.5);
    ctx.lineTo(right, centerY + 0.5);
    ctx.stroke();

    // 音孔（半音ごと）。空気の柱より先は開いている。
    for (let n = 1; n <= HOLES; n++) {
      const x = mouth + full * 2 ** (-n / 12);
      if (x < mouth + 24) break;
      const open = note !== undefined && x >= columnEnd - 0.5;
      ctx.beginPath();
      ctx.arc(x, top, 3.5, 0, 2 * Math.PI);
      ctx.fillStyle = open ? colors.background : colors.frame;
      ctx.fill();
      ctx.strokeStyle = colors.frame;
      ctx.stroke();
    }
    // 歌口
    ctx.fillStyle = colors.background;
    ctx.fillRect(mouth - 6, top - 2, 12, 4);
    ctx.strokeStyle = colors.frame;
    ctx.beginPath();
    ctx.moveTo(mouth - 6, top - 3);
    ctx.lineTo(mouth - 6, top + 3);
    ctx.moveTo(mouth + 6, top - 3);
    ctx.lineTo(mouth + 6, top + 3);
    ctx.stroke();

    if (!note) return;
    const { pressure, jet, breath } = note;
    const points = pressure.length;
    const scale = (radius * 0.94) / FULL_SCALE;
    const pointX = (i: number) => mouth + (i / (points - 1)) * column;
    const pointY = (value: number) => centerY - Math.max(-radius, Math.min(radius, value * scale));
    const trace = (values: Float32Array) => {
      ctx.beginPath();
      for (let i = 0; i < points; i++) {
        if (i === 0) ctx.moveTo(pointX(i), pointY(values[i]));
        else ctx.lineTo(pointX(i), pointY(values[i]));
      }
    };

    // 圧力: 高いところと低いところを、色を分けて塗る。
    const high = colors.strings[3 % colors.strings.length];
    const low = colors.strings[1 % colors.strings.length];
    for (const [color, y, h] of [[high, top, radius], [low, centerY, radius]] as const) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(mouth, y, column, h);
      ctx.clip();
      trace(pressure);
      ctx.lineTo(columnEnd, centerY);
      ctx.lineTo(mouth, centerY);
      ctx.closePath();
      ctx.globalAlpha = 0.3;
      ctx.fillStyle = color;
      ctx.fill();
      ctx.restore();
    }

    // 振れ幅の包絡
    const line = colors.strings[0];
    ctx.strokeStyle = line;
    ctx.globalAlpha = 0.4;
    ctx.setLineDash([4, 4]);
    for (const edge of [this.upper, this.lower]) {
      trace(edge);
      ctx.stroke();
      for (let i = 0; i < points; i++) edge[i] *= ENVELOPE_DECAY;
    }
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;

    ctx.lineWidth = 1.6;
    ctx.lineJoin = "round";
    ctx.shadowColor = line;
    ctx.shadowBlur = 6;
    trace(pressure);
    ctx.stroke();
    ctx.shadowBlur = 0;

    // 空気の柱の端
    ctx.lineWidth = 1;
    ctx.strokeStyle = colors.guideStrong;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(Math.round(columnEnd) + 0.5, top);
    ctx.lineTo(Math.round(columnEnd) + 0.5, bottom);
    ctx.stroke();
    ctx.setLineDash([]);

    // 息の流れ: 唇から歌口の縁へ。縁で、管の内側（下）と外側（上）に振れる。
    const jetColor = colors.strings[2 % colors.strings.length];
    ctx.strokeStyle = jetColor;
    ctx.globalAlpha = Math.max(0, Math.min(1, breath / 1.2));
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(mouth - 22, top - 18);
    ctx.lineTo(mouth + 5, top - jet * 7);
    ctx.stroke();
    ctx.fillStyle = jetColor;
    ctx.beginPath();
    ctx.arc(mouth + 5, top - jet * 7, 2.5, 0, 2 * Math.PI);
    ctx.fill();
    ctx.globalAlpha = 1;

    ctx.font = LABEL_FONT;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillStyle = line;
    ctx.fillText(noteName(note.key), mouth + 16, top - 18);
  }
}
