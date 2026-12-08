/**
 * ピアノの物理モデル音源（DSP 本体）。
 *
 * Web Audio に依存しない。AudioWorklet（processor.ts）から使うほか、Node で単体で動かして検証できる。
 * Node の型除去でそのまま実行できるよう、enum やコンストラクター引数プロパティは使わない。
 *
 * モデルの構成:
 * - ハンマー: フェルトの非線形ばね（F = K x^p）と弦の相互作用を、打鍵時にオーバーサンプリングして解く。
 *   強く弾くほど接触時間が短くなり、音が明るくなる。
 * - 弦: デジタルウェーブガイド（遅延ループ）。1 鍵あたり 1〜3 本。
 *   損失フィルター（高い倍音ほど速く減衰）、分散オールパス（弦の剛性による倍音の上ずり）、
 *   調律用オールパス（端数の遅延）を持つ。
 * - 駒: 同じ鍵の弦を駒で結合する。わずかな調律差と合わせて、うなりと二段階の減衰が生じる。
 * - ダンパー: 離鍵でループの損失を増やす。高音域（ダンパーのない鍵）は鳴り続ける。
 *   ダンパーペダルを踏んでいる間は、離鍵しても減衰させない。
 * - 共鳴弦: ペダルを踏むと全部の弦が自由になり、弾いた音の倍音と重なる弦が共鳴する。
 *   これを、駒の振動で鳴る低〜中音域の弦の列で表す。
 * - 響板: 短い遅延ネットワーク（FDN）で胴鳴りを付ける。ハンマーの打撃音も響板に入れる。
 */

import type { InstrumentEngine, KeyboardSnapshot } from "../worklet/messages";

const MAX_VOICES = 48;
const MAX_STRINGS = 3;
const MAX_DISPERSION = 16;
/** 弦長に対する打弦点の位置（アグラフ側から）。 */
const STRIKE_POSITION = 0.12;

/**
 * 表示用の状態の取り出し。振動は速すぎて見えないので、周期に合わせて少しずつずらした瞬間を取り出し、
 * ゆっくり動いて見えるようにする（ストロボ）。
 * 1 秒におよそ VISUAL_RATE 回取り出し、見かけ上 1 秒に VISUAL_SLOW 周期ぶん進める。
 */
const VISUAL_RATE = 30;
const VISUAL_SLOW = 1;
/** 弦の形を何点で取り出すか。 */
const STRING_POINTS = 64;
const HAMMER_OVERSAMPLE = 8;
const HAMMER_MAX_SECONDS = 0.012;
/** 物理パラメーターを定義している鍵の範囲（A0〜C8）。範囲外の音は端の値で鳴らす。 */
const LOW_KEY = 21;
const HIGH_KEY = 108;
/** これ以上の鍵にはダンパーがない。 */
const FIRST_UNDAMPED_KEY = 90;
/** 発音できる範囲。 */
const MIN_KEY = 12;
const MAX_KEY = 120;

const BLOCK = 128;
/** ボイスを解放する振幅（弦の速度波）。 */
const SILENCE = 2e-5;
const KILL_SECONDS = 0.015;

const OUTPUT_GAIN = 0.0098;
const DRY_GAIN = 0.75;
const WET_GAIN = 0.09;
const KNOCK_GAIN = 0.05;
/** 改良版ピアノ（piano2）の設定: 響板の比率を増やし、フェルトのヒステリシス・ストレッチ調律・高音常時共鳴を有効にする。 */
const ENHANCED_DRY_GAIN = 0.60;
const ENHANCED_WET_GAIN = 0.16;
const ENHANCED_KNOCK_GAIN = 0.085;
const ENHANCED_HAMMER_HYSTERESIS = 0.04;
const ENHANCED_OUTPUT_SCALE = 0.85;
const ENHANCED_STRIKE_BY_KEY: Points = [[21, 0.13], [60, 0.12], [84, 0.095], [108, 0.075]];
/** 合奏でも中音域が濁らない控えめなストレッチ・チューニング（セント）。 */
const ENHANCED_STRETCH_CENTS: Points = [[21, -18], [36, -6], [48, -1.5], [60, 0], [72, 0], [84, 2.5], [96, 12], [108, 22]];
/** 改良版ピアノの非ダンパー高音弦（F#6〜F#7）の常時共鳴。 */
const UNDAMPED_RES_LOW = 90;
const UNDAMPED_RES_HIGH = 102;
const UNDAMPED_RES_COUPLING = 0.008;

/** ペダルで共鳴する弦の範囲。弾いた音の倍音と重なりやすい低〜中音域に置く。 */
const RESONANCE_LOW_KEY = 24;
const RESONANCE_HIGH_KEY = 72;
/** 駒の振動が共鳴弦に伝わる強さ（周波数で割って使う）。 */
const RESONANCE_COUPLING = 0.035;
const RESONANCE_GAIN = 0.7;

type Points = ReadonlyArray<readonly [number, number]>;

/** 折れ線補間。範囲外は端の区間を延長する。 */
function interp(x: number, points: Points): number {
  let i = 0;
  while (i < points.length - 2 && x > points[i + 1][0]) i++;
  const [x0, y0] = points[i];
  const [x1, y1] = points[i + 1];
  return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
}

/** 対数領域での折れ線補間。 */
function logInterp(x: number, points: Points): number {
  return Math.exp(interp(x, points.map(([px, py]) => [px, Math.log(py)] as const)));
}

/** 1 次オールパス (a + z^-1) / (1 + a z^-1) の位相遅延（サンプル）。 */
function allpassDelay(a: number, w: number): number {
  return 1 - (2 * Math.atan2(a * Math.sin(w), 1 + a * Math.cos(w))) / w;
}

/** 損失フィルター b0 / (1 + a z^-1) の位相遅延（サンプル）。 */
function lossDelay(a: number, w: number): number {
  return -Math.atan2(a * Math.sin(w), 1 + a * Math.cos(w)) / w;
}

/** 角周波数 w で位相遅延がちょうど d サンプルになる 1 次オールパスの係数。 */
function allpassCoefFor(d: number, w: number): number {
  return Math.sin(((1 - d) * w) / 2) / Math.sin(((1 + d) * w) / 2);
}

/** 剛性のある弦の第 n 倍音の周波数。第 1 倍音が f1 になるよう正規化する。 */
function partialFrequency(n: number, f1: number, b: number): number {
  return n * f1 * Math.sqrt((1 + b * n * n) / (1 + b));
}

