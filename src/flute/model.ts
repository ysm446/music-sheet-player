/**
 * フルートの物理モデル音源（DSP 本体）。
 * Web Audio に依存しないので、AudioWorklet からも Node の検証スクリプトからも使える。
 *
 * 構成:
 * - 管: デジタルウェーブガイド（遅延線）。両端が開いた管で、端での反射に高域の損失を入れる。
 * - ジェット: 唇から出た息の流れが歌口の縁に届くまでの遅れ（遅延線）と、縁で管の内外に振り分けられる
 *   ときの非線形（3 次式）。管から戻ってきた波が息の流れを揺らし、振動が続く。
 * - 息: 息の圧力に、息の雑音を混ぜる。吹き始めは圧力を立ち上げ、離すと下げる。
 * - ビブラート: 長い音で、管の長さ（音程）と音量をわずかに揺らす。
 *
 * このモデルは、息の圧力を変えても音量と音色がほとんど変わらない（振動の大きさが非線形で決まるため）。
 * そこで、強弱は出力の音量と音色のローパスで付け、弱い音ほど暗くする。
 * また、非線形が対称に近く奇数倍音ばかりが出るので、出力に 2 乗の成分を足して偶数倍音を補う。
 * 非線形で高い倍音が出るので、出力の 2 倍のサンプリング周波数で計算する。
 */
import type { FluteSnapshot, InstrumentEngine } from "../worklet/messages";

const OVERSAMPLE = 2;
const MAX_VOICES = 8;
/** 発音できる範囲。フルートは C4（60）〜C7（96）、ピッコロはその 1 オクターブ上まで。 */
const MIN_KEY = 48;
const MAX_KEY = 108;
const BLOCK = 128;
/** これより小さくなった音は止める。 */
const SILENCE = 1e-4;
const KILL_SECONDS = 0.015;

/** ジェットの遅れ（管の往復時間に対する比）。0.5 で基音が鳴る。 */
const JET_RATIO = 0.5;
/** 管から戻った波が、息の流れを揺らす強さ。 */
const JET_REFLECTION = 0.5;
/** 管の端で反射して戻る割合。 */
const END_REFLECTION = 0.7;
/**
 * 管の端の反射に入れるローパスの遮断周波数（基音の何倍か）。
 * 音の高さに合わせて下げないと、低い音が上の倍音（高い音域）に飛んでしまう。
 */
const LOSS_RATIO = 3;
/** 息の雑音の強さ（息の圧力に対する比）。 */
const BREATH_NOISE = 0.035;
/** 息を止める速さ（秒）。 */
const RELEASE_TIME = 0.025;
/** 出力に足す 2 乗の成分の量。偶数倍音（とくに 2 倍音）を補う。 */
const EVEN_HARMONICS = 0.22;

/** ビブラートの速さ（Hz）、始まるまでの時間と深さが最大になるまでの時間（秒）、音程と音量の揺れの深さ。 */
const VIBRATO_RATE = 5.2;
const VIBRATO_DELAY = 0.25;
const VIBRATO_RAMP = 0.4;
const VIBRATO_PITCH = 0.0025;
const VIBRATO_GAIN = 0.07;

/**
 * 同じ音を吹き直すとき（同じ音の連打）の、音の区切り（タンギング）。
 * 管は鳴らしたまま、音量を短い間だけ RETONGUE_LEVEL まで下げて戻す。
 */
const RETONGUE_LEVEL = 0.4;
const RETONGUE_HOLD = 0.012;
const RETONGUE_FALL = 0.004;
const RETONGUE_RISE = 0.012;

const OUTPUT_GAIN = 0.05;

/**
 * 表示用の状態の取り出し。振動は速すぎて見えないので、周期に合わせて少しずつずらした瞬間を取り出し、
 * ゆっくり動いて見えるようにする（ストロボ）。
 * 1 秒におよそ VISUAL_RATE 回取り出し、見かけ上 1 秒に VISUAL_SLOW 周期ぶん進める。
 */
const VISUAL_RATE = 30;
const VISUAL_SLOW = 1;
/** 管から戻る波が負から正に変わる瞬間に、周期の数え方を実際の振動へ寄せる強さ（音程のわずかなずれで見かけの速さが変わらないように）。 */
const VISUAL_LOCK = 0.1;
/** 管の中の圧力を何点で取り出すか。 */
const PRESSURE_POINTS = 96;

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

