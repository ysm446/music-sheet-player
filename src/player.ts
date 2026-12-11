import pianoProcessorUrl from "./piano/processor.ts?worker&url";
import bowedProcessorUrl from "./bowed/processor.ts?worker&url";
import harpsichordProcessorUrl from "./harpsichord/processor.ts?worker&url";
import fluteProcessorUrl from "./flute/processor.ts?worker&url";
import type { InstrumentMessage, InstrumentOutput, VisualSnapshot } from "./worklet/messages";
import type { NoteEvent, Performance } from "./score";
import { Acoustics, type Effect } from "./acoustics";

/** 物理モデル音源の種類と、その AudioWorklet。 */
const MODELS = {
  piano: { url: pianoProcessorUrl, processor: "piano-processor" },
  piano2: { url: pianoProcessorUrl, processor: "piano2-processor" },
  violin: { url: bowedProcessorUrl, processor: "violin-processor" },
  violin2: { url: bowedProcessorUrl, processor: "violin2-processor" },
  violin3: { url: bowedProcessorUrl, processor: "violin3-processor" },
  violin4: { url: bowedProcessorUrl, processor: "violin4-processor" },
  viola: { url: bowedProcessorUrl, processor: "viola-processor" },
  viola2: { url: bowedProcessorUrl, processor: "viola2-processor" },
  viola3: { url: bowedProcessorUrl, processor: "viola3-processor" },
  viola4: { url: bowedProcessorUrl, processor: "viola4-processor" },
  cello: { url: bowedProcessorUrl, processor: "cello-processor" },
  cello2: { url: bowedProcessorUrl, processor: "cello2-processor" },
  cello3: { url: bowedProcessorUrl, processor: "cello3-processor" },
  cello4: { url: bowedProcessorUrl, processor: "cello4-processor" },
  contrabass: { url: bowedProcessorUrl, processor: "contrabass-processor" },
  contrabass2: { url: bowedProcessorUrl, processor: "contrabass2-processor" },
  contrabass3: { url: bowedProcessorUrl, processor: "contrabass3-processor" },
  contrabass4: { url: bowedProcessorUrl, processor: "contrabass4-processor" },
  harpsichord: { url: harpsichordProcessorUrl, processor: "harpsichord-processor" },
  harpsichord2: { url: harpsichordProcessorUrl, processor: "harpsichord2-processor" },
  flute: { url: fluteProcessorUrl, processor: "flute-processor" },
} as const;
/** パートを鳴らす音源（物理モデルの楽器）。 */
export type Engine = keyof typeof MODELS;
/** 音源の指定がないパートを鳴らす音源。 */
const DEFAULT_ENGINE: Engine = "piano";

/** どれだけ先まで音源に予約するか（秒）。短いほど停止・ミュートの反応が速い。 */
const LOOKAHEAD = 0.15;
const TICK_MS = 25;
/** 再生開始までの余裕。停止前に予約済みのイベントより後に始めるため LOOKAHEAD より長くする。 */
const START_DELAY = LOOKAHEAD + 0.1;
/** メトロノームの音。高さ（Hz。小節の頭／ほかの拍）、大きさ、消えるまでの速さ（秒）。 */
const CLICK_FREQUENCY = { accent: 1760, beat: 1175 };
const CLICK_GAIN = { accent: 0.22, beat: 0.14 };
const CLICK_DECAY = 0.012;
const CLICK_LENGTH = 0.08;
/** 同じ音の連打が区切れて聞こえるよう、音の長さを少し縮める。 */
const LEGATO = 0.95;
/** スタッカートなどで短く切る音でも、これより短くはしない（秒。速い音符が聞こえなくならないように）。 */
const SHORTEST = 0.08;
/** アクセントの付いた音のベロシティを、アクセントの強さ（0〜1）× この割合だけ上げる（擦弦楽器以外）。 */
const ACCENT_VELOCITY = 0.25;
/**
 * 擦弦楽器の弾き始めの噛みつき（0〜1）。アクセントはその強さ、短く切る音は長さの割合が
 * 0.4 未満（スタッカーティッシモ）なら BITE_SHORT[0]、0.7 未満（スタッカート）なら BITE_SHORT[1]。
 */
const BITE_SHORT = [0.5, 0.35];

