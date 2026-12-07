import { WorkletSynthesizer } from "spessasynth_lib";
import processorUrl from "spessasynth_lib/dist/spessasynth_processor.min.js?url";
import pianoProcessorUrl from "./piano/processor.ts?worker&url";
import bowedProcessorUrl from "./bowed/processor.ts?worker&url";
import harpsichordProcessorUrl from "./harpsichord/processor.ts?worker&url";
import type { InstrumentMessage } from "./worklet/messages";
import type { NoteEvent, Performance } from "./score";

/** 物理モデル音源の種類と、その AudioWorklet。 */
const MODELS = {
  piano: { url: pianoProcessorUrl, processor: "piano-processor" },
  violin: { url: bowedProcessorUrl, processor: "violin-processor" },
  viola: { url: bowedProcessorUrl, processor: "viola-processor" },
  cello: { url: bowedProcessorUrl, processor: "cello-processor" },
  contrabass: { url: bowedProcessorUrl, processor: "contrabass-processor" },
  harpsichord: { url: harpsichordProcessorUrl, processor: "harpsichord-processor" },
} as const;
export type ModelEngine = keyof typeof MODELS;

/** パートを鳴らす音源。soundfont はサンプル音源、それ以外は物理モデル。 */
export type Engine = "soundfont" | ModelEngine;

type Controller = Parameters<WorkletSynthesizer["controllerChange"]>[1];
const CC_VOLUME = 7 as Controller;
const CC_SUSTAIN = 64 as Controller;
const CC_ALL_SOUND_OFF = 120 as Controller;

/** どれだけ先までシンセに予約するか（秒）。短いほど停止・ミュートの反応が速い。 */
const LOOKAHEAD = 0.15;
const TICK_MS = 25;
/** 再生開始までの余裕。停止前に予約済みのイベントより後に始めるため LOOKAHEAD より長くする。 */
const START_DELAY = LOOKAHEAD + 0.1;
/** 同じ音の連打が区切れて聞こえるよう、音の長さを少し縮める。 */
const LEGATO = 0.95;
const MASTER_GAIN = 1.5;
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
}

/** 同時刻のイベントを送る順番: 消音 → ペダル → 発音。 */
function eventOrder(e: TimedEvent): number {
  return e.pedal ? 1 : e.on ? 2 : 0;
}

export class Player {
  private ctx?: AudioContext;
  private ctxReady?: Promise<AudioContext>;
  private synth?: WorkletSynthesizer;
  private models = new Map<ModelEngine, AudioWorkletNode>();
  /** パートごとの音源。指定のないパートは SoundFont。 */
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
  /** 試し弾きで鳴らしている音と、それを止めるタイマー。 */
  private previewNotes: NoteEvent[] = [];
  private previewTimer?: number;

  onEnd?: () => void;

  get isPlaying(): boolean {
    return this.timer !== undefined;
  }

  get isReady(): boolean {
    return !!this.synth || this.models.size > 0;
  }

  /** 曲頭からの現在位置（秒、テンポ 100% 換算）。 */
  get position(): number {
    if (!this.ctx || !this.isPlaying) return this.pausedAt;
    return Math.max(this.startSongTime, this.startSongTime + (this.ctx.currentTime - this.startCtxTime) * this.rate);
  }

  /** 音声出力と物理モデル音源を用意する。SoundFont がなくても物理モデルは鳴らせる。 */
  async init(): Promise<void> {
    await this.ensureContext();
  }

  private ensureContext(): Promise<AudioContext> {
    this.ctxReady ??= (async () => {
      const ctx = new AudioContext();
      await ctx.audioWorklet.addModule(processorUrl);
      // 擦弦楽器は 1 つのモジュールに複数のプロセッサーが入っているので、同じ URL は 1 回だけ読み込む。
      for (const url of new Set(Object.values(MODELS).map((model) => model.url))) {
        await ctx.audioWorklet.addModule(url);
      }
      for (const name of Object.keys(MODELS) as ModelEngine[]) {
        const node = new AudioWorkletNode(ctx, MODELS[name].processor, { numberOfInputs: 0, outputChannelCount: [2] });
        node.connect(ctx.destination);
        this.models.set(name, node);
      }
      this.ctx = ctx;
      if (this.performance) this.applyParts();
      return ctx;
    })();
    return this.ctxReady;
  }

