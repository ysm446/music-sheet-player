/** バイオリン物理モデルの AudioWorklet。 */
import { registerInstrument } from "../worklet/instrument-processor";
import { ViolinEngine } from "./model";

registerInstrument("violin-processor", (sampleRate) => new ViolinEngine(sampleRate));