export interface KeyParams {
  key: number;
  f0: number;
  strings: number;
  /** 弦 1 本の特性インピーダンス（kg/s）。 */
  impedance: number;
  /** 弦 1 本あたりのハンマー質量（kg）、フェルトの剛性と指数。 */
  hammerMass: number;
  hammerStiffness: number;
  hammerExponent: number;
  /** 非調和性係数 B。 */
  inharmonicity: number;
  /** 分散オールパスの段数と係数。 */
  dispersionStages: number;
  dispersionCoef: number;
  /** 分散フィルターの当てはめ誤差（低次倍音の周波数誤差の二乗平均、セント）。 */
  dispersionErrorCents: number;
  /** 弦ごとの遅延長（整数部）と調律オールパスの係数。 */
  delay: number[];
  tuneCoef: number[];
  /** 損失フィルター y = b0 x - a y1。 */
  lossB0: number;
  lossA: number;
  /** 駒での結合の強さ。 */
  coupling: number;
  /** 離鍵後に 1 周ごとに掛ける減衰。1 ならダンパーなし。 */
  damperGain: number;
  /** 改良版用: 離鍵時（フェルト接触中）の 1 次ローパス損失係数（高域から先に消える）。 */
  damperLossA: number;
  damperLossB0: number;
  /** 弦長に対する打弦点の位置（アグラフ側から）。 */
  strikePosition: number;
  /** 打弦点による櫛形フィルターの遅延（サンプル）。 */
  strikeDelay: number;
  outGain: number;
  panL: number;
  panR: number;
}

interface Tuning {
  delay: number;
  coef: number;
}

/** 分散・損失フィルターの遅延を差し引いて、基音が f1 になる遅延長と調律オールパスを求める。 */
function tuneString(f1: number, fs: number, stages: number, apCoef: number, lossA: number): Tuning | undefined {
  const w1 = (2 * Math.PI * f1) / fs;
  const remaining = fs / f1 - stages * allpassDelay(apCoef, w1) - lossDelay(lossA, w1);
  if (remaining < 2.1) return undefined;
  const delay = Math.floor(remaining - 0.1);
  return { delay, coef: allpassCoefFor(remaining - delay, w1) };
}

/** 倍音 2..count の周波数誤差の二乗平均（セント）。 */
function dispersionError(
  f1: number,
  fs: number,
  b: number,
  count: number,
  stages: number,
  apCoef: number,
  lossA: number,
): number {
  const tuning = tuneString(f1, fs, stages, apCoef, lossA);
  if (!tuning) return Infinity;
  let sum = 0;
  for (let n = 2; n <= count; n++) {
    const w = (2 * Math.PI * partialFrequency(n, f1, b)) / fs;
    const total =
      tuning.delay + allpassDelay(tuning.coef, w) + stages * allpassDelay(apCoef, w) + lossDelay(lossA, w);
    // ループ 1 周の位相が 2πn からずれた分が、そのまま周波数のずれになる。
    const relative = (w * total - 2 * Math.PI * n) / (2 * Math.PI * n);
    const cents = (1200 * relative) / Math.LN2;
    sum += cents * cents;
  }
  return Math.sqrt(sum / Math.max(1, count - 1));
}

/** 段数を決めたとき、倍音の上ずりを最もよく再現するオールパス係数を探す。 */
function fitDispersion(
  f1: number,
  fs: number,
  b: number,
  count: number,
  stages: number,
  lossA: number,
): { coef: number; error: number } {
  let best = 0;
  let bestError = Infinity;
  let lo = -0.97;
  let hi = 0;
  for (let round = 0; round < 3; round++) {
    const steps = 48;
    for (let i = 0; i <= steps; i++) {
      const a = lo + ((hi - lo) * i) / steps;
      const error = dispersionError(f1, fs, b, count, stages, a, lossA);
      if (error < bestError) {
        bestError = error;
        best = a;
      }
    }
    const span = (hi - lo) / steps;
    lo = Math.max(-0.97, best - span);
    hi = Math.min(0, best + span);
  }
  return { coef: best, error: bestError };
}

/** 鍵ごとの調律差に使う、再現性のある擬似乱数（0〜1）。 */
function keyNoise(key: number, salt: number): number {
  const x = Math.sin(key * 12.9898 + salt * 78.233) * 43758.5453;
  return x - Math.floor(x);
}