  private post(engine: ModelEngine, message: InstrumentMessage): void {
    this.models.get(engine)?.port.postMessage(message);
  }

  /** すべての物理モデル音源に送る。 */
  private postAll(message: InstrumentMessage): void {
    for (const node of this.models.values()) node.port.postMessage(message);
  }

  async loadSoundFont(data: Uint8Array): Promise<void> {
    const ctx = await this.ensureContext();
    if (!this.synth) {
      this.synth = new WorkletSynthesizer(ctx);
      this.synth.connect(ctx.destination);
      // 既定のままだと小さめなので少し持ち上げる（大編成で割れない程度）
      this.synth.setSystemParameter("gain", MASTER_GAIN);
    }
    const buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    await this.synth.soundBankManager.addSoundBank(buffer, "main");
    await this.synth.isReady;
    if (this.performance) this.applyParts();
  }

  setPerformance(performance: Performance): void {
    this.stop();
    this.performance = performance;
    this.events = [];
    for (const n of performance.notes) {
      this.events.push({ time: n.time, on: true, key: n.key, velocity: n.velocity, partIndex: n.partIndex });
      this.events.push({ time: n.time + n.duration * LEGATO, on: false, key: n.key, velocity: 0, partIndex: n.partIndex });
    }
    for (const p of performance.pedals) {
      this.events.push({ time: p.time, on: p.down, key: 0, velocity: 0, partIndex: p.partIndex, pedal: true });
    }
    // 同時刻なら noteOff を先に送り、同じ音の連打を正しく鳴らす。
    this.events.sort((a, b) => a.time - b.time || eventOrder(a) - eventOrder(b));
    this.muted.clear();
    this.engines.clear();
    this.applyParts();
  }

  getEngine(partIndex: number): Engine {
    return this.engines.get(partIndex) ?? "soundfont";
  }

  /** パートの音源を切り替える。再生中でも切り替えられる。 */
  setEngine(partIndex: number, engine: Engine): void {
    const part = this.performance?.parts[partIndex];
    const previous = this.getEngine(partIndex);
    if (!part || part.isDrum || previous === engine) return;
    this.engines.set(partIndex, engine);
    // 切り替え前の音源で鳴っている音・予約済みの音を消し、ペダルも離す。
    if (previous === "soundfont") {
      if (this.synth && this.ctx) {
        const after = { time: this.ctx.currentTime + LOOKAHEAD + 0.02 };
        this.synth.controllerChange(part.channel, CC_SUSTAIN, 0, after);
        this.synth.controllerChange(part.channel, CC_ALL_SOUND_OFF, 0);
        this.synth.controllerChange(part.channel, CC_ALL_SOUND_OFF, 0, after);
      }
    } else {
      this.post(previous, { type: "silence", part: partIndex });
    }
    // 再生中なら、いまのペダルの状態を新しい音源に伝える。
    if (this.isPlaying && this.ctx && this.pedalDown.has(partIndex)) {
      this.sendPedal(partIndex, true, this.ctx.currentTime + LOOKAHEAD + 0.03);
    }
  }

  private sendPedal(partIndex: number, down: boolean, time: number): void {
    const part = this.performance?.parts[partIndex];
    if (!part || part.isDrum) return;
    if (down) this.pedalDown.add(partIndex);
    else this.pedalDown.delete(partIndex);
    const engine = this.getEngine(partIndex);
    if (engine !== "soundfont") {
      this.post(engine, { type: "pedal", down, part: partIndex, time });
    } else {
      this.synth?.controllerChange(part.channel, CC_SUSTAIN, down ? 127 : 0, { time });
    }
  }

