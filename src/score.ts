import type { Instrument, Note, OpenSheetMusicDisplay } from "opensheetmusicdisplay";
import { Dynamics } from "./dynamics";

/** OSMD の MidiInstrument.Percussion の値。 */
const PERCUSSION = 128;
const DRUM_CHANNEL = 9;
const DEFAULT_BPM = 120;

/** 演奏する 1 音。時刻は曲頭からの秒。 */
export interface NoteEvent {
  time: number;
  duration: number;
  key: number;
  velocity: number;
  partIndex: number;
}

/** 楽譜上の 1 パート（楽器）。 */
export interface Part {
  index: number;
  name: string;
  channel: number;
  program: number;
  isDrum: boolean;
  volume: number;
}

/** カーソル位置。enrolledTime は OSMD の反復展開後タイムスタンプ（全音符単位）。 */
export interface Step {
  time: number;
  enrolledTime: number;
  /** この位置での楽譜上のテンポ（4 分音符 = 1 拍の BPM）。 */
  bpm: number;
}

export interface Performance {
  parts: Part[];
  notes: NoteEvent[];
  steps: Step[];
  totalTime: number;
  /** 曲頭のテンポ（BPM）。テンポ変更の基準にする。 */
  initialBpm: number;
}

function isDrumInstrument(instrument: Instrument): boolean {
  return instrument.SubInstruments.some((sub) => sub.midiInstrumentID === PERCUSSION || sub.fixedKey > 0);
}

function buildParts(osmd: OpenSheetMusicDisplay): Part[] {
  let nextChannel = 0;
  return osmd.Sheet.Instruments.map((instrument, index) => {
    const isDrum = isDrumInstrument(instrument);
    let channel = DRUM_CHANNEL;
    if (!isDrum) {
      if (nextChannel === DRUM_CHANNEL) nextChannel++;
      channel = nextChannel % 16;
      nextChannel++;
    }
    const program = isDrum ? 0 : Math.min(Math.max(instrument.MidiInstrumentId ?? 0, 0), 127);
    return {
      index,
      name: instrument.Name || `パート ${index + 1}`,
      channel,
      program,
      isDrum,
      volume: instrument.Volume ?? 1,
    };
  });
}

/** 打楽器の音符は、MusicXML の midi-unpitched（1 始まり）があればそれを使う。 */
function drumKey(note: Note, instrument: Instrument, fallback: number): number {
  const id = note.PlaybackInstrumentId;
  const sub = instrument.SubInstruments.find((s) => s.idString === id) ?? instrument.SubInstruments[0];
  return sub && sub.fixedKey > 0 ? sub.fixedKey - 1 : fallback;
}

/**
 * OSMD のカーソル（イテレーター）で楽譜を先頭から走査し、演奏イベント列を作る。
 * 表示と同じデータから作るので、楽譜と音がずれない。
 */
export function buildPerformance(osmd: OpenSheetMusicDisplay): Performance {
  const parts = buildParts(osmd);
  const dynamics = new Dynamics(osmd);
  const partIndexOf = new Map<Instrument, number>();
  osmd.Sheet.Instruments.forEach((inst, i) => partIndexOf.set(inst, i));

  const notes: NoteEvent[] = [];
  const steps: Step[] = [];

  osmd.cursor.reset();
  const it = osmd.cursor.Iterator;
  let seconds = 0;
  let prevTimestamp = 0;
  let bpm = DEFAULT_BPM;
  let totalTime = 0;

  while (!it.EndReached) {
    const timestamp = it.CurrentEnrolledTimestamp.RealValue;
    // 全音符 = 4 拍。前の位置からの経過を、その間のテンポで秒に換算する。
    seconds += Math.max(0, timestamp - prevTimestamp) * (240 / bpm);
    prevTimestamp = timestamp;
    if (it.CurrentBpm > 0) bpm = it.CurrentBpm;
    const secondsPerWhole = 240 / bpm;

    steps.push({ time: seconds, enrolledTime: timestamp, bpm });

    for (const voiceEntry of it.CurrentVoiceEntries) {
      if (voiceEntry.IsGrace) continue;
      const instrument = voiceEntry.ParentVoice.Parent;
      const partIndex = partIndexOf.get(instrument);
      if (partIndex === undefined || !instrument.Audible) continue;
      const part = parts[partIndex];

      for (const note of voiceEntry.Notes) {
        if (note.isRest() || note.IsCueNote || !note.Pitch) continue;
        // タイの途中・終わりの音符は、最初の音符で長さをまとめて鳴らす。
        const tie = note.NoteTie;
        if (tie && tie.StartNote !== note) continue;
        const length = tie ? tie.Duration.RealValue : note.Length.RealValue;

        // OSMD の halfTone は C4 = 48。MIDI は C4 = 60。移調楽器は実音に直す。
        const writtenKey = note.halfTone + 12;
        const key = part.isDrum
          ? drumKey(note, instrument, writtenKey)
          : writtenKey + (instrument.PlaybackTranspose ?? 0);
        if (key < 0 || key > 127) continue;

        const duration = Math.max(0.05, length * secondsPerWhole);
        // 強弱は楽譜上の位置で決める（反復で戻っても同じ箇所は同じ強さ）
        const sourceTime = voiceEntry.ParentSourceStaffEntry.AbsoluteTimestamp.RealValue;
        const velocity = dynamics.velocityAt(partIndex, sourceTime);
        notes.push({ time: seconds, duration, key, velocity, partIndex });
        totalTime = Math.max(totalTime, seconds + duration);
      }
    }
    it.moveToNext();
  }
  osmd.cursor.reset();

  notes.sort((a, b) => a.time - b.time);
  return {
    parts,
    notes,
    steps,
    totalTime: Math.max(totalTime, seconds),
    initialBpm: steps[0]?.bpm ?? DEFAULT_BPM,
  };
}
