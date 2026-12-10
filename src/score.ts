import { ArticulationEnum, type Instrument, type Note, type OpenSheetMusicDisplay, type VoiceEntry } from "opensheetmusicdisplay";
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
  /**
   * 奏法の記号による音の長さ（音符の長さに対する割合）。記号がなければ省く（再生側の既定の長さ）。
   * スタッカート 0.5、スタッカーティッシモとスピッカート 0.3、ポルタート（テヌート + スタッカート）0.75、テヌート 1。
   */
  length?: number;
  /** アクセントの強さ（0〜1）。アクセント（>）0.7、マルカート（^）1、弱いアクセント 0.4。なければ省く。 */
  accent?: number;
  spiccato?: boolean;
  /** 小節内の拍の強さ（+1 = 小節頭、+0.35 = 中強拍、0 = 拍の頭、-0.45 = 拍の裏）。ヒューマナイズに使う。 */
  beatWeight?: number;
}

/** 奏法の記号から、音の長さの割合とアクセントの強さを決める。 */
function readArticulations(voiceEntry: VoiceEntry): Pick<NoteEvent, "length" | "accent" | "spiccato"> {
  let staccato = 0;
  let spiccato = false;
  let tenuto = false;
  let portato = false;
  let accent = 0;
  for (const { articulationEnum: mark } of voiceEntry.Articulations) {
    switch (mark) {
      case ArticulationEnum.staccato: staccato = Math.max(staccato, 1); break;
      case ArticulationEnum.staccatissimo: staccato = 2; break;
      case ArticulationEnum.spiccato: spiccato = true; staccato = 2; break;
      case ArticulationEnum.tenuto: tenuto = true; break;
      case ArticulationEnum.detachedlegato: portato = true; break;
      case ArticulationEnum.accent: accent = Math.max(accent, 0.7); break;
      case ArticulationEnum.strongaccent:
      case ArticulationEnum.invertedstrongaccent:
      case ArticulationEnum.marcatoup:
      case ArticulationEnum.marcatodown: accent = 1; break;
      case ArticulationEnum.softaccent: accent = Math.max(accent, 0.4); break;
    }
  }
  const length = portato || (tenuto && staccato === 1) ? 0.75 : staccato === 2 ? 0.3 : staccato === 1 ? 0.5 : tenuto ? 1 : undefined;
  return { length, spiccato: spiccato || undefined, accent: accent > 0 ? accent : undefined };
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

/** 小節の始まり（演奏順）。反復で同じ小節を通るたびに 1 つずつ入る。 */
export interface MeasureMark {
  /** 小節が始まる演奏時刻（秒）。 */
  time: number;
  /** 小節番号。 */
  number: number;
  /** この小節に付いた練習番号（A、B、C など）。 */
  rehearsal?: string;
}

/** メトロノームの 1 拍。 */
export interface Beat {
  /** 演奏時刻（秒）。 */
  time: number;
  /** 小節の頭の拍か。 */
  accent: boolean;
}

export interface Performance {
  parts: Part[];
  notes: NoteEvent[];
  /** ダンパーペダルの操作（時刻順）。 */
  pedals: PedalEvent[];
  steps: Step[];
  /** 小節の始まり（時刻順）。再生位置のスライダーの目盛りに使う。 */
  measures: MeasureMark[];
  /** メトロノームの拍（時刻順）。 */
  beats: Beat[];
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
 * メトロノームの拍の時刻を作る。拍は拍子の分母の音符ごと（4/4 なら 4 分音符）。
 * 8 分の 6・9・12 拍子は、付点 4 分音符ごと（1 小節に 2・3・4 拍）。
 * 曲の頭の短い小節（アウフタクト）は、次の小節の頭から逆に数えた位置に拍を置く。
 */
function buildBeats(
  steps: Step[],
  spans: { enrolled: number; duration: number; numerator: number; denominator: number }[],
): Beat[] {
  const beats: Beat[] = [];
  let stepIndex = 0;
  // 位置（全音符単位）を演奏時刻に直す。位置と位置の間は、手前の位置のテンポで進む（buildPerformance と同じ数え方）。
  const timeAt = (enrolled: number): number => {
    while (stepIndex + 1 < steps.length && steps[stepIndex + 1].enrolledTime <= enrolled + 1e-9) stepIndex++;
    const step = steps[stepIndex];
    return step.time + Math.max(0, enrolled - step.enrolledTime) * (240 / step.bpm);
  };
  spans.forEach((span, i) => {
    const compound = span.denominator === 8 && span.numerator >= 6 && span.numerator % 3 === 0;
    const beat = compound ? 3 / 8 : 1 / span.denominator;
    const end = i + 1 < spans.length ? spans[i + 1].enrolled : span.enrolled + span.duration;
    const length = end - span.enrolled;
    const pickup = i === 0 && length < span.numerator / span.denominator - 1e-6;
    const offset = pickup ? length - Math.floor(length / beat + 1e-6) * beat : 0;
    for (let k = 0; span.enrolled + offset + k * beat < end - 1e-6; k++) {
      beats.push({ time: timeAt(span.enrolled + offset + k * beat), accent: k === 0 && !pickup });
    }
  });
  return beats;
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
  const measures: MeasureMark[] = [];
  /** 小節ごとの、始まりの位置（反復展開後、全音符単位）、長さ、拍子。拍の時刻を作るのに使う。 */
  const spans: { enrolled: number; duration: number; numerator: number; denominator: number }[] = [];
  let measureIndex = -1;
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

    // 小節が変わったか、反復で飛んだら、小節の始まりとして記録する。
    if (it.CurrentMeasureIndex !== measureIndex || !continuous) {
      measureIndex = it.CurrentMeasureIndex;
      const measure = it.CurrentMeasure;
      const rehearsal = measure?.rehearsalExpression?.label?.trim();
      measures.push({ time: seconds, number: measure?.MeasureNumber ?? measureIndex + 1, ...(rehearsal ? { rehearsal } : {}) });
      const signature = measure?.ActiveTimeSignature;
      spans.push({
        enrolled: timestamp,
        duration: measure?.Duration?.RealValue ?? 1,
        numerator: signature?.Numerator || 4,
        denominator: signature?.Denominator || 4,
      });
    }

    for (const voiceEntry of it.CurrentVoiceEntries) {
      if (voiceEntry.IsGrace) continue;
      const instrument = voiceEntry.ParentVoice.Parent;
      const partIndex = partIndexOf.get(instrument);
      if (partIndex === undefined || !instrument.Audible) continue;
      const part = parts[partIndex];
      const voice = voiceEntry.ParentVoice;
      const single = voiceEntry.Notes.length === 1;
      if (!single) slurs.delete(voice);
      const articulation = readArticulations(voiceEntry);
      // 短く切る音は、スラーの中でも次の音へつなげない（スラーの付いたスタッカートは、1 音ずつ区切って弾く）。
      const detached = articulation.length !== undefined && articulation.length < 1;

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
        // 小節内の位置から拍の強さを決める（ヒューマナイズ用）。
        const inMeasure = voiceEntry.ParentSourceStaffEntry.Timestamp.RealValue;
        const ts = voiceEntry.ParentSourceStaffEntry.VerticalContainerParent?.ParentMeasure?.ActiveTimeSignature;
        const num = ts?.Numerator ?? 4;
        const den = ts?.Denominator ?? 4;
        const beat = 1 / den;
        let beatWeight = -0.45;
        if (inMeasure < 1e-4) {
          beatWeight = 1;
        } else if (num === 4 && Math.abs(inMeasure - 2 * beat) < 1e-4) {
          beatWeight = 0.35;
        } else if (num === 6 && Math.abs(inMeasure - 3 * beat) < 1e-4) {
          beatWeight = 0.35;
        } else if (Math.abs((inMeasure / beat) - Math.round(inMeasure / beat)) < 1e-3) {
          beatWeight = 0;
        }
        const event: NoteEvent = { time: seconds, duration, key, velocity, partIndex, beatWeight, ...articulation };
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
          if (sourceTime + length <= endSource + 1e-6 && !detached) {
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
    measures,
    beats: buildBeats(steps, spans),
    totalTime,
    initialBpm: steps[0]?.bpm ?? DEFAULT_BPM,
  };
}
