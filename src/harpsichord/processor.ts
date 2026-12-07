/** チェンバロ物理モデルの AudioWorklet。 */
import { registerInstrument } from "../worklet/instrument-processor";
import { HarpsichordEngine } from "./model";

registerInstrument("harpsichord-processor", (sampleRate) => new HarpsichordEngine(sampleRate));
