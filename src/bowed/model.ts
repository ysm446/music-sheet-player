/**
 * 擦弦楽器（バイオリン、ビオラ、チェロ、コントラバス）の物理モデル音源（DSP 本体）。
 * 弦と弓のモデルは共通で、楽器ごとに胴の共鳴・音色・ビブラートを変える。
 *
 * Web Audio に依存しない。AudioWorklet（processor.ts）から使うほか、Node で単体で動かして検証できる。
 * Node の型除去でそのまま実行できるよう、enum やコンストラクター引数プロパティは使わない。
 *
 * モデルの構成:
 * - 弦: デジタルウェーブガイド。弓の位置で 2 つに分け、弓〜駒と弓〜ナット（指）を往復する波を遅延線で表す。
 * - 弓: 弓と弦の摩擦を毎サンプル解く。摩擦は「弦が弓に貼りつく（スティック）」と「滑る（スリップ）」を
 *   行き来し、滑り速度が大きいほど摩擦が小さくなる。これにより弦がのこぎり波状に振動する（ヘルムホルツ運動）。
 *   2 つの状態のどちらも成り立つ場合は、いまの状態を保つ（フリードランダーの規則）。
 * - 音色と強弱: 実際の弦では、弓の圧力が弱いほど振動の角が丸くなり、音が柔らかくなる。
 *   このモデルの摩擦は切り替わりが常に鋭く、圧力や弦の損失、弓の位置を変えても音色がほとんど変わらない
 *   （毎周期、摩擦が角を鋭くし直す）。そこで、駒から胴に伝わる力にローパスをかけ、
 *   その遮断周波数を弾く強さに連動させて、弱い音ほど柔らかくしている。
 * - 弓の位置: 音ごとに、強さとひと弓の長さから決める（bowPosition）。弱い音は指板寄り、強い音と長い音は駒寄り。
 *   駒に寄せるほど弓を遅く動かし（音量は変わらない）、音色のローパスを明るくし、弓の毛が擦れる音を減らす。
 * - ビブラート: 指で弦長を揺らす。鳴り始めてしばらくしてからかかる。胴の共鳴を通ることで音量と音色も揺れる。
 * - 胴: 共鳴（空気の共鳴、表板・裏板の共鳴、駒の山）を並列の共振フィルターで表す。
 *   その上に幅の狭い共鳴を密に重ねて、倍音ごとの強さの違いを作る。
 *
 * 摩擦の非線形で高い倍音が生じるので、弦と胴は出力の 2 倍のサンプリング周波数で計算する。
 */

import type { BowedSnapshot, InstrumentEngine } from "../worklet/messages";

const OVERSAMPLE = 2;
const MAX_VOICES = 16;
const BLOCK = 128;
/** 発音できる範囲。コントラバスの最低音（5 弦の C1 = 24）まで。 */
const MIN_KEY = 24;
const MAX_KEY = 108;

/** 弦長に対する弓の位置（駒から）の基準。弓の速さ（bowVelocity）と圧力（bowForce）は、この位置での値。 */
const BOW_POSITION = 0.11;
/**
 * 音ごとの弓の位置。弱い音は指板寄り、強い音は駒寄りで弾く（BOW_POSITION_BY_VELOCITY。ベロシティ 80 で基準の位置）。
 * 弦の振幅は「弓の速さ ÷ 弓の位置」に比例するので、駒に寄せるほど弓を遅くして、音量は変えない。
 * 長い音は、その位置では弓の長さ（楽器ごとの bowLength）が足りなくなる。足りる速さになるところまで駒に寄せる。
 * 位置は BOW_POSITION_MIN〜BOW_POSITION_MAX に収める（これより駒に寄せると、強い音で音程が下がって振動が乱れる）。
 * 低い音（BOW_POSITION_MIN_BY_KEY）は、基準の位置より駒には寄せない（寄せると振動が荒れる）。
 * 圧力は、基準の位置より駒に寄せたぶんだけ上げる（弓の位置に反比例。FORCE_BY_POSITION 乗）。実際の弦でも、
 * 駒に近いほど強い圧力が要る。圧力を変えずに駒へ寄せると、1 周期に 2 回滑る振動になって基音が 10 dB ほど弱くなる音が
 * 増えた。指板寄りでは圧力を下げない（下げると、低い音で同じ症状が増えた）。
 *
 * このモデルでは、弓の位置を変えても倍音の並びはほとんど変わらない（測ると ±1〜2 dB。弓の位置が節になる倍音が
 * 少し弱くなるだけ）。実際の楽器では、駒に寄せて遅く重く弾くと振動の角が鋭くなって明るく詰まった音になり、
 * 指板寄りで速く軽く弾くと息の混じった柔らかい音になる。そこで次の 2 つを弓の位置に連動させる。
 * - 音色のローパス: その強さのふだんの位置より駒に寄せたぶん、遮断周波数を上げる（比の TONE_BY_POSITION 乗）。
 *   ふだんの位置で弾く音の明るさは、これまでどおり強さだけで決まる。
 * - 弓の毛が擦れる音: 弓の速さに比例させる（基準の位置からの比の HISS_BY_POSITION 乗）。
 */
const BOW_POSITION_BY_VELOCITY: Points = [[30, 0.15], [80, BOW_POSITION], [120, 0.09]];
const BOW_POSITION_MIN = 0.085;
const BOW_POSITION_MIN_BY_KEY: Points = [[59, BOW_POSITION], [66, BOW_POSITION_MIN]];
const FORCE_BY_POSITION = 1;
const BOW_POSITION_MAX = 0.15;
const TONE_BY_POSITION = 1.5;
const HISS_BY_POSITION = 1;
/** 静止摩擦係数と動摩擦係数、摩擦が下がり始める滑り速度（m/s）。 */
const MU_STATIC = 0.8;
const MU_DYNAMIC = 0.3;
const SLIP_VELOCITY = 0.05;

/** 弓の速さ・圧力が変わる速さ（秒）。 */
const FORCE_TIME = 0.012;
const RELEASE_TIME = 0.03;
/** 離鍵してから弓を弦から離すまでの時間（秒）。この間、止まった弓が弦の振動を抑える。 */
const LIFT_DELAY = 0.07;

/** ビブラートが始まってから、深さが最大になるまでの時間（秒）。 */
const VIBRATO_RAMP = 0.35;
/** 改良版モデルのビブラート: 立ち上がりを早め、手首・指の非対称な往復波形で自然に歌わせる。 */
const ENHANCED_VIBRATO_RAMP = 0.25;
/**
 * ひと弓の中での弓の速さの変化。弾き始めは少し抑え、途中でふくらませ、終わりに向けて抜く。
 * 圧力も弓の速さに比例させて動かす（比を保たないと、振動が不安定になったり音程が下がったりする）。
 * 音色のローパスも連動させ、ふくらんだところで明るくする。
 * ひと弓の長さが SHAPE_MIN 秒より短い音や、長さが分からない音には付けない。SHAPE_FULL 秒以上で最大になる。
 * 弓の速さは、弾き始めが 1 − 0.4 × SHAPE_DEPTH 倍、山が 1 + SHAPE_DEPTH 倍、終わりが 1 − 1.2 × SHAPE_DEPTH 倍。
 * 山は、ひと弓の SHAPE_PEAK の位置（SHAPE_PEAK_MIN〜SHAPE_PEAK_MAX 秒の範囲に収める）。
 */
const SHAPE_DEPTH = 0.1;
const SHAPE_MIN = 0.3;
const SHAPE_FULL = 1;
const SHAPE_PEAK = 0.4;
const SHAPE_PEAK_MIN = 0.25;
const SHAPE_PEAK_MAX = 1.2;
/** 音色のローパスの遮断周波数を、弓の速さの変化の何乗に連動させるか。 */
const SHAPE_TONE = 1.5;
/**
 * 手の揺らぎ。ゆっくりした 2 つの波（周期は音ごとに少し変える）を重ねたもので、
 * 弓の速さ、圧力（弓の速さに対する比）、ビブラートの深さと速さを、それぞれ別の位相で揺らす。値は揺れの最大の割合。
 */
const DRIFT_BOW = 0.04;
const DRIFT_FORCE = 0.06;
const DRIFT_VIBRATO_DEPTH = 0.15;
const DRIFT_VIBRATO_RATE = 0.04;

/** ひと弓の中の位置 t（秒）での、弓の速さの倍率。duration はひと弓の長さ（秒。0 は不明）。bowUp が true なら上げ弓（後半寄りの山）。 */
export function strokeShape(t: number, duration: number, bowUp?: boolean): number {
  if (!(duration >= SHAPE_MIN)) return 1;
  const depth = SHAPE_DEPTH * Math.min(1, (duration - SHAPE_MIN) / (SHAPE_FULL - SHAPE_MIN));
  const peakRatio = bowUp === undefined ? SHAPE_PEAK : bowUp ? 0.55 : 0.32;
  const peak = Math.min(SHAPE_PEAK_MAX, Math.max(SHAPE_PEAK_MIN, peakRatio * duration));
  const startDrop = bowUp === undefined ? 0.4 : bowUp ? 0.75 : 0.15;
  const endDrop = bowUp === undefined ? 1.2 : bowUp ? 0.85 : 1.4;
  if (t < peak) return 1 - startDrop * depth + (1 + startDrop) * depth * (0.5 - 0.5 * Math.cos((Math.PI * t) / peak));
  const x = Math.min(1, (t - peak) / (duration - peak));
  return 1 + depth - (1 + endDrop) * depth * (0.5 - 0.5 * Math.cos(Math.PI * x));
}

/**
 * 弓の毛が擦れる音。弦が弓から滑っている間だけ、滑る速さに比例した雑音を、駒から胴に伝わる力に足す。
 * 弦は 1 周期に 1 回滑るので、雑音は音の高さに合わせて断続する。音色のローパスは通さない
 * （弱い音でも擦れる音は残る）。雑音は HISS_CUTOFF（Hz。楽器の音色の倍率を掛ける）より上の成分だけにする。
 * 弾き始めは、HISS_ATTACK 倍まで強め、HISS_ATTACK_TIME 秒の速さで元に戻す（弾き始めのかすれ）。
 * スラーの途中の音では強めない。
 */
const HISS_LEVEL = 0.15;
const HISS_CUTOFF = 1500;
const HISS_ATTACK = 6;
const HISS_ATTACK_TIME = 0.05;

/**
 * 弾き始めの噛みつき（アクセント、マルカート、スタッカートの頭）。弓を弦に食い込ませてから速く動かし始める。
 * 発音のときに渡される強さ bite（0〜1）に応じて、弾き始めだけ弓の速さを 1 + BITE_DEPTH × bite 倍まで上げ、
 * BITE_TIME 秒の速さで元に戻す。圧力（弓の速さとの比を保つ）と音色のローパスも連動するので、
 * 頭が大きく明るくなり、すぐ元の強さに落ち着く。弓の動き出しも BITE_ATTACK × bite の割合だけ速くし、
 * 弓の毛が擦れる音も頭だけ BITE_HISS × bite 倍ぶん足す。
 * 低い音は、弓を急に速く強く動かすと振動が乱れて音程が下がるので、BITE_BY_KEY の割合に弱める。
 * 強い音も、弓の速さが BITE_MAX_VELOCITY（m/s）を超えないところまでにする。
 */
const BITE_DEPTH = 1.1;
const BITE_TIME = 0.07;
const BITE_ATTACK = 0.5;
const BITE_HISS = 4;
const BITE_BY_KEY: Points = [[36, 0.3], [48, 0.5], [62, 1]];
const BITE_MAX_VELOCITY = 0.72;

/** 弓の速さに混ぜる揺らぎ（弓の毛のざらつき）。 */
const BOW_NOISE = 0.04;

/**
 * 表示用の弦の形の取り出し。弦は 1 秒に数百回振動するので、振動の周期に合わせて少しずつ
 * ずらした瞬間を取り出し、ゆっくり動いて見えるようにする（ストロボ）。
 * 1 秒におよそ VISUAL_RATE 回取り出し、見かけ上 1 秒に VISUAL_SLOW 周期ぶん進める。
 */
const VISUAL_RATE = 30;
/** 弦の形を何点で取り出すか。 */
const STRING_POINTS = 128;
const VISUAL_SLOW = 1;
/** 弦が滑り始めた瞬間に、周期の数え方を実際の振動へ寄せる強さ（音程のわずかなずれで見かけの速さが変わらないように）。 */
const VISUAL_LOCK = 0.1;
/** 表示用に取り出す倍音の数の上限と、周波数の上限（Hz）。 */
const HARMONICS_MAX = 40;
const HARMONICS_TOP = 12000;

const SILENCE = 1e-5;
const KILL_SECONDS = 0.015;
const OUTPUT_GAIN = 0.13;

type Points = ReadonlyArray<readonly [number, number]>;

/** 楽器ごとの設定。 */
export interface BowedInstrument {
  /**
   * 胴の共鳴の周波数を、バイオリンの何倍にするか。低い共鳴（空気・板の共鳴）と高い共鳴（駒の山）で分ける。
   * 大きい楽器ほど共鳴が低いが、高い共鳴は大きさほどには下がらない。
   */
  bodyScaleLow: number;
  bodyScaleHigh: number;
  /**
   * 胴の細かい共鳴の強さ（0 でなし）。ビブラートで音程が揺れると、倍音が細かい山と谷を横切って、
   * 倍音ごとに別々に強さが揺れる。
   */
  bodyDetail: number;
  /** 音色のローパスの遮断周波数の倍率。大きい楽器ほど暗い音にする。 */
  toneScale: number;
  /** 弓の毛が擦れる音の強さの倍率（0 でなし）。 */
  bowHiss: number;
  /** ビブラートの速さ（Hz）、深さ（周波数の比。0.006 で約 ±10 セント）、始まるまでの時間（秒）。 */
  vibratoRate: number;
  vibratoDepth: number;
  vibratoDelay: number;
  /** 最低弦の開放の音高。これ以下の音は指で押さえないので、ビブラートをかけない。 */
  lowestOpen: number;
  /**
   * 開放弦の音高（低い順）。音は、その音が出せるいちばん高い弦で弾くものとする（指がナットに近い位置）。
   * スラーの中で次の音が同じ弦で、手の届く範囲（fingerSpan 半音以内）なら指で弦長を変える。
   * 別の弦か、それより大きな跳躍なら、次の音を弾き始める（前の音と短く入れ替える）。
   * fingerSpan は、指で弦長を変えたあとの振動の落ち着き方を測って決めた。チェロとコントラバスは、
   * 大きな跳躍を指で移ると、強い音で振動が 0.3 秒ほど乱れることがある。
   */
  openStrings: readonly number[];
  fingerSpan: number;
  /** ひと弓で使える弓の長さ（m）。長い音で弓の位置を決めるのに使う。 */
  bowLength: number;
  /** 音域ごとの音量バランスの補正（出力を測って調整した値）。 */
  outGain: Points;
  /**
   * 改良版モデルを使うか（`violin2` / `viola2` / `cello2` / `contrabass2`）。
   * 弦の曲げ剛性（分散）、指押さえ時の高域損失、弦ごとの音色差、開放弦の共鳴、
   * 松脂の微細スティックスリップゆらぎ・有限弓毛幅・弓位置ドリフト、
   * 実測フォルマント胴共鳴・2次駒ロールオフ・4段木箱拡散、高精度デシメーション、
   * スラーの連続指移動（シフティング）、有機的ビブラート、実際の弓向き反転による弓返しを有効にする。
   */
  enhanced?: boolean;
  /**
   * 改良版のうち、こもりを抑えた明瞭な音色にするか（`violin3` / `viola3` / `cello3` / `contrabass3`。enhanced と合わせて使う）。
   * 胴の 4〜5.5 kHz の共鳴を戻して 2 次駒ロールオフを高くし、中域の谷を浅く、
   * 弓毛幅の空間平均を弱め、弓擦れ音の上限を上げる。摩擦と奏法は改良版のまま。
   */
  clear?: boolean;
  /**
   * アコースティック録音（木胴弦楽器の生演奏）の帯域傾斜と弓返しに合わせた調整にするか（`violin4` / `viola4` / `cello4` / `contrabass4`。enhanced と合わせて使う）。
   * 主共鳴の谷を埋めて基音の太さを支え、エレキっぽさの原因になる中高域（バイオリン基準 1〜3.5 kHz）の張り出しを抑え、
   * 1 次駒ロールオフと広い松脂の空気帯域で高域の抜けを残す。同音連打は弦の振動を保ったまま区切り、短い音符にも運弓の弧を付ける。
   */
  acoustic?: boolean;
}

