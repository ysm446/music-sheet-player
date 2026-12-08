/**
 * チェンバロ（ハープシコード）の物理モデル音源（DSP 本体）。
 * Web Audio に依存しないので、AudioWorklet からも Node の検証スクリプトからも使える。
 *
 * 構成:
 * - 弦: デジタルウェーブガイド（損失フィルターと調律用オールパスを入れた遅延ループ）。
 *   1 鍵に 2 本（8 フィートの弦を 2 列）。はじく位置を変え、わずかにずらして調律し、少し遅らせてはじく。
 * - 爪（プレクトラム）: 弦を持ち上げて放す。弦には、はじく位置で決まる幅の矩形の波が入る。
 *   爪の幅のぶんだけ角を丸める（低い音ほど丸く、高い音ほど鋭い）。
 * - ダンパー: 鍵を離すとフェルトが弦に乗って音を止める。そのとき爪が弦をかすめる小さな音も入れる。
 * - 響板: 短い遅延ネットワーク。
 *
 * チェンバロは鍵を押す強さで音量がほとんど変わらない楽器だが、楽譜の強弱が少しは伝わるように、
 * ベロシティで音量をわずかに変える（最弱と最強で約 5 dB）。
 */
import type { InstrumentEngine, KeyboardSnapshot } from "../worklet/messages";

const MAX_VOICES = 40;
const STRINGS = 2;
const MAX_STRINGS = 3;

/**
 * 表示用の状態の取り出し。振動は速すぎて見えないので、周期に合わせて少しずつずらした瞬間を取り出し、
 * ゆっくり動いて見えるようにする（ストロボ）。
 * 1 秒におよそ VISUAL_RATE 回取り出し、見かけ上 1 秒に VISUAL_SLOW 周期ぶん進める。
 */
const VISUAL_RATE = 30;
const VISUAL_SLOW = 1;
/** 弦の形を何点で取り出すか。 */
const STRING_POINTS = 64;
/** 発音できる範囲。楽器の音域はおよそ F1（29）〜F6（89）。 */
const MIN_KEY = 24;
const MAX_KEY = 96;
const BLOCK = 128;
/** これより小さくなった音は止める。 */
const SILENCE = 2e-5;
const KILL_SECONDS = 0.015;

const OUTPUT_GAIN = 0.4;
const DRY_GAIN = 0.8;
const WET_GAIN = 0.06;
/** 出力の高域を持ち上げる量（0〜1）。響板は高い倍音ほどよく放射する。 */
const BRIGHTNESS = 0.75;
/** 2 本目の弦を、1 本目より遅らせてはじく時間（秒）。 */
const STAGGER = 0.006;
/** 2 本目の弦の調律のずれ（セント）。 */
const DETUNE_CENTS = 1.5;
/** 鍵を離してから、ダンパーで音が消えるまでの時間（秒）。 */
const DAMPER_T60 = 0.07;
/** 鍵を離すときに爪が弦をかすめる強さ（はじくときの強さに対する比）。 */
const RELEASE_PLUCK = 0.02;
/** 改良版チェンバロ（harpsichord2）の設定: 8'×2 + 4'×1、木製アクション音、響板の胴鳴り、フェルトダンパー。 */
const ENHANCED_DRY_GAIN = 0.62;
const ENHANCED_WET_GAIN = 0.11;
const ENHANCED_BRIGHTNESS = 0.55;
const ENHANCED_OUTPUT_SCALE = 0.56;
const ENHANCED_FOUR_FOOT_GAIN = 0.42;
const ENHANCED_PLUCK_CLICK_GAIN = 0.055;
const ENHANCED_JACK_DROP_GAIN = 0.045;

/** 鍵ごとの個体差に使う、再現性のある擬似乱数（0〜1）。 */
function keyNoise(key: number, salt: number): number {
  const x = Math.sin(key * 12.9898 + salt * 78.233) * 43758.5453;
  return x - Math.floor(x);
}

