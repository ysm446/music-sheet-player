/**
 * 楽譜の 3D 表示（実験的）。
 *
 * 表示用とは別の OSMD で楽譜を描き、その SVG の図形を three.js で空間に置く。
 * 図形そのものは平ら（厚みなし）で、紙にあたる面は描かない（楽譜が空中に浮いて見える）。
 * 並べ方は 2 つ（Score3DLayout）。
 * - flow: 1 段の横長（改行なし）。カメラは再生位置に合わせて五線に沿って進む。
 * - rows: 2D の楽譜のように、表示の幅で折り返して段を上から下へ並べる。カメラは左右に動かず、
 *   再生位置が次の段へ進むたびに、1 段ぶん下へ進む（楽譜が上へ送られて見える）。
 * どちらも、既定の視点は正面（ドラッグで回せる）。
 * 再生位置が通り過ぎた音符は消えていく（見せ方は SCORE_3D_EFFECTS から選ぶ）。
 * 消え方は「再生位置よりどれだけ前にあるか」だけで決まる（頂点シェーダーで計算する）ので、
 * 再生位置を戻したり、反復で前に戻ったりすると、その先の音符はまた現れる。
 * 「どれだけ前か」は、段を左から右へ、上の段から順につないだ 1 本の道のり（Row の説明を参照）で測る。
 *
 * 文字（練習番号、強弱、速度、運指など）は SVG の text 要素なので、1 枚の画像（canvas）に描いておき、それを貼った四角として置く。
 * 「文字」（練習番号とその枠、強弱、速度など）、「運指」、「小節番号」、描き足した記号（src/score-marks.ts。スピッカートの印など）は、
 * 層（Score3DLayer）に分けてあり、それぞれ表示するかどうかを選べる。
 * 小節番号は、小節線と同じように、再生位置が通っても消さない。
 * 曲名、パート名は描かない。
 */
import { OpenSheetMusicDisplay } from "opensheetmusicdisplay";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { SVGLoader } from "three/addons/loaders/SVGLoader.js";
import type { Step } from "./score";
import { drawScoreMarks, markClass, SCORE_MARKS, type ScoreMark } from "./score-marks";

/** 表示するかどうかを選べる層。labels: 練習番号とその枠、強弱、速度などの文字。fingerings: 運指。measureNumbers: 小節番号。ほかは、描き足した記号。 */
export type Score3DLayer = "labels" | "fingerings" | "measureNumbers" | ScoreMark;
/** 文字（画像を貼った四角）でできている層。 */
const TEXT_LAYERS = ["labels", "fingerings", "measureNumbers"] as const;
type TextLayer = (typeof TEXT_LAYERS)[number];

export interface Score3DColors {
  /** 音符・記号。 */
  music: string;
  /** 五線。 */
  staffLine: string;
  /** 背景。遠くの楽譜はこの色に溶け込む。 */
  background: string;
  /** 再生位置と、鳴っている音符の色。 */
  accent: string;
}

/**
 * 再生位置が通り過ぎた音符の見せ方。
 * float: 浮き上がって回りながら粒になって消える。fade: その場で粒になって消える。
 * dim: 消さずに薄くして残す。fall: 音符が少し跳ねてから落ちていき、粒になって消える（連桁やスラーはその場で消える）。
 */
export const SCORE_3D_EFFECTS = ["float", "fade", "dim", "fall"] as const;
export type Score3DEffect = (typeof SCORE_3D_EFFECTS)[number];

/** 楽譜の並べ方。flow: 1 段の横長で、横に流れる。rows: 段に折り返して、下へ進む。 */
export const SCORE_3D_LAYOUTS = ["flow", "rows"] as const;
export type Score3DLayout = (typeof SCORE_3D_LAYOUTS)[number];

/**
 * 再生位置の光の幕のシェーダー。板を 2 枚使う。1 枚は楽譜と直角に立っていて（斜めから見える）、
 * もう 1 枚は楽譜の面に沿った細い帯（FRONT。正面から見ると、直角の板は線にしか見えないので）。
 * vDist は、直角の板では楽譜の面からの距離、帯では再生位置からの左右の距離。
 * vUv.y は下端 0 〜 上端 1。色はテーマの再生位置の色。背景が明るいテーマでも見えるように、加算ではなく
 * ふつうの重ね方にして、明るさは不透明度で付ける。
 */
const GATE_VERTEX_SHADER = /* glsl */ `
  varying vec2 vUv;
  varying float vDist;
  void main() {
    vUv = uv;
    vec4 world = modelMatrix * vec4(position, 1.0);
    #ifdef FRONT
      vDist = world.x - modelMatrix[3].x;
    #else
      vDist = world.z;
    #endif
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`;
const GATE_FRAGMENT_SHADER = /* glsl */ `
  uniform vec3 uColor;
  uniform float uTime;
  varying vec2 vUv;
  varying float vDist;
  void main() {
    // 上下の端へ向かって消える。
    float vertical = smoothstep(0.0, 0.24, vUv.y) * smoothstep(1.0, 0.76, vUv.y);
    // ゆっくりした明滅。
    float pulse = 1.0 + 0.12 * sin(uTime * 2.2);
    #ifdef FRONT
      // 再生位置の細い線（芯）と、左右へ消えるにじみ。
      float alpha = vertical * (0.55 * exp(-vDist * vDist / 1.6) + 0.2 * exp(-abs(vDist) / 3.5) * pulse);
    #else
      // 楽譜の面の細い線（芯）と、そのまわりの淡い幕。幕は手前と奥へ向かって消える。
      float alpha = vertical * (0.6 * exp(-vDist * vDist / 3.0) + 0.3 * exp(-abs(vDist) / 13.0) * pulse);
    #endif
    gl_FragColor = vec4(uColor, alpha);
  }
`;

/** 図形の種類（頂点ごとに持つ）。動かないもの 2 種と、再生位置が通ると消えるもの 2 種。 */
const KIND_STAFF = 0; // 五線
const KIND_FIXED = 1; // 小節線、音部記号、調号、拍子記号、括弧
const KIND_WIPE = 2; // 連桁、スラー、タイなどの横に長いもの。再生位置が通ったところから細くなって消える
const KIND_FLOAT = 3; // 加線などの小さい記号。音符と同じように浮き上がって消える（「跳ねて落ちる」では跳ねない）
const KIND_NOTE = 4; // 音符、休符（符幹、符尾、臨時記号などを含む）。浮き上がって回りながら消える

/** 奥行きの位置（SVG の単位。五線の線の間隔が 10）。重なる図形がちらつかないよう、種類ごとに少しずつ手前にする。 */
const HEIGHT: Record<number, number> = {
  [KIND_STAFF]: 1,
  [KIND_FIXED]: 2,
  [KIND_WIPE]: 3,
  [KIND_FLOAT]: 4,
  [KIND_NOTE]: 4,
};
/** 曲線 1 本を折れ線にするときの分割数。スラーやタイは長い曲線 2 本だけでできているので、細かく分ける。 */
const CURVE_DIVISIONS = 6;
const SLUR_DIVISIONS = 32;
/** 横に長い図形（KIND_WIPE）のうち、これより幅が狭いものは音符と同じ消え方にする。 */
const WIPE_MIN_WIDTH = 24;
/** 図形をまとめる単位の幅。画面の外のまとまりは描かれない。 */
const CHUNK_WIDTH = 3000;
const VERTICAL_FOV = 38;
/** 光の幕を、五線の範囲から上下にはみ出させる長さのもと。 */
const GATE_MARGIN = 60;
/** 段で並べるとき、画面の 1 画素あたりの楽譜の大きさを決める倍率（1 で、SVG の単位 1 がほぼ 1 画素）と、段の幅の範囲。 */
const ROWS_SCALE = 1.15;
const ROWS_MIN_WIDTH = 600;
const ROWS_MAX_WIDTH = 1800;
/** 段で並べるとき、楽譜の左右と上下に空ける余白。 */
const ROWS_MARGIN = 40;

