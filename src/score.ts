import type { Instrument, Note, OpenSheetMusicDisplay } from "opensheetmusicdisplay";
import { Dynamics } from "./dynamics";
import { Pedals, type PedalEvent } from "./pedal";

/** OSMD の MidiInstrument.Percussion の値。 */
const PERCUSSION = 128;
const DEFAULT_BPM = 120;

/** 演奏する 1 音。時刻は曲頭からの秒。 */
export interface NoteEvent {
  time: number;
  duration: number;
  key: number;
  velocity: number;
  partIndex: number;
  /** 同じ声部のスラーでつながる前の音高と、次の音への受け渡し時刻。 */
  slurFrom?: number;
  slurUntil?: number;
}

/** 楽譜上の 1 パート（楽器）。 */
export interface Part {
  index: number;
  name: string;
  program: number;
  isDrum: boolean;
  volume: number;
}

/** カーソル位置。enrolledTime は OSMD の反復展開後タイムスタンプ（全音符単位）。 */
export interface Step {
  time: number;
  enrolledTime: number;
  /** 楽譜上の位置（反復展開前の絶対タイムスタンプ、全音符単位）。反復で同じ箇所を通ると同じ値になる。 */
  sourceTime: number;
  /** この位置での楽譜上のテンポ（4 分音符 = 1 拍の BPM）。 */
  bpm: number;
}

export interface Performance {
  parts: Part[];
  notes: NoteEvent[];
  /** ダンパーペダルの操作（時刻順）。 */
  pedals: PedalEvent[];
  steps: Step[];
  totalTime: number;
  /** 曲頭のテンポ（BPM）。テンポ変更の基準にする。 */
  initialBpm: number;
}

function isDrumInstrument(instrument: Instrument): boolean {
  return instrument.SubInstruments.some((sub) => sub.midiInstrumentID === PERCUSSION || sub.fixedKey > 0);
}

function buildParts(osmd: OpenSheetMusicDisplay): Part[] {
  return osmd.Sheet.Instruments.map((instrument, index) => {
    const isDrum = isDrumInstrument(instrument);
    const program = isDrum ? 0 : Math.min(Math.max(instrument.MidiInstrumentId ?? 0, 0), 127);
    return {
      index,
      name: instrument.Name || `パート ${index + 1}`,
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
  const pedals = new Pedals(osmd);
  const partIndexOf = new Map<Instrument, number>();
  osmd.Sheet.Instruments.forEach((inst, i) => partIndexOf.set(inst, i));

  const notes: NoteEvent[] = [];
  const steps: Step[] = [];
  const slurs = new Map<Note["ParentVoiceEntry"]["ParentVoice"], {
    previous: NoteEvent; nextSource: number; endSource: number;
  }>();

  osmd.cursor.reset();
  const it = osmd.cursor.Iterator;
  let seconds = 0;
  let prevTimestamp = 0;
  let bpm = DEFAULT_BPM;
  let totalTime = 0;
  /** ひとつ前の位置。次の位置に進んだときに、その間にあるペダル記号を演奏時刻に直す。 */
  let prevStep: { source: number; seconds: number; secondsPerWhole: number; continuous: boolean } | undefined;

  while (!it.EndReached) {
    const timestamp = it.CurrentEnrolledTimestamp.RealValue;
    const elapsed = Math.max(0, timestamp - prevTimestamp);
    // 全音符 = 4 拍。前の位置からの経過を、その間のテンポで秒に換算する。
    seconds += elapsed * (240 / bpm);
    prevTimestamp = timestamp;
    if (it.CurrentBpm > 0) bpm = it.CurrentBpm;
    const secondsPerWhole = 240 / bpm;

    // 楽譜上の位置が前の位置の続きでなければ、反復などで飛んでいる。
    const source = it.CurrentSourceTimestamp.RealValue;
    if (prevStep) pedals.advance(prevStep.source, elapsed, prevStep.seconds, prevStep.secondsPerWhole, prevStep.continuous);
    const continuous = !!prevStep && Math.abs(source - (prevStep.source + elapsed)) < 1e-6;
    if (!continuous) slurs.clear();
    prevStep = { source, seconds, secondsPerWhole, continuous };

    steps.push({ time: seconds, enrolledTime: timestamp, sourceTime: source, bpm });

    for (const voiceEntry of it.CurrentVoiceEntries) {
      if (voiceEntry.IsGrace) continue;
      const instrument = voiceEntry.ParentVoice.Parent;
      const partIndex = partIndexOf.get(instrument);
      if (partIndex === undefined || !instrument.Audible) continue;
      const part = parts[partIndex];
      const voice = voiceEntry.ParentVoice;
      const single = voiceEntry.Notes.length === 1;
      if (!single) slurs.delete(voice);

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
        const event: NoteEvent = { time: seconds, duration, key, velocity, partIndex };
        notes.push(event);
        if (single) {
          const span = slurs.get(voice);
          let endSource = -Infinity;
          if (span && Math.abs(span.nextSource - sourceTime) < 1e-6 && sourceTime <= span.endSource + 1e-6) {
            event.slurFrom = span.previous.key;
            span.previous.slurUntil = seconds;
            endSource = span.endSource;
          }
          for (const slur of note.NoteSlurs) {
            if (slur.StartNote === note && slur.EndNote?.ParentVoiceEntry.ParentVoice === voice) {
              endSource = Math.max(endSource, slur.EndNote.getAbsoluteTimestamp().RealValue);
            }
          }
          if (sourceTime + length <= endSource + 1e-6) {
            slurs.set(voice, { previous: event, nextSource: sourceTime + length, endSource });
          } else slurs.delete(voice);
        }
        totalTime = Math.max(totalTime, seconds + duration);
      }
    }
    it.moveToNext();
  }
  osmd.cursor.reset();

  totalTime = Math.max(totalTime, seconds);
  if (prevStep) {
    const rest = (totalTime - prevStep.seconds) / prevStep.secondsPerWhole;
    pedals.advance(prevStep.source, rest, prevStep.seconds, prevStep.secondsPerWhole, prevStep.continuous);
  }
  pedals.finish(totalTime);

  notes.sort((a, b) => a.time - b.time);
  return {
    parts,
    notes,
    pedals: pedals.events,
    steps,
    totalTime,
    initialBpm: steps[0]?.bpm ?? DEFAULT_BPM,
  };
}
