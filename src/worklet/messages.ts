/** メインスレッドから物理モデル音源の AudioWorklet に送るメッセージ。time は AudioContext の時刻（秒）。 */
export type InstrumentMessage =
  | { type: "note"; on: boolean; part: number; key: number; velocity: number; time: number; slurFrom?: number }
  /** ダンパーペダルを踏む／離す。ペダルのない楽器は無視する。 */
  | { type: "pedal"; down: boolean; part: number; time: number }
  | { type: "gain"; part: number; gain: number }
  /** 鳴っている音と予約済みの音を消し、ペダルも離す。part を省くと全パート。 */
  | { type: "silence"; part?: number }
  /** 楽器の動きの表示用に、このパートの弦の形を送り始める。null で止める。対応していない楽器は無視する。 */
  | { type: "visualize"; part: number | null };

/** 表示用に取り出した、ある瞬間の弦 1 本の状態（擦弦楽器）。AudioWorklet からメインスレッドに送る。 */
export interface StringSnapshot {
  part: number;
  key: number;
  /**
   * 弦の変位。駒（先頭）から指・ナット（末尾）まで等間隔に並べた点。両端は 0。
   * 音の高さによらず、弓の速さにほぼ比例する大きさにそろえてある。
   */
  shape: Float32Array;
  /** 離鍵済み（弓を止めたあとの余韻）か。 */
  released: boolean;
}

/** AudioWorklet からメインスレッドに送るメッセージ。 */
export type InstrumentOutput = { type: "strings"; snapshots: StringSnapshot[] };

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
  /** 表示用の弦の形を取り出すパートを決める（null で止める）。表示に対応した楽器だけが持つ。 */
  visualize?(part: number | null): void;
  /** 前回の呼び出しのあとに取り出した弦の形を返す（なければ undefined）。 */
  drainSnapshots?(): StringSnapshot[] | undefined;
}