export const BOWED_INSTRUMENTS = {
  violin: {
    bodyScaleLow: 1,
    bodyScaleHigh: 1,
    bodyDetail: 1,
    toneScale: 1,
    bowHiss: 1,
    vibratoRate: 5.7,
    vibratoDepth: 0.008,
    vibratoDelay: 0.2,
    lowestOpen: 55,
    openStrings: [55, 62, 69, 76],
    fingerSpan: 7,
    bowLength: 0.55,
    outGain: [[55, 1.5], [60, 1], [84, 1], [100, 0.8]],
  },
  violin2: {
    bodyScaleLow: 1,
    bodyScaleHigh: 1,
    bodyDetail: 1,
    toneScale: 1.05,
    bowHiss: 1,
    vibratoRate: 5.7,
    vibratoDepth: 0.011,
    vibratoDelay: 0.15,
    lowestOpen: 55,
    openStrings: [55, 62, 69, 76],
    fingerSpan: 7,
    bowLength: 0.55,
    outGain: [[55, 1.48], [61, 1.32], [65, 1.60], [69, 1.44], [73, 1.66], [84, 1.68], [94, 1.35], [100, 1.05]],
    enhanced: true,
  },
  violin3: {
    bodyScaleLow: 1,
    bodyScaleHigh: 1,
    bodyDetail: 1,
    toneScale: 1.05,
    bowHiss: 1,
    vibratoRate: 5.7,
    vibratoDepth: 0.011,
    vibratoDelay: 0.15,
    lowestOpen: 55,
    openStrings: [55, 62, 69, 76],
    fingerSpan: 7,
    bowLength: 0.55,
    // violin2 の値の 0.83 倍（高域を戻したぶん大きくなる音量を、violin2 にそろえる）。
    outGain: [[55, 1.23], [61, 1.10], [65, 1.33], [69, 1.20], [73, 1.38], [84, 1.40], [94, 1.12], [100, 0.87]],
    enhanced: true,
    clear: true,
  },
  violin4: {
    bodyScaleLow: 1,
    bodyScaleHigh: 1,
    bodyDetail: 0.85,
    toneScale: 1.02,
    bowHiss: 1,
    vibratoRate: 5.6,
    vibratoDepth: 0.0095,
    vibratoDelay: 0.16,
    lowestOpen: 55,
    openStrings: [55, 62, 69, 76],
    fingerSpan: 7,
    bowLength: 0.55,
    // 1〜3.5 kHz を抑えたぶん高音域（基音がその帯域に入る E 線ハイポジション）が細くならないよう、音域ごとの音量を violin2 / violin3 にそろえる。
    outGain: [[55, 1.28], [61, 1.34], [65, 1.55], [69, 1.60], [73, 1.76], [79, 2.36], [84, 2.52], [88, 2.92], [94, 2.56], [100, 2.48]],
    enhanced: true,
    acoustic: true,
  },
  viola: {
    bodyScaleLow: 0.82,
    bodyScaleHigh: 0.9,
    bodyDetail: 1,
    toneScale: 0.85,
    bowHiss: 1,
    vibratoRate: 5.4,
    vibratoDepth: 0.0055,
    vibratoDelay: 0.22,
    lowestOpen: 48,
    openStrings: [48, 55, 62, 69],
    fingerSpan: 7,
    bowLength: 0.55,
    outGain: [[48, 1.6], [54, 1.3], [57, 1], [96, 1]],
  },
  viola2: {
    bodyScaleLow: 0.82,
    bodyScaleHigh: 0.9,
    bodyDetail: 1,
    toneScale: 0.88,
    bowHiss: 1,
    vibratoRate: 5.4,
    vibratoDepth: 0.0075,
    vibratoDelay: 0.17,
    lowestOpen: 48,
    openStrings: [48, 55, 62, 69],
    fingerSpan: 7,
    bowLength: 0.55,
    outGain: [[48, 1.65], [54, 1.38], [58, 1.62], [66, 1.56], [76, 1.60], [87, 1.68], [96, 1.25]],
    enhanced: true,
  },
  viola3: {
    bodyScaleLow: 0.82,
    bodyScaleHigh: 0.9,
    bodyDetail: 1,
    toneScale: 0.88,
    bowHiss: 1,
    vibratoRate: 5.4,
    vibratoDepth: 0.0075,
    vibratoDelay: 0.17,
    lowestOpen: 48,
    openStrings: [48, 55, 62, 69],
    fingerSpan: 7,
    bowLength: 0.55,
    // viola2 の値の約 0.9 倍（高い音域は 0.76〜0.85 倍）。高域を戻したぶん大きくなる音量を、viola2 にそろえる。
    outGain: [[48, 1.48], [54, 1.24], [58, 1.46], [66, 1.40], [76, 1.36], [87, 1.28], [96, 1.21]],
    enhanced: true,
    clear: true,
  },
  viola4: {
    bodyScaleLow: 0.82,
    bodyScaleHigh: 0.9,
    bodyDetail: 0.85,
    toneScale: 0.86,
    bowHiss: 1,
    vibratoRate: 5.3,
    vibratoDepth: 0.0068,
    vibratoDelay: 0.18,
    lowestOpen: 48,
    openStrings: [48, 55, 62, 69],
    fingerSpan: 7,
    bowLength: 0.55,
    // 中高域（0.85〜3 kHz）を抑えたぶん高音域が細くならないよう、音域ごとの音量を viola2 / viola3 にそろえる。
    outGain: [[48, 1.38], [54, 1.19], [58, 1.42], [66, 1.38], [76, 2.08], [84, 2.65], [88, 2.45], [96, 3.08]],
    enhanced: true,
    acoustic: true,
  },
  cello: {
    bodyScaleLow: 0.38,
    bodyScaleHigh: 0.6,
    bodyDetail: 1,
    toneScale: 0.6,
    bowHiss: 1,
    vibratoRate: 5.0,
    vibratoDepth: 0.005,
    vibratoDelay: 0.25,
    lowestOpen: 36,
    openStrings: [36, 43, 50, 57],
    fingerSpan: 4,
    bowLength: 0.5,
    outGain: [[36, 2.2], [45, 1.6], [51, 1], [84, 1]],
  },
  cello2: {
    bodyScaleLow: 0.38,
    bodyScaleHigh: 0.6,
    bodyDetail: 1,
    toneScale: 0.63,
    bowHiss: 1,
    vibratoRate: 5.0,
    vibratoDepth: 0.0072,
    vibratoDelay: 0.19,
    lowestOpen: 36,
    openStrings: [36, 43, 50, 57],
    fingerSpan: 5,
    bowLength: 0.5,
    outGain: [[36, 2.35], [40, 2.25], [45, 2.15], [51, 1.95], [58, 1.92], [69, 2.05], [78, 1.85], [84, 1.6]],
    enhanced: true,
  },
  cello3: {
    bodyScaleLow: 0.38,
    bodyScaleHigh: 0.6,
    bodyDetail: 1,
    toneScale: 0.63,
    bowHiss: 1,
    vibratoRate: 5.0,
    vibratoDepth: 0.0072,
    vibratoDelay: 0.19,
    lowestOpen: 36,
    openStrings: [36, 43, 50, 57],
    fingerSpan: 5,
    bowLength: 0.5,
    // cello2 の値の 0.8 倍（高域を戻したぶん大きくなる音量を、cello2 にそろえる）。
    outGain: [[36, 1.88], [40, 1.80], [45, 1.72], [51, 1.56], [58, 1.54], [69, 1.64], [78, 1.48], [84, 1.28]],
    enhanced: true,
    clear: true,
  },
  cello4: {
    bodyScaleLow: 0.38,
    bodyScaleHigh: 0.6,
    bodyDetail: 0.85,
    toneScale: 0.62,
    bowHiss: 0.55,
    vibratoRate: 4.9,
    vibratoDepth: 0.0065,
    vibratoDelay: 0.2,
    lowestOpen: 36,
    openStrings: [36, 43, 50, 57],
    fingerSpan: 5,
    bowLength: 0.5,
    // 中高域（0.6〜2 kHz）の倍音の張り出しを抑えて基音主体にしたぶん、全体の音量が cello2 / cello3 とそろうよう音域ごとに補正する。
    outGain: [[36, 2.25], [40, 2.55], [45, 2.82], [51, 3.50], [58, 3.68], [66, 3.55], [74, 3.55], [84, 3.02]],
    enhanced: true,
    acoustic: true,
  },
  contrabass: {
    bodyScaleLow: 0.22,
    bodyScaleHigh: 0.45,
    bodyDetail: 1,
    toneScale: 0.45,
    bowHiss: 1,
    vibratoRate: 4.6,
    vibratoDepth: 0.0035,
    vibratoDelay: 0.3,
    // 4 弦の楽器の最低弦（E1）。5 弦の C1 までの音も開放として扱う。
    lowestOpen: 28,
    openStrings: [28, 33, 38, 43],
    fingerSpan: 2,
    bowLength: 0.45,
    outGain: [[24, 2.8], [34, 2.2], [42, 1.7], [50, 1.1], [56, 1], [72, 1]],
  },
  contrabass2: {
    bodyScaleLow: 0.22,
    bodyScaleHigh: 0.45,
    bodyDetail: 1,
    toneScale: 0.48,
    bowHiss: 1,
    vibratoRate: 4.6,
    vibratoDepth: 0.0045,
    vibratoDelay: 0.24,
    lowestOpen: 28,
    openStrings: [28, 33, 38, 43],
    fingerSpan: 4,
    bowLength: 0.45,
    outGain: [[24, 3.3], [30, 3.1], [36, 2.65], [42, 2.45], [50, 2.1], [58, 1.95], [66, 1.8], [72, 1.65]],
    enhanced: true,
  },
  contrabass3: {
    bodyScaleLow: 0.22,
    bodyScaleHigh: 0.45,
    bodyDetail: 1,
    toneScale: 0.48,
    bowHiss: 1,
    vibratoRate: 4.6,
    vibratoDepth: 0.0045,
    vibratoDelay: 0.24,
    lowestOpen: 28,
    openStrings: [28, 33, 38, 43],
    fingerSpan: 4,
    bowLength: 0.45,
    // contrabass2 の値の 0.8 倍（高域を戻したぶん大きくなる音量を、contrabass2 にそろえる）。
    outGain: [[24, 2.64], [30, 2.48], [36, 2.12], [42, 1.96], [50, 1.68], [58, 1.56], [66, 1.44], [72, 1.32]],
    enhanced: true,
    clear: true,
  },
  contrabass4: {
    bodyScaleLow: 0.22,
    bodyScaleHigh: 0.45,
    bodyDetail: 0.85,
    toneScale: 0.47,
    bowHiss: 0.45,
    vibratoRate: 4.5,
    vibratoDepth: 0.004,
    vibratoDelay: 0.25,
    lowestOpen: 28,
    openStrings: [28, 33, 38, 43],
    fingerSpan: 4,
    bowLength: 0.45,
    // 中高域（0.4〜1.6 kHz）の倍音の張り出しを抑えて重厚な基音主体にしたぶん、全体の音量が contrabass2 / contrabass3 とそろうよう補正する。
    outGain: [[24, 2.98], [30, 2.37], [36, 3.21], [42, 3.39], [50, 4.05], [58, 4.05], [66, 3.34], [72, 3.00]],
    enhanced: true,
    acoustic: true,
  },
} as const satisfies Record<string, BowedInstrument>;

export type BowedInstrumentName = keyof typeof BOWED_INSTRUMENTS;

/** 折れ線補間。範囲外は端の値にする。 */
function interp(x: number, points: Points): number {
  if (x <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i++) {
    if (x <= points[i][0]) {
      const [x0, y0] = points[i - 1];
      const [x1, y1] = points[i];
      return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
    }
  }
  return points[points.length - 1][1];
}

/** 1 次ローパス (1 - p) / (1 - p z^-1) の、角周波数 w での位相遅延（サンプル）と振幅。 */
function lowpassDelay(p: number, w: number): number {
  return Math.atan2(p * Math.sin(w), 1 - p * Math.cos(w)) / w;
}
function lowpassGain(p: number, w: number): number {
  return (1 - p) / Math.sqrt(1 - 2 * p * Math.cos(w) + p * p);
}
/** 1 次オールパス (a + z^-1) / (1 + a z^-1) の、角周波数 w での位相遅延（サンプル）。 */
function allpassDelay(a: number, w: number): number {
  return 1 - (2 * Math.atan2(a * Math.sin(w), 1 + a * Math.cos(w))) / w;
}

/**
 * バイオリンの胴の共鳴: [周波数 Hz, Q, 強さ, 左右の位置 -1〜1]。ほかの楽器は周波数を下げて使う。
 * 275 Hz 付近が f 字孔の空気の共鳴、450〜550 Hz が表板・裏板の主な共鳴、2〜3 kHz が駒の山。
 * 値は一般的なバイオリンの特性を目安に置いたもの。
 */
const BODY_MODES: ReadonlyArray<readonly [number, number, number, number]> = [
  [275, 12, 0.7, -0.2],
  [405, 20, 0.4, 0.3],
  [460, 28, 0.9, 0.4],
  [550, 28, 1.0, -0.4],
  [690, 18, 0.5, 0.5],
  [820, 16, 0.6, -0.5],
  [980, 14, 0.6, 0.2],
  [1200, 10, 0.7, -0.3],
  [1550, 8, 0.7, 0.5],
  [2000, 5, 0.9, -0.5],
  [2550, 4, 1.1, 0.3],
  [3200, 5, 0.9, -0.2],
  [4100, 5, 0.55, 0.4],
  [5500, 4, 0.3, 0],
];

/**
 * 胴の細かい共鳴。実際の胴は 1 kHz より上に共鳴が密に並び、倍音ごとに強さが数 dB ずつ違う。
 * 上の BODY_MODES はその大まかな形（山の包み）だけなので、その上に幅の狭い共鳴を重ねる。
 * 個々の周波数は実測ではなく、1 オクターブに FINE_PER_OCTAVE 本の間隔で、決まった乱数でずらして置く
 * （毎回同じ並びになる）。FINE_RANGE はバイオリンでの範囲で、ほかの楽器は大まかな共鳴と同じ倍率で下げる。強さは、その周波数での大まかな形の強さに対する比で決める。
 * 1 つおきに、大まかな形に強め合う向き（山。比は FINE_PEAK の範囲）と、打ち消す向き（谷。FINE_DIP の範囲）
 * で足す。谷の比は 1 に近づけない（近いと、その音だけ抜ける深い谷になる）。
 */
const FINE_PER_OCTAVE = 14;
const FINE_RANGE = [650, 9000];
const FINE_PEAK = [0.5, 1.1];
const FINE_DIP = [0.3, 0.55];

/**
 * 改良版モデル（`violin2` / `viola2` / `cello2` / `contrabass2`）用の胴の主要共鳴（バイオリン基準）。
 * 実測の駒アドミタンス特性（A0 空気共鳴・低域裾野、CBR / B1- / B1+ の主共鳴、
 * 中域の鼻づまり・こもりを抑える谷、艶やかなブリッジヒル）に沿わせ、楽器サイズに応じてスケーリングする。
 */
const ENHANCED_BODY_MODES: ReadonlyArray<readonly [number, number, number, number]> = [
  [212, 6.5, 0.42, -0.1],
  [278, 10.5, 0.84, -0.18],
  [402, 12, 0.48, 0.22],
  [454, 11.5, 0.74, 0.32],
  [538, 12, 0.86, -0.32],
  [690, 12, 0.44, 0.38],
  [845, 11, 0.40, -0.38],
  [1030, 10, 0.38, 0.2],
  [1270, 9, 0.42, -0.28],
  [1600, 7.5, 0.62, 0.42],
  [2060, 4.6, 1.14, -0.45],
  [2520, 4.0, 1.38, 0.32],
  [3060, 4.6, 1.08, -0.22],
  [3800, 4.8, 0.62, 0.3],
];

/**
 * 明瞭版（`clear`。`violin3` / `viola3` / `cello3` / `contrabass3`）の胴の主要共鳴（バイオリン基準）。ENHANCED_BODY_MODES は 3.8 kHz より上の共鳴がなく、
 * 845〜1270 Hz の谷も深くて、こもって聞こえた（現行比で 5 kHz 以上が 12〜25 dB、1〜2 kHz が最大 11 dB 低い）。
 * 低域とブリッジヒルはそのままに、中域の谷を浅くし、4.1 kHz と 5.5 kHz の共鳴を戻す。
 */