type Points = ReadonlyArray<readonly [number, number]>;

function interp(x: number, points: Points): number {
  if (x <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i++) {
    if (x <= points[i][0]) {
      const [x0, y0] = points[i - 1];
      const [x1, y1] = points[i];
      return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
    }
  }
  return points[points.length - 1][1];
}

/** 1 次ローパス (1 - p) / (1 - p z^-1) の、角周波数 w での位相遅延（サンプル）と振幅。 */
function lowpassDelay(p: number, w: number): number {
  return Math.atan2(p * Math.sin(w), 1 - p * Math.cos(w)) / w;
}
function lowpassGain(p: number, w: number): number {
  return (1 - p) / Math.sqrt(1 - 2 * p * Math.cos(w) + p * p);
}
/** 1 次オールパス (a + z^-1) / (1 + a z^-1) の、角周波数 w での位相遅延（サンプル）。 */
function allpassDelay(a: number, w: number): number {
  const s = Math.sin(w);
  const c = Math.cos(w);
  return (Math.atan2(s, a + c) - Math.atan2(a * s, 1 + a * c)) / w;
}

/** 1 本の弦の設定。 */
export interface StringParams {
  /** 遅延ループの整数部分（サンプル）。 */
  delay: number;
  /** 調律用オールパスの係数。 */
  allpass: number;
  lossB0: number;
  lossP: number;
  /** 改良版用: 離鍵時（フェルト接触中）の高域優先ダンパー係数。 */
  damperB0: number;
  damperP: number;
  /** この弦の音量倍率（4 フィート弦は控えめに鳴らす）。 */
  gain: number;
  /** 基音 f0 に対する周波数比（8' は約 1、4' は約 2）。 */
  freqRatio: number;
  /** はじく位置（弦長に対する比）。 */
  pluck: number;
}

export interface KeyParams {
  f0: number;
  strings: StringParams[];
  /** 爪の幅による角の丸め（サンプル）。 */
  width: number;
  /** ダンパーが乗っている間、弦を 1 往復するごとに掛ける係数。 */
  damper: number;
  outGain: number;
  pan: number;
}

/** 基音の響きの長さ（-60 dB までの秒）。 */
const T60: Points = [[29, 9], [48, 7], [60, 5.5], [72, 4], [89, 2.5]];
/** 高い倍音の減衰の速さ: 4 kHz の成分が、基音より 1 秒あたり何 dB 多く減衰するか。 */
const HIGH_DECAY: Points = [[29, 40], [60, 50], [89, 70]];
const HIGH_DECAY_FREQ = 4000;
/** 1 本目の弦をはじく位置。爪の位置は弦の長さほどには変わらないので、高い音ほど弦の中央寄りになる。 */
const PLUCK_POSITION: Points = [[29, 0.07], [60, 0.12], [89, 0.24]];
/** 爪の幅による角の丸め（秒）。 */
const PLUCK_WIDTH: Points = [[29, 0.0003], [60, 0.00014], [89, 0.00007]];
/** 音域ごとの音量バランスの補正（出力を測って調整した値）。 */
const OUT_GAIN: Points = [[24, 1], [96, 1]];