/**
 * 調律の補正: 管の遅延を「1 周期の何倍」にすると、その音程で鳴るか。
 * 鳴る音程は、反射のローパスやジェットの遅れでわずかにずれるので、鍵ごとに実際に鳴らして測った値を使う
 * （値を変えたら測り直す）。
 */
const TUNING: Points = [
  [48, 0.9828], [51, 0.98], [54, 0.9771], [57, 0.975], [60, 0.9735], [63, 0.9718], [66, 0.9708],
  [69, 0.9699], [72, 0.969], [75, 0.9689], [78, 0.9686], [81, 0.9686], [84, 0.969], [87, 0.9691],
  [90, 0.9696], [93, 0.9704], [96, 0.9712], [99, 0.9725], [102, 0.9739], [105, 0.9747], [108, 0.9772],
];
/** 音域ごとの音量バランスの補正（出力を測って調整した値）。 */
const OUT_GAIN: Points = [[48, 1], [108, 1]];

export interface KeyParams {
  f0: number;
  /** 管とジェットの遅延（サンプル。小数）。 */
  bore: number;
  jet: number;
  /** 反射のローパスの極。 */
  pole: number;
  outGain: number;
}

export function computeKeyParams(key: number, fs: number, tuning: number = interp(key, TUNING)): KeyParams {
  const f0 = 440 * 2 ** ((key - 69) / 12);
  const bore = (fs / f0) * tuning;
  return {
    f0,
    bore,
    jet: bore * JET_RATIO,
    pole: Math.exp((-2 * Math.PI * LOSS_RATIO * f0) / fs),
    outGain: interp(key, OUT_GAIN),
  };
}

/** ベロシティから息の圧力を求める。この範囲を外れると鳴らなかったり、上の音域に飛んだりする。 */
export function breathPressure(velocity: number): number {
  const v = Math.min(127, Math.max(1, velocity)) / 127;
  return 1 + 0.25 * v;
}

/** ベロシティから出力の音量を求める。 */
export function loudness(velocity: number): number {
  const v = Math.min(127, Math.max(1, velocity)) / 127;
  return v ** 1.5;
}

/** 音色のローパスの遮断周波数（Hz）。強く吹くほど明るい。基音より下には下げない。 */
export function toneCutoff(velocity: number, f0: number): number {
  const v = Math.min(127, Math.max(1, velocity)) / 127;
  return Math.max(1200 * 2 ** (2.5 * v), 2.5 * f0);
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
  bore: Float32Array;
  jet: Float32Array;
  write = 0;
  /** 反射のローパスと、直流を取り除くフィルターの状態。 */
  loss = 0;
  dcIn = 0;
  dcOut = 0;
  /** 息の圧力（いまの値と目標）と、立ち上げる速さの係数。 */
  breath = 0;
  breathTarget = 0;
  /** 息が歌口に当たっている度合い（吹いている間は 1、息を止めると 0 に下がる）。 */
  open = 1;
  attackCoef = 0;
  level = 0;
  toneCoef = 1;
  tone1 = 0;
  tone2 = 0;
  /** 吹き直しの区切り: 音量の倍率と、下げておく残りサンプル数。 */
  accent = 1;
  accentHold = 0;
  elapsed = 0;
  vibratoPhase = 0;
  vibratoRate = VIBRATO_RATE;
  seed = 1;
  noise = 0;
  /** 無音が続いているサンプル数。 */
  quiet = 0;
  /** 表示用: 発音から数えた振動の周期数と、次に状態を取り出す周期数。 */
  visualPhase = 0;
  visualNext = 0;

  constructor(size: number) {
    this.bore = new Float32Array(size);
    this.jet = new Float32Array(size);
  }

  reset(): void {
    this.bore.fill(0);
    this.jet.fill(0);
    this.write = 0;
    this.loss = 0;
    this.dcIn = 0;
    this.dcOut = 0;
    this.breath = 0;
    this.tone1 = 0;
    this.tone2 = 0;
    this.accent = 1;
    this.accentHold = 0;
    this.noise = 0;
    this.quiet = 0;
    this.visualPhase = 0;
    this.visualNext = 0;
  }
}