const CLEAR_BODY_MODES: ReadonlyArray<readonly [number, number, number, number]> = [
  [212, 6.5, 0.42, -0.1],
  [278, 10.5, 0.84, -0.18],
  [402, 12, 0.48, 0.22],
  [454, 11.5, 0.74, 0.32],
  [538, 12, 0.86, -0.32],
  [690, 12, 0.48, 0.38],
  [845, 11, 0.56, -0.38],
  [1030, 10, 0.62, 0.2],
  [1270, 9, 0.70, -0.28],
  [1600, 7.5, 0.76, 0.42],
  [2060, 4.6, 1.10, -0.45],
  [2520, 4.0, 1.30, 0.32],
  [3060, 4.6, 1.08, -0.22],
  [4100, 5, 0.66, 0.3],
  [5500, 4, 0.36, 0],
];
/** 明瞭版の 2 次駒カットオフ（Hz）、弓毛幅（弦長に対する割合の半分）と中央の重み、弓擦れ音の上限（Hz）。 */
const CLEAR_BODY_CUTOFF = 10500;
const CLEAR_RIBBON_HALF = 0.005;
const CLEAR_RIBBON_CENTER = 0.7;
const CLEAR_HISS_TOP = 7500;
/**
 * 明瞭版の弓の乗り始め: 弦の振動が整うまで（数十 ms）は基音より先に高域が出て、きしみに聞こえる。
 * 弾き始めだけ音色のローパスを CLEAR_ONSET_DARK のぶん絞り、CLEAR_ONSET_TIME 秒の速さで開く。
 * 噛みつき（アクセント）の付いた音は、そのぶん絞らない。
 */
const CLEAR_ONSET_DARK = 0.5;
const CLEAR_ONSET_TIME = 0.03;

/**
 * アコースティック版（`acoustic`。`violin4` / `viola4` / `cello4` / `contrabass4`）の胴の主要共鳴（バイオリン基準。ほかの楽器は bodyScaleLow / bodyScaleHigh で下げる）。
 * 250〜650 Hz（A0〜CBR〜B1-〜B1+）の間隔を詰めて基音の谷をなくし、木の箱の太さを主役にする。
 * 1〜3.5 kHz はピエゾ／エレキ的な硬さが出ないよう穏やかな右肩下がり＋控えめなブリッジヒルの高原に抑え、
 * 1 次ロールオフと合わせて高域の空気感を自然に残す。
 */
const ACOUSTIC_BODY_MODES: ReadonlyArray<readonly [number, number, number, number]> = [
  [212, 6.0, 0.50, -0.08],
  [278, 8.2, 0.94, -0.15],
  [345, 5.0, 0.44, 0.14],
  [406, 7.5, 0.78, 0.22],
  [466, 9.5, 0.84, 0.28],
  [548, 9.5, 0.88, -0.28],
  [680, 9.0, 0.52, 0.32],
  [845, 8.5, 0.38, -0.32],
  [1040, 8.0, 0.35, 0.18],
  [1290, 7.5, 0.34, -0.24],
  [1620, 6.8, 0.35, 0.34],
  [2060, 4.8, 0.46, -0.38],
  [2540, 4.3, 0.48, 0.28],
  [3120, 4.6, 0.42, -0.20],
  [4050, 4.4, 0.44, 0.24],
  [5350, 3.8, 0.36, -0.10],
  [7200, 2.8, 0.21, 0.18],
  [9800, 2.4, 0.19, -0.15],
  [13000, 2.2, 0.22, 0.08],
];
const ACOUSTIC_BODY_CUTOFF = 13500;
const ACOUSTIC_DIFFUSE_MIX = 0.42;
const ACOUSTIC_RIBBON_HALF = 0.0065;
const ACOUSTIC_RIBBON_CENTER = 0.66;
const ACOUSTIC_HISS_LOW = 2200;
const ACOUSTIC_HISS_TOP = 14000;
const ACOUSTIC_HISS_SCALE = 0.82;
const ACOUSTIC_HISS_ATTACK = 2.0;
const ACOUSTIC_ONSET_DARK = 0.42;
const ACOUSTIC_ONSET_TIME = 0.024;
const ACOUSTIC_BITE_DEPTH = 0.55;
const ACOUSTIC_SHAPE_TONE = 0.75;

/** 短いデタシェ音符（0.07〜0.3 秒）にも自然な弓のふくらみと抜けを付ける（アコースティック版用）。 */
function acousticShortStrokeShape(t: number, duration: number, bowUp: boolean): number {
  if (!(duration >= 0.065)) return 1;
  const amount = Math.min(1, (duration - 0.065) / 0.08);
  const peak = Math.max(0.02, (bowUp ? 0.45 : 0.32) * duration);
  if (t < peak) {
    const u = t / peak;
    return 1 + amount * (-0.06 + 0.12 * (0.5 - 0.5 * Math.cos(Math.PI * u)));
  }
  const u = Math.min(1, (t - peak) / Math.max(0.01, duration - peak));
  return 1 + amount * (0.06 - 0.20 * (0.5 - 0.5 * Math.cos(Math.PI * u)));
}

/** 改良版モデルの胴: 2 次駒カットオフ（Hz、バイオリン基準）と、木箱の 4 段オールパス拡散の設定。 */
const ENHANCED_BODY_CUTOFF = 5400;
const ENHANCED_DIFFUSE_G = 0.38;
const ENHANCED_DIFFUSE_MIX = 0.36;
/** 96 kHz・バイオリン基準の短いオールパス遅延（ms）。大きい楽器ほど長くスケールする。 */
const ENHANCED_DIFFUSE_MS_L = [0.53, 1.13, 1.87, 2.81];
const ENHANCED_DIFFUSE_MS_R = [0.59, 1.24, 1.99, 2.97];

class ShortAllpass {
  private buf: Float32Array;
  private idx = 0;

  constructor(samples: number) {
    this.buf = new Float32Array(Math.max(1, samples));
  }

  process(x: number, g: number): number {
    const delayed = this.buf[this.idx];
    const v = x - g * delayed;
    this.buf[this.idx] = v;
    if (++this.idx >= this.buf.length) this.idx = 0;
    return delayed + g * v;
  }
}

class Body {
  private count = 0;
  private b0: Float64Array;
  private a1: Float64Array;
  private a2: Float64Array;
  private gainL: Float64Array;
  private gainR: Float64Array;
  private x1 = 0;
  private x2 = 0;
  private y1: Float64Array;
  private y2: Float64Array;
  private readonly enhanced: boolean;
  private readonly singlePoleLp: boolean;
  private readonly diffuseMix: number;
  private readonly cutoffP: number;
  private lpL = 0;
  private lpR = 0;
  private lp2L = 0;
  private lp2R = 0;
  private diffuseL: ShortAllpass[] = [];
  private diffuseR: ShortAllpass[] = [];

  constructor(fs: number, instrument: BowedInstrument, bodySeed = 0) {
    this.enhanced = Boolean(instrument.enhanced);
    this.singlePoleLp = Boolean(instrument.acoustic);
    this.diffuseMix = instrument.acoustic ? ACOUSTIC_DIFFUSE_MIX : ENHANCED_DIFFUSE_MIX;
    // 大きい楽器ほど駒のカットオフを低く、木箱の拡散遅延を長くする（バイオリンは倍率 1）。
    const baseCutoff = instrument.acoustic ? ACOUSTIC_BODY_CUTOFF : instrument.clear ? CLEAR_BODY_CUTOFF : ENHANCED_BODY_CUTOFF;
    const bodyCutoff = baseCutoff * instrument.bodyScaleHigh;
    this.cutoffP = this.enhanced ? Math.exp((-2 * Math.PI * bodyCutoff) / fs) : 0;
    if (this.enhanced) {
      const diffuseScale = Math.min(2.4, 1 / Math.sqrt(instrument.bodyScaleLow));
      this.diffuseL = ENHANCED_DIFFUSE_MS_L.map((ms) => new ShortAllpass(Math.round((ms * diffuseScale * fs) / 1000)));
      this.diffuseR = ENHANCED_DIFFUSE_MS_R.map((ms) => new ShortAllpass(Math.round((ms * diffuseScale * fs) / 1000)));
    }
    const baseModes = this.enhanced
      ? instrument.acoustic
        ? ACOUSTIC_BODY_MODES
        : instrument.clear
          ? CLEAR_BODY_MODES
          : ENHANCED_BODY_MODES
      : BODY_MODES;
    const detail = instrument.bodyDetail * (this.enhanced ? 0.72 : 1);
    const fineCount = detail > 0 ? Math.ceil(Math.log2(FINE_RANGE[1] / FINE_RANGE[0]) * FINE_PER_OCTAVE) : 0;
    const size = baseModes.length + fineCount;
    this.b0 = new Float64Array(size);
    this.a1 = new Float64Array(size);
    this.a2 = new Float64Array(size);
    this.gainL = new Float64Array(size);
    this.gainR = new Float64Array(size);
    this.y1 = new Float64Array(size);
    this.y2 = new Float64Array(size);

    // バイオリンでの共鳴の周波数を、楽器の大きさに合わせて下げる。
    // 700 Hz 以下は低い共鳴の倍率、2.8 kHz 以上は高い共鳴の倍率、その間はなめらかにつなぐ。
    const scaled = (violinFreq: number): number => {
      const blend = Math.min(1, Math.max(0, Math.log2(violinFreq / 700) / 2));
      return violinFreq * (instrument.bodyScaleLow + (instrument.bodyScaleHigh - instrument.bodyScaleLow) * blend);
    };
    // 個体シード（bodySeed !== 0）があるときは、木材の個体差として主要共鳴の周波数・強さ・Q と細かい共鳴の並びを少し変える。
    let modeSeed = (bodySeed >>> 0) || 1;
    const modeRand = (): number => {
      modeSeed ^= modeSeed << 13;
      modeSeed ^= modeSeed >>> 17;
      modeSeed ^= modeSeed << 5;
      modeSeed >>>= 0;
      return modeSeed / 4294967296;
    };
    const bodyTilt = bodySeed !== 0 ? 1 + 0.04 * (modeRand() - 0.5) : 1;
    baseModes.forEach(([violinFreq, q, gain, pan], i) => {
      const fVar = bodySeed !== 0 ? bodyTilt * (1 + 0.07 * (modeRand() - 0.5)) : 1;
      const qVar = bodySeed !== 0 ? 1 + 0.2 * (modeRand() - 0.5) : 1;
      const gVar = bodySeed !== 0 ? 1 + 0.28 * (modeRand() - 0.5) : 1;
      const freq = scaled(violinFreq * fVar);
      // 改良版は低域（700 Hz 以下）を中央寄りに定位させる（実物の低域はほぼ無指向性）。
      const modePan = this.enhanced && violinFreq <= 700 ? pan * 0.25 : pan;
      // 隣り合う共鳴の符号を変えて、間の周波数が打ち消し合って深い谷になるのを避ける。
      this.add(fs, freq, q * qVar, (i % 2 === 0 ? 1 : -1) * gain * gVar, modePan);
    });
    if (fineCount === 0) return;

    let seed = ((0x9e3779b9 ^ (bodySeed >>> 0)) >>> 0) || 1;
    const random = (): number => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      seed >>>= 0;
      return seed / 4294967296;
    };
    const broad = baseModes.length;
    const qCurve: Points = this.enhanced
      ? [[650, 34], [2500, 24], [7500, 15]]
      : [[650, 60], [3000, 45], [9000, 30]];
    const step = 2 ** (1 / FINE_PER_OCTAVE);
    let center = FINE_RANGE[0];
    for (let n = 0; n < fineCount; n++, center *= step) {
      const freq = scaled(center * step ** (0.8 * (random() - 0.5)));
      // 高い共鳴ほど減衰が速い（幅が広い）。リアル版は木材の内部損失に合わせた穏やかな Q にする。
      const q = interp(center, qCurve) * (0.8 + 0.4 * random());
      const pan = 1.2 * (random() - 0.5);
      const peak = n % 2 === 0;
      const range = peak ? FINE_PEAK : FINE_DIP;
      const amount = detail * (range[0] + (range[1] - range[0]) * random());
      // その周波数での大まかな形（左右）。細かい共鳴は頂点で位相が 0 なので、大まかな形の実部と
      // 同じ符号で足すと頂点で強め合い、逆の符号で足すと打ち消す。
      const [reL, imL, reR, imR] = this.response(fs, freq, broad);
      const angle = ((pan * 0.5 + 0.5) * Math.PI) / 2;
      const sign = (reL * Math.cos(angle) + reR * Math.sin(angle) < 0 ? -1 : 1) * (peak ? 1 : -1);
      const level = Math.sqrt((reL * reL + imL * imL + reR * reR + imR * imR) / 2);
      this.add(fs, freq, q, sign * amount * level * Math.SQRT2, pan);
    }
  }

  /** 共鳴を 1 つ足す。頂点で振幅 1 になる帯域通過フィルターに、強さ（符号つき）と左右の位置を付ける。 */
  private add(fs: number, freq: number, q: number, gain: number, pan: number): void {
    const i = this.count++;
    const w = (2 * Math.PI * freq) / fs;
    const alpha = Math.sin(w) / (2 * q);
    this.b0[i] = alpha / (1 + alpha);
    this.a1[i] = (-2 * Math.cos(w)) / (1 + alpha);
    this.a2[i] = (1 - alpha) / (1 + alpha);
    const angle = ((pan * 0.5 + 0.5) * Math.PI) / 2;
    this.gainL[i] = gain * Math.cos(angle);
    this.gainR[i] = gain * Math.sin(angle);
  }

  /** 周波数 freq での応答の大きさ（左右の平均）。 */
  magnitude(fs: number, freq: number): number {
    const [reL, imL, reR, imR] = this.response(fs, freq, this.count);
    let mag = Math.sqrt((reL * reL + imL * imL + reR * reR + imR * imR) / 2);
    if (this.enhanced) {
      const w = (2 * Math.PI * freq) / fs;
      const g = lowpassGain(this.cutoffP, w);
      mag *= this.singlePoleLp ? g : g * g;
    }
    return mag;
  }

  /** はじめの count 個の共鳴を合わせた、周波数 freq での応答 [左の実部, 左の虚部, 右の実部, 右の虚部]。 */
  private response(fs: number, freq: number, count: number): [number, number, number, number] {
    const w = (2 * Math.PI * freq) / fs;
    const c1 = Math.cos(w);
    const s1 = Math.sin(w);
    const c2 = Math.cos(2 * w);
    const s2 = Math.sin(2 * w);
    const out: [number, number, number, number] = [0, 0, 0, 0];
    for (let m = 0; m < count; m++) {
      // b0 (1 - z^-2) / (1 + a1 z^-1 + a2 z^-2)
      const nr = this.b0[m] * (1 - c2);
      const ni = this.b0[m] * s2;
      const dr = 1 + this.a1[m] * c1 + this.a2[m] * c2;
      const di = -this.a1[m] * s1 - this.a2[m] * s2;
      const d = dr * dr + di * di;
      const re = (nr * dr + ni * di) / d;
      const im = (ni * dr - nr * di) / d;
      out[0] += re * this.gainL[m];
      out[1] += im * this.gainL[m];
      out[2] += re * this.gainR[m];
      out[3] += im * this.gainR[m];
    }
    return out;
  }

  process(input: Float32Array, outL: Float32Array, outR: Float32Array, count: number): void {
    const { b0, a1, a2, gainL, gainR, y1, y2 } = this;
    let x1 = this.x1;
    let x2 = this.x2;
    const enhanced = this.enhanced;
    const singlePoleLp = this.singlePoleLp;
    const lpKeep = this.cutoffP;
    const lpTake = 1 - lpKeep;
    const wetMix = this.diffuseMix;
    const dryMix = 1 - wetMix;
    let lpL = this.lpL;
    let lpR = this.lpR;
    let lp2L = this.lp2L;
    let lp2R = this.lp2R;
    const diffL = this.diffuseL;
    const diffR = this.diffuseR;
    for (let i = 0; i < count; i++) {
      // 1e-18 は、無音時に非正規化数で遅くなるのを防ぐため。
      const x = input[i] + 1e-18;
      const diff = x - x2;
      let l = 0;
      let r = 0;
      for (let m = 0; m < this.count; m++) {
        const y = b0[m] * diff - a1[m] * y1[m] - a2[m] * y2[m];
        y2[m] = y1[m];
        y1[m] = y;
        l += y * gainL[m];
        r += y * gainR[m];
      }
      x2 = x1;
      x1 = x;
      if (enhanced) {
        lpL = lpTake * l + lpKeep * lpL;
        lpR = lpTake * r + lpKeep * lpR;
        let filteredL: number;
        let filteredR: number;
        if (singlePoleLp) {
          filteredL = lpL;
          filteredR = lpR;
        } else {
          lp2L = lpTake * lpL + lpKeep * lp2L;
          lp2R = lpTake * lpR + lpKeep * lp2R;
          filteredL = lp2L;
          filteredR = lp2R;
        }
        let dl = filteredL;
        let dr = filteredR;
        for (let s = 0; s < diffL.length; s++) {
          dl = diffL[s].process(dl, ENHANCED_DIFFUSE_G);
          dr = diffR[s].process(dr, ENHANCED_DIFFUSE_G);
        }
        outL[i] = filteredL * dryMix + dl * wetMix;
        outR[i] = filteredR * dryMix + dr * wetMix;
      } else {
        outL[i] = l;
        outR[i] = r;
      }
    }
    this.x1 = x1;
    this.x2 = x2;
    this.lpL = lpL;
    this.lpR = lpR;
    this.lp2L = lp2L;
    this.lp2R = lp2R;
  }
}