/** 鳴らす長さ（曲の時間、秒）。奏法の記号があればその割合、なければ LEGATO。 */
function soundingLength(n: NoteEvent): number {
  if (n.length === undefined) return n.duration * LEGATO;
  return Math.max(n.duration * n.length, Math.min(SHORTEST, n.duration * LEGATO));
}

function biteOf(n: NoteEvent): number {
  const short = n.length === undefined ? 0 : n.length < 0.4 ? BITE_SHORT[0] : n.length < 0.7 ? BITE_SHORT[1] : 0;
  return Math.max(n.accent ?? 0, short);
}
/** 試し弾き（止まっているときに楽譜をクリックして鳴らす音）の長さの範囲（秒）。 */
const PREVIEW_MIN = 0.3;
const PREVIEW_MAX = 1.5;

/** 音符の発音・消音、またはペダル（pedal が true のとき、on = 踏む）。 */
interface TimedEvent {
  time: number;
  on: boolean;
  key: number;
  velocity: number;
  partIndex: number;
  pedal?: boolean;
  slurFrom?: number;
  /** 発音のイベント: その音を弾くひと弓の長さ（曲の時間、秒）。 */
  stroke?: number;
  /** 発音のイベント: アクセントの強さ（0〜1）と、擦弦楽器の弾き始めの噛みつき（0〜1）。 */
  accent?: number;
  bite?: number;
  spiccato?: boolean;
  bowedOnly?: boolean;
  beatWeight?: number;
}

/** 同時刻のイベントを送る順番: 消音 → ペダル → 発音。 */
function eventOrder(e: TimedEvent): number {
  return e.pedal ? 1 : e.on ? 2 : 0;
}

/** 全体の音量の上限（1 = 楽譜どおり）。 */
const MAX_MASTER_VOLUME = 1.5;
/** 出口のリミッターが受け付ける入力の範囲（これを超えた音は ±1 に張り付く）と、そのまま通す大きさ。 */
const LIMITER_RANGE = 4;
const LIMITER_KNEE = 0.8;

/**
 * 出口のリミッターの特性。LIMITER_KNEE まではそのまま通し、それより大きい音は 1 を超えないように丸める。
 * 遅れがなく、小さい音には何もしない（音量を持ち上げもしない）。
 */
function limiterCurve(): Float32Array<ArrayBuffer> {
  const curve = new Float32Array(8193);
  const half = (curve.length - 1) / 2;
  for (let i = 0; i < curve.length; i++) {
    const x = ((i - half) / half) * LIMITER_RANGE;
    const size = Math.abs(x);
    const out = size <= LIMITER_KNEE ? size : LIMITER_KNEE + (1 - LIMITER_KNEE) * Math.tanh((size - LIMITER_KNEE) / (1 - LIMITER_KNEE));
    curve[i] = Math.sign(x) * out;
  }
  return curve;
}

export class Player {
  private acoustics?: Acoustics;
  private effects = { hall: 0, echo: 0 };
  /** 全体の音量（空間音響のあと、リミッターの前）。 */
  private master?: GainNode;
  private masterVolume = 1;
  /** パートごとの左右の位置（-1 = 左、0 = 中央、1 = 右）と、そのためのノード。 */
  private pans = new Map<number, number>();
  private panners = new Map<number, StereoPannerNode>();
  /** パートごとの音量（0〜1.5。1 = 楽譜どおり）と、そのためのノード（左右の位置のあとに置く）。 */
  private partVolumes = new Map<number, number>();
  private partGains = new Map<number, GainNode>();
  /** メトロノームを鳴らすか。 */
  private metronome = false;
  private nextBeatIndex = 0;
  /** 予約済みで、まだ鳴り終わっていないメトロノームの音。 */
  private clicks = new Set<OscillatorNode>();
  /** 楽器の個体シード（0 = 個体差なし、1〜9999 = パート番号と組み合わせて個体差を付ける）。 */
  private instrumentSeed = 1;
  /** ビブラートの深さの倍率（1 = 既定、0〜2）。 */
  private vibratoScale = 1;
  /** 演奏のヒューマナイズ量（0 = 楽譜どおり、1 = 最大）。 */
  private humanize = 0.5;
  /** 合奏（アンサンブル）がオンのパート番号。 */
  private ensembles = new Set<number>();

  /** 演奏のヒューマナイズの強さ（0〜1）。再生中でも次の音符からリアルタイムに反映される。 */
  setHumanize(amount: number): void {
    this.humanize = Math.min(1, Math.max(0, amount));
  }

