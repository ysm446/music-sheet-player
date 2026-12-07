/** フルート物理モデルの AudioWorklet。 */
import { registerInstrument } from "../worklet/instrument-processor";
import { FluteEngine } from "./model";

registerInstrument("flute-processor", (sampleRate) => new FluteEngine(sampleRate));