export function computeKeyParams(key: number, fs: number, enhanced = false): KeyParams {
  const k = Math.min(HIGH_KEY, Math.max(LOW_KEY, key));
  const stretch = enhanced ? interp(k, ENHANCED_STRETCH_CENTS) : 0;
  const f0 = 440 * 2 ** ((key - 69 + stretch / 100) / 12);
  const strings = k < 32 ? 1 : k < 44 ? 2 : 3;
  const strikePosition = enhanced ? interp(k, ENHANCED_STRIKE_BY_KEY) : STRIKE_POSITION;

  // 弦とハンマーの値は Chaigne & Askenfelt (1994) の C2 / C4 / C7 の実測値を補間したもの。
  // ただし高音のハンマー質量は実測より軽くしている。このモデル（損失のない理想弦との相互作用）では、
  // 実測の質量だとハンマーが弦に渡したエネルギーをほぼすべて取り返して跳ね返り、音が残らないため。
  const impedance = logInterp(k, [[21, 8], [36, 3.7], [60, 2.05], [96, 1.97]]);
  const hammerMass = logInterp(k, [
    [21, 9e-3],
    [36, 4.9e-3],
    [60, 2.97e-3],
    [72, 2.2e-3],
    [84, 1.2e-3],
    [96, 0.6e-3],
    [108, 0.3e-3],
  ]);
  const hammerStiffness = logInterp(k, [[36, 4e8], [60, 4.5e9], [96, 1e12]]);
  const hammerExponent = interp(k, [[36, 2.3], [60, 2.5], [96, 3.0]]);
  // 低音の巻線弦と、高音の短く硬い弦で大きくなる。
  const inharmonicity = 3.5e-4 * Math.exp(-0.105 * (k - 21)) + 4e-4 * Math.exp(0.0915 * (k - 60));

  // 減衰の速さ（dB/秒）。鳴り始め（promptRate）と余韻（afterRate）の 2 段階になる。
  // 弦が 1 本の鍵は駒での結合による二段階の減衰がないので、1 つの速さで減衰させる。
  const promptRate = logInterp(k, [[21, 2.5], [36, 4], [60, 8], [84, 25], [96, 50], [108, 90]]);
  const afterRate = strings > 1 ? promptRate / 3.5 : promptRate * 0.8;
  const DB_TO_RATE = Math.LN10 / 20;

  // 弦の内部損失: 減衰率 σ(f) = σ0 + σ2 (f² - f0²) [1/s]（f は kHz）を 1 次ローパスで近似する。
  const sigma0 = afterRate * DB_TO_RATE;
  const sigma2 = logInterp(k, [[21, 0.12], [60, 0.3], [108, 0.6]]);
  const refFreq = Math.min(Math.max(3000, 6 * f0), 0.35 * fs);
  const gainAt = (f: number): number => Math.exp(-(sigma0 + (sigma2 * (f * f - f0 * f0)) / 1e6) / f0);
  const c1 = Math.cos((2 * Math.PI * f0) / fs);
  const cr = Math.cos((2 * Math.PI * refFreq) / fs);
  const g1 = gainAt(f0);
  const ratio = (gainAt(refFreq) / g1) ** 2;
  let lossA = 0;
  if (refFreq > f0 * 1.2 && ratio < 0.999999) {
    const p = c1 - ratio * cr;
    const q = 1 - ratio;
    const root = Math.sqrt(Math.max(0, p * p - q * q));
    // 2 つの解の積は 1。単位円の内側にある方を使う。
    lossA = (-p + root) / q;
    if (Math.abs(lossA) >= 1) lossA = (-p - root) / q;
    lossA = Math.min(0, Math.max(-0.95, lossA));
  }
  // 基音の減衰を合わせたときの直流ゲイン。1 を超えるとループが発散するので、
  // 超える場合（基音が高い鍵）は高域の減衰を弱めて収める。
  const dcGainFor = (a: number): number => (g1 * Math.sqrt(1 + 2 * a * c1 + a * a)) / (1 + a);
  while (lossA < -1e-4 && dcGainFor(lossA) > 0.99999) lossA *= 0.9;
  const dcGain = Math.min(0.99999, dcGainFor(lossA));
  const lossB0 = dcGain * (1 + lossA);

  // 分散: 弦の本数が多い鍵ほど段数を抑えて計算量を揃える。
  let partials = 0;
  const limit = Math.min(0.4 * fs, 6000);
  while (partials < 20 && partialFrequency(partials + 1, f0, inharmonicity) < limit) partials++;
  let dispersionStages = 0;
  let dispersionCoef = 0;
  let dispersionErrorCents = partials >= 2 ? dispersionError(f0, fs, inharmonicity, partials, 0, 0, lossA) : 0;
  if (partials >= 2) {
    const maxStages = strings === 1 ? MAX_DISPERSION : strings === 2 ? 12 : 8;
    for (const stages of [1, 2, 3, 4, 5, 6, 8, 10, 12, 16]) {
      if (stages > maxStages) break;
      const fit = fitDispersion(f0, fs, inharmonicity, partials, stages, lossA);
      if (fit.error < dispersionErrorCents * 0.9) {
        dispersionStages = stages;
        dispersionCoef = fit.coef;
        dispersionErrorCents = fit.error;
      }
    }
  }

  // 駒での結合: 弦が同位相で動く成分だけが速く減衰する（鳴り始めは速く、余韻は長い）。
  const couplingRate = strings > 1 ? (promptRate - afterRate) * DB_TO_RATE : 0;
  const coupling = Math.min(0.5 / strings, couplingRate / (strings * f0));

  // 弦ごとの調律差（Hz）。結合による減衰の速さより小さくすると、深いうなりにならず、
  // 二段階の減衰（速い鳴り始めと長い余韻）になる。セントで決めると高音でうなりが速すぎる。
  const spread = ((0.25 + 0.4 * keyNoise(key, 1)) * couplingRate) / (2 * Math.PI);
  const detune =
    strings === 1
      ? [0]
      : strings === 2
        ? [-0.6 * spread, 0.6 * spread]
        : [-0.9 * spread, 0.5 * spread * (keyNoise(key, 2) - 0.5), 0.8 * spread];
  const delay: number[] = [];
  const tuneCoef: number[] = [];
  for (const offset of detune) {
    const f = f0 + offset;
    let tuning = tuneString(f, fs, dispersionStages, dispersionCoef, lossA);
    if (!tuning) {
      // 最高音域で遅延が足りない場合は分散フィルターを諦める。
      dispersionStages = 0;
      dispersionCoef = 0;
      tuning = tuneString(f, fs, 0, 0, lossA) ?? { delay: 2, coef: 0 };
    }
    delay.push(tuning.delay);
    tuneCoef.push(tuning.coef);
  }

  const damperTime = interp(k, [[21, 0.6], [60, 0.25], [89, 0.15]]);
  const damperGain = k >= FIRST_UNDAMPED_KEY ? 1 : 10 ** (-3 / (damperTime * f0));
  const damperLossA = damperGain < 1 ? Math.max(-0.85, lossA - 0.35) : lossA;
  const damperLossB0 = damperGain < 1 ? damperGain * (1 + damperLossA) : lossB0;

  const pan = (((k - 64.5) / 87) * 0.5 + 0.5) * (Math.PI / 2);
  return {
    key,
    f0,
    strings,
    impedance,
    hammerMass,
    hammerStiffness,
    hammerExponent,
    inharmonicity,
    dispersionStages,
    dispersionCoef,
    dispersionErrorCents,
    delay,
    tuneCoef,
    lossB0,
    lossA,
    coupling,
    damperGain,
    damperLossA,
    damperLossB0,
    strikePosition,
    strikeDelay: Math.max(1, Math.round((strikePosition * fs) / f0)),
    // 駒に伝わる力は 弦の速度波 × インピーダンス。
    outGain: impedance * interp(k, OUT_GAIN_TILT) * STRING_COUNT_GAIN[strings - 1],
    panL: Math.cos(pan),
    panR: Math.sin(pan),
  };
}

/**
 * 鍵盤全体の音量バランスの補正（出力を測って調整した値）。
 * 最高音域は弦に残るエネルギーが小さいので持ち上げる。弦の本数が変わる境目の段差もならす。
 */