/** 文字を描いておく画像の、SVG の単位 1 あたりの画素数と、大きさの上限。 */
const TEXT_SCALE = 4;
const ATLAS_WIDTH = 2048;
const ATLAS_MAX_HEIGHT = 4096;
/** 文字の奥行きの位置。音符より少し手前。 */
const TEXT_HEIGHT = 5;
/** 運指の数字を、どの音符と一緒に動かすかを決めるときの、左右の距離の上限。 */
const FINGERING_REACH = 14;

/**
 * 楽譜の 1 段。再生位置の進み具合は、段をつないだ 1 本の道のりで測る:
 * 段の中の x にある図形の道のりは x - startX + offset（offset は、前の段までの幅の合計）。
 * 1 段の横長（flow）では段は 1 つだけで、道のりは x と同じ。
 */
interface Row {
  startX: number;
  offset: number;
  /** 次の段との境目の y（上向き）。これより上にある図形が、この段のもの。最後の段は -Infinity。 */
  below: number;
  /** 段の上下の中央と高さ（五線の範囲）。 */
  centerY: number;
  height: number;
}

/** y（上向き）にある図形の段。 */
function rowAt(rows: Row[], y: number): Row {
  return rows.find((row) => y > row.below) ?? rows[rows.length - 1];
}

/** OSMD が折り返して描いた楽譜の、段の一覧（上から順）。 */
function systemRows(layout: OpenSheetMusicDisplay): Row[] {
  // 段ごとの、小節の範囲（SVG の単位。y は下向き）。OSMD の長さの単位は五線の線の間隔で、SVG ではその 10 倍。
  const boxes = new Map<object, { left: number; right: number; top: number; bottom: number }>();
  for (const list of layout.GraphicSheet.MeasureList) {
    for (const measure of list) {
      const system = measure?.ParentMusicSystem;
      if (!measure || !system) continue;
      const shape = measure.PositionAndShape;
      const left = shape.AbsolutePosition.x * 10;
      const top = shape.AbsolutePosition.y * 10;
      let box = boxes.get(system);
      if (!box) boxes.set(system, (box = { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity }));
      box.left = Math.min(box.left, left);
      box.right = Math.max(box.right, left + shape.Size.width * 10);
      box.top = Math.min(box.top, top);
      // 五線の高さは、線の間隔 4 つぶん。
      box.bottom = Math.max(box.bottom, top + 40);
    }
  }
  const sorted = [...boxes.values()].sort((a, b) => a.top - b.top);
  let offset = 0;
  return sorted.map((box, i) => {
    const next = sorted[i + 1];
    const row: Row = {
      startX: box.left,
      offset,
      below: next ? -(box.bottom + next.top) / 2 : -Infinity,
      centerY: -(box.top + box.bottom) / 2,
      height: box.bottom - box.top,
    };
    offset += box.right - box.left;
    return row;
  });
}

/** まとめて動かす図形（1 つの音符、1 本の連桁など）。 */
interface Unit {
  kind: number;
  /** 表示を切り替える層。どの層でもなければ（いつも表示するなら）undefined。 */
  layer?: Score3DLayer;
  /** 描き足した記号が付いている音符（units のキー）。その音符と一緒に動かす。 */
  parent?: string;
  positions: number[];
  indices: number[];
  /** 符頭の左右の端。音符の位置（再生位置が通る場所）を決める。 */
  headMin: number;
  headMax: number;
}

function ancestorClass(node: Element | null, names: Set<string>): Element | null {
  for (let el = node; el; el = el.parentElement) {
    const cls = el.getAttribute("class");
    if (cls && cls.split(/\s+/).some((name) => names.has(name))) return el;
  }
  return null;
}

const NOTE_CLASS = new Set(["vf-stavenote"]);
const HEAD_CLASS = new Set(["vf-notehead"]);
const SLUR_CLASS = new Set(["vf-curve", "vf-stavetie"]);
const STAFF_CLASS = new Set(["vf-stave"]);
const LABEL_CLASS = new Set(["vf-stavesection"]);
const FINGERING_CLASS = new Set(["osmd-fingering"]);
const MEASURE_NUMBER_CLASS = new Set(["osmd-measure-number"]);
const FIXED_CLASS = new Set(["vf-stavebarline", "vf-clef", "vf-keysignature", "vf-timesignature", "vf-brace", "vf-bracket", "vf-connector"]);

/** 輪郭（と穴）を、高さ z の平らな面にして unit に足す。SVG は y が下向きなので反転する。 */
function addShape(unit: Unit, contour: THREE.Vector2[], holes: THREE.Vector2[][], z: number): void {
  const open = (ring: THREE.Vector2[]): THREE.Vector2[] =>
    ring.length > 1 && ring[0].equals(ring[ring.length - 1]) ? ring.slice(0, -1) : ring;
  const outline = open(contour);
  if (outline.length < 3) return;
  const inner = holes.map(open).filter((ring) => ring.length >= 3);
  const faces = THREE.ShapeUtils.triangulateShape(outline, inner);
  const base = unit.positions.length / 3;
  for (const p of [outline, ...inner].flat()) unit.positions.push(p.x, -p.y, z);
  for (const [a, b, c] of faces) unit.indices.push(base + a, base + b, base + c);
}

/** 線（五線、符幹など）を、太さ width の細長い四角にする。 */
function addLine(unit: Unit, points: THREE.Vector2[], width: number, z: number): void {
  const half = Math.max(width, 0.8) / 2;
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i];
    const b = points[i + 1];
    const length = a.distanceTo(b);
    if (length < 1e-6) continue;
    const nx = (-(b.y - a.y) / length) * half;
    const ny = ((b.x - a.x) / length) * half;
    addShape(
      unit,
      [new THREE.Vector2(a.x + nx, a.y + ny), new THREE.Vector2(b.x + nx, b.y + ny), new THREE.Vector2(b.x - nx, b.y - ny), new THREE.Vector2(a.x - nx, a.y - ny)],
      [],
      z,
    );
  }
}

/** 画像に描いた文字 1 種類（同じ書体の同じ文字は 1 回だけ描く）。 */
interface Glyph {
  font: string;
  text: string;
  /** 文字の基準の点（左端、ベースライン）から、描いた範囲の端までの距離（SVG の単位）。 */
  left: number;
  right: number;
  ascent: number;
  descent: number;
  /** 画像の中の位置（画素）。 */
  u: number;
  v: number;
  w: number;
  h: number;
}

/** 楽譜の上の文字 1 つ。 */
interface Label {
  glyph: Glyph;
  /** 基準の点（左端、ベースライン）。y は上向き。 */
  x: number;
  y: number;
  layer: TextLayer;
}

