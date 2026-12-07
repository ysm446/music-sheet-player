/** メインスレッドからピアノの AudioWorklet に送るメッセージ。time は AudioContext の時刻（秒）。 */
export type PianoMessage =
  | { type: "note"; on: boolean; part: number; key: number; velocity: number; time: number }
  /** ダンパーペダルを踏む／離す。 */
  | { type: "pedal"; down: boolean; part: number; time: number }
  | { type: "gain"; part: number; gain: number }
  /** 鳴っている音と予約済みの音を消し、ペダルも離す。part を省くと全パート。 */
  | { type: "silence"; part?: number };