export function computeKeyParams(key: number, fs: number, enhanced = false): KeyParams {
  const f0 = 440 * 2 ** ((key - 69) / 12);
  const t60 = interp(key, T60);
  const count = enhanced ? MAX_STRINGS : STRINGS;
  const strings: StringParams[] = [];
  for (let i = 0; i < count; i++) {
    const isFourFoot = i === 2;
    const detune =
      i === 0
        ? 0
        : isFourFoot
          ? (keyNoise(key, 3) - 0.5) * 2.4
          : enhanced
            ? 1.0 + 1.2 * keyNoise(key, 1)
            : i * DETUNE_CENTS;
    const freqRatio = (isFourFoot ? 2 : 1) * 2 ** (detune / 1200);
    const freq = f0 * freqRatio;
    const w = (2 * Math.PI * freq) / fs;
    const strT60 = isFourFoot ? t60 * 0.65 : t60;
    // 基音の 1 往復あたりの減衰が t60 に合うように、損失フィルターの直流の利得を決める。
    const perPeriod = 10 ** (-3 / (strT60 * freq));
    // 高い音では、損失フィルターだけで基音が減衰しすぎないように極を小さくする
    // （基音の減衰のうち、フィルターの高域落ちによるぶんを半分までにする）。
    // 損失フィルターの極は、4 kHz の減衰の速さから決める（1 往復あたりの減衰は、高い音ほど小さくする）。
    const highGain = 10 ** (-interp(key, HIGH_DECAY) / freq / 20);
    const highW = (2 * Math.PI * HIGH_DECAY_FREQ) / fs;
    let poleLo = 0;
    let poleHi = 0.9;
    for (let n = 0; n < 40; n++) {
      const mid = (poleLo + poleHi) / 2;
      if (lowpassGain(mid, highW) > highGain) poleLo = mid;
      else poleHi = mid;
    }
    let pole = (poleLo + poleHi) / 2;
    while (lowpassGain(pole, w) < Math.sqrt(perPeriod)) pole *= 0.9;
    const dc = perPeriod / lowpassGain(pole, w);
    // 遅延ループ全体（遅延線 + 損失フィルター + オールパス）で 1 周期になるようにする。
    const total = fs / freq - lowpassDelay(pole, w);
    const delay = Math.max(2, Math.floor(total - 0.3));
    const target = total - delay;
    // オールパスの位相遅延が基音で target になる係数を、二分法で求める。
    let lo = -0.6;
    let hi = 0.7;
    for (let n = 0; n < 40; n++) {
      const mid = (lo + hi) / 2;
      if (allpassDelay(mid, w) > target) lo = mid;
      else hi = mid;
    }
    const strDamper = 10 ** (-3 / (DAMPER_T60 * freq));
    const damperP = Math.min(0.92, pole + 0.35);
    const damperB0 = strDamper * (1 - damperP);
    const pluckMul = i === 0 ? 1 : isFourFoot ? 1.25 : 1.6;
    strings.push({
      delay,
      allpass: (lo + hi) / 2,
      lossB0: dc * (1 - pole),
      lossP: pole,
      damperB0,
      damperP,
      gain: isFourFoot ? ENHANCED_FOUR_FOOT_GAIN : 1,
      freqRatio,
      // 2 本目は 1 本目より弦の中央寄りをはじく（音が丸い）。
      pluck: Math.min(0.42, interp(key, PLUCK_POSITION) * pluckMul),
    });
  }
  return {
    f0,
    strings,
    width: Math.max(1, interp(key, PLUCK_WIDTH) * fs),
    damper: 10 ** (-3 / (DAMPER_T60 * f0)),
    outGain: interp(key, OUT_GAIN),
    // 低い音を左、高い音を右に少し寄せる（奏者から見た並び）。
    pan: Math.min(0.5, Math.max(-0.5, (key - 60) / 60)),
  };
}

/** ベロシティから、はじく強さを求める。チェンバロは強さがほとんど変わらないので、幅を狭くしてある。 */
export function pluckAmplitude(velocity: number): number {
  const v = Math.min(127, Math.max(1, velocity)) / 127;
  return 0.55 + 0.45 * v;
}