/**
 * 改良版モデル用: 開放弦の共鳴（Sympathetic Resonance）。
 * 弾いていない開放弦が駒を通じてうっすら共鳴し、離鍵後にも余韻を残す。
 * 励振入力（弦から駒への力）には戻さず、胴への入力にだけ足すため発振しない。
 */
const SYMPATHETIC_COUPLING = 0.008;
const SYMPATHETIC_OUT_GAIN = 0.22;
const SYMPATHETIC_CUTOFF = 6800;
const SYMPATHETIC_T60 = 2.2;
const SYMPATHETIC_DAMPED_T60 = 0.08;

class SympatheticStrings {
  private lines: Float32Array[];
  private masks: number[];
  private writes: Int32Array;
  private delays: Float64Array;
  private lossP: Float64Array;
  private openGain: Float64Array;
  private dampedGain: Float64Array;
  private lossState: Float64Array;

  constructor(fs: number, openStrings: readonly number[], toneScale: number) {
    const n = openStrings.length;
    this.lines = [];
    this.masks = [];
    this.writes = new Int32Array(n);
    this.delays = new Float64Array(n);
    this.lossP = new Float64Array(n);
    this.openGain = new Float64Array(n);
    this.dampedGain = new Float64Array(n);
    this.lossState = new Float64Array(n);
    const sympCutoff = SYMPATHETIC_CUTOFF * toneScale;
    const sympT60 = Math.min(3.2, SYMPATHETIC_T60 / Math.sqrt(toneScale));
    for (let i = 0; i < n; i++) {
      const f0 = 440 * 2 ** ((openStrings[i] - 69) / 12);
      const w = (2 * Math.PI * f0) / fs;
      const p = Math.exp((-2 * Math.PI * sympCutoff) / fs);
      const delay = fs / f0 - lowpassDelay(p, w);
      let size = 64;
      while (size < delay + 4) size *= 2;
      this.lines.push(new Float32Array(size));
      this.masks.push(size - 1);
      this.delays[i] = delay;
      this.lossP[i] = p;
      const lg = lowpassGain(p, w);
      this.openGain[i] = Math.min(0.9985, 10 ** (-3 / (sympT60 * f0)) / lg);
      this.dampedGain[i] = Math.min(0.95, 10 ** (-3 / (SYMPATHETIC_DAMPED_T60 * f0)) / lg);
    }
  }

  clear(): void {
    for (const line of this.lines) line.fill(0);
    this.lossState.fill(0);
  }

  /**
   * rawBus（弦から駒への力）で開放弦を励振し、共鳴出力を outBus に足す。
   * activeMask は現在発音中の弦（ビット i が 1 なら i 番目の弦は指で押さえられている／弾かれている）。
   */
  process(rawBus: Float32Array, outBus: Float32Array, count: number, activeMask: number): void {
    const n = this.lines.length;
    for (let i = 0; i < count; i++) outBus[i] = rawBus[i];
    for (let s = 0; s < n; s++) {
      const line = this.lines[s];
      const mask = this.masks[s];
      const delay = this.delays[s];
      const whole = Math.floor(delay);
      const frac = delay - whole;
      const p = this.lossP[s];
      const damped = (activeMask & (1 << s)) !== 0;
      const b0 = (damped ? this.dampedGain[s] : this.openGain[s]) * (1 - p);
      let write = this.writes[s];
      let loss = this.lossState[s];
      for (let i = 0; i < count; i++) {
        const y0 = line[(write - whole) & mask];
        const y1 = line[(write - whole - 1) & mask];
        const delayed = y0 + (y1 - y0) * frac;
        loss = b0 * delayed + p * loss;
        line[write] = loss + rawBus[i] * SYMPATHETIC_COUPLING;
        write = (write + 1) & mask;
        outBus[i] += delayed * SYMPATHETIC_OUT_GAIN;
      }
      this.writes[s] = write;
      this.lossState[s] = loss;
    }
  }
}

/**
 * 表示用: 胴の特性（周波数ごとの応答の大きさ）。BowedSnapshot.harmonics に掛けると、聞こえる強さになる。
 * 音源は出力の 2 倍のサンプリング周波数で計算するので、同じ条件（48 kHz の 2 倍）で求める。
 */
export function bodyResponse(instrument: BowedInstrumentName, frequencies: ArrayLike<number>, bodySeed = 0): Float32Array {
  const fs = 48000 * OVERSAMPLE;
  const body = new Body(fs, BOWED_INSTRUMENTS[instrument], bodySeed);
  const out = new Float32Array(frequencies.length);
  for (let i = 0; i < out.length; i++) out[i] = body.magnitude(fs, frequencies[i]);
  return out;
}

/** 改良版モデルの弦ごとの特性（低い弦から G, D, A, E）。 */
const ENHANCED_STRING_LOSS_SCALE = [0.80, 0.90, 1.00, 1.15];
const ENHANCED_STRING_TONE_SCALE = [0.88, 0.95, 1.00, 1.08];
const ENHANCED_STRING_DISP_A = [-0.16, -0.14, -0.11, -0.09];
/** 改良版モデルの弓擦れ音の周波数範囲（Hz、toneScale を掛ける）と、スラー移動直後のビブラート復帰時間（秒）。 */
const ENHANCED_HISS_LOW = 1250;
const ENHANCED_HISS_TOP = 4250;
const ENHANCED_VIBRATO_DIP_LEVEL = 0.2;
const ENHANCED_VIBRATO_DIP_TIME = 0.12;
/** 改良版モデルのスピッカート（跳弓）: 着地と離陸を滑らかにし、噛みつき・高域・頭のかすれを抑えて柔らかくする。 */
const ENHANCED_SPICCATO_CONTACT_RATIO = 1.1;
const ENHANCED_SPICCATO_CONTACT_MAX = 0.13;
const ENHANCED_SPICCATO_CURVE = 1.4;
const ENHANCED_SPICCATO_VEL_INIT = 0.8;
const ENHANCED_SPICCATO_FORCE_INIT = 0.88;
const ENHANCED_SPICCATO_BITE_SCALE = 0.25;
const ENHANCED_SPICCATO_TONE_SCALE = 0.84;
const ENHANCED_SPICCATO_HISS_ATTACK = 2.2;
/**
 * 改良版モデルのダウンボウ／アップボウ（下げ弓・上げ弓）の交互ニュアンス。
 * 同じ時刻の和音（CHORD_WINDOW 秒以内）とスラーの途中は同じ向きを保ち、
 * 長い休符（RESET_GAP 秒以上）のあとはダウンボウに戻す。
 */
const ENHANCED_BOW_CHORD_WINDOW = 0.02;
const ENHANCED_BOW_RESET_GAP = 0.45;
const ENHANCED_DOWN_VEL = 1.015;
const ENHANCED_UP_VEL = 0.945;
const ENHANCED_DOWN_TONE = 1.04;
const ENHANCED_UP_TONE = 0.95;
const ENHANCED_DOWN_ATTACK = 0.9;
const ENHANCED_UP_ATTACK = 1.12;
const ENHANCED_DOWN_HISS = 1.1;
const ENHANCED_UP_HISS = 0.88;

/** 鍵ごとの弦の設定。 */
export interface StringParams {
  f0: number;
  /** 弓〜駒を往復する遅延（サンプル、整数）。 */
  bridgeDelay: number;
  /** 弓〜ナット（指）を往復する遅延（サンプル、小数）。 */
  nutDelay: number;
  /** 駒での反射の損失フィルター y = b0 x + p y1（ゲイン込み）。 */
  lossB0: number;
  lossP: number;
  /** 改良版モデル用: 指で押さえたときのナット側 1 次ローパス係数（0 でなし）。 */
  nutLossP: number;
  /** 改良版モデル用: 弦の曲げ剛性（2 段 1 次オールパスの係数。0 でなし）。 */
  dispA: number;
  /** 改良版モデル用: 弦ごとの音色ローパス倍率（G 線は暗め、E 線は明るめ）。 */
  stringToneScale: number;
  outGain: number;
}

export function computeStringParams(key: number, fs: number, instrument: BowedInstrument, position = BOW_POSITION): StringParams {
  const f0 = 440 * 2 ** ((key - 69) / 12);
  const w = (2 * Math.PI * f0) / fs;
  // 高い弦ほど高域の損失が少ない（E 線は明るい）。低い音でも遮断周波数は下げない
  // （下げると倍音ごとの遅延がずれて、音程が下がる）。楽器ごとの音の暗さは、胴と音色のローパスで付ける。
  let cutoff = interp(key, [[55, 5500], [76, 9000], [100, 12000]]);
  let nutLossP = 0;
  let dispA = 0;
  let stringToneScale = 1;
  if (instrument.enhanced) {
    const open = instrument.openStrings;
    let s = 0;
    while (s + 1 < open.length && open[s + 1] <= key) s++;
    const idx = Math.min(s, ENHANCED_STRING_LOSS_SCALE.length - 1);
    // 低い音域（チェロ・コントラバス）では弦の損失遮断を下げすぎない（音程の下がりや発音遅延を防ぐ）。
    const lowDamp = interp(key, [[36, 0.3], [55, 1]]);
    cutoff *= 1 + (ENHANCED_STRING_LOSS_SCALE[idx] - 1) * lowDamp;
    stringToneScale = ENHANCED_STRING_TONE_SCALE[idx];
    // 高音域は遅延の余裕を保つため分散係数を緩める。
    dispA = ENHANCED_STRING_DISP_A[idx] * interp(key, [[84, 1], [100, 0.25]]);
    // 開放弦は黒檀ナットで損失なし、指で押さえた音は高ポジションほど高域を吸収する。
    // 超高音域で基音の位相がずれないよう、基音の 4 倍より下にはしない。
    const fret = key - open[s];
    if (fret > 0) {
      const nutCutoff = Math.max(interp(fret, [[1, 14000], [12, 8000], [24, 6000]]), 4 * f0);
      nutLossP = Math.exp((-2 * Math.PI * nutCutoff) / fs);
    }
  }
  const lossP = Math.exp((-2 * Math.PI * cutoff) / fs);
  // 弦の響きの長さ。長すぎると、弾き始めに振動が安定するまで時間がかかる。
  const t60 = interp(key, [[28, 1], [55, 1.2], [88, 0.8]]);
  const totalLowpassGain = lowpassGain(lossP, w) * (nutLossP > 0 ? lowpassGain(nutLossP, w) : 1);
  const loopGain = Math.min(0.999, 10 ** (-3 / (t60 * f0)) / totalLowpassGain);

  const period = fs / f0;
  const bridgeDelay = Math.max(1, Math.round(position * period));
  const extraDelay =
    lowpassDelay(lossP, w) +
    (nutLossP > 0 ? lowpassDelay(nutLossP, w) : 0) +
    (dispA !== 0 ? 2 * allpassDelay(dispA, w) : 0);
  const nutDelay = Math.max(2, period - bridgeDelay - extraDelay);
  return {
    f0,
    bridgeDelay,
    nutDelay,
    lossB0: loopGain * (1 - lossP),
    lossP,
    nutLossP,
    dispA,
    stringToneScale,
    outGain: interp(key, instrument.outGain),
  };
}

/**
 * 弾く強さによる音色。駒から胴に伝わる力にかけるローパス（2 段）の遮断周波数（Hz）。
 * 基音まで削らないよう、基音の 2.5 倍より下にはしない。
 */
export function toneCutoff(velocity: number, f0: number, scale: number): number {
  const v = Math.min(127, Math.max(1, velocity)) / 127;
  return Math.max(1400 * scale * 2 ** (2.9 * v), 2.5 * f0);
}

/** その強さの音を弾く、ふだんの弓の位置（弦長に対する割合。駒から）。 */
function usualBowPosition(velocity: number, key: number): number {
  return Math.min(BOW_POSITION_MAX, Math.max(interp(key, BOW_POSITION_MIN_BY_KEY), interp(velocity, BOW_POSITION_BY_VELOCITY)));
}

/**
 * 音を弾く弓の位置（弦長に対する割合。駒から）。stroke はひと弓の長さ（秒。0 は不明）、bowLength は使える弓の長さ（m）。
 * 長い音は、弓が足りる速さになるところまで、ふだんの位置より駒に寄せる。
 */
export function bowPosition(velocity: number, key: number, stroke: number, bowLength: number): number {
  const usual = usualBowPosition(velocity, key);
  if (!(stroke > 0)) return usual;
  // 位置 x での弓の速さは bowVelocity × x / BOW_POSITION。stroke 秒で bowLength を使い切らない位置まで。
  const reachable = (BOW_POSITION * bowLength) / (bowVelocity(velocity) * stroke);
  return Math.max(interp(key, BOW_POSITION_MIN_BY_KEY), Math.min(usual, reachable));
}

/** MIDI ベロシティ（1〜127）を、基準の弓の位置（BOW_POSITION）での弓の速さ（m/s）にする。 */
export function bowVelocity(velocity: number): number {
  const v = Math.min(127, Math.max(1, velocity)) / 127;
  return 0.04 + 0.6 * v ** 1.6;
}

/**
 * 弓の圧力（F / 2Z、速度の単位）。弓の速さに比例させる。
 * 比が小さすぎると 1 周期に 2 回滑る弱い振動になり、大きすぎると音程が下がって潰れた音になるので、
 * 安定して鳴る範囲に収める。高い音は音程が下がりやすいので弱める。
 * 低い音（C3 より下）は、圧力が強いと弾き始めに振動が安定するまで 1 秒近くかかるので弱める。
 * 値は、音域ごとに圧力を変えて、弾き始めの安定の速さと音程を測って決めた。
 */
export function bowForce(velocity: number, key: number): number {
  const v = Math.min(127, Math.max(1, velocity)) / 127;
  const ratio = (BOW_FORCE_RATIO[0] + BOW_FORCE_RATIO[1] * v) * interp(key, BOW_FORCE_BY_KEY);
  return bowVelocity(velocity) * ratio + BOW_FORCE_OFFSET;
}
const BOW_FORCE_RATIO = [3.5, 1.5];
const BOW_FORCE_BY_KEY: Points = [[43, 0.75], [48, 1.4], [55, 1.5], [64, 1], [76, 1], [100, 0.6]];
/** 弓を動かし始める時間の、音域による倍率。低い音はゆっくり動かし始めた方が早く安定する。 */
const ATTACK_BY_KEY: Points = [[43, 1.4], [55, 1]];
const BOW_FORCE_OFFSET = 0.03;
/**
 * 同じ音を弾き直すとき（同じ音の連打）の、音の区切り。
 * 弦は鳴らしたまま、駒から胴に伝える音量を短い間だけ下げて戻す。
 * REBOW_LEVEL まで下げ（REBOW_FALL 秒の速さで、REBOW_HOLD 秒の間）、REBOW_RISE 秒の速さで戻す。
 * 実際に弓を返す（動かす向きを逆にする）と区切りははっきりするが、返すたびに弦の振動が乱れて、
 * のこぎりを引くような荒れた音になるので、そうしていない。
 */
const REBOW_LEVEL = 0.4;
const REBOW_HOLD = 0.012;
const REBOW_FALL = 0.004;
const REBOW_RISE = 0.012;

