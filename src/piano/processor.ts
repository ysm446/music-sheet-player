/** ピアノ物理モデルの AudioWorklet。 */
import { registerInstrument } from "../worklet/instrument-processor";
import { PianoEngine } from "./model";

registerInstrument("piano-processor", (sampleRate) => new PianoEngine(sampleRate));
registerInstrument("piano2-processor", (sampleRate) => new PianoEngine(sampleRate, true));
