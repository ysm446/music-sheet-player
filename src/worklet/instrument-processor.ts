/**
 * 物理モデル音源の AudioWorklet の共通部分。メインスレッドから時刻付きのメッセージを受け取り、
 * サンプル単位の正確さで音源（InstrumentEngine）に渡す。
 */
import type { InstrumentEngine, InstrumentMessage, InstrumentOutput } from "./messages";

// AudioWorkletGlobalScope の定義（DOM の型定義には含まれない）。
declare const sampleRate: number;
declare const currentFrame: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: { processorOptions?: Record<string, unknown> });
}
declare function registerProcessor(name: string, ctor: new (options?: { processorOptions?: Record<string, unknown> }) => AudioWorkletProcessor): void;

/** 予約済みのイベント。key が -1 のものはペダル（on = 踏む）。 */
interface QueuedNote {
  frame: number;
  on: boolean;
  part: number;
  key: number;
  velocity: number;
  slurFrom?: number;
  duration?: number;
  bite?: number;
  spiccato?: boolean;
}

const PEDAL = -1;

/** 音源を AudioWorklet のプロセッサーとして登録する。 */
export function registerInstrument(
  name: string,
  createEngine: (sampleRate: number, options?: Record<string, unknown>) => InstrumentEngine,
): void {
  class InstrumentProcessor extends AudioWorkletProcessor {
    private engine: InstrumentEngine;
    /** 発音時刻の順に並べた予約済みイベント。 */
    private queue: QueuedNote[] = [];
    private disposed = false;

    constructor(options?: { processorOptions?: Record<string, unknown> }) {
      super(options);
      this.engine = createEngine(sampleRate, options?.processorOptions);
      this.port.onmessage = (event: MessageEvent<InstrumentMessage>) => this.handle(event.data);
    }

    private enqueue(note: QueuedNote): void {
      // ほぼ時刻順に届くので、末尾から挿入位置を探す。
      let i = this.queue.length;
      while (i > 0 && this.queue[i - 1].frame > note.frame) i--;
      this.queue.splice(i, 0, note);
    }

    private handle(message: InstrumentMessage): void {
      const frame = "time" in message ? Math.round(message.time * sampleRate) : 0;
      switch (message.type) {
        case "note":
          this.enqueue({ frame, on: message.on, part: message.part, key: message.key, velocity: message.velocity, slurFrom: message.slurFrom, duration: message.duration, bite: message.bite, spiccato: message.spiccato });
          break;
        case "pedal":
          this.enqueue({ frame, on: message.down, part: message.part, key: PEDAL, velocity: 0 });
          break;
        case "gain":
          this.engine.setPartGain(message.part, message.gain);
          break;
        case "vibrato":
          this.engine.setVibratoScale?.(message.scale);
          break;
        case "ensemble":
          this.engine.setEnsemble?.(message.on);
          break;
        case "silence":
          // 予約済みのイベントも取り消す。
          this.queue = message.part === undefined ? [] : this.queue.filter((n) => n.part !== message.part);
          this.engine.silence(message.part);
          break;
        case "visualize":
          this.engine.visualize(message.part);
          break;
        case "dispose":
          this.disposed = true;
          break;
      }
    }

    process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
      if (this.disposed) return false;
      const output = outputs[0];
      const left = output[0];
      const right = output[1] ?? left;
      const length = left.length;
      const queue = this.queue;
      let pos = 0;
      while (pos < length) {
        while (queue.length > 0 && queue[0].frame <= currentFrame + pos) {
          const note = queue.shift()!;
          if (note.key === PEDAL) this.engine.setPedal(note.part, note.on);
          else if (note.on) this.engine.noteOn(note.part, note.key, note.velocity, note.slurFrom, note.duration, note.bite, note.spiccato);
          else this.engine.noteOff(note.part, note.key);
        }
        const next = queue.length > 0 ? Math.min(length, queue[0].frame - currentFrame) : length;
        this.engine.process(left, right, pos, next);
        pos = next;
      }
      const snapshots = this.engine.drainSnapshots();
      if (snapshots) this.port.postMessage({ type: "visual", snapshots } satisfies InstrumentOutput);
      return true;
    }
  }

  registerProcessor(name, InstrumentProcessor);
}