  /** パート・時刻・用途から決定的な疑似乱数（-1〜+1）を返す。個体シードと連動して再現性を保つ。 */
  private humanizeNoise(partIndex: number, songTime: number, salt: number): number {
    const tick = Math.round(songTime * 1000);
    let h = Math.imul(this.instrumentSeed + 1, 2654435761) ^ Math.imul(partIndex + 1, 2246822519) ^ Math.imul(tick, 3266489917) ^ Math.imul(salt, 668265263);
    h = Math.imul(h ^ (h >>> 15), 2246822519);
    h = Math.imul(h ^ (h >>> 13), 3266489917);
    h = (h ^ (h >>> 16)) >>> 0;
    return (h / 2147483648) - 1;
  }

  /** パートの合奏（アンサンブル）のオン／オフ。再生中でも即座に反映される。 */
  setEnsemble(partIndex: number, on: boolean): void {
    if (on) this.ensembles.add(partIndex);
    else this.ensembles.delete(partIndex);
    this.postAll({ type: "ensemble", on }, partIndex);
  }

  /** ビブラートの深さの倍率（0〜2）。再生中でも即座に反映される。 */
  setVibratoScale(scale: number): void {
    this.vibratoScale = Math.min(2, Math.max(0, scale));
    this.postAll({ type: "vibrato", scale: this.vibratoScale });
  }

  /** パートごとの決定的な個体シードを返す。 */
  partSeed(partIndex: number): number {
    if (this.instrumentSeed === 0) return 0;
    return ((Math.imul(this.instrumentSeed, 2654435761) ^ Math.imul(partIndex + 1, 2246822519)) >>> 0) || 1;
  }

  /** 楽器の個体シードを変更する。既存の音源ノードを作り直すので、次の発音から反映される。 */
  setInstrumentSeed(seed: number): void {
    const normalized = Math.min(9999, Math.max(0, Math.round(seed) || 0));
    if (normalized === this.instrumentSeed) return;
    this.instrumentSeed = normalized;
    for (const key of [...this.nodes.keys()]) this.disposeNode(key);
    if (this.visualPart !== null) {
      this.post(this.visualPart, this.getEngine(this.visualPart), { type: "visualize", part: this.visualPart });
    }
  }

  /** 全体の音量（0〜1.5。1 = 楽譜どおり）。振幅は値の 2 乗に比例させる。 */
  setMasterVolume(volume: number): void {
    this.masterVolume = Math.min(MAX_MASTER_VOLUME, Math.max(0, volume));
    if (this.master && this.ctx) this.master.gain.setTargetAtTime(this.masterVolume ** 2, this.ctx.currentTime, 0.015);
  }

  /** メトロノームのオン／オフ。再生中でも切り替えられる（オンにすると、次の拍から鳴る）。 */
  setMetronome(on: boolean): void {
    this.metronome = on;
    if (!on) this.cancelClicks();
  }

  /** メトロノームの音を 1 つ予約する。空間音響は通さず、全体の音量の手前に入れる。 */
  private click(ctx: AudioContext, time: number, accent: boolean): void {
    if (!this.master) return;
    const start = Math.max(ctx.currentTime, time);
    const oscillator = ctx.createOscillator();
    oscillator.frequency.value = accent ? CLICK_FREQUENCY.accent : CLICK_FREQUENCY.beat;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(accent ? CLICK_GAIN.accent : CLICK_GAIN.beat, start);
    gain.gain.setTargetAtTime(0, start + 0.002, CLICK_DECAY);
    oscillator.connect(gain).connect(this.master);
    oscillator.onended = () => {
      gain.disconnect();
      this.clicks.delete(oscillator);
    };
    this.clicks.add(oscillator);
    oscillator.start(start);
    oscillator.stop(start + CLICK_LENGTH);
  }

  /** 予約済みのメトロノームの音を取り消す。 */
  private cancelClicks(): void {
    for (const oscillator of this.clicks) {
      oscillator.onended = null;
      oscillator.stop();
      oscillator.disconnect();
    }
    this.clicks.clear();
  }

