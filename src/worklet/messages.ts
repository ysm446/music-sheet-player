/** メインスレッドから物理モデル音源の AudioWorklet に送るメッセージ。time は AudioContext の時刻（秒）。 */
export type InstrumentMessage =
  | { type: "note"; on: boolean; part: number; key: number; velocity: number; time: number; slurFrom?: number }
  /** ダンパーペダルを踏む／離す。ペダルのない楽器は無視する。 */
  | { type: "pedal"; down: boolean; part: number; time: number }
  | { type: "gain"; part: number; gain: number }
  /** 鳴っている音と予約済みの音を消し、ペダルも離す。part を省くと全パート。 */
  | { type: "silence"; part?: number };

/** 物理モデル音源の DSP 本体が満たすインターフェース。Web Audio に依存しない。 */
export interface InstrumentEngine {
  noteOn(part: number, key: number, velocity: number, slurFrom?: number): void;
  noteOff(part: number, key: number): void;
  setPedal(part: number, down: boolean): void;
  setPartGain(part: number, gain: number): void;
  /** 鳴っている音をすぐに消す。part を省くと全パート。 */
  silence(part?: number): void;
  /** outL / outR の [start, end) に出力を書き込む。 */
  process(outL: Float32Array, outR: Float32Array, start: number, end: number): void;
}