class Voice {
  tuningDelay = 0;
  active = false;
  part = 0;
  key = 0;
  released = false;
  /** 0 より大きい間は強制的に消音中（1 → 0 に下がる）。 */
  kill = 0;
  age = 0;
  sp!: StringParams;
  nut: Float32Array;
  bridge: Float32Array;
  write = 0;
  loss = 0;
  /** 改良版モデル用: ナット側損失と 2 段分散オールパスの状態。 */
  nutLoss = 0;
  dispX1 = 0;
  dispY1 = 0;
  dispX2 = 0;
  dispY2 = 0;
  /** 音色のローパス（2 段）の係数と状態。 */
  toneCoef = 1;
  tone1 = 0;
  tone2 = 0;
  stuck = true;
  bowVel = 0;
  bowVelTarget = 0;
  /** 弾き直しの区切り: 胴に伝える音量の倍率と、下げておく残りサンプル数。 */
  accent = 1;
  accentHold = 0;
  force = 0;
  forceTarget = 0;
  attackCoef = 0;
  /** 離鍵してから弓を離すまでの残りサンプル数。 */
  lift = 0;
  /** 発音からのサンプル数（ビブラートの開始に使う）。 */
  elapsed = 0;
  vibratoPhase = 0;
  vibratoRate = 0;
  /** ビブラートの深さの、この音での倍率（0 でかけない）。 */
  vibratoScale = 1;
  /** ひと弓の始まりからのサンプル数と、ひと弓の長さ（サンプル。0 は不明）。 */
  strokeAge = 0;
  stroke = 0;
  /** ひと弓の変化と揺らぎを掛ける前の、弓の速さ、圧力、音色のローパスの遮断周波数。 */
  baseVel = 0;
  baseForce = 0;
  baseCutoff = 0;
  /** 弓の位置（弦長に対する割合。駒から）。ひと弓の間は変えない。 */
  position = BOW_POSITION;
  /** 弓の毛が擦れる音の、弓の位置による倍率。 */
  hissScale = 1;
  /** 弾き始めの噛みつきの強さ（0〜1）と、その音の弾き始めからのサンプル数。 */
  bite = 0;
  biteAge = 0;
  /** 跳弓の接触の進み（0〜1）。step が 0 のときは通常の運弓。 */
  contactPhase = 0;
  contactStep = 0;
  /** 手の揺らぎ: 2 つの波の速さ（rad/サンプル）と、揺らす対象ごとの位相。 */
  driftStep = [0, 0];
  driftPhase = new Float64Array(8);
  noise = 0;
  seed = 1;
  /** 弓の毛が擦れる音: 乱数の状態（弓の揺らぎの乱数とは別に持つ）と、低い成分を除くフィルターの状態。 */
  hissSeed = 1;
  hissLow = 0;
  /** 改良版モデル用: 弓の擦れ音の上限ローパス状態、スラー移動直後のビブラート減衰、上げ弓フラグ。 */
  hissBand = 0;
  vibratoDip = 1;
  bowUp = false;
  /** バイオリン改良版（`violin2`）用: 連続指滑り、実際の弓向き符号、弓返しクッション、松脂摩擦ゆらぎ、発音着地状態。 */
  currentNutDelay = 0;
  currentBridgeDelay = 0;
  glideVel = 0;
  glideTau = 0.003;
  bowSign = 1;
  rebowDamp = 0;
  onsetAge = 0;
  pitchSettleCents = 0;
  rosinLp1 = 0;
  rosinLp2 = 0;
  vibNoise = 0;
  quiet = 0;
  /** 表示用: 発音から数えた振動の周期数と、次に弦の形を取り出す周期数。 */
  visualPhase = 0;
  visualNext = 0;
  /** 表示用: 指で弦長を変えた直後だけ、変える前の音高（次に弦の形を取り出すときに伝える）。 */
  movedFrom?: number;

  constructor(size: number) {
    this.nut = new Float32Array(size);
    this.bridge = new Float32Array(size);
  }

  reset(): void {
    this.accent = 1;
    this.accentHold = 0;
    this.nut.fill(0);
    this.bridge.fill(0);
    this.write = 0;
    this.loss = 0;
    this.nutLoss = 0;
    this.dispX1 = 0;
    this.dispY1 = 0;
    this.dispX2 = 0;
    this.dispY2 = 0;
    this.tone1 = 0;
    this.tone2 = 0;
    this.stuck = true;
    this.bowVel = 0;
    this.force = 0;
    this.noise = 0;
    this.hissLow = 0;
    this.hissBand = 0;
    this.vibratoDip = 1;
    this.bowUp = false;
    this.currentNutDelay = 0;
    this.currentBridgeDelay = 0;
    this.glideVel = 0;
    this.glideTau = 0.003;
    this.bowSign = 1;
    this.rebowDamp = 0;
    this.onsetAge = 0;
    this.pitchSettleCents = 0;
    this.rosinLp1 = 0;
    this.rosinLp2 = 0;
    this.vibNoise = 0;
    this.quiet = 0;
    this.visualPhase = 0;
    this.visualNext = 0;
    this.movedFrom = undefined;
  }
}

/**
 * 合奏（アンサンブル）処理。1 本の弦楽出力に、短い時間差（7.8 / 13.4 / 19.6 ms）と
 * 独立した緩やかなピッチ揺らぎ（±3〜9 セント）、ステレオ広がりを持つ 3 人ぶんの響きを重ね、
 * オーケストラの弦楽セクションの厚みとシルキーさを作る。
 */
const ENSEMBLE_DELAY_MS = [7.8, 13.4, 19.6];
const ENSEMBLE_DEPTH_MS = [0.65, 0.85, 0.95];
const ENSEMBLE_RATE_HZ = [0.43, 0.67, 0.91];
const ENSEMBLE_GAIN_L = [0.48, 0.28, 0.38];
const ENSEMBLE_GAIN_R = [0.28, 0.48, 0.38];
const ENSEMBLE_DRY_GAIN = 0.66;
const ENSEMBLE_WET_CUTOFF = 4800;

class EnsembleSection {
  private bufL: Float32Array;
  private bufR: Float32Array;
  private mask: number;
  private write = 0;
  private phases = new Float64Array(3);
  private steps = new Float64Array(3);
  private baseDelays = new Float64Array(3);
  private depths = new Float64Array(3);
  private lpAlpha: number;
  private lpL = 0;
  private lpR = 0;
  private mix = 0;
  private mixCoef: number;
  private enabled = false;

  constructor(sampleRate: number, seed = 0) {
    let size = 1024;
    while (size < sampleRate * 0.04) size *= 2;
    this.bufL = new Float32Array(size);
    this.bufR = new Float32Array(size);
    this.mask = size - 1;
    let s = ((seed >>> 0) ^ 0x517cc1b7) >>> 0 || 1;
    const rand = (): number => {
      s ^= s << 13;
      s ^= s >>> 17;
      s ^= s << 5;
      s >>>= 0;
      return s / 4294967296;
    };
    for (let k = 0; k < 3; k++) {
      this.phases[k] = 2 * Math.PI * rand();
      this.steps[k] = (2 * Math.PI * ENSEMBLE_RATE_HZ[k] * (0.92 + 0.16 * rand())) / sampleRate;
      this.baseDelays[k] = (ENSEMBLE_DELAY_MS[k] * sampleRate) / 1000;
      this.depths[k] = (ENSEMBLE_DEPTH_MS[k] * sampleRate) / 1000;
    }
    this.lpAlpha = 1 - Math.exp((-2 * Math.PI * ENSEMBLE_WET_CUTOFF) / sampleRate);
    this.mixCoef = 1 - Math.exp(-1 / (0.03 * sampleRate));
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
  }

  clear(): void {
    this.bufL.fill(0);
    this.bufR.fill(0);
    this.lpL = 0;
    this.lpR = 0;
  }

  process(outL: Float32Array, outR: Float32Array, offset: number, count: number): void {
    if (!this.enabled && this.mix < 1e-4) {
      this.mix = 0;
      return;
    }
    const { bufL, bufR, mask, phases, steps, baseDelays, depths, lpAlpha, mixCoef } = this;
    const target = this.enabled ? 1 : 0;
    let write = this.write;
    let lpL = this.lpL;
    let lpR = this.lpR;
    let mix = this.mix;
    for (let i = 0; i < count; i++) {
      const idx = offset + i;
      const inL = outL[idx];
      const inR = outR[idx];
      bufL[write] = inL;
      bufR[write] = inR;
      let wetL = 0;
      let wetR = 0;
      for (let k = 0; k < 3; k++) {
        phases[k] += steps[k];
        if (phases[k] > 2 * Math.PI) phases[k] -= 2 * Math.PI;
        const d = baseDelays[k] + depths[k] * Math.sin(phases[k]);
        const whole = Math.floor(d);
        const frac = d - whole;
        const i0 = (write - whole) & mask;
        const i1 = (write - whole - 1) & mask;
        const sL = bufL[i0] + (bufL[i1] - bufL[i0]) * frac;
        const sR = bufR[i0] + (bufR[i1] - bufR[i0]) * frac;
        wetL += sL * ENSEMBLE_GAIN_L[k];
        wetR += sR * ENSEMBLE_GAIN_R[k];
      }
      write = (write + 1) & mask;
      lpL += lpAlpha * (wetL - lpL);
      lpR += lpAlpha * (wetR - lpR);
      mix += (target - mix) * mixCoef;
      const ensL = inL * ENSEMBLE_DRY_GAIN + lpL;
      const ensR = inR * ENSEMBLE_DRY_GAIN + lpR;
      outL[idx] = inL + (ensL - inL) * mix;
      outR[idx] = inR + (ensR - inR) * mix;
    }
    this.write = write;
    this.lpL = lpL;
    this.lpR = lpR;
    this.mix = mix;
  }
}

export class BowedEngine implements InstrumentEngine {
  private instrument: BowedInstrument;
  /** 内部のサンプリング周波数（出力の 2 倍）。 */
  private fs: number;
  private voices: Voice[] = [];
  private params = new Map<number, StringParams>();
  private partGain = new Map<number, number>();
  private mask: number;
  private clock = 0;
  /** 内部サンプリング周波数での経過サンプル数（改良版の弓順・休符判定に使う）。 */
  private sampleClock = 0;
  private partBowUp = new Map<number, boolean>();
  private partLastOn = new Map<number, number>();
  private partLastActive = new Map<number, number>();
  private forceCoef: number;
  private releaseCoef: number;

  private bus = new Float32Array(BLOCK * OVERSAMPLE);
  private sympBus = new Float32Array(BLOCK * OVERSAMPLE);
  private bodyL = new Float32Array(BLOCK * OVERSAMPLE);
  private bodyR = new Float32Array(BLOCK * OVERSAMPLE);
  private body: Body;
  private sympathetic?: SympatheticStrings;
  private ensemble: EnsembleSection;
  private readonly enhanced: boolean;
  /** 楽器サイズの時間スケール倍率（バイオリン = 1、大きい楽器ほど指移動や手首クッションがゆったりになる）。 */
  private readonly sizeScale: number;
  private readonly decimation: readonly number[];
  /** 個体シードによる音色・ビブラートのわずかな個体差（0 のときは 1）。 */
  private readonly seedToneScale: number;
  private readonly seedVibratoScale: number;
  /** 設定画面から変えられるビブラートの深さの倍率（1 = 既定、0 = なし）。 */
  private vibratoMaster = 1;
  /**
   * パートごとに奏者の違い（調弦、弓の立ち上がり、音色のわずかな差）を付けるか。バイオリンだけ。
   * 左右の位置は音源では付けない（再生側が、パートごとの左右の位置として付ける）。
   */
  private readonly perPlayer: boolean;
  /** 2 倍の周波数から出力の周波数に落とすフィルターの履歴（左右）。 */
  private historyL: Float64Array;
  private historyR: Float64Array;
  /** 音が鳴っていない状態が続いているサンプル数。 */
  private idle = 0;
  /** 表示用に弦の形を取り出すパート（null は取り出さない）と、取り出した形。 */
  private visualPart: number | null = null;
  private snapshots: BowedSnapshot[] = [];
  private returned = new Float32Array(64);
  private periodBuffer = new Float32Array(64);

  constructor(sampleRate: number, instrument: BowedInstrumentName = "violin", bodySeed = 0) {
    this.instrument = BOWED_INSTRUMENTS[instrument];
    this.fs = sampleRate * OVERSAMPLE;
    const lowest = 440 * 2 ** ((MIN_KEY - 69) / 12);
    let size = 1024;
    while (size < (this.fs / lowest) * 1.05 + 8) size *= 2;
    this.mask = size - 1;
    for (let i = 0; i < MAX_VOICES; i++) this.voices.push(new Voice(size));
    this.body = new Body(this.fs, this.instrument, bodySeed);
    this.ensemble = new EnsembleSection(sampleRate, bodySeed);
    this.enhanced = Boolean(this.instrument.enhanced);
    this.sizeScale = Math.min(2.2, 1 / Math.sqrt(this.instrument.bodyScaleLow));
    if (bodySeed !== 0) {
      let s = (Math.imul(bodySeed >>> 0, 2246822519) ^ 0x85ebca6b) >>> 0 || 1;
      const next = (): number => {
        s ^= s << 13;
        s ^= s >>> 17;
        s ^= s << 5;
        s >>>= 0;
        return s / 4294967296;
      };
      this.seedToneScale = 1 + 0.1 * (next() - 0.5);
      this.seedVibratoScale = 1 + 0.08 * (next() - 0.5);
    } else {
      this.seedToneScale = 1;
      this.seedVibratoScale = 1;
    }
    if (this.enhanced) this.sympathetic = new SympatheticStrings(this.fs, this.instrument.openStrings, this.instrument.toneScale);
    this.decimation = this.enhanced ? DECIMATION_ENHANCED : DECIMATION;
    this.historyL = new Float64Array(this.decimation.length);
    this.historyR = new Float64Array(this.decimation.length);
    this.perPlayer = instrument === "violin" || instrument === "violin2" || instrument === "violin3" || instrument === "violin4";
    this.forceCoef = 1 - Math.exp(-1 / (FORCE_TIME * this.fs));
    this.releaseCoef = 1 - Math.exp(-1 / (RELEASE_TIME * this.fs));
    for (let key = MIN_KEY; key <= MAX_KEY; key++) this.params.set(key, computeStringParams(key, this.fs, this.instrument));
  }

  get activeVoices(): number {
    let count = 0;
    for (const v of this.voices) if (v.active) count++;
    return count;
  }

  setPartGain(part: number, gain: number): void {
    this.partGain.set(part, gain);
  }

  /** ビブラートの深さの倍率（0〜2）。 */
  setVibratoScale(scale: number): void {
    this.vibratoMaster = Math.min(2, Math.max(0, scale));
  }

  /** 合奏（アンサンブル）のオン／オフ。 */
  setEnsemble(on: boolean): void {
    this.ensemble.setEnabled(on);
  }

  /** 擦弦楽器にペダルはない。 */
  setPedal(): void {}

