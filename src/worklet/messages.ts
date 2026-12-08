/** メインスレッドから物理モデル音源の AudioWorklet に送るメッセージ。time は AudioContext の時刻（秒）。 */
export type InstrumentMessage =
  | { type: "note"; on: boolean; part: number; key: number; velocity: number; time: number; slurFrom?: number; duration?: number; bite?: number; spiccato?: boolean }
  /** ダンパーペダルを踏む／離す。ペダルのない楽器は無視する。 */
  | { type: "pedal"; down: boolean; part: number; time: number }
  | { type: "gain"; part: number; gain: number }
  /** ビブラートの深さの倍率（1 = 既定、0 = なし、2 = 2 倍）。ビブラートのない楽器は無視する。 */
  | { type: "vibrato"; scale: number }
  /** 合奏（アンサンブル）のオン／オフ。擦弦楽器以外は無視する。 */
  | { type: "ensemble"; on: boolean }
  /** 鳴っている音と予約済みの音を消し、ペダルも離す。part を省くと全パート。 */
  | { type: "silence"; part?: number }
  /** 楽器の動きの表示用に、このパートの楽器の状態を送り始める。null で止める。 */
  | { type: "visualize"; part: number | null }
  /** この音源をもう使わない。処理を止める（止めないと、つないでいなくても計算を続ける）。 */
  | { type: "dispose" };

/**
 * 表示用に取り出した、ある瞬間の楽器の状態。AudioWorklet からメインスレッドに送る。
 * 振動は速すぎて見えないので、どの楽器も、周期に合わせて少しずつずらした瞬間を取り出す（ストロボ）。
 */
export type VisualSnapshot = BowedSnapshot | KeyboardSnapshot | FluteSnapshot;

/** 擦弦楽器の弦 1 本。 */
export interface BowedSnapshot {
  kind: "bowed";
  part: number;
  key: number;
  /** 指で弦長を変えて、同じ弦の別の音から移ってきた直後だけ、移る前の音高。 */
  movedFrom?: number;
  /**
   * 弦の変位。駒（先頭）から指・ナット（末尾）まで等間隔に並べた点。両端は 0。
   * 音の高さによらず、弓の速さにほぼ比例する大きさにそろえてある。
   */
  shape: Float32Array;
  /** いま鳴っている音の高さ（Hz。ビブラート込み）。 */
  frequency: number;
  /**
   * 倍音ごとの振幅（先頭が基音）。弦から駒に伝わって胴を鳴らす力の成分で、胴の共鳴を通る前の値。
   * 聞こえる強さは、これに胴の特性（その倍音の周波数での値）を掛けたもの。
   */
  harmonics: Float32Array;
  /** 離鍵済み（弓を止めたあとの余韻）か。 */
  released: boolean;
}

/** 鍵盤楽器（ピアノ、チェンバロ）の 1 鍵ぶんの弦。 */
export interface KeyboardSnapshot {
  kind: "keyboard";
  part: number;
  key: number;
  /** 弦ごとの変位。鍵盤側の端（先頭）から駒（末尾）まで等間隔に並べた点。両端は 0。 */
  shapes: Float32Array[];
  /** 打弦・撥弦のたびに変わる番号（ハンマーや爪の動きを描くきっかけに使う）。 */
  strike: number;
  /** ハンマーが打つ位置・爪がはじく位置（鍵盤側の端から。弦長に対する比）。 */
  position: number;
  /** 離鍵済みか。 */
  released: boolean;
}

/** フルートの管。 */
export interface FluteSnapshot {
  kind: "flute";
  part: number;
  key: number;
  /** 管の中の圧力。歌口（先頭）から管の開いた端（末尾）まで等間隔に並べた点。 */
  pressure: Float32Array;
  /** 歌口の縁での息の流れの振れ（-1〜1。管の内側と外側のどちらへ向いているか）。 */
  jet: number;
  /** 息の圧力（0〜約 1.25）。 */
  breath: number;
  /** 吹き始めるたびに増える番号（新しい音ほど大きい）。 */
  order: number;
  released: boolean;
}

/** AudioWorklet からメインスレッドに送るメッセージ。 */
export type InstrumentOutput = { type: "visual"; snapshots: VisualSnapshot[] };

/** 物理モデル音源の DSP 本体が満たすインターフェース。Web Audio に依存しない。 */
export interface InstrumentEngine {
  /**
   * duration は、その音を弾くひと弓の長さ（秒。スラーなら、スラーの終わりまで）。分からなければ省く。
   * 擦弦楽器が、ひと弓の中の弓の速さと圧力の変化に使う。ほかの楽器は使わない。
   * bite は、弾き始めの噛みつきの強さ（0〜1。アクセントやスタッカートの頭）。擦弦楽器だけが使う。
   */
  noteOn(part: number, key: number, velocity: number, slurFrom?: number, duration?: number, bite?: number, spiccato?: boolean): void;
  noteOff(part: number, key: number): void;
  setPedal(part: number, down: boolean): void;
  setPartGain(part: number, gain: number): void;
  /** ビブラートの深さの倍率（0〜2）。ビブラートのない楽器は実装しなくてよい。 */
  setVibratoScale?(scale: number): void;
  /** 合奏（アンサンブル）のオン／オフ。擦弦楽器以外は実装しなくてよい。 */
  setEnsemble?(on: boolean): void;
  /** 鳴っている音をすぐに消す。part を省くと全パート。 */
  silence(part?: number): void;
  /** outL / outR の [start, end) に出力を書き込む。 */
  process(outL: Float32Array, outR: Float32Array, start: number, end: number): void;
  /** 表示用の状態を取り出すパートを決める（null で止める）。 */
  visualize(part: number | null): void;
  /** 前回の呼び出しのあとに取り出した表示用の状態を返す（なければ undefined）。 */
  drainSnapshots(): VisualSnapshot[] | undefined;
}
