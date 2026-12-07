/** ピアノ物理モデルの AudioWorklet。 */
import { registerInstrument } from "../worklet/instrument-processor";
import { PianoEngine } from "./model";

registerInstrument("piano-processor", (sampleRate) => new PianoEngine(sampleRate));