  noteOn(part: number, key: number, velocity: number, slurFrom?: number, duration?: number, bite = 0, spiccato = false): void {
    if (!this.params.has(key)) return;
    if (velocity <= 0) {
      this.noteOff(part, key);
      return;
    }
    // 鳴っている弦を弾き直す場合（同じ音の連打）は、弦の振動を残したまま弓を動かし直し、
    // 音量を短い間だけ下げて、音の区切りを付ける。
    // 同じフレームで離した直前の音からだけ弓を引き継ぐ。途中再生なら通常の弾き始めになる。
    const previous = slurFrom === undefined ? undefined : this.voices.find((v) =>
      v.active && v.kill === 0 && v.part === part && v.key === slurFrom &&
      v.released && v.lift === Math.round(LIFT_DELAY * this.fs));
    // スラーで音高が変わるとき、次の音が同じ弦の手の届く範囲なら、弦を鳴らしたまま指で弦長を変える。
    // そうでなければ、次の音を弾き始める（下の「別の弦に移ると…」）。
    const fingered = previous && key !== slurFrom && Math.abs(key - previous.key) <= this.instrument.fingerSpan &&
      this.stringOf(key) === this.stringOf(previous.key) ? previous : undefined;
    let voice = fingered ?? this.voices.find((v) => v.active && v.kill === 0 && v.part === part && v.key === key);
    // 弓の位置。スラーの途中の音は同じひと弓の続きなので、前の音の位置のまま弾く。鳴っている弦の弾き直しでも動かさない
    // （弓の位置を変えると、弦の上の波の位置がずれる）。
    const stroke = duration !== undefined && duration > 0 ? duration : 0;
    const position = previous?.position ?? voice?.position ?? bowPosition(velocity, key, stroke, this.instrument.bowLength);
    const sp = position === BOW_POSITION ? this.params.get(key)! : computeStringParams(key, this.fs, this.instrument, position);
    const isRebow = Boolean(voice && voice !== fingered && !previous);
    if (voice && voice === fingered) {
      const semitones = Math.abs(key - voice.key);
      if (this.enhanced) {
        // バッファの不連続な切り貼りをせず、音程差・音価・楽器サイズに応じた連続的な指滑り（シフティング）で移る。
        const maxTau = (stroke > 0 ? Math.max(0.0022, Math.min(0.0095, stroke * 0.065)) : 0.0085) * this.sizeScale;
        voice.glideTau =
          semitones <= 2
            ? Math.min(0.003 * this.sizeScale, maxTau)
            : Math.min(maxTau, (0.0036 + 0.00085 * semitones) * this.sizeScale);
      } else {
        this.moveFinger(voice, sp);
      }
      voice.movedFrom ??= voice.key;
      voice.key = key;
      voice.accentHold = 0;
      if (this.enhanced) voice.vibratoDip = ENHANCED_VIBRATO_DIP_LEVEL;
    } else if (voice) {
      if (this.enhanced && isRebow) {
        voice.accentHold = 0;
        voice.rebowDamp = 1;
        if (this.instrument.acoustic) {
          // アコースティック版は全音域で弦の固有振動を残し、手首の返しクッションで基音の太さを保ったまま区切る。
          voice.bowVel *= 0.68;
        } else if (key >= 60) {
          // 中〜高音域（C4 以上）は立ち上がりが速いので、古い逆向き波を鎮めて実際に弓の向きを反転させる。
          const span = Math.min(this.mask + 1, Math.ceil(voice.currentNutDelay + voice.currentBridgeDelay) + 8);
          const w = voice.write;
          const m = this.mask;
          for (let k = 0; k < span; k++) {
            const idx = (w - k) & m;
            voice.nut[idx] = 0;
            voice.bridge[idx] = 0;
          }
          voice.loss = 0;
          voice.nutLoss = 0;
          voice.dispX1 = 0;
          voice.dispY1 = 0;
          voice.dispX2 = 0;
          voice.dispY2 = 0;
          voice.bowVel = 0;
        } else {
          // 太い低音弦（C4 より下）は連打で振動を消すと立ち上がりが遅れるため、弦の振動を保ったまま手首クッションで区切る。
          voice.bowVel *= 0.82;
        }
      } else {
        voice.accentHold = previous ? 0 : Math.round(REBOW_HOLD * this.fs);
      }
    } else {
      voice = this.allocate();
      voice.reset();
      voice.active = true;
      voice.part = part;
      voice.key = key;
      voice.seed = (this.clock * 2654435761 + key * 97 + 1) >>> 0 || 1;
      voice.hissSeed = (voice.seed * 747796405 + 2891336453) >>> 0 || 1;
      voice.currentNutDelay = sp.nutDelay;
      voice.currentBridgeDelay = sp.bridgeDelay;
    }
    voice.sp = sp;
    if (!this.enhanced) {
      voice.currentNutDelay = sp.nutDelay;
      voice.currentBridgeDelay = sp.bridgeDelay;
    }
    voice.position = position;
    // 改良版: ダウンボウ（下げ弓）／アップボウ（上げ弓）の交互ニュアンスを決める。
    let bowUp = false;
    if (this.enhanced) {
      const prevBowUp = this.partBowUp.get(part) ?? false;
      const lastOn = this.partLastOn.get(part);
      const lastActive = this.partLastActive.get(part);
      const sinceOn = lastOn === undefined ? Infinity : (this.sampleClock - lastOn) / this.fs;
      const sinceActive = lastActive === undefined ? Infinity : (this.sampleClock - lastActive) / this.fs;
      if (previous) {
        bowUp = previous.bowUp;
      } else if (sinceOn <= ENHANCED_BOW_CHORD_WINDOW) {
        bowUp = prevBowUp;
      } else if (sinceActive >= ENHANCED_BOW_RESET_GAP) {
        bowUp = false;
      } else {
        bowUp = !prevBowUp;
      }
      this.partBowUp.set(part, bowUp);
      this.partLastOn.set(part, this.sampleClock);
      this.partLastActive.set(part, this.sampleClock);

      if (previous && voice === fingered) {
        // 同じ弦のスラー中は弓の向きを保つ。
      } else if (previous) {
        voice.bowSign = previous.bowSign;
      } else if (isRebow) {
        if (!this.instrument.acoustic && key >= 60) voice.bowSign = -voice.bowSign;
        // アコースティック版では、余韻中の同じ弦を再び弾くときも既存の振動の向きを引き継いでダブルスリップを防ぐ。
      } else {
        voice.bowSign = this.instrument.acoustic ? 1 : bowUp ? -1 : 1;
      }
      if (!previous && !isRebow && !spiccato && key > this.instrument.lowestOpen) {
        voice.onsetAge = 0;
        // 開放弦には指の着地によるピッチ滑り込みを付けない。低弦楽器はピッチ変動で初期周期が乱れないよう控えめにする。
        const isOpenString = this.instrument.openStrings.includes(key);
        const settleScale = this.instrument.acoustic && this.instrument.lowestOpen < 48 ? (isOpenString ? 0 : 0.35) : 1;
        voice.pitchSettleCents = -(2.4 + 1.6 * this.random(voice)) * settleScale;
      } else if (previous) {
        voice.pitchSettleCents = 0;
      }
    }
    voice.bowUp = bowUp;
    // その強さのふだんの位置より駒に寄せて弾く音は、明るくする。改良版は弦ごとの音色差と弓の向きも掛ける。
    const bowTone = this.enhanced ? (bowUp ? ENHANCED_UP_TONE : ENHANCED_DOWN_TONE) : 1;
    let cutoff =
      toneCutoff(velocity, sp.f0, this.instrument.toneScale) *
      sp.stringToneScale *
      this.seedToneScale *
      bowTone *
      Math.max(1, usualBowPosition(velocity, key) / position) ** TONE_BY_POSITION;
    voice.hissScale = (position / BOW_POSITION) ** HISS_BY_POSITION * (this.enhanced ? (bowUp ? ENHANCED_UP_HISS : ENHANCED_DOWN_HISS) : 1);
    voice.released = false;
    voice.kill = 0;
    voice.quiet = 0;
    voice.lift = 0;
    voice.elapsed = previous?.elapsed ?? 0;
    // スラーの途中の音は、同じひと弓の続きとして扱う（ひと弓の中の位置と、手の揺らぎを引き継ぐ）。
    if (previous) {
      voice.strokeAge = previous.strokeAge;
      voice.stroke = previous.stroke;
      voice.driftStep = [...previous.driftStep];
      voice.driftPhase.set(previous.driftPhase);
    } else {
      voice.strokeAge = 0;
      voice.stroke = stroke * this.fs;
      voice.driftStep = [0.6 + 0.4 * this.random(voice), 1.7 + 0.9 * this.random(voice)].map((hz) => (2 * Math.PI * hz) / this.fs);
      for (let i = 0; i < voice.driftPhase.length; i++) voice.driftPhase[i] = 2 * Math.PI * this.random(voice);
    }
    if (previous) {
      voice.bowVel = previous.bowVel;
      voice.force = previous.force;
      // 別の弦に移る（または大きく跳躍する）と、次の弦はまだ振動していない。前の音が減衰する間に新しい音を短く立ち上げる。
      if (key !== slurFrom && !fingered) voice.accent = 0;
    }
    voice.age = this.clock++;
    // 駒に寄せるほど弓を遅くする（弦の振幅は変わらない）。基準の位置より駒に寄せたぶんは、圧力を上げる。
    const bowVelScale = this.enhanced ? (bowUp ? ENHANCED_UP_VEL : ENHANCED_DOWN_VEL) : 1;
    voice.baseVel = ((bowVelocity(velocity) * position) / BOW_POSITION) * bowVelScale;
    let rawForce = bowForce(velocity, key);
    if (this.instrument.acoustic && this.instrument.lowestOpen < 36) {
      // コントラバスの超低音弦（C1〜E1 は 1 周期 24〜31 ms）は強音で圧力が強すぎると弾き始めに潰れるため、強音側の過大圧を抑えて滑らかにする。
      const vNorm = Math.min(127, Math.max(1, velocity)) / 127;
      const softBoost = vNorm < 0.55 ? 1 + (0.45 * (0.55 - vNorm)) / 0.55 : 1 - 0.22 * ((vNorm - 0.55) / 0.45);
      const smoothKeyScale = interp(key, [[24, 0.68], [36, 0.76], [48, 0.90], [58, 0.98], [72, 0.92]]) * softBoost;
      rawForce = bowVelocity(velocity) * (BOW_FORCE_RATIO[0] + BOW_FORCE_RATIO[1] * vNorm) * smoothKeyScale + BOW_FORCE_OFFSET;
    } else if (this.instrument.acoustic && this.instrument.lowestOpen < 48) {
      // チェロなどの低弦楽器では、バイオリン最低音に合わせて盛られた C3〜G3（48〜55）の中〜強音での過大弓圧（1.4〜1.5 倍）を
      // 適正範囲に均して弾き始めの圧潰（ギコギコ音）を防ぎつつ、指板寄りになる弱音では十分な保持圧を残して立ち上がり遅れを防ぐ。
      const vNorm = Math.min(127, Math.max(1, velocity)) / 127;
      const softBoost = vNorm < 0.55 ? 1 + (0.6 * (0.55 - vNorm)) / 0.55 : 1;
      const smoothKeyScale = interp(key, [[28, 0.75], [43, 0.80], [48, 0.92], [55, 1.0], [64, 0.96], [76, 0.92], [96, 0.65]]) * softBoost;
      rawForce = bowVelocity(velocity) * (BOW_FORCE_RATIO[0] + BOW_FORCE_RATIO[1] * vNorm) * smoothKeyScale + BOW_FORCE_OFFSET;
    }
    voice.baseForce = (rawForce - BOW_FORCE_OFFSET) * Math.max(1, BOW_POSITION / position) ** FORCE_BY_POSITION * bowVelScale + BOW_FORCE_OFFSET;
    voice.bowVelTarget = voice.baseVel * (this.enhanced ? voice.bowSign : 1);
    voice.forceTarget = voice.baseForce;
    voice.contactPhase = 0;
    voice.contactStep = 0;
    if (spiccato) {
      // 着地した時点で弓は横に動いている。押し込みと跳ね返りの間だけ弦に力を伝える。
      if (this.enhanced) {
        const contactRatio = this.instrument.acoustic ? 1.25 : ENHANCED_SPICCATO_CONTACT_RATIO;
        const contactMax = this.instrument.acoustic ? 0.145 : ENHANCED_SPICCATO_CONTACT_MAX;
        const contact = Math.max(0.001, Math.min(contactMax, (duration ?? 0.1) * contactRatio));
        voice.contactStep = 1 / (contact * this.fs);
        const velInit = this.instrument.acoustic ? 0.88 : ENHANCED_SPICCATO_VEL_INIT;
        const forceInit = this.instrument.acoustic ? 1.05 : ENHANCED_SPICCATO_FORCE_INIT;
        voice.bowVel = voice.baseVel * velInit * voice.bowSign;
        voice.force = voice.baseForce * forceInit;
        cutoff *= this.instrument.acoustic ? 0.78 : ENHANCED_SPICCATO_TONE_SCALE;
      } else {
        const contact = Math.max(0.001, Math.min(0.075, (duration ?? 0.1) * 0.65));
        voice.contactStep = 1 / (contact * this.fs);
        voice.bowVel = voice.baseVel;
        voice.force = voice.baseForce;
      }
      voice.accentHold = 0;
      voice.accent = 1;
    }
    const biteScale = this.enhanced && spiccato ? ENHANCED_SPICCATO_BITE_SCALE : 1;
    voice.bite = Math.min(1, Math.max(0, bite)) * interp(key, BITE_BY_KEY) * biteScale;
    voice.biteAge = 0;
    // 弱い音ほど、弓をゆっくり動かし始める。改良版は下げ弓を少し速く、上げ弓を少し柔らかくする。
    const bowAttackScale = this.enhanced ? (bowUp ? ENHANCED_UP_ATTACK : ENHANCED_DOWN_ATTACK) : 1;
    let attack = interp(velocity, [[20, 0.07], [127, 0.025]]) * interp(key, ATTACK_BY_KEY) * (1 - BITE_ATTACK * voice.bite) * bowAttackScale;
    if (this.instrument.acoustic && this.instrument.lowestOpen < 36) {
      // コントラバスの太い低音弦は 1 往復の周期より速く引っ張ると波が割れるため、低音ほどゆったり重厚に弓を動かし始める。
      attack = interp(velocity, [[20, 0.068], [127, 0.038]]) * interp(key, [[24, 1.45], [36, 1.18], [48, 0.95], [64, 0.85]]) * (1 - 0.3 * voice.bite);
    } else if (this.instrument.acoustic && this.instrument.lowestOpen < 48) {
      // 太い弦で弓速の立ち上がりが遅すぎると弾き始めに弓圧だけが先行してギコギコ鳴るため、適度な速さでヘルムホルツ運動に乗せる。
      attack = interp(velocity, [[20, 0.052], [127, 0.022]]) * interp(key, [[28, 1.3], [36, 1.18], [50, 1.0], [64, 0.9]]) * (1 - 0.38 * voice.bite);
    }
    if (this.perPlayer) {
      // パートごとの調弦は固定し、各運弓には小さな差だけを加える。
      // スケジューラの時刻は共有するので、速い連打やスラーの境目もずれない。
      const player = Math.sin(part * 2.4);
      const stroke = 2 * this.random(voice) - 1;
      const cents = 3.2 * player + 0.65 * stroke;
      voice.tuningDelay = (this.fs / sp.f0) * (2 ** (-cents / 1200) - 1);
      attack *= 1 + 0.12 * player + 0.06 * stroke;
      cutoff *= 1 + 0.06 * player + 0.025 * stroke;
    }
    voice.baseCutoff = cutoff;
    voice.toneCoef = 1 - Math.exp((-2 * Math.PI * cutoff) / this.fs);
    // ビブラートは、強い音ほど少し深くし、音ごとにも少し変える。最低弦の開放にはかけない。
    const loudness = Math.min(127, Math.max(1, velocity)) / 127;
    voice.vibratoScale = key <= this.instrument.lowestOpen ? 0 : (0.7 + 0.4 * loudness) * (0.9 + 0.2 * this.random(voice));
    voice.attackCoef = 1 - Math.exp(-1 / (attack * this.fs));
    // ビブラートの速さと始まりの位相は、音ごとに少し変える。
    voice.vibratoRate = previous?.vibratoRate ?? this.instrument.vibratoRate * this.seedVibratoScale * (0.94 + 0.12 * this.random(voice));
    voice.vibratoPhase = previous?.vibratoPhase ?? 0;
  }

  noteOff(part: number, key: number): void {
    for (const v of this.voices) {
      if (v.active && !v.released && v.part === part && v.key === key) {
        v.released = true;
        // 弓を止め、少ししてから弦から離す。
        v.bowVelTarget = 0;
        // 弓を止めるときは圧力も一緒に抜く。減速した弓を強く押し付けると音の末尾で弦が不規則に滑る。
        v.forceTarget = 0;
        v.lift = Math.round(LIFT_DELAY * this.fs);
      }
    }
  }

  /** その音を弾く弦（低い方から 0）。その音が出せるいちばん高い弦。最低弦より低い音は最低弦とする。 */
  private stringOf(key: number): number {
    const open = this.instrument.openStrings;
    let string = 0;
    while (string + 1 < open.length && open[string + 1] <= key) string++;
    return string;
  }

  /**
   * 指で弦長を変える（弦を鳴らしたまま、同じ弦の別の音に移る）。next は移った先の音の弦の設定。
   * ナット側の遅延線には、弓から指へ向かう波（新しい半分）と、指で反射して弓へ戻る波（古い半分）が入っている。
   * - 指を駒の側へ置く（音が上がる）: 新しい指より先にある波は、弓に戻らなくなるので捨てる。
   *   新しい指と弓の間にある波だけを残して、戻る波を詰める。
   * - 指をナットの側へ移す（音が下がる）: いままで指の先で止まっていた部分が加わる。
   *   戻る波をそのぶん遅らせ、間は動いていない弦（0）にする。
   * 弓の位置は、これまでどおり鳴っている弦長に対する割合で決める（弓〜駒の遅延も移った先の音の値になる）。
   * 弓〜駒の遅延の中身は動かさない。弓をその場に残す形や、少しずつ寄せる形も試したが、
   * 振動の落ち着き方は変わらなかった。
   */
  private moveFinger(v: Voice, next: StringParams): void {
    const { nut } = v;
    const mask = this.mask;
    const last = v.write - 1;
    const from = v.sp.nutDelay;
    const to = next.nutDelay;
    const shift = Math.round(Math.abs(to - from));
    // 読み出しの補間が前後の点も使うので、遅延の長さより少し先まで動かす。
    const end = Math.ceil(to) + 3;
    if (to < from) {
      for (let k = Math.ceil(to / 2); k <= end; k++) nut[(last - k) & mask] = nut[(last - k - shift) & mask];
    } else {
      const start = Math.floor(from / 2);
      for (let k = end; k >= start + shift; k--) nut[(last - k) & mask] = nut[(last - k + shift) & mask];
      for (let k = start; k < start + shift; k++) nut[(last - k) & mask] = 0;
    }
  }

  silence(part?: number): void {
    for (const v of this.voices) {
      if (v.active && v.kill === 0 && (part === undefined || v.part === part)) v.kill = 1;
    }
    if (part === undefined) {
      this.sympathetic?.clear();
      this.ensemble.clear();
      this.partBowUp.clear();
      this.partLastOn.clear();
      this.partLastActive.clear();
    } else {
      this.partBowUp.delete(part);
      this.partLastOn.delete(part);
      this.partLastActive.delete(part);
    }
  }