/** SVG の文字の大きさ（"15px"、"10pt" など）を、SVG の単位にする。 */
function fontSize(value: string | null): number {
  const size = Number.parseFloat(value ?? "");
  if (!Number.isFinite(size) || size <= 0) return 12;
  return value!.trim().endsWith("pt") ? (size * 4) / 3 : size;
}

/** SVG の中の文字を集めて、1 枚の画像に描く。 */
function buildLabels(svg: SVGSVGElement): { labels: Label[]; atlas: HTMLCanvasElement | undefined } {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) return { labels: [], atlas: undefined };
  const glyphs = new Map<string, Glyph>();
  const labels: Label[] = [];
  const pad = 2;
  let penX = pad, penY = pad, rowHeight = 0;
  for (const el of svg.querySelectorAll("text")) {
    const text = el.textContent ?? "";
    if (!text.trim()) continue;
    const fill = el.getAttribute("fill");
    if (fill === "none" || fill === "transparent" || (fill !== null && /^#[0-9a-f]{6}00$/i.test(fill))) continue;
    const size = fontSize(el.getAttribute("font-size"));
    const family = el.getAttribute("font-family") || "serif";
    const font = `${el.getAttribute("font-style") || "normal"} ${el.getAttribute("font-weight") || "normal"} ${size * TEXT_SCALE}px ${
      /^[\w-]+$/.test(family) ? family : JSON.stringify(family)
    }`;
    const key = `${font}|${text}`;
    let glyph = glyphs.get(key);
    if (!glyph) {
      context.font = font;
      const metrics = context.measureText(text);
      const left = Math.ceil(Math.max(0, metrics.actualBoundingBoxLeft)) + pad;
      const right = Math.ceil(Math.max(metrics.width, metrics.actualBoundingBoxRight)) + pad;
      const ascent = Math.ceil(metrics.actualBoundingBoxAscent) + pad;
      const descent = Math.ceil(metrics.actualBoundingBoxDescent) + pad;
      const w = left + right, h = ascent + descent;
      if (w > ATLAS_WIDTH - pad * 2) continue;
      if (penX + w + pad > ATLAS_WIDTH) {
        penX = pad;
        penY += rowHeight + pad;
        rowHeight = 0;
      }
      // 画像に入りきらない文字は、あきらめる。
      if (penY + h + pad > ATLAS_MAX_HEIGHT) continue;
      glyph = { font, text, left: left / TEXT_SCALE, right: right / TEXT_SCALE, ascent: ascent / TEXT_SCALE, descent: descent / TEXT_SCALE, u: penX, v: penY, w, h };
      glyphs.set(key, glyph);
      penX += w + pad;
      rowHeight = Math.max(rowHeight, h);
    }
    let x = Number.parseFloat(el.getAttribute("x") ?? "0") || 0;
    const y = Number.parseFloat(el.getAttribute("y") ?? "0") || 0;
    const anchor = el.getAttribute("text-anchor");
    const width = glyph.right - pad / TEXT_SCALE;
    if (anchor === "middle") x -= width / 2;
    else if (anchor === "end") x -= width;
    const layer: TextLayer = ancestorClass(el, FINGERING_CLASS) ? "fingerings" : ancestorClass(el, MEASURE_NUMBER_CLASS) ? "measureNumbers" : "labels";
    labels.push({ glyph, x, y: -y, layer });
  }
  if (labels.length === 0) return { labels, atlas: undefined };
  canvas.width = ATLAS_WIDTH;
  canvas.height = penY + rowHeight + pad;
  context.fillStyle = "#fff";
  context.textBaseline = "alphabetic";
  for (const glyph of glyphs.values()) {
    context.font = glyph.font;
    context.fillText(glyph.text, glyph.u + glyph.left * TEXT_SCALE, glyph.v + glyph.ascent * TEXT_SCALE);
  }
  return { labels, atlas: canvas };
}

interface Built {
  chunks: THREE.BufferGeometry[];
  /** 表示を切り替える層の図形（練習番号の枠、描き足した記号）。 */
  layerChunks: { layer: Score3DLayer; geometry: THREE.BufferGeometry }[];
  /** 文字（練習番号、強弱、速度など）、運指、小節番号。画像を貼った四角。 */
  texts: { layer: TextLayer; geometry: THREE.BufferGeometry }[];
  atlas: HTMLCanvasElement | undefined;
  /** 音符の SVG の id → 音符の位置（道のり）。 */
  noteX: Map<string, number>;
  bounds: THREE.Box3;
}

/** OSMD が描いた SVG を、頂点データにする。rows は段の一覧（図形の道のりを決めるのに使う）。 */
function buildGeometry(svg: SVGSVGElement, rows: Row[]): Built {
  /** y にある図形の、x から道のりへのずれ。 */
  const shiftAt = (y: number): number => {
    const row = rowAt(rows, y);
    return row.offset - row.startX;
  };
  // OSMD は、隠す図形を透明な色（#12345600）で描く。SVGLoader が読めない色なので、「塗らない」に直しておく。
  const { paths } = new SVGLoader().parse(new XMLSerializer().serializeToString(svg).replace(/#12345600/gi, "none"));
  const units = new Map<string, Unit>();
  const unitFor = (key: string, kind: number): Unit => {
    let unit = units.get(key);
    if (!unit) units.set(key, (unit = { kind, positions: [], indices: [], headMin: Infinity, headMax: -Infinity }));
    return unit;
  };

  let serial = 0;
  for (const path of paths) {
    const node = (path.userData as { node?: Element } | undefined)?.node ?? null;
    const style = (path.userData as { style?: { fill?: string; stroke?: string; strokeWidth?: number } } | undefined)?.style ?? {};
    // 音符のグループの中の図形と、その音符の符幹（連桁の付く音符の符幹は、連桁のグループの中に描かれる）を 1 つにまとめる。
    const note = ancestorClass(node, NOTE_CLASS);
    const nodeId = node?.getAttribute("id") ?? "";
    const classes = node?.getAttribute("class")?.split(/\s+/) ?? [];
    const mark = SCORE_MARKS.find(({ id }) => classes.includes(markClass(id)))?.id;
    let unit: Unit;
    if (mark && note?.getAttribute("id")) {
      // 描き足した記号は、音符とは別のまとまりにして（表示を切り替えられるように）、音符と一緒に動かす。
      unit = unitFor(`${note.getAttribute("id")}|${mark}`, KIND_NOTE);
      unit.layer = mark;
      unit.parent = note.getAttribute("id")!;
    } else if (note?.getAttribute("id")) unit = unitFor(note.getAttribute("id")!, KIND_NOTE);
    else if (nodeId.endsWith("-stem")) unit = unitFor(nodeId.slice(0, -"-stem".length), KIND_NOTE);
    else if (ancestorClass(node, STAFF_CLASS)) unit = unitFor(`#${serial++}`, KIND_STAFF);
    else if (ancestorClass(node, FIXED_CLASS)) unit = unitFor(`#${serial++}`, KIND_FIXED);
    else unit = unitFor(`#${serial++}`, KIND_WIPE);
    if (ancestorClass(node, LABEL_CLASS)) unit.layer = "labels";

    const z = HEIGHT[unit.kind];
    const divisions = ancestorClass(node, SLUR_CLASS) ? SLUR_DIVISIONS : CURVE_DIVISIONS;
    const start = unit.positions.length;
    // OSMD は、隠す図形を透明な色（#12345600）で描く。
    const isShown = (color: string | undefined): boolean => !!color && color !== "none" && color !== "transparent" && !/^#[0-9a-f]{6}00$/i.test(color);
    if (style.fill && style.fill !== "none" && !isShown(style.fill)) continue;
    if (isShown(style.fill)) {
      for (const shape of path.toShapes()) {
        const { shape: contour, holes } = shape.extractPoints(divisions);
        addShape(unit, contour, holes, z);
      }
    } else if (isShown(style.stroke)) {
      for (const subPath of path.subPaths) addLine(unit, subPath.getPoints(divisions), style.strokeWidth ?? 1, z);
    }
    if (ancestorClass(node, HEAD_CLASS)) {
      for (let i = start; i < unit.positions.length; i += 3) {
        unit.headMin = Math.min(unit.headMin, unit.positions[i]);
        unit.headMax = Math.max(unit.headMax, unit.positions[i]);
      }
    }
  }

  // 最初の音符より左にあるもの（速度記号の音符など）は、最初から通り過ぎていることになるので、消さずに残す。
  // 道のりで比べる（段で並べたとき、2 段目から後のものを巻き込まないように）。
  let firstNoteX = Infinity;
  for (const [key, unit] of units) {
    if (key.startsWith("#") || unit.headMin > unit.headMax) continue;
    let minY = Infinity, maxY = -Infinity;
    for (let i = 1; i < unit.positions.length; i += 3) {
      minY = Math.min(minY, unit.positions[i]);
      maxY = Math.max(maxY, unit.positions[i]);
    }
    firstNoteX = Math.min(firstNoteX, unit.headMin + shiftAt((minY + maxY) / 2));
  }

  // まとまりごとに、頂点と、回転や縮小の中心（pivot）をためる。
  const chunks = new Map<string, { layer: Score3DLayer | undefined; positions: number[]; pivots: number[]; shifts: number[]; indices: number[] }>();
  /** 音符の中心（x の順に並べる）。運指の数字を、近くの音符と一緒に動かすのに使う。 */
  const noteCenters: { x: number; y: number }[] = [];
  const centers = new Map<string, { x: number; y: number }>();
  const noteX = new Map<string, number>();
  const bounds = new THREE.Box3();
  const point = new THREE.Vector3();
  for (const [key, unit] of units) {
    const count = unit.positions.length / 3;
    if (count === 0) continue;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < unit.positions.length; i += 3) {
      minX = Math.min(minX, unit.positions[i]);
      maxX = Math.max(maxX, unit.positions[i]);
      minY = Math.min(minY, unit.positions[i + 1]);
      maxY = Math.max(maxY, unit.positions[i + 1]);
    }
    bounds.expandByPoint(point.set(minX, minY, 0)).expandByPoint(point.set(maxX, maxY, 0));
    // 描き足した記号は、付いている音符の中心で動かす（units は足した順に並ぶので、音符が先に来る）。
    const parent = unit.parent === undefined ? undefined : centers.get(unit.parent);
    const centerX = parent ? parent.x : unit.headMin <= unit.headMax ? (unit.headMin + unit.headMax) / 2 : (minX + maxX) / 2;
    const centerY = parent ? parent.y : (minY + maxY) / 2;
    const centerZ = HEIGHT[unit.kind];
    const shift = shiftAt(centerY);
    let kind = unit.kind;
    if (kind === KIND_WIPE && maxX + shift < firstNoteX) kind = KIND_FIXED;
    if (kind === KIND_WIPE && maxX - minX < WIPE_MIN_WIDTH) kind = KIND_FLOAT;
    centers.set(key, { x: centerX, y: centerY });
    if (unit.kind === KIND_NOTE && unit.parent === undefined) {
      noteX.set(key, centerX + shift);
      noteCenters.push({ x: centerX, y: centerY });
    }

    const index = `${Math.floor((centerX + shift) / CHUNK_WIDTH)}|${unit.layer ?? ""}`;
    let chunk = chunks.get(index);
    if (!chunk) chunks.set(index, (chunk = { layer: unit.layer, positions: [], pivots: [], shifts: [], indices: [] }));
    const base = chunk.positions.length / 3;
    for (let i = 0; i < unit.positions.length; i += 3) {
      chunk.positions.push(unit.positions[i], unit.positions[i + 1], unit.positions[i + 2]);
      // 横に長いものは、頂点ごとに、その頂点の真横（図形の高さの中央）へ向かって縮む。
      chunk.pivots.push(kind === KIND_WIPE ? unit.positions[i] : centerX, centerY, centerZ, kind);
      chunk.shifts.push(shift);
    }
    for (const i of unit.indices) chunk.indices.push(base + i);
  }

  // 文字。運指は近くの音符と一緒に動かし、ほかの文字は小さい記号と同じように消す。
  noteCenters.sort((a, b) => a.x - b.x);
  const { labels, atlas } = buildLabels(svg);
  const textData = TEXT_LAYERS.map(() => ({ positions: [] as number[], pivots: [] as number[], shifts: [] as number[], uvs: [] as number[], indices: [] as number[] }));
  for (const label of labels) {
    const glyph = label.glyph;
    const x0 = label.x - glyph.left, x1 = label.x + glyph.right;
    const y0 = label.y - glyph.descent, y1 = label.y + glyph.ascent;
    let pivotX = (x0 + x1) / 2, pivotY = (y0 + y1) / 2;
    // 小節番号は消さない。
    let kind = label.layer === "measureNumbers" || x1 + shiftAt(pivotY) < firstNoteX ? KIND_FIXED : KIND_FLOAT;
    if (label.layer === "fingerings") {
      // 左右に近い音符のうち、いちばん近いもの。
      let lo = 0, hi = noteCenters.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (noteCenters[mid].x < pivotX - FINGERING_REACH) lo = mid + 1;
        else hi = mid;
      }
      let best: { x: number; y: number } | undefined;
      let bestDistance = Infinity;
      for (let i = lo; i < noteCenters.length && noteCenters[i].x <= pivotX + FINGERING_REACH; i++) {
        const distance = Math.hypot((noteCenters[i].x - pivotX) * 4, noteCenters[i].y - pivotY);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = noteCenters[i];
        }
      }
      if (best) {
        pivotX = best.x;
        pivotY = best.y;
        kind = KIND_NOTE;
      }
    }
    bounds.expandByPoint(point.set(x0, y0, 0)).expandByPoint(point.set(x1, y1, 0));
    const data = textData[TEXT_LAYERS.indexOf(label.layer)];
    const base = data.positions.length / 3;
    const u0 = glyph.u / ATLAS_WIDTH, u1 = (glyph.u + glyph.w) / ATLAS_WIDTH;
    const height = atlas?.height ?? 1;
    const v0 = 1 - (glyph.v + glyph.h) / height, v1 = 1 - glyph.v / height;
    data.positions.push(x0, y0, TEXT_HEIGHT, x1, y0, TEXT_HEIGHT, x1, y1, TEXT_HEIGHT, x0, y1, TEXT_HEIGHT);
    data.uvs.push(u0, v0, u1, v0, u1, v1, u0, v1);
    const shift = shiftAt(pivotY);
    for (let i = 0; i < 4; i++) {
      data.pivots.push(pivotX, pivotY, HEIGHT[KIND_NOTE], kind);
      data.shifts.push(shift);
    }
    data.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  const texts: Built["texts"] = [];
  textData.forEach((data, i) => {
    if (data.indices.length === 0) return;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(data.positions, 3));
    geometry.setAttribute("aPivot", new THREE.Float32BufferAttribute(data.pivots, 4));
    geometry.setAttribute("aShift", new THREE.Float32BufferAttribute(data.shifts, 1));
    geometry.setAttribute("uv", new THREE.Float32BufferAttribute(data.uvs, 2));
    geometry.setIndex(new THREE.Uint32BufferAttribute(data.indices, 1));
    texts.push({ layer: TEXT_LAYERS[i], geometry });
  });

  const geometries: THREE.BufferGeometry[] = [];
  const layerChunks: Built["layerChunks"] = [];
  for (const chunk of chunks.values()) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(chunk.positions, 3));
    geometry.setAttribute("aPivot", new THREE.Float32BufferAttribute(chunk.pivots, 4));
    geometry.setAttribute("aShift", new THREE.Float32BufferAttribute(chunk.shifts, 1));
    geometry.setIndex(new THREE.Uint32BufferAttribute(chunk.indices, 1));
    geometry.computeBoundingSphere();
    // 消えていく音符は元の位置から浮き上がったり落ちたりするので、描く／描かないの判定の範囲を広げておく。
    if (geometry.boundingSphere) geometry.boundingSphere.radius += 450;
    if (chunk.layer) layerChunks.push({ layer: chunk.layer, geometry });
    else geometries.push(geometry);
  }
  return { chunks: geometries, layerChunks, texts, atlas, noteX, bounds };
}