const OUT_GAIN_TILT: Points = [[21, 1], [84, 1], [90, 1.3], [96, 1.9], [102, 2.6], [108, 3.5]];
const STRING_COUNT_GAIN = [1.6, 1.4, 1];

/** MIDI ベロシティ（1〜127）をハンマーの速度（m/s）にする。 */
export function hammerVelocity(velocity: number): number {
  const v = Math.min(127, Math.max(1, velocity)) / 127;
  return 0.15 + 5 * v * v;
}

/** ハンマーの打撃を解くための作業領域。 */
export class HammerScratch {
  left: Float64Array;
  right: Float64Array;

  constructor(fs: number) {
    const size = Math.ceil((fs * HAMMER_OVERSAMPLE) / (440 * 2 ** ((MIN_KEY - 69) / 12))) + 16;
    this.left = new Float64Array(size);
    this.right = new Float64Array(size);
  }
}

/**
 * ハンマーが弦を打つ力の時間変化（N、弦 1 本あたり）を求めて out に書き、長さを返す。
 * 弦は損失のない理想弦として、両端からの反射がハンマーに戻る効果を含める。
 */
export function simulateHammer(
  kp: KeyParams,
  speed: number,
  fs: number,
  scratch: HammerScratch,
  out: Float32Array,
  enhanced = false,
): number {
  const os = HAMMER_OVERSAMPLE;
  const dt = 1 / (fs * os);
  const period = (fs * os) / kp.f0;
  const n1 = Math.min(scratch.left.length, Math.max(1, Math.round(kp.strikePosition * period)));
  const n2 = Math.min(scratch.right.length, Math.max(1, Math.round((1 - kp.strikePosition) * period)));
  const left = scratch.left;
  const right = scratch.right;
  left.fill(0, 0, n1);
  right.fill(0, 0, n2);

  const admittance = 1 / (2 * kp.impedance);
  const stiffness = kp.hammerStiffness;
  const exponent = kp.hammerExponent;
  const invMass = 1 / kp.hammerMass;
  const maxLength = Math.min(out.length, Math.ceil(HAMMER_MAX_SECONDS * fs));

  let hammerPos = 0;
  let hammerVel = speed;
  let stringPos = 0;
  let stringVel = 0;
  let i1 = 0;
  let i2 = 0;
  let touched = false;
  let length = 0;
  for (let n = 0; n < maxLength; n++) {
    let acc = 0;
    let done = false;
    for (let s = 0; s < os; s++) {
      const compression = hammerPos - stringPos;
      let force = 0;
      if (compression > 0) {
        const hyst = enhanced
          ? Math.max(0.4, Math.min(1.6, 1 + ENHANCED_HAMMER_HYSTERESIS * (hammerVel - stringVel)))
          : 1;
        force = stiffness * compression ** exponent * hyst;
      }
      if (force > 0) touched = true;
      else if (touched && hammerVel < 0) done = true;
      // 両端で反転して戻ってきた波と、いま加えた力による波の和が、打弦点の速度になる。
      const fromLeft = -left[i1];
      const fromRight = -right[i2];
      const injected = force * admittance;
      left[i1] = fromRight + injected;
      right[i2] = fromLeft + injected;
      if (++i1 >= n1) i1 = 0;
      if (++i2 >= n2) i2 = 0;
      stringVel = fromLeft + fromRight + injected;
      stringPos += stringVel * dt;
      hammerVel -= force * invMass * dt;
      hammerPos += hammerVel * dt;
      acc += force;
    }
    out[n] = acc / os;
    length = n + 1;
    if (done) break;
  }
  return length;
}

class Voice {
  active = false;
  part = 0;
  key = 0;
  released = false;
  /** 0 より大きい間は強制的に消音中（1 → 0 に下がる）。 */
  kill = 0;
  age = 0;
  level = 0;
  /** 無音が続いているサンプル数。 */
  quiet = 0;
  kp!: KeyParams;
  write = 0;
  strings: Float32Array[];
  dispersion = new Float64Array(MAX_STRINGS * MAX_DISPERSION);
  tune = new Float64Array(MAX_STRINGS);
  loss = new Float64Array(MAX_STRINGS);
  /** 弦に入れる励振（速度波）と、響板に入れる打撃音（力）。 */
  excitation: Float32Array;
  excitationLength = 0;
  excitationPos = 0;
  force: Float32Array;
  forceLength = 0;
  forcePos = 0;
  /** 表示用: 発音から数えた振動の周期数と、次に弦の形を取り出す周期数。 */
  visualPhase = 0;
  visualNext = 0;

  constructor(stringSize: number, excitationSize: number) {
    this.strings = [];
    for (let s = 0; s < MAX_STRINGS; s++) this.strings.push(new Float32Array(stringSize));
    this.excitation = new Float32Array(excitationSize);
    this.force = new Float32Array(excitationSize);
  }

  reset(): void {
    for (const buffer of this.strings) buffer.fill(0);
    this.dispersion.fill(0);
    this.tune.fill(0);
    this.loss.fill(0);
    this.write = 0;
    this.level = 0;
    this.quiet = 0;
    this.visualPhase = 0;
    this.visualNext = 0;
  }
}

const SOUNDBOARD_LINES = 8;
/** 響板の遅延長（48 kHz でのサンプル数）と、左右への出力の符号。 */
const SOUNDBOARD_DELAYS = [149, 211, 263, 293, 347, 401, 461, 523];
const SOUNDBOARD_IN = [1, -1, 1, 1, -1, 1, -1, -1];
const SOUNDBOARD_LEFT = [1, 1, -1, 1, -1, -1, 1, -1];
const SOUNDBOARD_RIGHT = [1, -1, 1, -1, -1, 1, 1, -1];
const SOUNDBOARD_T60 = 0.3;
const SOUNDBOARD_DAMPING = 0.3;

class Soundboard {
  // 駒から響板に渡す高域を緩やかに落とし、打鍵の輪郭は弦の直接音に残す。
  private readonly inputAlpha: number;
  private inputState = 0;
  private lines: Float32Array[] = [];
  private lengths: number[] = [];
  private gains: number[] = [];
  private pos = new Int32Array(SOUNDBOARD_LINES);
  private lowpass = new Float64Array(SOUNDBOARD_LINES);
  private taps = new Float64Array(SOUNDBOARD_LINES);