  /** パートの音量（0〜1.5。1 = 楽譜どおり）。全体の音量と同じく、振幅は値の 2 乗に比例させる。 */
  setPartVolume(partIndex: number, volume: number): void {
    const value = Math.min(MAX_MASTER_VOLUME, Math.max(0, volume));
    this.partVolumes.set(partIndex, value);
    const gain = this.partGains.get(partIndex);
    if (gain && this.ctx) gain.gain.setTargetAtTime(value ** 2, this.ctx.currentTime, 0.015);
  }

  /** パートの左右の位置（-1 = 左、0 = 中央、1 = 右）。 */
  setPan(partIndex: number, pan: number): void {
    const value = Math.min(1, Math.max(-1, pan));
    this.pans.set(partIndex, value);
    const panner = this.panners.get(partIndex);
    if (panner && this.ctx) panner.pan.setTargetAtTime(value, this.ctx.currentTime, 0.015);
  }

  setEffect(effect: Effect, amount: number): void {
    this.effects[effect] = amount;
    this.acoustics?.set(effect, amount);
  }

  private applyEffects(): void {
    this.acoustics?.set("hall", this.effects.hall);
    this.acoustics?.set("echo", this.effects.echo);
  }
  private ctx?: AudioContext;
  private ctxReady?: Promise<AudioContext>;
  /**
   * 音源のノード。パートごとに 1 つずつ持つ（キーは「パート番号:音源」）。
   * パートごとに分けてあるので、パートごとの左右の位置を付けられる。
   */
  private nodes = new Map<string, AudioWorkletNode>();
  /** パートごとの音源。指定のないパートは DEFAULT_ENGINE。 */
  private engines = new Map<number, Engine>();
  /** いまペダルを踏んでいるパート（予約済みのイベントまで含めた状態）。 */
  private pedalDown = new Set<number>();
  private performance?: Performance;
  private events: TimedEvent[] = [];
  private nextEventIndex = 0;
  private timer?: number;
  private startCtxTime = 0;
  private startSongTime = 0;
  private pausedAt = 0;
  private rate = 1;
  private muted = new Set<number>();
  /** ソロにしたパート。1 つでもあれば、ソロのパートだけを鳴らす。 */
  private solo = new Set<number>();
  /** 試し弾きで鳴らしている音と、それを止めるタイマー。 */
  private previewNotes: NoteEvent[] = [];
  private previewTimer?: number;
  /** 楽器の動きを表示しているパート（null は表示なし）。 */
  private visualPart: number | null = null;

  onEnd?: () => void;
  /** 動きを表示しているパートの音源から、表示用の状態が届いたとき。 */
  onVisual?: (snapshots: VisualSnapshot[]) => void;

  get isPlaying(): boolean {
    return this.timer !== undefined;
  }

  get isReady(): boolean {
    return this.ctx !== undefined;
  }

  /** 曲頭からの現在位置（秒、テンポ 100% 換算）。 */
  get position(): number {
    if (!this.ctx || !this.isPlaying) return this.pausedAt;
    return Math.max(this.startSongTime, this.startSongTime + (this.ctx.currentTime - this.startCtxTime) * this.rate);
  }

  /** 音声出力と物理モデル音源を用意する。 */
  async init(): Promise<void> {
    await this.ensureContext();
  }

  private ensureContext(): Promise<AudioContext> {
    this.ctxReady ??= (async () => {
      const ctx = new AudioContext();
      // 出口: 音源 → パートごとの左右の位置 → パートごとの音量 → 空間音響 → 全体の音量 → リミッター → 出力。
      const limiterInput = ctx.createGain();
      limiterInput.gain.value = 1 / LIMITER_RANGE;
      const limiter = ctx.createWaveShaper();
      limiter.curve = limiterCurve();
      limiterInput.connect(limiter).connect(ctx.destination);
      this.master = ctx.createGain();
      this.master.gain.value = this.masterVolume ** 2;
      this.master.connect(limiterInput);
      this.acoustics = new Acoustics(ctx, this.master);
      // 擦弦楽器は 1 つのモジュールに複数のプロセッサーが入っているので、同じ URL は 1 回だけ読み込む。
      for (const url of new Set(Object.values(MODELS).map((model) => model.url))) {
        await ctx.audioWorklet.addModule(url);
      }
      this.ctx = ctx;
      if (this.performance) {
        for (const part of this.performance.parts) this.node(part.index, this.getEngine(part.index));
      }
      if (this.visualPart !== null) this.post(this.visualPart, this.getEngine(this.visualPart), { type: "visualize", part: this.visualPart });
      return ctx;
    })();
    return this.ctxReady;
  }