const VERTEX_SHADER = /* glsl */ `
  attribute vec4 aPivot;
  // x から道のり（段をつないだ 1 本の長さ）へのずれ。
  attribute float aShift;
  uniform float uPlay;
  uniform float uEffect;
  varying float vDepth;
  varying float vKind;
  varying float vFade;
  varying float vDim;
  varying float vGlow;
  #ifdef USE_ATLAS
  varying vec2 vAtlasUv;
  #endif

  float hash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
  }

  vec3 rotate(vec3 v, vec3 axis, float angle) {
    return mix(dot(axis, v) * axis, v, cos(angle)) + cross(axis, v) * sin(angle);
  }

  void main() {
    float kind = aPivot.w;
    vec3 pos = position;
    float fade = 0.0;
    float glow = 0.0;
    float dim = 0.0;
    if (kind > 1.5) {
      // 再生位置がどれだけ先へ進んだか。通った瞬間に光り、少し進んでから消え始める。
      float d = uPlay - (aPivot.x + aShift);
      glow = d < 0.0 ? exp(-d * d / 36.0) : exp(-d / 30.0);
      bool isNote = kind > 2.5;
      float r1 = hash(aPivot.xy);
      float r2 = hash(aPivot.yx + 3.7);
      vec3 rel = pos - aPivot.xyz;
      if (isNote) rel *= 1.0 + 0.3 * glow;
      if (uEffect < 0.5) {
        // 浮き上がる: 回りながら縮んで、粒になって消える。横に長いものは、通ったところから細くなる。
        float p = clamp((d - 14.0) / 90.0, 0.0, 1.0);
        fade = p * p * (3.0 - 2.0 * p);
        if (isNote) {
          vec3 axis = normalize(vec3(r1 - 0.5, r2 - 0.5, 0.5));
          rel = rotate(rel, axis, fade * (2.0 + 3.0 * r1)) * (1.0 - fade * fade);
          pos = aPivot.xyz + rel + vec3(-12.0 * fade * r2, 55.0 * fade * fade * (0.5 + r1), 45.0 * fade * (0.4 + r2));
        } else {
          pos = aPivot.xyz + rel * (1.0 - fade) + vec3(0.0, 0.0, 12.0 * fade);
        }
      } else if (uEffect < 1.5) {
        // その場で消える: 動かさず、粒になって消える。
        float p = clamp((d - 14.0) / 70.0, 0.0, 1.0);
        fade = p * p * (3.0 - 2.0 * p);
        pos = aPivot.xyz + rel;
      } else if (uEffect < 2.5) {
        // 薄くなる: 消さずに、背景の色に近づけて残す。
        float p = clamp((d - 14.0) / 50.0, 0.0, 1.0);
        dim = 0.78 * p * p * (3.0 - 2.0 * p);
        pos = aPivot.xyz + rel;
      } else {
        // 跳ねて落ちる: 音符だけが、少し跳ね上がってから、傾きながら落ちていき、途中から粒になって消える。
        // 連桁、スラー、加線などは動かさず、その場で粒になって消える。
        if (kind > 3.5) {
          float p = clamp((d - 8.0) / 240.0, 0.0, 1.0);
          fade = smoothstep(0.4, 1.0, p);
          float drop = (130.0 + 60.0 * r1) * p - 520.0 * p * p;
          rel = rotate(rel, vec3(0.0, 0.0, 1.0), (r1 - 0.5) * 5.0 * p);
          pos = aPivot.xyz + rel + vec3((r2 - 0.5) * 36.0 * p, drop, 0.0);
        } else {
          float p = clamp((d - 14.0) / 70.0, 0.0, 1.0);
          fade = p * p * (3.0 - 2.0 * p);
          pos = aPivot.xyz + rel;
        }
      }
    }
    vec4 view = modelViewMatrix * vec4(pos, 1.0);
    vDepth = -view.z;
    vKind = kind;
    vFade = fade;
    vDim = dim;
    vGlow = glow;
    #ifdef USE_ATLAS
    vAtlasUv = uv;
    #endif
    gl_Position = projectionMatrix * view;
  }
`;