  constructor(fs: number) {
    this.inputAlpha = 1 - Math.exp((-2 * Math.PI * 1800) / fs);
    for (const base of SOUNDBOARD_DELAYS) {
      const length = Math.max(2, Math.round((base * fs) / 48000)) | 1;
      this.lengths.push(length);
      this.lines.push(new Float32Array(length));
      this.gains.push(10 ** ((-3 * length) / (fs * SOUNDBOARD_T60)));
    }
  }

  process(input: Float32Array, outL: Float32Array, outR: Float32Array, count: number): void {
    const { lines, lengths, gains, pos, lowpass, taps } = this;
    for (let i = 0; i < count; i++) {
      this.inputState += this.inputAlpha * (input[i] - this.inputState);
      const x = this.inputState;
      let sum = 0;
      let l = 0;
      let r = 0;
      for (let j = 0; j < SOUNDBOARD_LINES; j++) {
        const tap = lines[j][pos[j]];
        taps[j] = tap;
        sum += tap;
        l += tap * SOUNDBOARD_LEFT[j];
        r += tap * SOUNDBOARD_RIGHT[j];
      }
      sum *= 2 / SOUNDBOARD_LINES;
      for (let j = 0; j < SOUNDBOARD_LINES; j++) {
        // ハウスホルダー行列で線の間を混ぜ、高域を速く減衰させる。
        const mixed = taps[j] - sum;
        const damped = mixed + (lowpass[j] - mixed) * SOUNDBOARD_DAMPING;
        lowpass[j] = damped;
        // 1e-18 は、無音時に非正規化数で遅くなるのを防ぐため。
        lines[j][pos[j]] = x * SOUNDBOARD_IN[j] + damped * gains[j] + 1e-18;
        if (++pos[j] >= lengths[j]) pos[j] = 0;
      }
      outL[i] = l;
      outR[i] = r;
    }
  }
}

/**
 * ダンパーペダルを踏んだときに共鳴する弦の列。
 * 各弦は損失のある遅延ループで、駒の振動（鳴っている音の合計）を入力にする。
 * 入力はごく弱いので、倍音が弦の振動数と重なったときだけ時間をかけて鳴り出す。
 */
class Resonance {
  private buffers: Float32Array[] = [];
  private pos: Int32Array;
  private tuneCoef: Float64Array;
  private tuneState: Float64Array;
  private lossB0: Float64Array;
  private lossA: Float64Array;
  private lossState: Float64Array;
  private inGain: Float64Array;
  private damperGain: Float64Array;
  private undamped: Uint8Array;
  private quiet = true;
  private readonly hasUndamped: boolean;

  constructor(fs: number, enhanced = false) {
    const keys: number[] = [];
    for (let k = RESONANCE_LOW_KEY; k <= RESONANCE_HIGH_KEY; k++) keys.push(k);
    if (enhanced) {
      for (let k = UNDAMPED_RES_LOW; k <= UNDAMPED_RES_HIGH; k++) keys.push(k);
    }
    this.hasUndamped = enhanced;
    const count = keys.length;
    this.pos = new Int32Array(count);
    this.tuneCoef = new Float64Array(count);
    this.tuneState = new Float64Array(count);
    this.lossB0 = new Float64Array(count);
    this.lossA = new Float64Array(count);
    this.lossState = new Float64Array(count);
    this.inGain = new Float64Array(count);
    this.damperGain = new Float64Array(count);
    this.undamped = new Uint8Array(count);
    for (let i = 0; i < count; i++) {
      const key = keys[i];
      const isUndamped = key >= FIRST_UNDAMPED_KEY;
      this.undamped[i] = isUndamped ? 1 : 0;
      const stretch = enhanced ? interp(key, ENHANCED_STRETCH_CENTS) : 0;
      const f = 440 * 2 ** ((key - 69 + stretch / 100) / 12);
      const w = (2 * Math.PI * f) / fs;
      const a = isUndamped ? -0.15 : -0.25;
      const t60 = isUndamped ? 0.9 : interp(key, [[RESONANCE_LOW_KEY, 5], [RESONANCE_HIGH_KEY, 2]]);
      const gain = 10 ** (-3 / (t60 * f));
      const tuning = tuneString(f, fs, 0, 0, a) ?? { delay: 2, coef: 0 };
      this.buffers.push(new Float32Array(tuning.delay));
      this.tuneCoef[i] = tuning.coef;
      this.lossA[i] = a;
      this.lossB0[i] = Math.min(0.9999 * (1 + a), gain * Math.sqrt(1 + 2 * a * Math.cos(w) + a * a));
      this.inGain[i] = (isUndamped ? UNDAMPED_RES_COUPLING : RESONANCE_COUPLING) / f;
      this.damperGain[i] = isUndamped ? 1 : 10 ** (-3 / (0.25 * f));
    }
  }

  /** input（駒の振動）で弦を鳴らし、出力を out に足す。open はペダルを踏んでいるかどうか。 */
  process(input: Float32Array, out: Float32Array, count: number, open: boolean, activeInput = true): void {
    if (!open && !this.hasUndamped && this.quiet) return;
    if (!open && !activeInput && this.quiet) return;
    let peak = 0;
    for (let s = 0; s < this.buffers.length; s++) {
      const alwaysOpen = this.undamped[s] === 1;
      if (!open && !alwaysOpen && this.quiet) continue;
      const buffer = this.buffers[s];
      const length = buffer.length;
      const c = this.tuneCoef[s];
      const b0 = this.lossB0[s];
      const a = this.lossA[s];
      const isOpen = open || alwaysOpen;
      const feedback = isOpen ? 1 : this.damperGain[s];
      const inGain = isOpen ? this.inGain[s] : 0;
      let pos = this.pos[s];
      let tune = this.tuneState[s];
      let loss = this.lossState[s];
      for (let i = 0; i < count; i++) {
        const x = buffer[pos];
        const tuned = c * x + tune;
        tune = x - c * tuned;
        loss = b0 * tuned - a * loss;
        buffer[pos] = loss * feedback + input[i] * inGain + 1e-18;
        if (++pos >= length) pos = 0;
        out[i] += loss;
      }
      this.pos[s] = pos;
      this.tuneState[s] = tune;
      this.lossState[s] = loss;
      const magnitude = loss < 0 ? -loss : loss;
      if (magnitude > peak) peak = magnitude;
    }
    // ペダルを離したあと十分に小さくなったら、次に踏むまで計算を省く。
    this.quiet = !open && peak < 1e-7;
  }
}