  /** パートの左右の位置を付けるノード。なければ、パートの音量のノードと一緒に作る。 */
  private panner(ctx: AudioContext, partIndex: number): StereoPannerNode {
    let panner = this.panners.get(partIndex);
    if (!panner) {
      panner = ctx.createStereoPanner();
      panner.pan.value = this.pans.get(partIndex) ?? 0;
      const gain = ctx.createGain();
      gain.gain.value = (this.partVolumes.get(partIndex) ?? 1) ** 2;
      panner.connect(gain);
      if (this.acoustics) gain.connect(this.acoustics.input);
      this.panners.set(partIndex, panner);
      this.partGains.set(partIndex, gain);
    }
    return panner;
  }

  /** パートを鳴らす音源のノード。なければ作る（音声出力の準備前と、打楽器のパートは undefined）。 */
  private node(partIndex: number, engine: Engine): AudioWorkletNode | undefined {
    const ctx = this.ctx;
    const part = this.performance?.parts[partIndex];
    if (!ctx || !part || part.isDrum) return undefined;
    const key = `${partIndex}:${engine}`;
    let node = this.nodes.get(key);
    if (!node) {
      node = new AudioWorkletNode(ctx, MODELS[engine].processor, {
        numberOfInputs: 0,
        outputChannelCount: [2],
        processorOptions: { seed: this.partSeed(partIndex) },
      });
      node.connect(this.panner(ctx, partIndex));
      node.port.onmessage = (event: MessageEvent<InstrumentOutput>) => {
        // 表示するパートや音源を切り替えた直後に、前の音源から遅れて届いたものは捨てる。
        if (this.visualPart !== partIndex || this.getEngine(partIndex) !== engine) return;
        if (event.data.type === "visual") this.onVisual?.(event.data.snapshots);
      };
      this.nodes.set(key, node);
      // MIDI の音量（CC7）と同じく、振幅を値の 2 乗に比例させる。
      const volume = Math.min(1, part.volume);
      node.port.postMessage({ type: "gain", part: partIndex, gain: volume * volume } satisfies InstrumentMessage);
      if (this.vibratoScale !== 1) {
        node.port.postMessage({ type: "vibrato", scale: this.vibratoScale } satisfies InstrumentMessage);
      }
      if (this.ensembles.has(partIndex)) {
        node.port.postMessage({ type: "ensemble", on: true } satisfies InstrumentMessage);
      }
    }
    return node;
  }

  /** パートの音源に送る。create が false なら、まだ作っていない音源には送らない。 */
  private post(partIndex: number, engine: Engine, message: InstrumentMessage, create = true): void {
    const node = create ? this.node(partIndex, engine) : this.nodes.get(`${partIndex}:${engine}`);
    node?.port.postMessage(message);
  }

  /** いまある音源に送る。part を指定すると、そのパートの音源だけ。 */
  private postAll(message: InstrumentMessage, partIndex?: number): void {
    for (const [key, node] of this.nodes) {
      if (partIndex === undefined || key.startsWith(`${partIndex}:`)) node.port.postMessage(message);
    }
  }

  /** 音源のノードを捨てる（処理も止める）。 */
  private disposeNode(key: string): void {
    const node = this.nodes.get(key);
    if (!node) return;
    node.port.postMessage({ type: "dispose" } satisfies InstrumentMessage);
    node.port.onmessage = null;
    node.disconnect();
    this.nodes.delete(key);
  }

