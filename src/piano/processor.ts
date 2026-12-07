/**
 * ピアノ物理モデルの AudioWorklet。メインスレッドから時刻付きのメッセージを受け取り、
 * サンプル単位の正確さで PianoEngine に渡す。
 */
import { PianoEngine } from "./model";
import type { PianoMessage } from "./messages";

// AudioWorkletGlobalScope の定義（DOM の型定義には含まれない）。
declare const sampleRate: number;
declare const currentFrame: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor();
}
declare function registerProcessor(name: string, ctor: new () => AudioWorkletProcessor): void;

/** 予約済みのイベント。key が -1 のものはペダル（on = 踏む）。 */
interface QueuedNote {
  frame: number;
  on: boolean;
  part: number;
  key: number;
  velocity: number;
}

const PEDAL = -1;

class PianoProcessor extends AudioWorkletProcessor {
  private engine = new PianoEngine(sampleRate);
  /** 発音時刻の順に並べた予約済みイベント。 */
  private queue: QueuedNote[] = [];

  constructor() {
    super();
    this.port.onmessage = (event: MessageEvent<PianoMessage>) => this.handle(event.data);
  }

  private enqueue(note: QueuedNote): void {
    // ほぼ時刻順に届くので、末尾から挿入位置を探す。
    let i = this.queue.length;
    while (i > 0 && this.queue[i - 1].frame > note.frame) i--;
    this.queue.splice(i, 0, note);
  }

  private handle(message: PianoMessage): void {
    const frame = "time" in message ? Math.round(message.time * sampleRate) : 0;
    switch (message.type) {
      case "note":
        this.enqueue({ frame, on: message.on, part: message.part, key: message.key, velocity: message.velocity });
        break;
      case "pedal":
        this.enqueue({ frame, on: message.down, part: message.part, key: PEDAL, velocity: 0 });
        break;
      case "gain":
        this.engine.setPartGain(message.part, message.gain);
        break;
      case "silence":
        // 予約済みのイベントも取り消す。
        this.queue = message.part === undefined ? [] : this.queue.filter((n) => n.part !== message.part);
        this.engine.silence(message.part);
        break;
    }
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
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
        else if (note.on) this.engine.noteOn(note.part, note.key, note.velocity);
        else this.engine.noteOff(note.part, note.key);
      }
      const next = queue.length > 0 ? Math.min(length, queue[0].frame - currentFrame) : length;
      this.engine.process(left, right, pos, next);
      pos = next;
    }
    return true;
  }
}

registerProcessor("piano-processor", PianoProcessor);