/** 改良版ピアノ用: 響板の温かみと芯を付けるステレオ 2 次ピーキングフィルター。 */
class StereoPeak {
  private readonly b0: number;
  private readonly b1: number;
  private readonly b2: number;
  private readonly a1: number;
  private readonly a2: number;
  private x1L = 0;
  private x2L = 0;
  private y1L = 0;
  private y2L = 0;
  private x1R = 0;
  private x2R = 0;
  private y1R = 0;
  private y2R = 0;

  constructor(fs: number, freq: number, q: number, gainDb: number) {
    const a = 10 ** (gainDb / 40);
    const w = (2 * Math.PI * freq) / fs;
    const cos = Math.cos(w);
    const alpha = Math.sin(w) / (2 * q);
    const a0 = 1 + alpha / a;
    this.b0 = (1 + alpha * a) / a0;
    this.b1 = (-2 * cos) / a0;
    this.b2 = (1 - alpha * a) / a0;
    this.a1 = (-2 * cos) / a0;
    this.a2 = (1 - alpha / a) / a0;
  }

  processL(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1L + this.b2 * this.x2L - this.a1 * this.y1L - this.a2 * this.y2L;
    this.x2L = this.x1L;
    this.x1L = x;
    this.y2L = this.y1L;
    this.y1L = y;
    return y;
  }

  processR(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1R + this.b2 * this.x2R - this.a1 * this.y1R - this.a2 * this.y2R;
    this.x2R = this.x1R;
    this.x1R = x;
    this.y2R = this.y1R;
    this.y1R = y;
    return y;
  }
}

export class PianoEngine implements InstrumentEngine {
  private fs: number;
  private readonly enhanced: boolean;
  private voices: Voice[] = [];
  private params = new Map<number, KeyParams>();
  private partGain = new Map<number, number>();
  /** ダンパーペダルを踏んでいるパート。 */
  private pedals = new Set<number>();
  private scratch: HammerScratch;
  private mask: number;
  private clock = 0;

  private mono = new Float32Array(BLOCK);
  private dryL = new Float32Array(BLOCK);
  private dryR = new Float32Array(BLOCK);
  private board = new Float32Array(BLOCK);
  private wetL = new Float32Array(BLOCK);
  private wetR = new Float32Array(BLOCK);
  private stringOut = new Float64Array(MAX_STRINGS);
  private resonanceIn = new Float32Array(BLOCK);
  private resonanceOut = new Float32Array(BLOCK);
  private resonance: Resonance;
  private soundboard: Soundboard;
  /** 改良版用: 響板の温かみ・芯・高域ロールオフと、木質打鍵音のローパス。 */
  private bodyWarm?: StereoPeak;
  private bodyPresence?: StereoPeak;
  private outLpP = 0;
  private outLpL = 0;
  private outLpR = 0;
  private knockAlpha = 1;
  private knockState = 0;
  /** 直流を取り除くハイパスの状態（左右）。 */
  private hpIn = [0, 0];
  private hpOut = [0, 0];
  private hpCoef: number;
  /** 表示用に弦の形を取り出すパート（null は取り出さない）と、取り出した形。 */
  private visualPart: number | null = null;
  private snapshots: KeyboardSnapshot[] = [];

  constructor(sampleRate: number, enhanced = false) {
    this.fs = sampleRate;
    this.enhanced = enhanced;
    const lowest = 440 * 2 ** ((MIN_KEY - 69) / 12);
    let size = 1024;
    while (size < sampleRate / lowest + 8) size *= 2;
    this.mask = size - 1;
    const maxStrike = enhanced ? 0.14 : STRIKE_POSITION;
    const excitationSize = Math.ceil(HAMMER_MAX_SECONDS * sampleRate) + Math.ceil((maxStrike * sampleRate) / lowest) + 8;
    for (let i = 0; i < MAX_VOICES; i++) this.voices.push(new Voice(size, excitationSize));
    this.scratch = new HammerScratch(sampleRate);
    this.soundboard = new Soundboard(sampleRate);
    this.resonance = new Resonance(sampleRate, enhanced);
    if (enhanced) {
      this.bodyWarm = new StereoPeak(sampleRate, 220, 1.1, 1.8);
      this.bodyPresence = new StereoPeak(sampleRate, 1400, 1.1, 2.0);
      this.outLpP = Math.exp((-2 * Math.PI * 8500) / sampleRate);
      this.knockAlpha = 1 - Math.exp((-2 * Math.PI * 350) / sampleRate);
    }
    this.hpCoef = 1 - (2 * Math.PI * 20) / sampleRate;
    // 分散フィルターの当てはめは重いので、打鍵時ではなく最初にまとめて済ませる。
    for (let key = MIN_KEY; key <= MAX_KEY; key++) this.params.set(key, computeKeyParams(key, sampleRate, enhanced));
  }

  get activeVoices(): number {
    let count = 0;
    for (const v of this.voices) if (v.active) count++;
    return count;
  }

  keyParams(key: number): KeyParams {
    let kp = this.params.get(key);
    if (!kp) {
      kp = computeKeyParams(key, this.fs, this.enhanced);
      this.params.set(key, kp);
    }
    return kp;
  }

  setPartGain(part: number, gain: number): void {
    this.partGain.set(part, gain);
  }

  /** ダンパーペダルを踏む／離す。踏んでいる間は、離鍵しても音が減衰しない。 */
  setPedal(part: number, down: boolean): void {
    if (down) this.pedals.add(part);
    else this.pedals.delete(part);
  }