  setPerformance(performance: Performance): void {
    this.stop();
    this.performance = performance;
    this.events = [];
    // ひと弓の終わりの時刻。スラーでつながる音は、最後の音の終わりまでをひと弓とする。
    const slurred = new Map<string, Performance["notes"][number]>();
    for (const n of performance.notes) {
      if (n.slurFrom !== undefined) slurred.set(`${n.partIndex}:${n.time}:${n.slurFrom}`, n);
    }
    const strokeEnd = (n: Performance["notes"][number]): number => {
      let last = n;
      while (last.slurUntil !== undefined) {
        const next = slurred.get(`${last.partIndex}:${last.slurUntil}:${last.key}`);
        if (!next || next === last) break;
        last = next;
      }
      return last.time + soundingLength(last);
    };
    for (const n of performance.notes) {
      const stroke = strokeEnd(n) - n.time;
      this.events.push({
        time: n.time, on: true, key: n.key, velocity: n.velocity, partIndex: n.partIndex, slurFrom: n.slurFrom, stroke,
        accent: n.accent, spiccato: n.spiccato, bite: biteOf(n) || undefined, beatWeight: n.beatWeight,
      });
      const off = { on: false, key: n.key, velocity: 0, partIndex: n.partIndex };
      this.events.push({ ...off, time: n.time + soundingLength(n), bowedOnly: n.slurUntil === undefined ? undefined : false });
      if (n.slurUntil !== undefined) this.events.push({ ...off, time: n.slurUntil, bowedOnly: true });
    }
    for (const p of performance.pedals) {
      this.events.push({ time: p.time, on: p.down, key: 0, velocity: 0, partIndex: p.partIndex, pedal: true });
    }
    // 同時刻なら noteOff を先に送り、同じ音の連打を正しく鳴らす。
    this.events.sort((a, b) => a.time - b.time || eventOrder(a) - eventOrder(b));
    this.muted.clear();
    this.solo.clear();
    this.setVisualPart(null);
    this.engines.clear();
    // 前の楽譜の音源と左右の位置、音量を捨てる。新しい楽譜の音源は、パートの音源が決まったとき（setEngine）に作る。
    for (const key of [...this.nodes.keys()]) this.disposeNode(key);
    for (const panner of this.panners.values()) panner.disconnect();
    this.panners.clear();
    this.pans.clear();
    for (const gain of this.partGains.values()) gain.disconnect();
    this.partGains.clear();
    this.partVolumes.clear();
  }

  getEngine(partIndex: number): Engine {
    return this.engines.get(partIndex) ?? DEFAULT_ENGINE;
  }

  /** パートの音源を切り替える。再生中でも切り替えられる。 */
  setEngine(partIndex: number, engine: Engine): void {
    const part = this.performance?.parts[partIndex];
    const previous = this.getEngine(partIndex);
    if (!part || part.isDrum) return;
    if (previous === engine) {
      // 音源は変わらない。まだ作っていなければ、ここで作っておく。
      this.node(partIndex, engine);
      return;
    }
    this.engines.set(partIndex, engine);
    // 切り替え前の音源は捨てる（鳴っている音・予約済みの音も消える）。
    this.disposeNode(`${partIndex}:${previous}`);
    if (partIndex === this.visualPart) this.post(partIndex, engine, { type: "visualize", part: partIndex });
    else this.node(partIndex, engine);
    // 再生中なら、いまのペダルの状態を新しい音源に伝える。
    if (this.isPlaying && this.ctx && this.pedalDown.has(partIndex)) {
      this.sendPedal(partIndex, true, this.ctx.currentTime + LOOKAHEAD + 0.03);
    }
  }

  /** 楽器の動きを表示するパートを決める（null で止める）。そのパートの音源が、表示用のデータを送り始める。 */
  setVisualPart(partIndex: number | null): void {
    if (this.visualPart !== null) this.post(this.visualPart, this.getEngine(this.visualPart), { type: "visualize", part: null }, false);
    this.visualPart = partIndex;
    if (partIndex !== null) this.post(partIndex, this.getEngine(partIndex), { type: "visualize", part: partIndex });
  }

  private sendPedal(partIndex: number, down: boolean, time: number): void {
    const part = this.performance?.parts[partIndex];
    if (!part || part.isDrum) return;
    if (down) this.pedalDown.add(partIndex);
    else this.pedalDown.delete(partIndex);
    this.post(partIndex, this.getEngine(partIndex), { type: "pedal", down, part: partIndex, time });
  }

  async play(): Promise<void> {
    if (!this.ctx || !this.performance || this.isPlaying) return;
    this.endPreview();
    await this.ctx.resume();
    this.acoustics?.clear();
    this.applyEffects();
    if (this.pausedAt >= this.performance.totalTime) this.pausedAt = 0;
    this.startSongTime = this.pausedAt;
    this.startCtxTime = this.ctx.currentTime + START_DELAY;
    this.nextEventIndex = this.events.findIndex((e) => (e.on || e.pedal) && e.time >= this.startSongTime);
    if (this.nextEventIndex < 0) this.nextEventIndex = this.events.length;
    const beats = this.performance.beats;
    this.nextBeatIndex = beats.findIndex((beat) => beat.time >= this.startSongTime - 1e-6);
    if (this.nextBeatIndex < 0) this.nextBeatIndex = beats.length;
    // 途中から再生する場合は、その位置でのペダルの状態から始める。
    const pedalAtStart = new Map<number, boolean>();
    for (const e of this.events.slice(0, this.nextEventIndex)) if (e.pedal) pedalAtStart.set(e.partIndex, e.on);
    for (const [partIndex, down] of pedalAtStart) if (down) this.sendPedal(partIndex, true, this.startCtxTime);
    this.timer = window.setInterval(() => this.tick(), TICK_MS);
    this.tick();
  }