  visualize(part: number | null): void {
    this.visualPart = part;
    this.snapshots = [];
  }

  drainSnapshots(): BowedSnapshot[] | undefined {
    if (this.snapshots.length === 0) return undefined;
    const snapshots = this.snapshots;
    this.snapshots = [];
    return snapshots;
  }

  /**
   * いまの弦の形（変位）を遅延線から求める。遅延線には弓から両側へ出ていった速度の波が入っていて、
   * 弦の各点では、端へ向かう波と、端で反射して戻る波が重なっている。弦の傾きは 2 つの波の差に
   * 比例するので、駒から順に足し合わせると変位になる。
   * 損失は駒の 1 か所にまとめてあるので、指・ナットの側でわずかに 0 からずれる。そのずれは全体を傾けて消す。
   * write は次に書き込む位置、nutDelay はビブラート込みのナット側の遅延。
   */
  private capture(v: Voice, write: number, nutDelay: number): void {
    const { nut, bridge, sp } = v;
    const mask = this.mask;
    const last = write - 1;
    const read = (line: Float32Array, delay: number): number => {
      const whole = Math.floor(delay);
      const frac = delay - whole;
      return line[(last - whole) & mask] * (1 - frac) + line[(last - whole - 1) & mask] * frac;
    };
    // 弓から駒まで、弓から指までの片道の長さ（サンプル）。
    const toBridge = sp.bridgeDelay / 2;
    const length = toBridge + nutDelay / 2;
    const shape = new Float32Array(STRING_POINTS);
    const substeps = Math.max(1, Math.ceil(length / (STRING_POINTS - 1)));
    const h = length / ((STRING_POINTS - 1) * substeps);
    // 振幅は周期に比例する（低い音ほど大きい）ので、周期で割ってそろえる。
    const scale = h / (2 * length);
    // 駒で反射して戻る波は、駒での損失フィルターを通っている。フィルターのいまの出力（弓に届いた波）から
    // 順にたどって、まだ弦の上にある波を求める。returned[n] は、弓まであと n サンプルの波。
    const returning = Math.ceil(toBridge) + 2;
    if (this.returned.length < returning) this.returned = new Float32Array(returning);
    const returned = this.returned;
    returned[0] = v.loss;
    for (let n = 1; n < returning; n++) {
      returned[n] = sp.lossB0 * bridge[(last - sp.bridgeDelay + n) & mask] + sp.lossP * returned[n - 1];
    }
    let y = 0;
    for (let j = 1; j < STRING_POINTS; j++) {
      for (let k = 0; k < substeps; k++) {
        const x = ((j - 1) * substeps + k + 0.5) * h;
        if (x < toBridge) {
          const d = toBridge - x;
          const whole = Math.floor(d);
          const back = returned[whole] + (returned[whole + 1] - returned[whole]) * (d - whole);
          y += (read(bridge, d) + back) * scale;
        } else {
          const d = x - toBridge;
          y -= (read(nut, d) + read(nut, nutDelay - d)) * scale;
        }
      }
      shape[j] = y;
    }
    for (let j = 1; j < STRING_POINTS; j++) shape[j] -= (y * j) / (STRING_POINTS - 1);

    // 倍音ごとの振幅。駒に届く波（胴を鳴らす力）の直近の 1 周期を、倍音の周波数ごとに取り出す。
    const period = nutDelay + this.fs / sp.f0 - sp.nutDelay;
    const frequency = this.fs / period;
    const samples = Math.round(period);
    if (this.periodBuffer.length < samples) this.periodBuffer = new Float32Array(samples);
    const wave = this.periodBuffer;
    for (let n = 0; n < samples; n++) wave[n] = bridge[(last - sp.bridgeDelay - n) & mask];
    const harmonics = new Float32Array(Math.max(1, Math.min(HARMONICS_MAX, Math.floor(HARMONICS_TOP / frequency))));
    // 胴に伝える前にかけている音色のローパス（2 段）と音量も反映する。
    const keep = 1 - v.toneCoef;
    const level = sp.outGain * (this.partGain.get(v.part) ?? 1) * v.accent * (v.kill > 0 ? v.kill : 1);
    for (let k = 0; k < harmonics.length; k++) {
      const w = (2 * Math.PI * (k + 1)) / period;
      const stepRe = Math.cos(w);
      const stepIm = Math.sin(w);
      let cr = 1;
      let ci = 0;
      let re = 0;
      let im = 0;
      for (let n = 0; n < samples; n++) {
        re += wave[n] * cr;
        im += wave[n] * ci;
        const next = cr * stepRe - ci * stepIm;
        ci = cr * stepIm + ci * stepRe;
        cr = next;
      }
      const tone = (v.toneCoef * v.toneCoef) / (1 - 2 * keep * Math.cos(w) + keep * keep);
      harmonics[k] = ((2 * Math.sqrt(re * re + im * im)) / samples) * tone * level;
    }
    this.snapshots.push({ kind: "bowed", part: v.part, key: v.key, movedFrom: v.movedFrom, shape, frequency, harmonics, released: v.released });
    v.movedFrom = undefined;
  }

  private random(v: Voice): number {
    // xorshift32
    let s = v.seed;
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    v.seed = s >>> 0;
    return v.seed / 4294967296;
  }

  private allocate(): Voice {
    let best: Voice | undefined;
    let bestScore = Infinity;
    for (const v of this.voices) {
      if (!v.active) return v;
      // 消音中、離鍵済み、古いものの順に譲る。
      const score = (v.kill > 0 ? 0 : v.released ? 1 : 2) + v.age * 1e-9;
      if (score < bestScore) {
        bestScore = score;
        best = v;
      }
    }
    return best!;
  }

  process(outL: Float32Array, outR: Float32Array, start: number, end: number): void {
    for (let offset = start; offset < end; offset += BLOCK) {
      this.processBlock(outL, outR, offset, Math.min(BLOCK, end - offset));
    }
  }

  private processBlock(outL: Float32Array, outR: Float32Array, offset: number, count: number): void {
    const inner = count * OVERSAMPLE;
    this.sampleClock += inner;
    const { bus, sympBus, bodyL, bodyR, historyL, historyR, decimation } = this;
    // 鳴っている音がなく、胴や開放弦の響きも消えたあとは計算を省く。
    const idleLimit = this.sympathetic ? this.fs * 3 : this.fs;
    if (this.voices.some((v) => v.active)) {
      this.idle = 0;
    } else if (this.idle > idleLimit) {
      outL.fill(0, offset, offset + count);
      outR.fill(0, offset, offset + count);
      return;
    } else {
      this.idle += inner;
    }
    bus.fill(0, 0, inner);
    let activeStrings = 0;
    for (const v of this.voices) {
      if (v.active) {
        if (this.enhanced && !v.released) this.partLastActive.set(v.part, this.sampleClock);
        if (this.sympathetic && !v.released) activeStrings |= 1 << this.stringOf(v.key);
        this.renderVoice(v, inner);
      }
    }
    if (this.sympathetic) {
      this.sympathetic.process(bus, sympBus, inner, activeStrings);
      this.body.process(sympBus, bodyL, bodyR, inner);
    } else {
      this.body.process(bus, bodyL, bodyR, inner);
    }

    // 半分の帯域に絞ってから 1 つおきに取り出す。
    const taps = decimation.length;
    for (let i = 0; i < count; i++) {
      for (let k = 0; k < OVERSAMPLE; k++) {
        for (let t = taps - 1; t > 0; t--) {
          historyL[t] = historyL[t - 1];
          historyR[t] = historyR[t - 1];
        }
        historyL[0] = bodyL[i * OVERSAMPLE + k];
        historyR[0] = bodyR[i * OVERSAMPLE + k];
      }
      let l = 0;
      let r = 0;
      for (let t = 0; t < taps; t++) {
        l += historyL[t] * decimation[t];
        r += historyR[t] * decimation[t];
      }
      outL[offset + i] = l * OUTPUT_GAIN;
      outR[offset + i] = r * OUTPUT_GAIN;
    }
    this.ensemble.process(outL, outR, offset, count);
  }