  noteOn(part: number, key: number, velocity: number): void {
    if (key < MIN_KEY || key > MAX_KEY) return;
    if (velocity <= 0) {
      this.noteOff(part, key);
      return;
    }
    const kp = this.keyParams(key);
    // 鳴っている弦をもう一度打つ場合は、弦の振動を残したまま打撃を加える。
    let voice = this.voices.find((v) => v.active && v.kill === 0 && v.part === part && v.key === key);
    if (!voice) {
      voice = this.allocate();
      voice.reset();
      voice.active = true;
      voice.part = part;
      voice.key = key;
      voice.kp = kp;
    }
    voice.released = false;
    voice.kill = 0;
    voice.quiet = 0;
    voice.age = this.clock++;

    const length = simulateHammer(kp, hammerVelocity(velocity), this.fs, this.scratch, voice.force, this.enhanced);
    voice.forceLength = length;
    voice.forcePos = 0;
    // 打弦点から両側に出た波のうち、アグラフ側は反転して遅れて戻る（打弦点による櫛形特性）。
    const strike = kp.strikeDelay;
    const admittance = 1 / (2 * kp.impedance);
    const total = Math.min(voice.excitation.length, length + strike);
    for (let n = 0; n < total; n++) {
      const direct = n < length ? voice.force[n] : 0;
      const reflected = n >= strike ? voice.force[n - strike] : 0;
      voice.excitation[n] = (direct - reflected) * admittance;
    }
    voice.excitationLength = total;
    voice.excitationPos = 0;
  }

  noteOff(part: number, key: number): void {
    for (const v of this.voices) {
      if (v.active && !v.released && v.part === part && v.key === key) v.released = true;
    }
  }

  /** 鳴っている音をすぐに消し、ペダルも離す。part を省くと全パート。 */
  silence(part?: number): void {
    if (part === undefined) this.pedals.clear();
    else this.pedals.delete(part);
    for (const v of this.voices) {
      if (v.active && v.kill === 0 && (part === undefined || v.part === part)) v.kill = 1;
    }
  }

  visualize(part: number | null): void {
    this.visualPart = part;
    this.snapshots = [];
  }

  drainSnapshots(): KeyboardSnapshot[] | undefined {
    if (this.snapshots.length === 0) return undefined;
    const snapshots = this.snapshots;
    this.snapshots = [];
    return snapshots;
  }

  /**
   * いまの弦の形（変位）を遅延線から求める。遅延線には、打弦点から駒へ向かい、駒とアグラフ（鍵盤側の端）で
   * 反転して打弦点に戻るまでの、弦を 1 往復する速度の波が入っている。
   * 弦の各点では、駒へ向かう波と、駒で反転して戻る波が重なっている。弦の傾きは 2 つの波の差に比例するので、
   * 鍵盤側の端から順に足し合わせると変位になる。振幅は周期で割ってそろえる（弦の速度に比例する大きさ）。
   * 分散・調律・損失のフィルターの中にある波は取り出せないので、駒の側に残るわずかなずれは全体を傾けて消す。
   * 打鍵の直後は、打弦点とアグラフの間の波がまだ遅延線に入っていない（励振にまとめてある）ので、その区間は正確でない。
   */
  private capture(v: Voice, write: number): void {
    const kp = v.kp;
    const mask = this.mask;
    const last = write - 1;
    const shapes: Float32Array[] = [];
    for (let s = 0; s < kp.strings; s++) {
      const buffer = v.strings[s];
      const length = kp.delay[s];
      // 波が弦を 1 往復する時間（サンプル）。遅延線の長さに、フィルターの遅延が加わる。
      const period = this.fs / kp.f0;
      // delay サンプル前に遅延線に入った波。1 周（period）のうち、遅延線の先（フィルターの中）にあるぶんは、
      // 遅延線の最後の値で代える。
      const read = (delay: number): number => {
        const wrapped = Math.min(length - 1, ((delay % period) + period) % period);
        const whole = Math.floor(wrapped);
        const frac = wrapped - whole;
        return buffer[(last - whole) & mask] * (1 - frac) + buffer[(last - Math.min(length - 1, whole + 1)) & mask] * frac;
      };
      // 打弦点の位置（鍵盤側の端から。サンプル）。
      const strike = kp.strikePosition * period;
      const half = period / 2;
      const substeps = Math.max(1, Math.ceil(half / (STRING_POINTS - 1)));
      const h = half / ((STRING_POINTS - 1) * substeps);
      const shape = new Float32Array(STRING_POINTS);
      let y = 0;
      for (let j = 1; j < STRING_POINTS; j++) {
        for (let k = 0; k < substeps; k++) {
          const x = ((j - 1) * substeps + k + 0.5) * h;
          // 駒へ向かう波は x - strike だけ前に、戻る波は period - strike - x だけ前に打弦点を出た。
          y -= (read(period - strike - x) + read(x - strike)) * (h / period);
        }
        shape[j] = y;
      }
      for (let j = 1; j < STRING_POINTS; j++) shape[j] -= (y * j) / (STRING_POINTS - 1);
      shapes.push(shape);
    }
    this.snapshots.push({
      kind: "keyboard",
      part: v.part,
      key: v.key,
      shapes,
      strike: v.age,
      position: kp.strikePosition,
      released: v.released,
    });
  }

  private allocate(): Voice {
    let best: Voice | undefined;
    let bestScore = Infinity;
    for (const v of this.voices) {
      if (!v.active) return v;
      // 消音中、離鍵済み、音の小さいもの、古いものの順に譲る。
      const score = (v.kill > 0 ? 0 : v.released ? 1 : 2) + Math.min(0.9, v.level) + v.age * 1e-9;
      if (score < bestScore) {
        bestScore = score;
        best = v;
      }
    }
    return best!;
  }

  /** outL / outR の [start, end) に出力を書き込む。 */
  process(outL: Float32Array, outR: Float32Array, start: number, end: number): void {
    for (let offset = start; offset < end; offset += BLOCK) {
      this.processBlock(outL, outR, offset, Math.min(BLOCK, end - offset));
    }
  }

