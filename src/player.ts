import { WorkletSynthesizer } from "spessasynth_lib";
import processorUrl from "spessasynth_lib/dist/spessasynth_processor.min.js?url";
import type { Performance } from "./score";

type Controller = Parameters<WorkletSynthesizer["controllerChange"]>[1];
const CC_VOLUME = 7 as Controller;
const CC_ALL_SOUND_OFF = 120 as Controller;

/** どれだけ先までシンセに予約するか（秒）。短いほど停止・ミュートの反応が速い。 */
const LOOKAHEAD = 0.15;
const TICK_MS = 25;
/** 再生開始までの余裕。停止前に予約済みのイベントより後に始めるため LOOKAHEAD より長くする。 */
const START_DELAY = LOOKAHEAD + 0.1;
/** 同じ音の連打が区切れて聞こえるよう、音の長さを少し縮める。 */
const LEGATO = 0.95;
const MASTER_GAIN = 1.5;

interface TimedEvent {
  time: number;
  on: boolean;
  key: number;
  velocity: number;
  partIndex: number;
}

export class Player {
  private ctx?: AudioContext;
  private synth?: WorkletSynthesizer;
  private performance?: Performance;
  private events: TimedEvent[] = [];
  private nextEventIndex = 0;
  private timer?: number;
  private startCtxTime = 0;
  private startSongTime = 0;
  private pausedAt = 0;
  private rate = 1;
  private muted = new Set<number>();

  onEnd?: () => void;

  get isPlaying(): boolean {
    return this.timer !== undefined;
  }

  get isReady(): boolean {
    return !!this.synth;
  }

  /** 曲頭からの現在位置（秒、テンポ 100% 換算）。 */
  get position(): number {
    if (!this.ctx || !this.isPlaying) return this.pausedAt;
    return Math.max(this.startSongTime, this.startSongTime + (this.ctx.currentTime - this.startCtxTime) * this.rate);
  }

  async loadSoundFont(data: Uint8Array): Promise<void> {
    if (!this.ctx) {
      this.ctx = new AudioContext();
      await this.ctx.audioWorklet.addModule(processorUrl);
    }
    if (!this.synth) {
      this.synth = new WorkletSynthesizer(this.ctx);
      this.synth.connect(this.ctx.destination);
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
    // 同時刻なら noteOff を先に送り、同じ音の連打を正しく鳴らす。
    this.events.sort((a, b) => a.time - b.time || Number(a.on) - Number(b.on));
    this.muted.clear();
    if (this.synth) this.applyParts();
  }

  /** パートごとの音色と音量をシンセに設定する。 */
  private applyParts(): void {
    const synth = this.synth;
    if (!synth || !this.performance) return;
    for (const part of this.performance.parts) {
      if (part.isDrum) continue;
      synth.programChange(part.channel, part.program);
      synth.controllerChange(part.channel, CC_VOLUME, Math.round(Math.min(1, part.volume) * 127));
    }
  }

  async play(): Promise<void> {
    if (!this.ctx || !this.synth || !this.performance || this.isPlaying) return;
    await this.ctx.resume();
    if (this.pausedAt >= this.performance.totalTime) this.pausedAt = 0;
    this.startSongTime = this.pausedAt;
    this.startCtxTime = this.ctx.currentTime + START_DELAY;
    this.nextEventIndex = this.events.findIndex((e) => e.on && e.time >= this.startSongTime);
    if (this.nextEventIndex < 0) this.nextEventIndex = this.events.length;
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

  seek(seconds: number): void {
    const wasPlaying = this.isPlaying;
    this.halt();
    this.pausedAt = Math.max(0, seconds);
    if (wasPlaying) void this.play();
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
    if (this.timer !== undefined) {
      window.clearInterval(this.timer);
      this.timer = undefined;
    }
    const synth = this.synth;
    const ctx = this.ctx;
    if (!synth || !ctx) return;
    synth.stopAll(true);
    // 既に予約済みのイベントが鳴り残らないよう、予約区間の後にも全消音を送る。
    const after = { time: ctx.currentTime + LOOKAHEAD + 0.02 };
    for (let ch = 0; ch < 16; ch++) synth.controllerChange(ch, CC_ALL_SOUND_OFF, 0, after);
  }

  private tick(): void {
    const ctx = this.ctx;
    const synth = this.synth;
    const perf = this.performance;
    if (!ctx || !synth || !perf) return;

    const horizon = this.startSongTime + (ctx.currentTime + LOOKAHEAD - this.startCtxTime) * this.rate;
    while (this.nextEventIndex < this.events.length && this.events[this.nextEventIndex].time <= horizon) {
      const e = this.events[this.nextEventIndex++];
      const part = perf.parts[e.partIndex];
      const at = { time: this.startCtxTime + (e.time - this.startSongTime) / this.rate };
      if (e.on) {
        if (!this.muted.has(e.partIndex)) synth.noteOn(part.channel, e.key, e.velocity, at);
      } else {
        synth.noteOff(part.channel, e.key, at);
      }
    }

    if (this.position >= perf.totalTime + 0.5) {
      this.stop();
      this.onEnd?.();
    }
  }
}
