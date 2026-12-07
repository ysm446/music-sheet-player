/** 全パート共通の空間音響。直接音は常にそのまま通す。 */
export type Effect = "hall" | "echo";

/** 左右で異なる初期反射と、高域から先に消える約2.5秒の拡散残響。 */
function hallImpulse(ctx: BaseAudioContext): AudioBuffer {
  const rate = ctx.sampleRate;
  const buffer = ctx.createBuffer(2, Math.ceil(rate * 2.5), rate);
  let seed = 431;
  for (let channel = 0; channel < 2; channel++) {
    const wave = buffer.getChannelData(channel);
    const start = Math.round(rate * 0.045);
    const smooth = 1 - Math.exp(-2 * Math.PI * 2500 / rate);
    let low = 0;
    for (let i = start; i < wave.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const noise = seed / 2147483648 - 1;
      low += smooth * (noise - low);
      const t = (i - start) / rate;
      wave[i] = Math.min(1, t / 0.035) * (low * Math.exp(-3.1 * t) + (noise - low) * 0.25 * Math.exp(-6 * t));
    }
    // 拡散部と初期反射のエネルギー比をサンプルレートによらず一定にする。
    for (const [ms, gain] of [[23, 0.25], [36, -0.18], [53, 0.14], [74, 0.11]]) {
      wave[Math.round((ms + channel * 3) * rate / 1000)] += gain * Math.sqrt(rate / 100);
    }
  }
  return buffer;
}

export class Acoustics {
  readonly input: GainNode;
  private ir?: AudioBuffer;
  private paths = new Map<Effect, { level: GainNode; nodes: AudioNode[] }>();

  constructor(private ctx: BaseAudioContext, private destination: AudioNode) {
    this.input = ctx.createGain();
    this.input.connect(destination);
  }

  set(effect: Effect, amount: number): void {
    let path = this.paths.get(effect);
    if (!path && amount === 0) return;
    if (!path) {
      const level = this.ctx.createGain();
      level.gain.value = 0;
      level.connect(this.destination);
      if (effect === "hall") {
        const reverb = this.ctx.createConvolver();
        reverb.normalize = false;
        const impulse = this.ir ??= hallImpulse(this.ctx);
        reverb.buffer = impulse;
        this.input.connect(reverb).connect(level);
        path = { level, nodes: [reverb] };
      } else {
        const delay = this.ctx.createDelay(1);
        delay.delayTime.value = 0.28;
        const feedback = this.ctx.createGain();
        feedback.gain.value = 0.35;
        this.input.connect(delay).connect(level);
        delay.connect(feedback).connect(delay);
        path = { level, nodes: [delay, feedback] };
      }
      this.paths.set(effect, path);
    }
    const scale = effect === "hall" ? 0.65 / Math.sqrt(this.ctx.sampleRate / 100) : 0.55;
    path.level.gain.setTargetAtTime(amount * scale, this.ctx.currentTime, 0.015);
  }

  /** 停止やシーク時に、遅延線に残っている前の演奏を破棄する。 */
  clear(): void {
    for (const { level, nodes } of this.paths.values()) {
      this.input.disconnect(nodes[0]);
      for (const node of nodes) node.disconnect();
      level.disconnect();
    }
    this.paths.clear();
  }
}