  private processBlock(outL: Float32Array, outR: Float32Array, offset: number, count: number): void {
    const { dryL, dryR, board, wetL, wetR, resonanceIn, resonanceOut } = this;
    dryL.fill(0, 0, count);
    dryR.fill(0, 0, count);
    board.fill(0, 0, count);
    resonanceIn.fill(0, 0, count);
    resonanceOut.fill(0, 0, count);
    let anyActive = false;
    for (const v of this.voices) {
      if (v.active) {
        anyActive = true;
        this.renderVoice(v, count);
      }
    }
    this.resonance.process(resonanceIn, resonanceOut, count, this.pedals.size > 0, anyActive);
    for (let i = 0; i < count; i++) {
      const s = resonanceOut[i] * RESONANCE_GAIN;
      dryL[i] += s * Math.SQRT1_2;
      dryR[i] += s * Math.SQRT1_2;
      board[i] += s;
    }
    this.soundboard.process(board, wetL, wetR, count);

    const dryGain = this.enhanced ? ENHANCED_DRY_GAIN : DRY_GAIN;
    const wetGain = this.enhanced ? ENHANCED_WET_GAIN : WET_GAIN;
    const outGain = this.enhanced ? OUTPUT_GAIN * ENHANCED_OUTPUT_SCALE : OUTPUT_GAIN;
    const r = this.hpCoef;
    let inL = this.hpIn[0];
    let inR = this.hpIn[1];
    let hpL = this.hpOut[0];
    let hpR = this.hpOut[1];
    const warm = this.bodyWarm;
    const pres = this.bodyPresence;
    const lpKeep = this.outLpP;
    const lpTake = 1 - lpKeep;
    let lpL = this.outLpL;
    let lpR = this.outLpR;
    for (let i = 0; i < count; i++) {
      let l = (dryL[i] * dryGain + wetL[i] * wetGain) * outGain;
      let rr = (dryR[i] * dryGain + wetR[i] * wetGain) * outGain;
      if (warm && pres) {
        l = pres.processL(warm.processL(l));
        rr = pres.processR(warm.processR(rr));
        lpL = lpTake * l + lpKeep * lpL;
        lpR = lpTake * rr + lpKeep * lpR;
        l = lpL;
        rr = lpR;
      }
      hpL = l - inL + r * hpL;
      hpR = rr - inR + r * hpR;
      inL = l;
      inR = rr;
      outL[offset + i] = hpL;
      outR[offset + i] = hpR;
    }
    this.hpIn[0] = inL;
    this.hpIn[1] = inR;
    this.hpOut[0] = hpL;
    this.hpOut[1] = hpR;
    this.outLpL = lpL;
    this.outLpR = lpR;
  }

  private renderVoice(v: Voice, count: number): void {
    const kp = v.kp;
    const strings = kp.strings;
    const stages = kp.dispersionStages;
    const apCoef = kp.dispersionCoef;
    const coupling = kp.coupling;
    const pedal = this.pedals.has(v.part);
    const damped = v.released && !pedal && kp.damperGain < 1;
    // 改良版: 離鍵時はダンパーフェルトによる高域優先の減衰（damperLossA / damperLossB0）を使う。
    const useFeltDamper = this.enhanced && damped;
    const b0 = useFeltDamper ? kp.damperLossB0 : kp.lossB0;
    const lossA = useFeltDamper ? kp.damperLossA : kp.lossA;
    const feedback = !useFeltDamper && damped ? kp.damperGain : 1;
    const mask = this.mask;
    const { mono, stringOut } = this;
    const { dispersion, tune, loss, excitation } = v;
    let write = v.write;
    let excitationPos = v.excitationPos;
    const excitationLength = v.excitationLength;
    let peak = 0;
    // 表示用: 振動の周期を数えて、弦の形を取り出す瞬間を決める。
    const visual = v.part === this.visualPart;
    const visualCycles = Math.max(1, Math.round(kp.f0 / VISUAL_RATE));
    const visualStep = visualCycles * (1 + VISUAL_SLOW / kp.f0);
    const phaseStep = kp.f0 / this.fs;

    for (let i = 0; i < count; i++) {
      const input = excitationPos < excitationLength ? excitation[excitationPos++] : 0;
      let sum = 0;
      for (let s = 0; s < strings; s++) {
        let x = v.strings[s][(write - kp.delay[s]) & mask];
        const base = s * MAX_DISPERSION;
        for (let k = 0; k < stages; k++) {
          const y = apCoef * x + dispersion[base + k];
          dispersion[base + k] = x - apCoef * y;
          x = y;
        }
        const c = kp.tuneCoef[s];
        const tuned = c * x + tune[s];
        tune[s] = x - c * tuned;
        const out = b0 * tuned - lossA * loss[s];
        loss[s] = out;
        stringOut[s] = out;
        sum += out;
      }
      // 駒は弦の合計に比例して動き、その分だけ各弦の反射が減る。
      const bridge = coupling * sum;
      for (let s = 0; s < strings; s++) v.strings[s][write] = (stringOut[s] - bridge) * feedback + input;
      write = (write + 1) & mask;
      if (visual) {
        v.visualPhase += phaseStep;
        if (v.visualPhase >= v.visualNext) {
          this.capture(v, write);
          v.visualNext = Math.max(v.visualNext, v.visualPhase - visualStep) + visualStep;
        }
      }
      mono[i] = sum;
      const magnitude = sum < 0 ? -sum : sum;
      if (magnitude > peak) peak = magnitude;
    }
    v.write = write;
    v.excitationPos = excitationPos;
    v.level = peak;

    const partGain = this.partGain.get(v.part) ?? 1;
    const gain = kp.outGain * partGain;
    const { dryL, dryR, board, resonanceIn } = this;
    const killStep = v.kill > 0 ? 1 / (KILL_SECONDS * this.fs) : 0;
    let fade = v.kill > 0 ? v.kill : 1;
    let forcePos = v.forcePos;
    const knockGain = this.enhanced ? ENHANCED_KNOCK_GAIN : KNOCK_GAIN;
    const knockAlpha = this.knockAlpha;
    let knockState = this.knockState;
    for (let i = 0; i < count; i++) {
      if (killStep > 0) fade = Math.max(0, fade - killStep);
      let s = mono[i] * gain * fade;
      dryL[i] += s * kp.panL;
      dryR[i] += s * kp.panR;
      if (pedal || this.enhanced) resonanceIn[i] += s;
      if (forcePos < v.forceLength) {
        let knock = v.force[forcePos++] * knockGain * partGain * fade;
        if (this.enhanced) {
          knockState += knockAlpha * (knock - knockState);
          knock = knockState;
        }
        s += knock;
      }
      board[i] += s;
    }
    this.knockState = knockState;
    v.forcePos = forcePos;

    if (killStep > 0) {
      v.kill = fade;
      if (fade <= 0) {
        v.active = false;
        v.kill = 0;
      }
    } else if (excitationPos < excitationLength || peak >= SILENCE) {
      v.quiet = 0;
    } else {
      // 打鍵直後は波が弦を 1 周するまで出力に現れないので、1 周分より長く無音が続いてから解放する。
      v.quiet += count;
      if (v.quiet > kp.delay[0] + 2 * BLOCK) v.active = false;
    }
  }
}