const FRAGMENT_SHADER = /* glsl */ `
  uniform vec3 uMusic;
  uniform vec3 uStaff;
  uniform vec3 uBackground;
  uniform vec3 uAccent;
  uniform float uFogNear;
  uniform float uFogFar;
  varying float vDepth;
  varying float vKind;
  varying float vFade;
  varying float vDim;
  varying float vGlow;
  #ifdef USE_ATLAS
  uniform sampler2D uAtlas;
  varying vec2 vAtlasUv;
  #endif

  float hash(vec2 p) {
    return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453);
  }

  void main() {
    // 粒になって消える: 画素ごとの乱数が、消え具合より小さい画素から描かなくなる。
    if (vFade > 0.0 && hash(floor(gl_FragCoord.xy)) < vFade * 1.15 - 0.1) discard;
    vec3 color = vKind < 0.5 ? uStaff : uMusic;
    color = mix(color, uAccent, clamp(vGlow, 0.0, 1.0) * 0.9);
    color = mix(color, uBackground, vDim);
    color = mix(color, uBackground, smoothstep(uFogNear, uFogFar, vDepth));
    float alpha = 1.0;
    #ifdef USE_ATLAS
    // 文字: 画像の濃さを、そのまま不透明度にする。
    alpha = texture2D(uAtlas, vAtlasUv).a;
    if (alpha < 0.02) discard;
    #endif
    gl_FragColor = vec4(color, alpha);
    #include <colorspace_fragment>
  }
`;