  pause(): void {
    if (!this.isPlaying) return;
    this.pausedAt = this.position;
    this.halt();
  }

  stop(): void {
    this.halt();
    this.pausedAt = 0;
  }

  /** 再生位置を移す。再生中だった場合は、移した先から再生を再開してから完了する。 */
  async seek(seconds: number): Promise<void> {
    const wasPlaying = this.isPlaying;
    // 止まっているときは、鳴らす音が予約されていないので、試し弾きの音だけ止めればよい。
    if (wasPlaying) this.halt();
    else this.endPreview();
    this.pausedAt = Math.max(0, seconds);
    if (wasPlaying) await this.play();
  }

  /**
   * 試し弾き: 止まっているときに、曲の seconds の位置で鳴っている音（そこから始まる音と、
   * 前から伸びている音）を短く鳴らす。
   * ミュートしたパートは鳴らさない。再生中は何もしない。
   */
  async preview(seconds: number): Promise<void> {
    const ctx = this.ctx;
    const perf = this.performance;
    if (!ctx || !perf || this.isPlaying) return;
    await ctx.resume();
    if (this.isPlaying) return;
    this.endPreview();
    this.acoustics?.clear();
    this.applyEffects();
    const notes = perf.notes.filter(
      (n) => n.time <= seconds + 1e-6 && n.time + n.duration > seconds + 1e-6 && !this.isSilent(n.partIndex),
    );
    if (notes.length === 0) return;
    for (const n of notes) {
      this.sendNote(n.partIndex, n.key, n.velocity, true, ctx.currentTime, undefined,
        n.spiccato ? soundingLength(n) / this.rate : undefined, n.spiccato ? biteOf(n) : undefined, n.spiccato);
    }
    this.previewNotes = notes;
    // 音符の残りの長さだけ鳴らす。長い音符は途中で切り、短い音符も聞き取れる長さにする。
    const longest = (Math.max(...notes.map((n) => n.time + n.duration - seconds)) * LEGATO) / this.rate;
    const length = Math.min(PREVIEW_MAX, Math.max(PREVIEW_MIN, longest));
    this.previewTimer = window.setTimeout(() => this.endPreview(), length * 1000);
  }

  /** 試し弾きの音を止める。 */
  private endPreview(): void {
    if (this.previewTimer !== undefined) {
      window.clearTimeout(this.previewTimer);
      this.previewTimer = undefined;
    }
    const time = this.ctx?.currentTime ?? 0;
    for (const n of this.previewNotes) this.sendNote(n.partIndex, n.key, 0, false, time);
    this.previewNotes = [];
  }

  /** パートの音源に、発音（on）または消音を送る。time は AudioContext の時刻。 */
  private sendNote(partIndex: number, key: number, velocity: number, on: boolean, time: number, slurFrom?: number, duration?: number, bite?: number, spiccato?: boolean): void {
    const part = this.performance?.parts[partIndex];
    // 打楽器の物理モデルはまだないので、鳴らさない。
    if (!part || part.isDrum) return;
    this.post(partIndex, this.getEngine(partIndex), { type: "note", on, part: partIndex, key, velocity, time, slurFrom, duration, bite, spiccato });
  }

  /** テンポ倍率（1 = 楽譜どおり）。再生中でも途切れずに切り替える。 */
  setRate(rate: number): void {
    if (this.isPlaying && this.ctx) {
      // 現在位置を起点に、これから予約するイベントを新しい倍率で数え直す
      const now = this.position;
      this.startCtxTime = Math.max(this.ctx.currentTime, this.startCtxTime);
      this.startSongTime = now;
    }
    this.rate = rate;
  }

  setMuted(partIndex: number, muted: boolean): void {
    this.changeSilent(() => {
      if (muted) this.muted.add(partIndex);
      else this.muted.delete(partIndex);
    });
  }