class Voice {
  active = false;
  part = 0;
  key = 0;
  released = false;
  /** 0 より大きい間は強制的に消音中（1 → 0 に下がる）。 */
  kill = 0;
  age = 0;
  kp!: KeyParams;
  amplitude = 0;
  /** 2 本目の弦（8' 副弦）と 3 本目の弦（改良版の 4' 弦）をはじくまでの残りサンプル数。 */
  stagger = 0;
  staggerFour = 0;
  /** 無音が続いているサンプル数。 */
  quiet = 0;
  buffers: Float32Array[] = [];
  write = 0;
  loss = new Float64Array(MAX_STRINGS);
  apIn = new Float64Array(MAX_STRINGS);
  apOut = new Float64Array(MAX_STRINGS);
  /** 表示用: 発音から数えた振動の周期数と、次に弦の形を取り出す周期数。 */
  visualPhase = 0;
  visualNext = 0;

  constructor(size: number, strings: number) {
    for (let i = 0; i < strings; i++) this.buffers.push(new Float32Array(size));
  }

  reset(): void {
    for (const b of this.buffers) b.fill(0);
    this.write = 0;
    this.stagger = 0;
    this.staggerFour = 0;
    this.loss.fill(0);
    this.apIn.fill(0);
    this.apOut.fill(0);
    this.quiet = 0;
    this.visualPhase = 0;
    this.visualNext = 0;
  }
}

/** 改良版チェンバロ用: 爪のはじきクリックや木製ジャック落下音を作る 2 次共振フィルター。 */
class ActionResonator {
  private readonly b0: number;
  private readonly a1: number;
  private readonly a2: number;
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;
  private pending = 0;

  constructor(fs: number, freq: number, q: number) {
    const w = (2 * Math.PI * freq) / fs;
    const alpha = Math.sin(w) / (2 * q);
    this.b0 = alpha / (1 + alpha);
    this.a1 = (-2 * Math.cos(w)) / (1 + alpha);
    this.a2 = (1 - alpha) / (1 + alpha);
  }

  trigger(impulse: number): void {
    this.pending += impulse;
  }

  processAdd(out: Float32Array, count: number): void {
    const { b0, a1, a2 } = this;
    let x1 = this.x1;
    let x2 = this.x2;
    let y1 = this.y1;
    let y2 = this.y2;
    let pending = this.pending;
    this.pending = 0;
    for (let i = 0; i < count; i++) {
      const x = pending + 1e-18;
      pending = 0;
      const y = b0 * (x - x2) - a1 * y1 - a2 * y2;
      x2 = x1;
      x1 = x;
      y2 = y1;
      y1 = y;
      out[i] += y;
    }
    this.x1 = x1;
    this.x2 = x2;
    this.y1 = y1;
    this.y2 = y2;
  }
}

/** 改良版チェンバロ用: 響板の胴鳴りときらめきを整えるステレオ 2 次ピーキングフィルター。 */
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

const SOUNDBOARD_LINES = 6;
/** 響板の遅延長（48 kHz でのサンプル数）と、入力・左右への出力の符号。 */
const SOUNDBOARD_DELAYS = [113, 173, 229, 281, 349, 419];
const SOUNDBOARD_IN = [1, -1, 1, -1, 1, -1];
const SOUNDBOARD_LEFT = [1, 1, -1, -1, 1, -1];
const SOUNDBOARD_RIGHT = [1, -1, 1, -1, -1, 1];
const SOUNDBOARD_T60 = 0.45;
const SOUNDBOARD_DAMPING = 0.2;

class Soundboard {
  private lines: Float32Array[] = [];
  private lengths: number[] = [];
  private gains: number[] = [];
  private pos = new Int32Array(SOUNDBOARD_LINES);
  private lowpass = new Float64Array(SOUNDBOARD_LINES);
  private taps = new Float64Array(SOUNDBOARD_LINES);