  private renderVoice(v: Voice, count: number): void {
    const sp = v.sp;
    const mask = this.mask;
    const { nut, bridge } = v;
    const bridgeDelay = sp.bridgeDelay;
    const b0 = sp.lossB0;
    const p = sp.lossP;
    const fs = this.fs;
    const enhanced = this.enhanced;
    const acoustic = Boolean(this.instrument.acoustic);
    // ひと弓の中の変化と手の揺らぎ。1 ブロック（約 3 ミリ秒）ごとに決める。
    const drift = (target: number): number =>
      0.6 * Math.sin(v.driftStep[0] * v.strokeAge + v.driftPhase[2 * target]) +
      0.4 * Math.sin(v.driftStep[1] * v.strokeAge + v.driftPhase[2 * target + 1]);
    const strokeSec = v.stroke / fs;
    const baseShape =
      acoustic && strokeSec > 0 && strokeSec < SHAPE_MIN
        ? acousticShortStrokeShape(v.strokeAge / fs, strokeSec, v.bowUp)
        : strokeShape(v.strokeAge / fs, strokeSec, enhanced ? v.bowUp : undefined);
    const shape = baseShape * (1 + DRIFT_BOW * drift(0));
    // 弾き始めの噛みつき（0 → なし）。
    const biting = v.bite > 0 ? v.bite * Math.exp(-v.biteAge / (BITE_TIME * fs)) : 0;
    const biteDepth = acoustic ? ACOUSTIC_BITE_DEPTH : BITE_DEPTH;
    const drive = Math.min(shape * (1 + biteDepth * biting), Math.max(shape, BITE_MAX_VELOCITY / v.baseVel));
    const bowSign = enhanced ? v.bowSign : 1;
    if (!v.released) {
      v.bowVelTarget = v.baseVel * drive * bowSign;
      // 圧力は弓の速さに比例する部分だけを動かす。
      v.forceTarget = (v.baseForce - BOW_FORCE_OFFSET) * drive * (1 + DRIFT_FORCE * drift(1)) + BOW_FORCE_OFFSET;
      // 改良版はビブラート周期にわずかに連動した音色の呼吸も加える。
      const vibCoupling = enhanced && v.elapsed > this.instrument.vibratoDelay * fs ? 1 + 0.038 * Math.sin(v.vibratoPhase) : 1;
      const shapeTone = acoustic ? ACOUSTIC_SHAPE_TONE : SHAPE_TONE;
      v.toneCoef = 1 - Math.exp((-2 * Math.PI * v.baseCutoff * drive ** shapeTone * vibCoupling) / fs);
    }
    v.strokeAge += count;
    v.biteAge += count;
    const vibratoStep = ((2 * Math.PI * v.vibratoRate) / fs) * (1 + DRIFT_VIBRATO_RATE * drift(3));
    const vibratoStart = this.instrument.vibratoDelay * fs;
    if (enhanced && v.vibratoDip < 1) {
      v.vibratoDip += (1 - v.vibratoDip) * (1 - Math.exp(-count / (ENHANCED_VIBRATO_DIP_TIME * fs)));
      if (v.vibratoDip > 0.999) v.vibratoDip = 1;
    }
    // ビブラートは、弓がふくらむところで少し深くなる。改良版はスラー移動直後だけ一瞬浅くする。
    const vibratoDepth =
      this.instrument.vibratoDepth * v.vibratoScale * this.vibratoMaster * shape * (1 + DRIFT_VIBRATO_DEPTH * drift(2)) * v.vibratoDip;
    const vibratoRamp = (enhanced ? ENHANCED_VIBRATO_RAMP : VIBRATO_RAMP) * fs;
    const killStep = v.kill > 0 ? 1 / (KILL_SECONDS * fs) : 0;
    const gain = sp.outGain * (this.partGain.get(v.part) ?? 1);
    const bus = this.bus;
    const nutLossP = sp.nutLossP;
    const nutLossTake = 1 - nutLossP;
    const dispA = sp.dispA;
    const sizeScale = this.sizeScale;
    // 改良版: 運弓中のごくわずかな弓位置ドリフト（駒側遅延とナット側遅延で相殺し、音程は変えずに倍音の節を揺らす）。
    const bowPosDrift = enhanced ? 0.055 * drift(1) : 0;

    let write = v.write;
    let loss = v.loss;
    let nutLoss = v.nutLoss;
    let dispX1 = v.dispX1;
    let dispY1 = v.dispY1;
    let dispX2 = v.dispX2;
    let dispY2 = v.dispY2;
    let tone1 = v.tone1;
    let tone2 = v.tone2;
    const toneCoef = v.toneCoef;
    let stuck = v.stuck;
    let bowVel = v.bowVel;
    let force = v.force;
    let noise = v.noise;
    let hissSeed = v.hissSeed;
    let hissLow = v.hissLow;
    let hissBand = v.hissBand;
    let currentNutDelay = v.currentNutDelay;
    let currentBridgeDelay = v.currentBridgeDelay;
    let glideVel = v.glideVel;
    const glideTauSamples = Math.max(24, v.glideTau * fs);
    const bridgeGlideCoef = 1 / glideTauSamples;
    let rebowDamp = v.rebowDamp;
    const rebowDampDecay = enhanced ? Math.exp(-1 / (0.0055 * sizeScale * fs)) : 0;
    const rebowVelCoef = enhanced ? 1 - Math.exp(-1 / (0.0052 * sizeScale * fs)) : 0;
    // 高い弦は弓圧を素早く乗せ、太い低音弦（C3 以下）は慣性に合わせて自然に立ち上げる。
    // 低弦アコースティック版（チェロ等）は弓速と弓圧を同じペースで立ち上げ、弾き始めに圧力過多で弦が潰れる（ギコギコ鳴る）のを防ぐ。
    const deepAcoustic = acoustic && this.instrument.lowestOpen < 48;
    const bassAcoustic = acoustic && this.instrument.lowestOpen < 36;
    const forceAttackSec = bassAcoustic
      ? interp(v.key, [[24, 0.034], [36, 0.022], [48, 0.015], [64, 0.011]])
      : deepAcoustic
        ? interp(v.key, [[28, 0.022], [43, 0.016], [55, 0.013], [69, 0.010]])
        : interp(v.key, [[28, 0.018], [43, 0.0125], [55, 0.0075]]);
    const enhancedForceCoef = enhanced ? 1 - Math.exp(-1 / (forceAttackSec * fs)) : this.forceCoef;
    let onsetAge = v.onsetAge;
    let pitchSettleCents = v.pitchSettleCents;
    const settleDecay = enhanced ? Math.exp(-1 / (0.018 * sizeScale * fs)) : 0;
    let rosinLp1 = v.rosinLp1;
    let rosinLp2 = v.rosinLp2;
    const rosinTone = Math.min(1, this.instrument.toneScale);
    const rosinCoef1 = enhanced ? 1 - Math.exp((-2 * Math.PI * 1600 * rosinTone) / fs) : 0;
    const rosinCoef2 = enhanced ? 1 - Math.exp((-2 * Math.PI * 90 * rosinTone) / fs) : 0;
    const rosinNormGain = 18 / Math.sqrt(rosinTone);
    const lowKeyCalm = interp(v.key, [[28, 0.6], [43, 0.85], [55, 1]]);
    let vibNoise = v.vibNoise;

    const clear = Boolean(this.instrument.clear);
    const hissBaseLow = deepAcoustic ? 2900 : acoustic ? ACOUSTIC_HISS_LOW : enhanced ? ENHANCED_HISS_LOW : HISS_CUTOFF;
    const hissCutoffHz = hissBaseLow * this.instrument.toneScale;
    const hissTopHz =
      (acoustic ? ACOUSTIC_HISS_TOP : clear ? CLEAR_HISS_TOP : ENHANCED_HISS_TOP) *
      (acoustic ? Math.min(1, this.instrument.toneScale) : this.instrument.toneScale);
    const ribbonHalf = acoustic ? ACOUSTIC_RIBBON_HALF : clear ? CLEAR_RIBBON_HALF : 0.01;
    const ribbonCenter = acoustic ? ACOUSTIC_RIBBON_CENTER : clear ? CLEAR_RIBBON_CENTER : 0.5;
    const ribbonSide = (1 - ribbonCenter) / 2;
    const lowInstrument = Math.max(0, 1 - this.instrument.toneScale);
    const acousticOnsetDark = ACOUSTIC_ONSET_DARK + 0.6 * lowInstrument;
    const acousticOnsetTime = ACOUSTIC_ONSET_TIME / Math.min(1, this.instrument.toneScale) ** 1.5;
    const onsetDark =
      (clear || acoustic) && onsetAge < 0.25 * fs
        ? (acoustic ? acousticOnsetDark : CLEAR_ONSET_DARK) *
          (1 - Math.min(1, v.bite)) *
          Math.exp(-onsetAge / ((acoustic ? acousticOnsetTime : CLEAR_ONSET_TIME) * sizeScale * fs))
        : 0;
    const openToneCoef = toneCoef * (1 - onsetDark);
    const hissCoef = 1 - Math.exp((-2 * Math.PI * hissCutoffHz) / fs);
    const hissTopCoef = enhanced ? 1 - Math.exp((-2 * Math.PI * hissTopHz) / fs) : 1;
    // 弾き始めのかすれ。ひと弓の始まりからの時間で決める（スラーの途中の音は、ひと弓の続きなので強めない）。
    const acousticHissAttack = 1 + (ACOUSTIC_HISS_ATTACK - 1) * Math.min(1, this.instrument.toneScale) ** 2;
    const hissAttack = enhanced && v.contactStep > 0 ? ENHANCED_SPICCATO_HISS_ATTACK : acoustic ? acousticHissAttack : HISS_ATTACK;
    const baseHissLevel = acoustic ? HISS_LEVEL * ACOUSTIC_HISS_SCALE : enhanced ? HISS_LEVEL * 0.62 : HISS_LEVEL;
    const hissLevel =
      baseHissLevel * this.instrument.bowHiss * v.hissScale * (1 + (hissAttack - 1) * Math.exp(-v.strokeAge / (HISS_ATTACK_TIME * fs)) + BITE_HISS * biting);
    let fade = v.kill > 0 ? v.kill : 1;
    let accent = v.accent;
    const accentFall = 1 - Math.exp(-1 / (REBOW_FALL * fs));
    const accentRise = 1 - Math.exp(-1 / (REBOW_RISE * fs));
    let peak = 0;
    // 表示用: 振動の周期を数えて、弦の形を取り出す瞬間を決める。
    const visual = v.part === this.visualPart;
    const periodRest = fs / sp.f0 - sp.nutDelay;
    const visualCycles = Math.max(1, Math.round(sp.f0 / VISUAL_RATE));
    const visualStep = visualCycles * (1 + VISUAL_SLOW / sp.f0);

    const readLagrange = (line: Float32Array, w: number, delay: number): number => {
      const whole = Math.floor(delay);
      const frac = delay - whole;
      const base = w - whole;
      const d = 1 + frac;
      const s0 = line[(base + 1) & mask];
      const s1 = line[base & mask];
      const s2 = line[(base - 1) & mask];
      const s3 = line[(base - 2) & mask];
      return (
        (-s0 * (d - 1) * (d - 2) * (d - 3)) / 6 +
        (s1 * d * (d - 2) * (d - 3)) / 2 -
        (s2 * d * (d - 1) * (d - 3)) / 2 +
        (s3 * d * (d - 1) * (d - 2)) / 6
      );
    };

    for (let i = 0; i < count; i++) {
      if (enhanced) {
        if (rebowDamp > 1e-3) rebowDamp *= rebowDampDecay;
        else rebowDamp = 0;
        const velC = v.released ? this.releaseCoef : rebowDamp > 0.02 && !acoustic && v.key >= 60 ? rebowVelCoef : v.attackCoef;
        bowVel += (v.bowVelTarget - bowVel) * velC;
        force += (v.forceTarget - force) * (v.lift > 0 ? this.releaseCoef : enhancedForceCoef);
      } else {
        // 弓の速さと圧力を目標に近づける。
        bowVel += (v.bowVelTarget - bowVel) * (v.released ? this.releaseCoef : v.attackCoef);
        force += (v.forceTarget - force) * (v.lift > 0 ? this.releaseCoef : this.forceCoef);
      }
      if (v.lift > 0) v.lift--;

      let bDelay = bridgeDelay;
      let nutDelay: number;
      if (enhanced) {
        // 2 次臨界減衰バネによる滑らかな指移動（スラー・シフティング）。
        const err = sp.nutDelay - currentNutDelay;
        if (err > 1e-4 || err < -1e-4 || glideVel > 1e-6 || glideVel < -1e-6) {
          glideVel += (err - 2 * glideTauSamples * glideVel) / (glideTauSamples * glideTauSamples);
          currentNutDelay += glideVel;
        } else {
          currentNutDelay = sp.nutDelay;
          glideVel = 0;
        }
        currentBridgeDelay += (bridgeDelay - currentBridgeDelay) * bridgeGlideCoef;
        bDelay = Math.max(1.5, currentBridgeDelay * (1 + bowPosDrift));
        nutDelay = Math.max(2.5, currentNutDelay + v.tuningDelay - (bDelay - currentBridgeDelay));
        if (pitchSettleCents < -1e-3 || pitchSettleCents > 1e-3) {
          nutDelay *= 1 - pitchSettleCents * 0.00057762265;
          pitchSettleCents *= settleDecay;
        } else {
          pitchSettleCents = 0;
        }
        onsetAge++;
      } else {
        nutDelay = sp.nutDelay + v.tuningDelay;
      }

      // ビブラート: 指を揺らして弦長（ナット側の遅延）を変える。
      const sinceStart = v.elapsed++ - vibratoStart;
      if (sinceStart > 0) {
        const depth = vibratoDepth * (sinceStart < vibratoRamp ? sinceStart / vibratoRamp : 1);
        v.vibratoPhase += vibratoStep;
        let osc: number;
        if (enhanced) {
          // 手首・指関節の非対称な往復波形（平均値 0 で音程が下がらず、周期ごとに微細に揺らぐ）。
          vibNoise += ((this.random(v) - 0.5) - vibNoise) * 0.0012;
          osc = Math.sin(v.vibratoPhase) + 0.16 * Math.sin(2 * v.vibratoPhase - 0.35) + 0.35 * vibNoise;
        } else {
          osc = Math.sin(v.vibratoPhase);
        }
        nutDelay *= 1 - depth * osc;
      }

      // 駒とナットで反射して弓の位置に戻ってきた波。
      let fromBridgeRaw: number;
      let fromBridgePickup: number;
      let fromBridge: number;
      let fromNut: number;
      if (enhanced) {
        const bWhole = Math.floor(bDelay);
        const bFrac = bDelay - bWhole;
        const b0Sample = bridge[(write - bWhole) & mask];
        const b1Sample = bridge[(write - bWhole - 1) & mask];
        fromBridgeRaw = b0Sample + (b1Sample - b0Sample) * bFrac;
        // 有限の弓毛幅（弦長の約 2.0%）による駒側ピックアップの空間平均。ループ外なので音程に影響しない。
        const ribbonSpan = Math.min(Math.max(1, bWhole - 2), Math.max(1, Math.round(ribbonHalf * (bDelay + nutDelay))));
        fromBridgePickup =
          ribbonCenter * fromBridgeRaw +
          ribbonSide * bridge[(write - Math.max(1, bWhole - ribbonSpan)) & mask] +
          ribbonSide * bridge[(write - bWhole - 1 - ribbonSpan) & mask];
        loss = b0 * fromBridgeRaw + p * loss;
        fromBridge = -loss;
        fromNut = -readLagrange(nut, write, nutDelay);
      } else {
        fromBridgeRaw = bridge[(write - bridgeDelay) & mask];
        fromBridgePickup = fromBridgeRaw;
        loss = b0 * fromBridgeRaw + p * loss;
        fromBridge = -loss;
        fromNut = -readLagrange(nut, write, nutDelay);
      }
      if (nutLossP > 0) {
        nutLoss = nutLossTake * fromNut + nutLossP * nutLoss;
        fromNut = nutLoss;
      }
      if (dispA !== 0) {
        const y1 = dispA * fromNut + dispX1 - dispA * dispY1;
        dispX1 = fromNut;
        dispY1 = y1;
        const y2 = dispA * y1 + dispX2 - dispA * dispY2;
        dispX2 = y1;
        dispY2 = y2;
        fromNut = y2;
      }

      // 弓がなかった場合の弦の速度と、弓との速度差。
      const history = fromBridge + fromNut;
      const randSample = this.random(v) - 0.5;
      noise += (randSample - noise) * 0.3;
      let rosinNorm = 0;
      if (enhanced) {
        // 松脂（ロジン）の熱・粘弾性による微細なスティックスリップゆらぎ（楽器の音域に応じた帯域を RMS ≈ 1 に正規化）。
        rosinLp1 += (randSample - rosinLp1) * rosinCoef1;
        rosinLp2 += (rosinLp1 - rosinLp2) * rosinCoef2;
        rosinNorm = (rosinLp1 - rosinLp2) * rosinNormGain;
      }
      const onsetCalm = deepAcoustic ? 1 - 0.72 * Math.exp(-onsetAge / (0.065 * fs)) : 1;
      const bowJitter = enhanced ? BOW_NOISE * onsetCalm * (1.5 * noise + 0.032 * lowKeyCalm * rosinNorm) : BOW_NOISE * 2 * noise;
      let contact = 1;
      let velContact = 1;
      if (v.contactStep > 0) {
        if (acoustic) {
          // 跳弓の着地〜離陸で弓圧と弓速の比（シェレンガン比）が崩れて第 2 倍音に裏返らないよう、弓速も接触に合わせて立ち上げ・抜く。
          const arch = Math.sin(Math.PI * v.contactPhase);
          contact = arch ** 0.85;
          velContact = arch ** 0.7;
        } else if (enhanced) {
          contact = Math.sin(Math.PI * v.contactPhase) ** ENHANCED_SPICCATO_CURVE;
        } else {
          contact = 4 * v.contactPhase * (1 - v.contactPhase);
        }
        v.contactPhase = Math.min(1, v.contactPhase + v.contactStep);
      }
      const relative = history - bowVel * velContact * (1 + bowJitter);

      // 摩擦を解いて、弦と弓の速度差 delta（滑り速度）を求める。
      let delta = relative;
      const wasStuck = stuck;
      const pressure = force * contact;
      if (pressure > 1e-6) {
        let muStatic = MU_STATIC;
        let muDynamic = MU_DYNAMIC;
        if (enhanced) {
          const onsetGrip = onsetAge < 0.04 * sizeScale * fs ? Math.exp(-onsetAge / (0.015 * sizeScale * fs)) : 0;
          // 明瞭版・アコースティック版は弾き始めの引っかかりの強調を付けない（振動が整うのが遅れ、その間の高域がきしみに聞こえる）。
          const gripJitter = (0.075 * onsetCalm + 0.11 * Math.max(clear || acoustic ? 0 : onsetGrip, deepAcoustic ? 0.35 * rebowDamp : rebowDamp)) * lowKeyCalm;
          const mod = Math.max(-0.35, Math.min(0.35, gripJitter * rosinNorm));
          muStatic = MU_STATIC * (1 + mod);
          muDynamic = MU_DYNAMIC * (1 + 0.45 * mod);
        }
        const limit = pressure * muStatic;
        const magnitude = relative < 0 ? -relative : relative;
        // 滑っている場合の解（速度差が負の向きにそろえて解く）
        const c = -magnitude + pressure * muDynamic;
        const b = SLIP_VELOCITY + c;
        const disc = b * b - 4 * SLIP_VELOCITY * (limit - magnitude);
        const canSlip = magnitude > limit || (b < 0 && disc >= 0);
        if (stuck && magnitude <= limit) {
          if (enhanced) {
            // 有限の弓毛幅の端から始まるパーシャル・スリップ（弱い音ほどヘルムホルツ角が物理的に丸まる）。
            const absVel = bowVel < 0 ? -bowVel : bowVel;
            const softStart = limit * (0.79 + 0.13 * Math.min(1, absVel / 0.4));
            if (magnitude > softStart) {
              const u = (magnitude - softStart) / (limit - softStart);
              const creep = 0.0055 * limit * u * u;
              delta = relative < 0 ? -creep : creep;
            } else {
              delta = 0;
            }
          } else {
            delta = 0;
          }
        } else if (canSlip) {
          const slip = (b - Math.sqrt(disc > 0 ? disc : 0)) / 2;
          delta = relative < 0 ? slip : -slip;
          stuck = false;
        } else {
          delta = 0;
          stuck = true;
        }
      } else {
        stuck = false;
      }
      // 摩擦力が弦に加える速度。弓から両側へ同じ大きさの波が出ていく。
      const injected = delta - relative;
      nut[write] = fromBridge + injected;
      bridge[write] = fromNut + injected;
      write = (write + 1) & mask;

      if (visual) {
        v.visualPhase += 1 / (nutDelay + periodRest);
        if (wasStuck && !stuck) v.visualPhase -= (v.visualPhase - Math.round(v.visualPhase)) * VISUAL_LOCK;
        if (v.visualPhase >= v.visualNext) {
          this.capture(v, write, nutDelay);
          v.visualNext = Math.max(v.visualNext, v.visualPhase - visualStep) + visualStep;
        }
      }

      // 駒に届く波が、胴を鳴らす力になる。
      if (killStep > 0) fade = Math.max(0, fade - killStep);
      if (v.accentHold > 0) {
        v.accentHold--;
        accent += (REBOW_LEVEL - accent) * accentFall;
      } else {
        accent += (1 - accent) * accentRise;
      }
      // 改良版: 同じ音の連打（弓返し）の瞬間は音色をわずかに暗くし、低音弦では手首の区切りも付ける。
      const rebowShade = enhanced ? 1 - 0.45 * rebowDamp : accent;
      const effToneCoef = enhanced && rebowShade < 0.99 ? openToneCoef * (0.58 + 0.42 * rebowShade) : openToneCoef;
      tone1 += (fromBridgePickup - tone1) * effToneCoef;
      tone2 += (tone1 - tone2) * effToneCoef;
      // 弓の毛が擦れる音。滑っている間だけ出る。改良版は上限ローパスでバンドパス化し、弓返しでも少し強める。
      hissSeed ^= hissSeed << 13;
      hissSeed ^= hissSeed >>> 17;
      hissSeed ^= hissSeed << 5;
      const white = (hissSeed >>> 0) / 4294967296 - 0.5;
      hissLow += (white - hissLow) * hissCoef;
      let hissNoise = white - hissLow;
      if (enhanced) {
        hissBand += (hissNoise - hissBand) * hissTopCoef;
        hissNoise = hissBand;
      }
      const rebowHiss = enhanced ? 1 + (deepAcoustic ? 0.45 : 1.8) * rebowDamp : 1;
      const hiss = stuck ? 0 : hissNoise * (delta < 0 ? -delta : delta) * hissLevel * rebowHiss * contact;
      const lowRebowEnv = acoustic ? 1 - 0.52 * rebowDamp : enhanced && v.key < 60 ? 1 - 0.58 * rebowDamp : 1;
      const sample = (tone2 * lowRebowEnv + hiss) * gain * fade * accent;
      bus[i] += sample;
      const magnitude = fromBridgeRaw < 0 ? -fromBridgeRaw : fromBridgeRaw;
      if (magnitude > peak) peak = magnitude;
    }

    v.write = write;
    v.loss = loss;
    v.nutLoss = nutLoss;
    v.dispX1 = dispX1;
    v.dispY1 = dispY1;
    v.dispX2 = dispX2;
    v.dispY2 = dispY2;
    v.tone1 = tone1;
    v.tone2 = tone2;
    v.accent = accent;
    v.stuck = stuck;
    v.bowVel = bowVel;
    v.force = force;
    v.noise = noise;
    v.hissSeed = hissSeed >>> 0;
    v.hissLow = hissLow;
    v.hissBand = hissBand;
    v.currentNutDelay = currentNutDelay;
    v.currentBridgeDelay = currentBridgeDelay;
    v.glideVel = glideVel;
    v.rebowDamp = rebowDamp;
    v.onsetAge = onsetAge;
    v.pitchSettleCents = pitchSettleCents;
    v.rosinLp1 = rosinLp1;
    v.rosinLp2 = rosinLp2;
    v.vibNoise = vibNoise;

    if (killStep > 0) {
      v.kill = fade;
      if (fade <= 0) {
        v.active = false;
        v.kill = 0;
      }
    } else if (!v.released || v.lift > 0 || peak >= SILENCE) {
      v.quiet = 0;
    } else {
      // 弓を離したあと、弦を 1 周する時間より長く無音が続いたら解放する。
      v.quiet += count;
      if (v.quiet > sp.nutDelay + sp.bridgeDelay + 2 * BLOCK) v.active = false;
    }
  }
}

/** 2 倍の周波数から落とすときの半帯域ローパス（係数の和は 1）。 */
const DECIMATION = [-0.03125, 0, 0.28125, 0.5, 0.28125, 0, -0.03125];
/** 改良版モデル用の 15 タップ半帯域ローパス（ブラックマン窓、係数の和は 1。36 kHz で -48 dB、40 kHz で -85 dB）。 */
const DECIMATION_ENHANCED = [
  -0.0023131, 0, 0.0164241, 0, -0.0668423, 0, 0.3027416, 0.4999794, 0.3027416, 0, -0.0668423, 0, 0.0164241, 0, -0.0023131,
];