export class Score3D {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(VERTICAL_FOV, 1, 10, 100000);
  private readonly controls: OrbitControls;
  private readonly material: THREE.ShaderMaterial;
  private readonly gate: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  /** 再生位置の光の幕のうち、楽譜の面に沿った細い帯。 */
  private readonly gateFront: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  /** 文字（画像を貼った四角）用。uniform は material と同じものを使う。 */
  private readonly textMaterial: THREE.ShaderMaterial;
  private readonly meshes: THREE.Mesh[] = [];
  /** 表示を切り替える層の図形と、いま隠している層。 */
  private readonly layerMeshes: { layer: Score3DLayer; mesh: THREE.Mesh }[] = [];
  private readonly hiddenLayers = new Set<Score3DLayer>();
  private atlas: THREE.CanvasTexture | undefined;
  /** 3D 用の楽譜を描くための、画面には見せない OSMD。 */
  private readonly layoutHost: HTMLDivElement;
  private layout: OpenSheetMusicDisplay | undefined;

  private active = false;
  private frameId = 0;
  private lastFrame = 0;
  /** 1 秒に描く回数の上限。0 は上限なし（画面の更新に合わせる）。 */
  private fpsLimit = 60;
  /** 再生時刻 → 楽譜の上の道のり。stepTimes[i] の時刻に stepX[i] にいて、次の位置か小節の終わり（stepNextX[i]）へ進む。 */
  private stepTimes: number[] = [];
  private stepX: number[] = [];
  private stepNextX: number[] = [];
  private totalTime = 0;
  /** 楽譜の並べ方と、いま表示している楽譜（並べ方や幅が変わったときに作り直すのに使う）。 */
  private mode: Score3DLayout = "flow";
  private source: { content: string | Blob; name: string; steps: Step[]; totalTime: number } | undefined;
  /** 図形を作る処理は 1 つずつ順に進める。途中で次の依頼が来たら、古いものはやめる。 */
  private loadQueue: Promise<void> = Promise.resolve();
  private loadSerial = 0;
  private relayoutTimer = 0;
  /** 段で並べたときの、段の幅（画面の幅から決める）。 */
  private rowsWidth = 0;
  /** 段の一覧。1 段の横長では 1 つだけ。 */
  private rows: Row[] = [];
  /** 楽譜の範囲。 */
  private readonly bounds = new THREE.Box3();
  /** カメラの既定の距離。 */
  private distance = 400;
  /** 前の画面更新での再生位置（道のり）と、表示上のずれ。再生位置が飛んだとき、ずれを残して少しずつ追いつかせる。 */
  private lastTargetX = 0;
  private lag = 0;
  /** 段で並べたときの、カメラの高さ（いまの段に合わせて、少しずつ動かす）。 */
  private scrollY = 0;

  /**
   * @param container 描画先。大きさはこの要素に合わせる。
   * @param getTime 再生位置（秒）。
   */
  constructor(private readonly container: HTMLElement, private readonly getTime: () => number) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(window.devicePixelRatio);
    container.prepend(this.renderer.domElement);