  constructor(fs: number) {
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
      const x = input[i];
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

export class HarpsichordEngine implements InstrumentEngine {
  private fs: number;
  private readonly enhanced: boolean;
  private voices: Voice[] = [];
  private params = new Map<number, KeyParams>();
  private partGain = new Map<number, number>();
  private mask: number;
  private clock = 0;

  private dryL = new Float32Array(BLOCK);
  private dryR = new Float32Array(BLOCK);
  private board = new Float32Array(BLOCK);
  private wetL = new Float32Array(BLOCK);
  private wetR = new Float32Array(BLOCK);
  private soundboard: Soundboard;
  /** 改良版用: 爪クリック・ジャック落下音の共振器と、響板ボディ EQ・高域ローパス。 */
  private pluckClick?: ActionResonator;
  private jackDrop?: ActionResonator;
  private bodyWarm?: StereoPeak;
  private bodySparkle?: StereoPeak;
  private outLpP = 0;
  private outLpL = 0;
  private outLpR = 0;
  /** 高域を持ち上げるフィルターと、直流を取り除くハイパスの状態（左右）。 */
  private tiltIn = [0, 0];
  private hpIn = [0, 0];
  private hpOut = [0, 0];
  private hpCoef: number;
  /** 音が鳴っていない状態が続いているサンプル数。 */
  private idle = 0;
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
    const strings = enhanced ? MAX_STRINGS : STRINGS;
    for (let i = 0; i < MAX_VOICES; i++) this.voices.push(new Voice(size, strings));
    this.soundboard = new Soundboard(sampleRate);
    if (enhanced) {
      this.pluckClick = new ActionResonator(sampleRate, 3400, 2.5);
      this.jackDrop = new ActionResonator(sampleRate, 320, 3.0);
      this.bodyWarm = new StereoPeak(sampleRate, 240, 1.3, 2.4);
      this.bodySparkle = new StereoPeak(sampleRate, 2400, 1.4, 1.8);
      this.outLpP = Math.exp((-2 * Math.PI * 9500) / sampleRate);
    }
    this.hpCoef = 1 - (2 * Math.PI * 25) / sampleRate;
    for (let key = MIN_KEY; key <= MAX_KEY; key++) this.params.set(key, computeKeyParams(key, sampleRate, enhanced));
  }

  /** 検証用: 鍵の設定を返す。 */
  keyParams(key: number): KeyParams | undefined {
    return this.params.get(key);
  }

  get activeVoices(): number {
    return this.voices.reduce((n, v) => n + (v.active ? 1 : 0), 0);
  }

  setPartGain(part: number, gain: number): void {
    this.partGain.set(part, gain);
  }

  /** チェンバロにダンパーペダルはない。 */
  setPedal(): void {}

  noteOn(part: number, key: number, velocity: number): void {
    const kp = this.params.get(key);
    if (!kp) return;
    if (velocity <= 0) {
      this.noteOff(part, key);
      return;
    }
    // 同じ鍵を弾き直すときは、前の音をダンパーで止めてから、新しくはじく。
    this.noteOff(part, key);
    const voice = this.allocate();
    voice.reset();
    voice.active = true;
    voice.part = part;
    voice.key = key;
    voice.kp = kp;
    voice.released = false;
    voice.kill = 0;
    voice.age = this.clock++;
    voice.amplitude = pluckAmplitude(velocity);
    this.pluck(voice, 0, voice.amplitude);
    if (this.enhanced) {
      const n2 = 0.75 + 0.5 * keyNoise(key, 2);
      const n4 = 0.75 + 0.5 * keyNoise(key, 4);
      voice.stagger = Math.max(1, Math.round(STAGGER * n2 * this.fs));
      voice.staggerFour = Math.max(1, Math.round(0.0032 * n4 * this.fs));
      const partGain = this.partGain.get(part) ?? 1;
      const jitter = 0.85 + 0.3 * keyNoise(key, this.clock & 31);
      this.pluckClick?.trigger(voice.amplitude * partGain * ENHANCED_PLUCK_CLICK_GAIN * jitter);
    } else {
      voice.stagger = Math.max(1, Math.round(STAGGER * this.fs));
    }
  }

  noteOff(part: number, key: number): void {
    for (const v of this.voices) {
      if (v.active && !v.released && v.part === part && v.key === key) {
        v.released = true;
        // まだはじいていない弦は、はじかない。
        v.stagger = 0;
        v.staggerFour = 0;
        // 爪が戻るときに弦をかすめる。改良版は木製ジャックの落下音も響板に入れる。
        this.pluck(v, 0, -v.amplitude * RELEASE_PLUCK);
        if (this.enhanced) {
          const partGain = this.partGain.get(part) ?? 1;
          const jitter = 0.85 + 0.3 * keyNoise(key, (this.clock + key) & 31);
          this.jackDrop?.trigger(v.amplitude * partGain * ENHANCED_JACK_DROP_GAIN * jitter);
        }
      }
    }
  }

  silence(part?: number): void {
    for (const v of this.voices) {
      if (v.active && v.kill === 0 && (part === undefined || v.part === part)) v.kill = 1;
    }
  }

  /**
   * 弦をはじく。爪で持ち上げた弦を放すと、はじいた位置で決まる幅の矩形の波が弦を往復する。
   * これを、これから読み出される 1 周期ぶんの遅延線に足し込む。
   */
  private pluck(voice: Voice, index: number, amplitude: number): void {
    const sp = voice.kp.strings[index];
    const buffer = voice.buffers[index];
    const length = sp.delay;
    const pulse = sp.pluck * length;
    const width = Math.min(voice.kp.width, pulse / 2);
    // 角を丸めた矩形（0 → 1 → 0）。平均を引いて、直流が弦に残らないようにする。
    const step = (x: number): number => (x <= 0 ? 0 : x >= 1 ? 1 : 0.5 - 0.5 * Math.cos(Math.PI * x));
    for (let i = 0; i < length; i++) {
      const shape = step((i + 0.5) / width) - step((i + 0.5 - pulse) / width) - sp.pluck;
      buffer[(voice.write - length + i) & this.mask] += amplitude * shape;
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
   * いまの弦の形（変位）を遅延線から求める。遅延線には、弦を 1 往復する波（弦の傾き）が入っている。
   * 弦の各点では、行きの波と帰りの波が重なっているので、2 つを足した傾きを端から順に足し合わせると変位になる。
   * はじいた瞬間に波の中心がある位置を弦の端（鍵盤側）とすると、はじいた位置を頂点とする三角形から始まる。
   * 損失フィルターとオールパスの中にある波は取り出せないので、駒の側に残るわずかなずれは全体を傾けて消す。
   */
  private capture(v: Voice, write: number): void {
    const mask = this.mask;
    const last = write - 1;
    const shapes: Float32Array[] = [];
    for (let s = 0; s < v.kp.strings.length; s++) {
      const shape = new Float32Array(STRING_POINTS);
      shapes.push(shape);
      const sp = v.kp.strings[s];
      const buffer = v.buffers[s];
      const length = sp.delay;
      // 波が弦を 1 往復する時間（サンプル）。遅延線の長さに、フィルターの遅延が加わる。
      const period = this.fs / (v.kp.f0 * sp.freqRatio);
      // delay サンプル前に遅延線に入った波。1 周（period）のうち、遅延線の先（フィルターの中）にあるぶんは、
      // 遅延線の最後の値で代える。
      const read = (delay: number): number => {
        const wrapped = Math.min(length - 1, ((delay % period) + period) % period);
        const whole = Math.floor(wrapped);
        const frac = wrapped - whole;
        return buffer[(last - whole) & mask] * (1 - frac) + buffer[(last - Math.min(length - 1, whole + 1)) & mask] * frac;
      };
      // はじいた瞬間に、波（はじく位置で決まる幅 pulse の矩形。角を丸めたぶんだけ中心が後ろにずれている）の
      // 中心がある位置を、弦の端（鍵盤側）とする。
      const pulse = sp.pluck * length;
      const origin = length - 1 - (pulse + Math.min(v.kp.width, pulse / 2)) / 2;
      const half = period / 2;
      const substeps = Math.max(1, Math.ceil(half / (STRING_POINTS - 1)));
      const h = half / ((STRING_POINTS - 1) * substeps);
      let y = 0;
      for (let j = 1; j < STRING_POINTS; j++) {
        for (let k = 0; k < substeps; k++) {
          const x = ((j - 1) * substeps + k + 0.5) * h;
          y += (read(origin + x) + read(origin - x)) * (h / half);
        }
        shape[j] = y;
      }
      for (let j = 1; j < STRING_POINTS; j++) shape[j] -= (y * j) / (STRING_POINTS - 1);
    }
    this.snapshots.push({
      kind: "keyboard",
      part: v.part,
      key: v.key,
      shapes,
      strike: v.age,
      position: v.kp.strings[0].pluck,
      released: v.released,
    });
  }

  private allocate(): Voice {
    let best: Voice | undefined;
    let bestScore = Infinity;
    for (const v of this.voices) {
      if (!v.active) return v;
      // 消音中、離鍵済み、古いものの順に譲る。
      const score = (v.kill > 0 ? 0 : v.released ? 1 : 2) + v.age * 1e-9;
      if (score < bestScore) {
        bestScore = score;
        best = v;
      }
    }
    return best!;
  }

  process(outL: Float32Array, outR: Float32Array, start: number, end: number): void {
    for (let offset = start; offset < end; offset += BLOCK) {
      this.processBlock(outL, outR, offset, Math.min(BLOCK, end - offset));
    }
  }

  private processBlock(outL: Float32Array, outR: Float32Array, offset: number, count: number): void {
    // 鳴っている音がなく、響板の響きも消えたあとは計算を省く。
    if (this.voices.some((v) => v.active)) {
      this.idle = 0;
    } else if (this.idle > 2 * this.fs) {
      outL.fill(0, offset, offset + count);
      outR.fill(0, offset, offset + count);
      return;
    } else {
      this.idle += count;
    }

    const { dryL, dryR, board, wetL, wetR, tiltIn, hpIn, hpOut } = this;
    dryL.fill(0, 0, count);
    dryR.fill(0, 0, count);
    board.fill(0, 0, count);
    for (const v of this.voices) if (v.active) this.renderVoice(v, count);
    if (this.enhanced) {
      this.pluckClick?.processAdd(board, count);
      this.jackDrop?.processAdd(board, count);
    }
    this.soundboard.process(board, wetL, wetR, count);

    const hp = this.hpCoef;
    const dryGain = this.enhanced ? ENHANCED_DRY_GAIN : DRY_GAIN;
    const wetGain = this.enhanced ? ENHANCED_WET_GAIN : WET_GAIN;
    const brightness = this.enhanced ? ENHANCED_BRIGHTNESS : BRIGHTNESS;
    const outGain = this.enhanced ? OUTPUT_GAIN * ENHANCED_OUTPUT_SCALE : OUTPUT_GAIN;
    const warm = this.bodyWarm;
    const sparkle = this.bodySparkle;
    const lpKeep = this.outLpP;
    const lpTake = 1 - lpKeep;
    let lpL = this.outLpL;
    let lpR = this.outLpR;
    for (let i = 0; i < count; i++) {
      const l = dryL[i] * dryGain + wetL[i] * wetGain;
      const r = dryR[i] * dryGain + wetR[i] * wetGain;
      // 高域を持ち上げる。
      let tl = l - brightness * tiltIn[0];
      let tr = r - brightness * tiltIn[1];
      tiltIn[0] = l;
      tiltIn[1] = r;
      if (warm && sparkle) {
        tl = sparkle.processL(warm.processL(tl));
        tr = sparkle.processR(warm.processR(tr));
        lpL = lpTake * tl + lpKeep * lpL;
        lpR = lpTake * tr + lpKeep * lpR;
        tl = lpL;
        tr = lpR;
      }
      // 直流を取り除く。
      hpOut[0] = tl - hpIn[0] + hp * hpOut[0];
      hpOut[1] = tr - hpIn[1] + hp * hpOut[1];
      hpIn[0] = tl;
      hpIn[1] = tr;
      outL[offset + i] = hpOut[0] * outGain;
      outR[offset + i] = hpOut[1] * outGain;
    }
    this.outLpL = lpL;
    this.outLpR = lpR;
  }

  private renderVoice(v: Voice, count: number): void {
    const kp = v.kp;
    const mask = this.mask;
    const { dryL, dryR, board } = this;
    const gain = kp.outGain * (this.partGain.get(v.part) ?? 1);
    const gainL = gain * (1 - kp.pan) * 0.5;
    const gainR = gain * (1 + kp.pan) * 0.5;
    const killStep = v.kill > 0 ? 1 / (KILL_SECONDS * this.fs) : 0;
    let fade = v.kill > 0 ? v.kill : 1;
    let peak = 0;
    let write = v.write;
    // 表示用: 振動の周期を数えて、弦の形を取り出す瞬間を決める。
    const visual = v.part === this.visualPart;
    const visualCycles = Math.max(1, Math.round(kp.f0 / VISUAL_RATE));
    const visualStep = visualCycles * (1 + VISUAL_SLOW / kp.f0);
    const phaseStep = kp.f0 / this.fs;

    const stringCount = kp.strings.length;
    const enhanced = this.enhanced;
    for (let i = 0; i < count; i++) {
      if (v.stagger > 0 && --v.stagger === 0) {
        v.write = write;
        this.pluck(v, 1, v.amplitude);
      }
      if (v.staggerFour > 0 && --v.staggerFour === 0) {
        v.write = write;
        this.pluck(v, 2, v.amplitude);
      }
      const useFeltDamper = enhanced && v.released;
      const damper = !useFeltDamper && v.released ? kp.damper : 1;
      let sum = 0;
      for (let s = 0; s < stringCount; s++) {
        const sp = kp.strings[s];
        const buffer = v.buffers[s];
        const read = buffer[(write - sp.delay) & mask];
        // 損失フィルター → 調律用オールパス。改良版は離鍵時に高域優先のフェルトダンパーを使う。
        const lossB0 = useFeltDamper ? sp.damperB0 : sp.lossB0;
        const lossP = useFeltDamper ? sp.damperP : sp.lossP;
        const loss = lossB0 * read + lossP * v.loss[s];
        v.loss[s] = loss;
        const out = sp.allpass * loss + v.apIn[s] - sp.allpass * v.apOut[s];
        v.apIn[s] = loss;
        v.apOut[s] = out;
        buffer[write] = out * damper + 1e-18;
        sum += read * sp.gain;
      }
      write = (write + 1) & mask;
      if (visual) {
        v.visualPhase += phaseStep;
        if (v.visualPhase >= v.visualNext) {
          this.capture(v, write);
          v.visualNext = Math.max(v.visualNext, v.visualPhase - visualStep) + visualStep;
        }
      }
      if (killStep > 0) fade = Math.max(0, fade - killStep);
      const x = sum * fade;
      const a = x < 0 ? -x : x;
      if (a > peak) peak = a;
      dryL[i] += x * gainL;
      dryR[i] += x * gainR;
      board[i] += x * gain;
    }
    v.write = write;

    if (killStep > 0) {
      v.kill = fade;
      if (fade <= 0) {
        v.active = false;
        v.kill = 0;
      }
      return;
    }
    // 無音が 1 周期より長く続いたら止める（はじく前の弦を待つ間は止めない）。
    if (peak < SILENCE && v.stagger === 0 && v.staggerFour === 0) {
      v.quiet += count;
      if (v.quiet > kp.strings[0].delay + BLOCK) v.active = false;
    } else {
      v.quiet = 0;
    }
  }
}