  /** パートごとの音色と音量をシンセに設定する。 */
  private applyParts(): void {
    if (!this.performance) return;
    for (const part of this.performance.parts) {
      if (part.isDrum) continue;
      const volume = Math.min(1, part.volume);
      // MIDI の音量（CC7）は振幅が値の 2 乗に比例するので、物理モデルも同じ曲線にする。
      this.postAll({ type: "gain", part: part.index, gain: volume * volume });
      this.synth?.programChange(part.channel, part.program);
      this.synth?.controllerChange(part.channel, CC_VOLUME, Math.round(volume * 127));
    }
  }

  async play(): Promise<void> {
    if (!this.ctx || !this.performance || this.isPlaying) return;
    this.endPreview();
    await this.ctx.resume();
    if (this.pausedAt >= this.performance.totalTime) this.pausedAt = 0;
    this.startSongTime = this.pausedAt;
    this.startCtxTime = this.ctx.currentTime + START_DELAY;
    this.nextEventIndex = this.events.findIndex((e) => (e.on || e.pedal) && e.time >= this.startSongTime);
    if (this.nextEventIndex < 0) this.nextEventIndex = this.events.length;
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
    // 止まっているときは、鳴らす音が予約されていないので、試し弾きの音だけ止めればよい
    // （halt は少し先の時刻にも全消音を予約するので、直後の試し弾きが切れてしまう）。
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
    const notes = perf.notes.filter(
      (n) => n.time <= seconds + 1e-6 && n.time + n.duration > seconds + 1e-6 && !this.muted.has(n.partIndex),
    );
    if (notes.length === 0) return;
    for (const n of notes) this.sendNote(n.partIndex, n.key, n.velocity, true, ctx.currentTime);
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
  private sendNote(partIndex: number, key: number, velocity: number, on: boolean, time: number): void {
    const part = this.performance?.parts[partIndex];
    if (!part) return;
    const engine = part.isDrum ? "soundfont" : this.getEngine(partIndex);
    if (engine !== "soundfont") {
      this.post(engine, { type: "note", on, part: partIndex, key, velocity, time });
    } else if (on) {
      this.synth?.noteOn(part.channel, key, velocity, { time });
    } else {
      this.synth?.noteOff(part.channel, key, { time });
    }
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
    if (muted) this.muted.add(partIndex);
    else this.muted.delete(partIndex);
  }

  private halt(): void {
    this.endPreview();
    if (this.timer !== undefined) {
      window.clearInterval(this.timer);
      this.timer = undefined;
    }
    const synth = this.synth;
    const ctx = this.ctx;
    this.postAll({ type: "silence" });
    this.pedalDown.clear();
    if (!synth || !ctx) return;
    synth.stopAll(true);
    // 既に予約済みのイベントが鳴り残らないよう、予約区間の後にもペダルを離して全消音を送る。
    const after = { time: ctx.currentTime + LOOKAHEAD + 0.02 };
    for (let ch = 0; ch < 16; ch++) {
      synth.controllerChange(ch, CC_SUSTAIN, 0, after);
      synth.controllerChange(ch, CC_ALL_SOUND_OFF, 0, after);
    }
  }

  private tick(): void {
    const ctx = this.ctx;
    const perf = this.performance;
    if (!ctx || !perf) return;

    const horizon = this.startSongTime + (ctx.currentTime + LOOKAHEAD - this.startCtxTime) * this.rate;
    while (this.nextEventIndex < this.events.length && this.events[this.nextEventIndex].time <= horizon) {
      const e = this.events[this.nextEventIndex++];
      const time = this.startCtxTime + (e.time - this.startSongTime) / this.rate;
      if (e.pedal) {
        this.sendPedal(e.partIndex, e.on, time);
        continue;
      }
      if (e.on && this.muted.has(e.partIndex)) continue;
      this.sendNote(e.partIndex, e.key, e.velocity, e.on, time);
    }

    if (this.position >= perf.totalTime + 0.5) {
      this.stop();
      this.onEnd?.();
    }
  }
}