  setSolo(partIndex: number, solo: boolean): void {
    this.changeSilent(() => {
      if (solo) this.solo.add(partIndex);
      else this.solo.delete(partIndex);
    });
  }

  /** そのパートを鳴らさないか。オフにしたパートと、ほかのパートがソロのときのソロでないパート。 */
  isSilent(partIndex: number): boolean {
    return this.muted.has(partIndex) || (this.solo.size > 0 && !this.solo.has(partIndex));
  }

  /** オフ・ソロの設定を変え、それで鳴らさなくなったパートの音（鳴っている音と予約済みの音）をすぐ消す。 */
  private changeSilent(change: () => void): void {
    const parts = this.performance?.parts.map((part) => part.index) ?? [];
    const before = parts.map((part) => this.isSilent(part));
    change();
    parts.forEach((part, i) => {
      if (!before[i] && this.isSilent(part)) this.postAll({ type: "silence", part }, part);
    });
  }

  private halt(keepTail = false): void {
    this.endPreview();
    if (this.timer !== undefined) {
      window.clearInterval(this.timer);
      this.timer = undefined;
    }
    this.postAll({ type: "silence" });
    this.cancelClicks();
    if (!keepTail) this.acoustics?.clear();
    this.pedalDown.clear();
  }

  private tick(): void {
    const ctx = this.ctx;
    const perf = this.performance;
    if (!ctx || !perf) return;

    const horizon = this.startSongTime + (ctx.currentTime + LOOKAHEAD - this.startCtxTime) * this.rate;
    while (this.nextEventIndex < this.events.length && this.events[this.nextEventIndex].time <= horizon) {
      const e = this.events[this.nextEventIndex++];
      let time = this.startCtxTime + (e.time - this.startSongTime) / this.rate;
      if (e.pedal) {
        this.sendPedal(e.partIndex, e.on, time);
        continue;
      }
      if (e.on && this.isSilent(e.partIndex)) continue;
      const bowed = MODELS[this.getEngine(e.partIndex)].url === bowedProcessorUrl;
      if (e.bowedOnly !== undefined && e.bowedOnly !== bowed) continue;
      // ヒューマナイズ: 同じパート・同じ楽譜時刻には同じタイミング差を掛け、スラーの境目（noteOff と noteOn）がずれないようにする。
      if (this.humanize > 0) {
        const partShift = this.humanize * 0.008 * this.humanizeNoise(e.partIndex, e.time, 1);
        // 鍵盤などの同時和音は、音ごとにもごく小さなズレを足す（擦弦のスラーには掛けない）。
        const keyShift = e.on && !bowed ? this.humanize * 0.0025 * this.humanizeNoise(e.partIndex, e.time, 100 + e.key) : 0;
        time = Math.max(ctx.currentTime, time + partShift + keyShift);
      }
      // アクセントは、擦弦楽器では弾き始めの噛みつきで付ける（音の頭だけ強い）。ほかの楽器は音を強くする。
      let velocity = e.on && e.accent && !bowed ? Math.min(127, Math.round(e.velocity * (1 + ACCENT_VELOCITY * e.accent))) : e.velocity;
      if (e.on && this.humanize > 0) {
        const beatMul = 1 + this.humanize * 0.08 * (e.beatWeight ?? 0);
        const randMul = 1 + this.humanize * 0.05 * this.humanizeNoise(e.partIndex, e.time, 200 + e.key);
        velocity = Math.min(127, Math.max(1, Math.round(velocity * beatMul * randMul)));
      }
      this.sendNote(e.partIndex, e.key, velocity, e.on, time, e.slurFrom, e.stroke === undefined ? undefined : e.stroke / this.rate, bowed ? e.bite : undefined, e.spiccato);
    }

    // メトロノーム。オフの間も拍の位置は進めておき、オンにしたら次の拍から鳴らす。
    while (this.nextBeatIndex < perf.beats.length && perf.beats[this.nextBeatIndex].time <= horizon) {
      const beat = perf.beats[this.nextBeatIndex++];
      if (this.metronome) this.click(ctx, this.startCtxTime + (beat.time - this.startSongTime) / this.rate, beat.accent);
    }

    if (this.position >= perf.totalTime + 0.5) {
      this.halt(true);
      this.pausedAt = 0;
      this.onEnd?.();
    }
  }
}