    this.material = new THREE.ShaderMaterial({
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      side: THREE.DoubleSide,
      uniforms: {
        uPlay: { value: 0 },
        uEffect: { value: 0 },
        uMusic: { value: new THREE.Color() },
        uStaff: { value: new THREE.Color() },
        uBackground: { value: new THREE.Color() },
        uAccent: { value: new THREE.Color() },
        uFogNear: { value: 1 },
        uFogFar: { value: 2 },
      },
    });
    this.textMaterial = new THREE.ShaderMaterial({
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      side: THREE.DoubleSide,
      transparent: true,
      depthWrite: false,
      defines: { USE_ATLAS: 1 },
      uniforms: { ...this.material.uniforms, uAtlas: { value: null } },
    });
    // 再生位置に立つ、楽譜と直角の光の幕。音符はここを通ると消え始める。
    // 楽譜の面（z = 0）に細く明るい線があり、手前と奥、上下の端へ向かって透けて消える（矩形の輪郭を見せない）。
    this.gate = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.ShaderMaterial({
        vertexShader: GATE_VERTEX_SHADER,
        fragmentShader: GATE_FRAGMENT_SHADER,
        transparent: true,
        side: THREE.DoubleSide,
        depthWrite: false,
        uniforms: { uColor: { value: new THREE.Color() }, uTime: { value: 0 } },
      }),
    );
    this.gate.rotation.y = Math.PI / 2;
    this.gate.visible = false;
    this.gate.renderOrder = 1;
    this.scene.add(this.gate);
    // 色と時刻は、直角の板と同じ値を使う。
    this.gateFront = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.ShaderMaterial({
        vertexShader: GATE_VERTEX_SHADER,
        fragmentShader: GATE_FRAGMENT_SHADER,
        transparent: true,
        side: THREE.DoubleSide,
        depthWrite: false,
        defines: { FRONT: 1 },
        uniforms: this.gate.material.uniforms,
      }),
    );
    this.gateFront.visible = false;
    this.gateFront.renderOrder = 1;
    this.scene.add(this.gateFront);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    // 注視点は再生位置に付いていくので、ドラッグでの平行移動はさせない。
    this.controls.enablePan = false;
    this.controls.enableDamping = true;
    this.renderer.domElement.addEventListener("dblclick", () => this.resetView());

    this.layoutHost = document.createElement("div");
    this.layoutHost.style.cssText = "position:absolute;left:-100000px;top:0;width:1200px;visibility:hidden;pointer-events:none";
    document.body.append(this.layoutHost);

    new ResizeObserver(() => this.resize()).observe(container);
  }

  /** 楽譜を読み込んで、3D 表示の図形を作る。steps は表示用の楽譜から作った演奏位置の列（src/score.ts）。 */
  load(content: string | Blob, name: string, steps: Step[], totalTime: number): Promise<void> {
    this.source = { content, name, steps, totalTime };
    return this.rebuild();
  }

  /** 楽譜の並べ方を選ぶ。表示している楽譜があれば、作り直す。 */
  setLayout(mode: Score3DLayout): void {
    if (this.mode === mode) return;
    this.mode = mode;
    if (this.source) this.rebuild().catch((error) => console.error(error));
  }

  /** いまの楽譜の図形を、いまの並べ方と幅で作り直す。 */
  private rebuild(): Promise<void> {
    const serial = ++this.loadSerial;
    const run = this.loadQueue.then(async () => {
      if (serial === this.loadSerial && this.source) await this.build(this.source);
    });
    this.loadQueue = run.catch(() => undefined);
    return run;
  }

  /** 段で並べるときの段の幅（SVG の単位）。画面の幅に合わせる。 */
  private wantedRowsWidth(): number {
    const width = this.container.clientWidth || 1200;
    return Math.round(Math.min(ROWS_MAX_WIDTH, Math.max(ROWS_MIN_WIDTH, width / ROWS_SCALE)));
  }

  private async build({ content, name, steps, totalTime }: NonNullable<Score3D["source"]>): Promise<void> {
    this.clearScene();
    const paged = this.mode === "rows";
    this.rowsWidth = this.wantedRowsWidth();
    this.layoutHost.style.width = `${paged ? this.rowsWidth : 1200}px`;
    const layout = (this.layout ??= new OpenSheetMusicDisplay(this.layoutHost, {
      backend: "svg",
      autoResize: false,
      drawTitle: false,
      drawSubtitle: false,
      drawComposer: false,
      drawLyricist: false,
      drawCredits: false,
      drawPartNames: false,
      drawMeasureNumbers: true,
      renderSingleHorizontalStaffline: !paged,
    }));
    // OSMD は、段の幅が既定の上限（canvas の制限の 32767 px）を超えると改行する。SVG には制限がないので、上限を外す。
    if (!paged) layout.EngravingRules.SheetMaximumWidth = 1e9;
    await layout.load(content, name);
    layout.render();
    drawScoreMarks(layout, this.layoutHost);
    const svg = this.layoutHost.querySelector("svg");
    if (!svg) throw new Error("楽譜の SVG がありません");
    // 1 段の横長では、段は 1 つ（上下の位置と高さは、図形を作ってから入れる）。
    const flowRow: Row = { startX: 0, offset: 0, below: -Infinity, centerY: 0, height: 0 };
    let rows = paged ? systemRows(layout) : [flowRow];
    if (rows.length === 0) rows = [flowRow];
    const built = buildGeometry(svg, rows);

    // 楽譜上の時刻 → 道のり。その時刻の音符・休符のうち、いちばん前のもの。
    const xAt = new Map<number, number>();
    const measureEnds: number[] = [];
    const key = (time: number): number => Math.round(time * 1e6);
    for (const row of layout.GraphicSheet.MeasureList) {
      for (const measure of row) {
        if (!measure) continue;
        const box = measure.PositionAndShape;
        // OSMD の長さの単位は五線の線の間隔。SVG ではその 10 倍。
        const row = rowAt(rows, -(box.AbsolutePosition.y * 10 + 20));
        measureEnds.push((box.AbsolutePosition.x + box.Size.width) * 10 - row.startX + row.offset);
        for (const entry of measure.staffEntries) {
          const time = key(entry.getAbsoluteTimestamp().RealValue);
          for (const voiceEntry of entry.graphicalVoiceEntries) {
            for (const note of voiceEntry.notes) {
              const id = (note as { getSVGId?: () => string }).getSVGId?.();
              const x = id === undefined ? undefined : built.noteX.get(id) ?? built.noteX.get(`vf-${id}`);
              if (x !== undefined) xAt.set(time, Math.min(xAt.get(time) ?? Infinity, x));
            }
          }
        }
      }
    }
    measureEnds.sort((a, b) => a - b);
    // 画面には見せない楽譜は、もう要らない。
    layout.clear();
    this.layoutHost.replaceChildren();
    this.layout = undefined;

    const min = built.bounds.min;
    const max = built.bounds.max;
    this.stepTimes = steps.map((step) => step.time);
    this.stepX = steps.map((step) => xAt.get(key(step.sourceTime)) ?? NaN);
    // 位置が分からなかったところは、前の位置で埋める。
    for (let i = 0; i < this.stepX.length; i++) {
      if (Number.isNaN(this.stepX[i])) this.stepX[i] = i > 0 ? this.stepX[i - 1] : min.x;
    }
    // 次の位置が前にある（反復で戻る、曲の終わり）ときは、いまの小節の終わりへ進む。
    this.stepNextX = this.stepX.map((x, i) => {
      const next = this.stepX[i + 1];
      if (next !== undefined && next > x) return next;
      return measureEnds.find((end) => end > x + 1) ?? x + 40;
    });
    this.totalTime = totalTime;

    const add = (geometry: THREE.BufferGeometry, material: THREE.Material, layer?: Score3DLayer): THREE.Mesh => {
      const mesh = new THREE.Mesh(geometry, material);
      this.meshes.push(mesh);
      if (layer) {
        this.layerMeshes.push({ layer, mesh });
        mesh.visible = !this.hiddenLayers.has(layer);
      }
      this.scene.add(mesh);
      return mesh;
    };
    for (const geometry of built.chunks) add(geometry, this.material);
    for (const { layer, geometry } of built.layerChunks) add(geometry, this.material, layer);
    if (built.atlas) {
      this.atlas = new THREE.CanvasTexture(built.atlas);
      this.atlas.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
      this.textMaterial.uniforms.uAtlas.value = this.atlas;
      for (const { geometry, layer } of built.texts) {
        // 文字は曲の全体で 1 つにまとめてあるので、画面の外かどうかの判定はしない。板（再生位置）より後に描く。
        const mesh = add(geometry, this.textMaterial, layer);
        mesh.frustumCulled = false;
        mesh.renderOrder = 2;
      }
    }
    if (!paged) {
      flowRow.centerY = (min.y + max.y) / 2;
      flowRow.height = Math.max(60, max.y - min.y);
    }
    this.rows = rows;
    this.bounds.copy(built.bounds);
    this.gate.visible = true;
    this.gateFront.visible = true;

    this.fitDistance();
    this.lastTargetX = this.playX(this.getTime());
    this.lag = 0;
    this.scrollY = this.scrollTarget(this.locate(this.lastTargetX).row);
    this.resetView();
    this.update(0);
  }

  /** カメラの既定の距離を決める。 */
  private fitDistance(): void {
    const tan = Math.tan(THREE.MathUtils.degToRad(VERTICAL_FOV / 2));
    if (this.mode === "rows") {
      // 段の幅が画面の幅に収まる距離。
      const width = this.bounds.max.x - this.bounds.min.x;
      this.distance = Math.max((width / 2 + ROWS_MARGIN) / (tan * Math.max(0.1, this.camera.aspect)), 200);
    } else {
      // 楽譜の高さが画面に収まる距離。1 段だけの楽譜では近づきすぎるので、下限を置く。
      // 視点を回して斜めから見ると手前側が大きく見えるので、そのぶん離す。
      const fit = ((this.rows[0].height / 2 + GATE_MARGIN) / tan) * 1.2;
      this.distance = Math.max(fit, 430);
    }
    this.controls.minDistance = 60;
    this.controls.maxDistance = this.distance * 5;
    const fogNear = this.distance * 1.6;
    const fogFar = this.distance * 7;
    this.material.uniforms.uFogNear.value = fogNear;
    this.material.uniforms.uFogFar.value = fogFar;
    this.camera.far = fogFar * 1.5;
    this.camera.updateProjectionMatrix();
  }

  /** 読み込んだ楽譜を捨てる。 */
  clear(): void {
    this.source = undefined;
    this.loadSerial++;
    this.clearScene();
  }

  /** 図形を片付ける（楽譜そのものは覚えておく）。 */
  private clearScene(): void {
    for (const mesh of this.meshes) {
      this.scene.remove(mesh);
      mesh.geometry.dispose();
    }
    this.meshes.length = 0;
    this.layerMeshes.length = 0;
    this.atlas?.dispose();
    this.atlas = undefined;
    this.textMaterial.uniforms.uAtlas.value = null;
    this.stepTimes = [];
    this.gate.visible = false;
    this.gateFront.visible = false;
    this.render();
  }

  get hasScore(): boolean {
    return this.meshes.length > 0;
  }

  setColors(colors: Score3DColors): void {
    const uniforms = this.material.uniforms;
    (uniforms.uMusic.value as THREE.Color).set(colors.music);
    (uniforms.uStaff.value as THREE.Color).set(colors.staffLine);
    (uniforms.uBackground.value as THREE.Color).set(colors.background);
    (uniforms.uAccent.value as THREE.Color).set(colors.accent);
    (this.gate.material.uniforms.uColor.value as THREE.Color).set(colors.accent);
    this.scene.background = new THREE.Color(colors.background);
    this.render();
  }

  /** 表示している間だけ、画面の更新を続ける。 */
  setActive(active: boolean): void {
    if (this.active === active) return;
    this.active = active;
    cancelAnimationFrame(this.frameId);
    if (active) {
      this.resize();
      this.lastFrame = window.performance.now();
      // 上限に合わせて描く時刻の目安。画面の更新の回数が上限で割り切れなくても、平均が上限になるように進める。
      let due = this.lastFrame;
      const loop = (now: number) => {
        this.frameId = requestAnimationFrame(loop);
        if (this.fpsLimit > 0) {
          const interval = 1000 / this.fpsLimit;
          // 画面の更新の間隔は少し揺れるので、1 ms の余裕を見る。
          if (now < due - 1) return;
          due = Math.max(due + interval, now - interval);
        }
        this.update((now - this.lastFrame) / 1000);
        this.lastFrame = now;
      };
      this.frameId = requestAnimationFrame(loop);
    }
  }

  /** 再生位置が通り過ぎた音符の見せ方を選ぶ。どれも頂点シェーダーの計算を切り替えるだけで、描く量は変わらない。 */
  setEffect(effect: Score3DEffect): void {
    this.material.uniforms.uEffect.value = SCORE_3D_EFFECTS.indexOf(effect);
    this.render();
  }

  /** 層（文字、運指、描き足した記号）を表示するかどうか。 */
  setLayerVisible(layer: Score3DLayer, visible: boolean): void {
    if (visible) this.hiddenLayers.delete(layer);
    else this.hiddenLayers.add(layer);
    for (const entry of this.layerMeshes) {
      if (entry.layer === layer) entry.mesh.visible = visible;
    }
    this.render();
  }

  /** 1 秒に描く回数の上限を決める。0 は上限なし（画面の更新に合わせる）。 */
  setFpsLimit(limit: number): void {
    this.fpsLimit = Math.max(0, limit);
  }

  /**
   * 視点を既定の位置（正面）に戻す。
   * 1 段の横長では、再生位置を画面の中央より左に置いて、先のほうを広く見せる。段で並べたときは、段の幅の中央から見る。
   */
  resetView(): void {
    if (this.rows.length === 0) return;
    if (this.mode === "rows") {
      this.controls.target.set((this.bounds.min.x + this.bounds.max.x) / 2, this.scrollY, 0);
    } else {
      const { x, row } = this.locate(this.lastTargetX + this.lag);
      this.controls.target.set(x + this.distance * 0.3, row.centerY, 0);
    }
    this.camera.position.set(this.controls.target.x, this.controls.target.y, this.distance);
    this.controls.update();
  }

  /** 道のりから、段と、その段の中の x を求める。 */
  private locate(distance: number): { x: number; row: Row } {
    let row = this.rows[0];
    for (const candidate of this.rows) {
      if (candidate.offset > distance) break;
      row = candidate;
    }
    return { x: distance - row.offset + row.startX, row };
  }

  /** 段で並べたとき、その段を演奏している間のカメラの高さ。いまの段を画面の上寄りに置いて、先の段を下に見せる。 */
  private scrollTarget(row: Row): number {
    const visible = 2 * this.distance * Math.tan(THREE.MathUtils.degToRad(VERTICAL_FOV / 2));
    const top = this.bounds.max.y + ROWS_MARGIN;
    const bottom = this.bounds.min.y - ROWS_MARGIN;
    // 全体が画面に収まるなら、動かさない。
    if (top - bottom <= visible) return (top + bottom) / 2;
    const y = row.centerY + row.height / 2 + Math.max(70, visible * 0.16) - visible / 2;
    // 楽譜の上端より上、下端より下は見せない。
    return Math.min(top - visible / 2, Math.max(bottom + visible / 2, y));
  }

  /** 再生時刻（秒）での、楽譜の上の道のり。演奏位置の間は、時間で等分して進む。 */
  private playX(seconds: number): number {
    const times = this.stepTimes;
    if (times.length === 0) return 0;
    let lo = 0;
    let hi = times.length - 1;
    let i = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] <= seconds) {
        i = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    const end = times[i + 1] ?? Math.max(this.totalTime, times[i] + 1e-3);
    const ratio = Math.min(1, Math.max(0, (seconds - times[i]) / Math.max(1e-6, end - times[i])));
    return this.stepX[i] + (this.stepNextX[i] - this.stepX[i]) * ratio;
  }

  private update(dt: number): void {
    if (this.stepTimes.length > 0) {
      const targetX = this.playX(this.getTime());
      // 再生位置が飛んだ（クリックや左右のキーでの移動、反復）ときは、飛んだぶんを少しずつ詰める。
      const jump = targetX - this.lastTargetX;
      if (Math.abs(jump) > 30) this.lag -= jump;
      this.lastTargetX = targetX;
      this.lag *= Math.exp(-Math.min(dt, 0.1) / 0.12);
      if (Math.abs(this.lag) < 0.01) this.lag = 0;
      this.material.uniforms.uPlay.value = targetX + this.lag;
      const { x, row } = this.locate(targetX + this.lag);
      const gateHeight = row.height + GATE_MARGIN * 1.4;
      this.gate.position.set(x, row.centerY, 20);
      this.gate.scale.set(70, gateHeight, 1);
      this.gateFront.position.set(x, row.centerY, 0.5);
      this.gateFront.scale.set(30, gateHeight, 1);
      this.gate.material.uniforms.uTime.value = window.performance.now() / 1000;
      // カメラと注視点を、再生位置と一緒に動かす（ドラッグで変えた向きと距離は保つ）。
      if (this.mode === "rows") {
        // 段が変わると行き先が 1 段ぶん変わるので、そこへなめらかに寄せる。左右には動かさない。
        this.scrollY += (this.scrollTarget(row) - this.scrollY) * (1 - Math.exp(-Math.min(dt, 0.1) / 0.22));
        const shift = this.scrollY - this.controls.target.y;
        this.controls.target.y += shift;
        this.camera.position.y += shift;
      } else {
        const shift = x + this.distance * 0.3 - this.controls.target.x;
        this.controls.target.x += shift;
        this.camera.position.x += shift;
      }
    }
    this.controls.update();
    this.render();
  }

  private resize(): void {
    const width = this.container.clientWidth;
    const height = this.container.clientHeight;
    if (width === 0 || height === 0) return;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    if (this.mode === "rows" && this.hasScore) {
      // 画面の形が変わると、段の幅が収まる距離も変わる。幅が変わったら、少し待ってから折り返しをやり直す。
      this.fitDistance();
      this.scrollY = this.scrollTarget(this.locate(this.lastTargetX + this.lag).row);
      this.resetView();
      window.clearTimeout(this.relayoutTimer);
      if (Math.abs(this.wantedRowsWidth() - this.rowsWidth) > 20) {
        this.relayoutTimer = window.setTimeout(() => {
          if (this.mode === "rows" && this.source && Math.abs(this.wantedRowsWidth() - this.rowsWidth) > 20) {
            this.rebuild().catch((error) => console.error(error));
          }
        }, 300);
      }
    }
    this.render();
  }

  private render(): void {
    this.renderer.render(this.scene, this.camera);
  }
}
