/** 擦弦楽器の物理モデルの AudioWorklet。楽器ごとに別のプロセッサーとして登録する。 */
import { registerInstrument } from "../worklet/instrument-processor";
import { BOWED_INSTRUMENTS, BowedEngine, type BowedInstrumentName } from "./model";

for (const name of Object.keys(BOWED_INSTRUMENTS) as BowedInstrumentName[]) {
  registerInstrument(`${name}-processor`, (sampleRate, options) => {
    const seed = typeof options?.seed === "number" ? options.seed : 0;
    return new BowedEngine(sampleRate, name, seed);
  });
}