/** 2 倍のサンプリング周波数から戻すときのローパス（ハーフバンド）。 */
const DECIMATION = [-0.03125, 0, 0.28125, 0.5, 0.28125, 0, -0.03125];

export class FluteEngine implements InstrumentEngine {
  /** 内部の計算のサンプリング周波数（出力の OVERSAMPLE 倍）。 */
  private fs: number;
  private voices: Voice[] = [];
  private params = new Map<number, KeyParams>();
  private partGain = new Map<number, number>();
  private mask: number;
  private clock = 0;
  private bus = new Float32Array(BLOCK * OVERSAMPLE);
  private history = new Float64Array(DECIMATION.length);
  private releaseCoef: number;
  private dcCoef: number;
  /** 音が鳴っていない状態が続いているサンプル数。 */
  private idle = 0;
  /** 表示用に状態を取り出すパート（null は取り出さない）と、取り出した状態。 */
  private visualPart: number | null = null;
  private snapshots: FluteSnapshot[] = [];

  constructor(sampleRate: number, tuning?: (key: number) => number) {
    this.fs = sampleRate * OVERSAMPLE;
    const lowest = 440 * 2 ** ((MIN_KEY - 69) / 12);
    let size = 1024;
    while (size < (this.fs / lowest) * 1.2 + 8) size *= 2;
    this.mask = size - 1;
    for (let i = 0; i < MAX_VOICES; i++) this.voices.push(new Voice(size));
    this.releaseCoef = 1 - Math.exp(-1 / (RELEASE_TIME * this.fs));
    this.dcCoef = 1 - (2 * Math.PI * 30) / this.fs;
    for (let key = MIN_KEY; key <= MAX_KEY; key++) {
      this.params.set(key, computeKeyParams(key, this.fs, tuning ? tuning(key) : undefined));
    }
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

  /** フルートにペダルはない。 */
  setPedal(): void {}

  noteOn(part: number, key: number, velocity: number): void {
    const kp = this.params.get(key);
    if (!kp) return;
    if (velocity <= 0) {
      this.noteOff(part, key);
      return;
    }
    // 鳴っている音を吹き直す場合（同じ音の連打）は、管を鳴らしたまま音量を短い間だけ下げて区切る。
    let voice = this.voices.find((v) => v.active && v.kill === 0 && v.part === part && v.key === key);
    if (voice) {
      voice.accentHold = Math.round(RETONGUE_HOLD * this.fs);
    } else {
      voice = this.allocate();
      voice.reset();
      voice.active = true;
      voice.part = part;
      voice.key = key;
      voice.seed = (this.clock * 2654435761 + key * 97 + 1) >>> 0 || 1;
    }
    voice.kp = kp;
    voice.released = false;
    voice.open = 1;
    voice.kill = 0;
    voice.quiet = 0;
    voice.elapsed = 0;
    voice.age = this.clock++;
    voice.breathTarget = breathPressure(velocity);
    voice.level = loudness(velocity);
    voice.toneCoef = 1 - Math.exp((-2 * Math.PI * toneCutoff(velocity, kp.f0)) / this.fs);
    // 弱い音ほど、息をゆっくり入れる。
    const attack = interp(velocity, [[20, 0.03], [127, 0.01]]);
    voice.attackCoef = 1 - Math.exp(-1 / (attack * this.fs));
    // ビブラートの速さは、音ごとに少し変える。
    voice.vibratoRate = VIBRATO_RATE * (0.94 + 0.12 * this.random(voice));
    voice.vibratoPhase = 0;
  }

  noteOff(part: number, key: number): void {
    for (const v of this.voices) {
      if (v.active && !v.released && v.part === part && v.key === key) {
        v.released = true;
        v.breathTarget = 0;
      }
    }
  }

  silence(part?: number): void {
    for (const v of this.voices) {
      if (v.active && v.kill === 0 && (part === undefined || v.part === part)) v.kill = 1;
    }
  }

  visualize(part: number | null): void {
    this.visualPart = part;
    this.snapshots = [];
  }

  drainSnapshots(): FluteSnapshot[] | undefined {
    if (this.snapshots.length === 0) return undefined;
    const snapshots = this.snapshots;
    this.snapshots = [];
    return snapshots;
  }

  /**
   * いまの管の中の圧力を遅延線から求める。遅延線には、歌口から管に入って往復する波が 1 周ぶん入っている。
   * 管の各点では、開いた端へ向かう波と、端で反転して戻る波が重なっている。
   * 端での損失は無視している。write は次に書き込む位置、boreDelay はビブラート込みの管の遅延。
   */
  private capture(v: Voice, write: number, boreDelay: number, flow: number, breath: number): void {
    const bore = v.bore;
    const mask = this.mask;
    const last = write - 1;
    const read = (delay: number): number => {
      const whole = Math.floor(delay);
      const frac = delay - whole;
      return bore[(last - whole) & mask] * (1 - frac) + bore[(last - whole - 1) & mask] * frac;
    };
    const pressure = new Float32Array(PRESSURE_POINTS);
    for (let j = 0; j < PRESSURE_POINTS; j++) {
      const x = (j / (PRESSURE_POINTS - 1)) * (boreDelay / 2);
      pressure[j] = read(x) - read(boreDelay - x);
    }
    this.snapshots.push({ kind: "flute", part: v.part, key: v.key, pressure, jet: flow, breath, order: v.age, released: v.released });
  }

  private random(v: Voice): number {
    // xorshift32
    let s = v.seed;
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    v.seed = s >>> 0;
    return v.seed / 4294967296;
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
    const inner = count * OVERSAMPLE;
    // 鳴っている音がないときは計算を省く。
    if (this.voices.some((v) => v.active)) {
      this.idle = 0;
    } else if (this.idle > DECIMATION.length) {
      outL.fill(0, offset, offset + count);
      outR.fill(0, offset, offset + count);
      return;
    } else {
      this.idle += inner;
    }

    const { bus, history } = this;
    bus.fill(0, 0, inner);
    for (const v of this.voices) if (v.active) this.renderVoice(v, inner);

    // 2 倍のサンプリング周波数から戻す。
    const taps = DECIMATION.length;
    for (let i = 0; i < count; i++) {
      for (let k = 0; k < OVERSAMPLE; k++) {
        for (let t = taps - 1; t > 0; t--) history[t] = history[t - 1];
        history[0] = bus[i * OVERSAMPLE + k];
      }
      let sum = 0;
      for (let t = 0; t < taps; t++) sum += history[t] * DECIMATION[t];
      outL[offset + i] = sum * OUTPUT_GAIN;
      outR[offset + i] = sum * OUTPUT_GAIN;
    }
  }

  private renderVoice(v: Voice, count: number): void {
    const kp = v.kp;
    const mask = this.mask;
    const { bore, jet } = v;
    const fs = this.fs;
    const pole = kp.pole;
    const dcCoef = this.dcCoef;
    const vibratoStep = (2 * Math.PI * v.vibratoRate) / fs;
    const vibratoStart = VIBRATO_DELAY * fs;
    const vibratoRamp = VIBRATO_RAMP * fs;
    const accentFall = 1 - Math.exp(-1 / (RETONGUE_FALL * fs));
    const accentRise = 1 - Math.exp(-1 / (RETONGUE_RISE * fs));
    const killStep = v.kill > 0 ? 1 / (KILL_SECONDS * fs) : 0;
    const gain = kp.outGain * v.level * (this.partGain.get(v.part) ?? 1);
    const toneCoef = v.toneCoef;
    const bus = this.bus;

    let write = v.write;
    let loss = v.loss;
    let dcIn = v.dcIn;
    let dcOut = v.dcOut;
    let breath = v.breath;
    let open = v.open;
    let tone1 = v.tone1;
    let tone2 = v.tone2;
    let accent = v.accent;
    let noise = v.noise;
    let fade = v.kill > 0 ? v.kill : 1;
    let peak = 0;
    // 表示用: 振動の周期を数えて、状態を取り出す瞬間を決める。
    const visual = v.part === this.visualPart;
    const visualCycles = Math.max(1, Math.round(kp.f0 / VISUAL_RATE));
    const visualStep = visualCycles * (1 + VISUAL_SLOW / kp.f0);
    const phaseStep = (kp.f0 * kp.bore) / fs;

    for (let i = 0; i < count; i++) {
      breath += (v.breathTarget - breath) * (v.released ? this.releaseCoef : v.attackCoef);
      // 息を止めると、管の振動を保つものがなくなって音が消える
      // （このモデルは息がなくても高い倍音で鳴り続けることがあるので、管に戻す波を絞る）。
      if (v.released) open -= open * this.releaseCoef;

      // ビブラート: 管の長さ（音程）と音量を揺らす。
      let boreDelay = kp.bore;
      let vibrato = 0;
      const sinceStart = v.elapsed++ - vibratoStart;
      if (sinceStart > 0) {
        v.vibratoPhase += vibratoStep;
        vibrato = (sinceStart < vibratoRamp ? sinceStart / vibratoRamp : 1) * Math.sin(v.vibratoPhase);
        boreDelay *= 1 - VIBRATO_PITCH * vibrato;
      }

      // 管を往復して戻ってきた波。端の反射で高域が減る。
      let whole = Math.floor(boreDelay);
      let frac = boreDelay - whole;
      let a = bore[(write - whole) & mask];
      const boreOut = a + (bore[(write - whole - 1) & mask] - a) * frac;
      loss = (1 - pole) * boreOut + pole * loss;
      const dcOutBefore = dcOut;
      const reflected = loss - dcIn + dcCoef * dcOut;
      dcIn = loss;
      dcOut = reflected;

      // 息の流れ（雑音を含む）が、管から戻った波で揺らされる。
      noise += (this.random(v) - 0.5 - noise) * 0.5;
      jet[write] = breath * (1 + BREATH_NOISE * 4 * noise) - JET_REFLECTION * reflected;
      // ジェットが歌口の縁に届くまでの遅れ。
      const jetDelay = boreDelay * JET_RATIO;
      whole = Math.floor(jetDelay);
      frac = jetDelay - whole;
      a = jet[(write - whole) & mask];
      let flow = a + (jet[(write - whole - 1) & mask] - a) * frac;
      // 縁で管の内外に振り分けられる非線形。
      flow = flow * (flow * flow - 1);
      if (flow > 1) flow = 1;
      else if (flow < -1) flow = -1;
      bore[write] = (flow + END_REFLECTION * reflected) * open;
      write = (write + 1) & mask;

      if (visual) {
        v.visualPhase += phaseStep / boreDelay;
        if (dcOutBefore <= 0 && reflected > 0) v.visualPhase -= (v.visualPhase - Math.round(v.visualPhase)) * VISUAL_LOCK;
        if (v.visualPhase >= v.visualNext) {
          this.capture(v, write, boreDelay, flow, breath);
          v.visualNext = Math.max(v.visualNext, v.visualPhase - visualStep) + visualStep;
        }
      }

      // 出力: 偶数倍音を足し、音色のローパスを通す。
      if (killStep > 0) fade = Math.max(0, fade - killStep);
      if (v.accentHold > 0) {
        v.accentHold--;
        accent += (RETONGUE_LEVEL - accent) * accentFall;
      } else {
        accent += (1 - accent) * accentRise;
      }
      const shaped = reflected + EVEN_HARMONICS * reflected * reflected;
      tone1 += (shaped - tone1) * toneCoef;
      tone2 += (tone1 - tone2) * toneCoef;
      bus[i] += tone2 * gain * fade * accent * (1 + VIBRATO_GAIN * vibrato);
      const magnitude = reflected < 0 ? -reflected : reflected;
      if (magnitude > peak) peak = magnitude;
    }

    v.write = write;
    v.loss = loss;
    v.dcIn = dcIn;
    v.dcOut = dcOut;
    v.breath = breath;
    v.open = open;
    v.tone1 = tone1;
    v.tone2 = tone2;
    v.accent = accent;
    v.noise = noise;

    if (killStep > 0) {
      v.kill = fade;
      if (fade <= 0) {
        v.active = false;
        v.kill = 0;
      }
      return;
    }
    // 息を止めたあと、無音が 1 周期より長く続いたら止める。
    if (v.released && peak < SILENCE) {
      v.quiet += count;
      if (v.quiet > kp.bore + BLOCK) v.active = false;
    } else {
      v.quiet = 0;
    }
  }
}
