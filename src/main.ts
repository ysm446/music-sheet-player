import { OpenSheetMusicDisplay, PointF2D } from "opensheetmusicdisplay";
import type { ScoreFile } from "./api";
import { Player, type Engine } from "./player";
import instrumentIcons from "./instrument-icons.svg?raw";
import { buildPerformance, type Part, type Performance, type Step } from "./score";
import { Score3D, SCORE_3D_EFFECTS, SCORE_3D_LAYOUTS, type Score3DEffect, type Score3DLayout } from "./score3d";
import { drawScoreMarks, markClass, SCORE_MARKS } from "./score-marks";
import { settings } from "./settings";
import { DEFAULT_THEME, isThemeId, THEMES, type ThemeId } from "./theme";
import { InstrumentPanel, visualNote as visualNoteFor } from "./visual";
import "./style.css";

function $<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} がありません`);
  return el as T;
}

document.body.insertAdjacentHTML("afterbegin", instrumentIcons);

const playButton = $<HTMLButtonElement>("play");
const stopButton = $<HTMLButtonElement>("stop");
const seekInput = $<HTMLInputElement>("seek");
const seekMarks = $<HTMLDivElement>("seek-marks");
const timeLabel = $<HTMLSpanElement>("time");
const tempoInput = $<HTMLInputElement>("tempo");
const tempoLabel = $<HTMLSpanElement>("tempo-value");
const tempoResetButton = $<HTMLButtonElement>("tempo-reset");
const metronomeButton = $<HTMLButtonElement>("metronome");
const zoomOutButton = $<HTMLButtonElement>("zoom-out");
const zoomInButton = $<HTMLButtonElement>("zoom-in");
const zoomLabel = $<HTMLSpanElement>("zoom-value");
const partsList = $<HTMLUListElement>("parts");
const message = $<HTMLDivElement>("message");
const scoreEl = $<HTMLDivElement>("score");

const osmd = new OpenSheetMusicDisplay(scoreEl, {
  backend: "svg",
  autoResize: true,
  drawTitle: true,
  followCursor: true,
});
const player = new Player();
// 音量と空間音響のスライダーは、左の欄と設定のウインドウの両方にある。どちらを動かしても、もう一方も同じ値にする。
const SOUND_SLIDERS: { id: string; storageKey: string; fallback: number; set: (percent: number) => void }[] = [
  { id: "volume", storageKey: "master-volume", fallback: 100, set: (percent) => player.setMasterVolume(percent / 100) },
  { id: "hall", storageKey: "acoustics-hall", fallback: 0, set: (percent) => player.setEffect("hall", percent / 100) },
  { id: "echo", storageKey: "acoustics-echo", fallback: 0, set: (percent) => player.setEffect("echo", percent / 100) },
];
for (const { id, storageKey, fallback, set } of SOUND_SLIDERS) {
  const sliders = [$<HTMLInputElement>(id), $<HTMLInputElement>("setting-" + id)];
  const outputs = [$<HTMLOutputElement>(id + "-value"), $<HTMLOutputElement>(`setting-${id}-value`)];
  const stored = settings.getItem(storageKey);
  const saved = stored === null ? NaN : Number(stored);
  const apply = (value: number) => {
    for (const slider of sliders) slider.value = String(value);
    for (const output of outputs) output.value = sliders[0].value + "%";
    set(sliders[0].valueAsNumber);
  };
  apply(Number.isFinite(saved) ? saved : fallback);
  for (const slider of sliders) {
    slider.addEventListener("input", () => {
      apply(slider.valueAsNumber);
      settings.setItem(storageKey, sliders[0].value);
    });
  }
}
let performance: Performance | undefined;

/** 楽譜を描く。OSMD が描かない記号（スピッカートの印など）は、描くたびに描き足す。 */
function renderScore(): void {
  applyScoreLayout2d();
  osmd.render();
  drawScoreMarks(osmd, scoreEl);
  if (layout2d === "spread") {
    reattachCursor();
    updateSpread(true);
  }
}

// ---- 2D の楽譜の並べ方（縦にスクロール／見開き） ----

const SCORE_2D_LAYOUTS = ["scroll", "spread"] as const;
type Score2DLayout = (typeof SCORE_2D_LAYOUTS)[number];
const isScore2DLayout = (value: string | null): value is Score2DLayout => (SCORE_2D_LAYOUTS as readonly string[]).includes(value ?? "");
const LAYOUT_2D_KEY = "view-2d-layout";
const PAGE_TURN_KEY = "spread-page-turn";
/** 見開きの、楽譜の領域の端からの余白と、左右のページの間の幅（px）。src/style.css の #score.spread と合わせる。 */
const SPREAD_PADDING = 16;
const SPREAD_GAP = 16;
const scoreWrap = $<HTMLElement>("score-wrap");
const spreadPageLabel = $<HTMLDivElement>("spread-page");
let layout2d: Score2DLayout = isScore2DLayout(settings.getItem(LAYOUT_2D_KEY)) ? (settings.getItem(LAYOUT_2D_KEY) as Score2DLayout) : "scroll";
/** 見開きのめくり方。two: 2 ページずつ。one: 右のページへ進んだところで、そのページを左へ送る。 */
let pageTurn: "two" | "one" = settings.getItem(PAGE_TURN_KEY) === "one" ? "one" : "two";
/** 見開きで、いま左に見せているページの番号（1 から）。 */
let spreadStart = 1;
/** 見開きを最後に合わせたときの、再生位置のページ。これが変わったら、見せるページを合わせ直す。 */
let spreadCursorPage = 0;
/** いまのページの大きさ（px）。楽譜の領域の大きさが変わったら描き直す。 */
let spreadPageSize = { width: 0, height: 0 };

// OSMD の型では隠されている、ページの幅を固定する値。見開きでは、楽譜の要素の幅ではなく 1 ページの幅で組む。
type OsmdLayoutWidth = { fixedLayoutWidth: number | undefined };

/** 楽譜の領域に、左右に 2 ページ並べたときの 1 ページの大きさ。 */
function spreadPageSizeFor(): { width: number; height: number } {
  const width = Math.max(160, Math.floor((scoreWrap.clientWidth - SPREAD_PADDING * 2 - SPREAD_GAP) / 2));
  const height = Math.max(160, Math.floor(scoreWrap.clientHeight - SPREAD_PADDING * 2));
  return { width, height };
}

/** 描く前に、並べ方に合わせて OSMD のページの設定を決める。 */
function applyScoreLayout2d(): void {
  const spread = layout2d === "spread";
  scoreWrap.classList.toggle("spread", spread);
  scoreEl.classList.toggle("spread", spread);
  spreadPageLabel.hidden = !spread;
  osmd.FollowCursor = !spread;
  if (spread) {
    spreadPageSize = spreadPageSizeFor();
    (osmd as unknown as OsmdLayoutWidth).fixedLayoutWidth = spreadPageSize.width;
    osmd.setPageFormat(`${spreadPageSize.width}x${spreadPageSize.height}`);
  } else {
    (osmd as unknown as OsmdLayoutWidth).fixedLayoutWidth = undefined;
    osmd.setPageFormat("Endless");
  }
}

/** OSMD がページごとに作る要素。番号は 1 から。 */
function pageElements(): Map<number, HTMLElement> {
  const pages = new Map<number, HTMLElement>();
  for (const el of scoreEl.querySelectorAll<HTMLElement>(":scope > [id^='osmdCanvasPage']")) {
    pages.set(Number(el.id.slice("osmdCanvasPage".length)), el);
  }
  return pages;
}

/** 再生位置の印が入っているページの番号。印はそのページの要素の中に置かれる。 */
function cursorPage(): number {
  const id = osmd.cursor?.cursorElement?.parentElement?.id ?? "";
  const match = /^osmdCanvasPage(\d+)$/.exec(id);
  return match ? Number(match[1]) : 1;
}

/**
 * 描き直すとページの要素が作り直され、再生位置の印が古いページに残ったままになる。
 * OSMD は、印のページの番号が変わったときにしか入れ替えないので、番号を忘れさせて入れ直させる。
 */
function reattachCursor(): void {
  const cursor = osmd.cursor as unknown as { currentPageNumber: number; cursorElement?: HTMLElement } | undefined;
  if (!cursor?.cursorElement || cursor.cursorElement.isConnected) return;
  cursor.currentPageNumber = 0;
}

/** 左に見せるページの番号として使える最大。 */
function maxSpreadStart(total: number): number {
  if (pageTurn === "one") return Math.max(1, total - 1);
  return Math.max(1, total - ((total - 1) % 2));
}

/** 再生位置のページから、左に見せるページを決める。 */
function spreadStartFor(page: number, total: number): number {
  const start = pageTurn === "two" ? page - ((page - 1) % 2) : page;
  return Math.min(Math.max(1, start), maxSpreadStart(total));
}

/** 見せる 2 ページ以外を隠す。force でなければ、再生位置のページが変わったときだけ合わせ直す（手でめくったページを保つ）。 */
function updateSpread(force = false): void {
  if (layout2d !== "spread") return;
  const pages = pageElements();
  const total = pages.size;
  const page = cursorPage();
  if (force || page !== spreadCursorPage) {
    spreadCursorPage = page;
    spreadStart = spreadStartFor(page, total);
  }
  spreadStart = Math.min(Math.max(1, spreadStart), maxSpreadStart(total));
  const single = !pages.has(spreadStart + 1);
  for (const [number, el] of pages) {
    el.classList.toggle("spread-hidden", number !== spreadStart && number !== spreadStart + 1);
    // 1 ページだけ見せるとき（最後のページ）は、中央に寄せずに左の位置に置く。右には 1 ページぶんの空きを残す。
    el.style.marginRight = single && number === spreadStart ? `${spreadPageSize.width + SPREAD_GAP}px` : "";
  }
  const last = Math.min(total, spreadStart + 1);
  spreadPageLabel.textContent = total === 0 ? "" : `${spreadStart === last ? spreadStart : `${spreadStart}–${last}`} / ${total} ページ`;
}

/** 見開きを手でめくる（direction: 1 で次、-1 で前）。再生位置のページが変わるまでは、めくったページのまま。 */
function turnSpread(direction: 1 | -1): void {
  if (layout2d !== "spread" || !performance) return;
  spreadStart += direction * (pageTurn === "two" ? 2 : 1);
  updateSpread();
}
let seeking = false;

// ---- 左の欄の幅 ----

const partsPane = document.querySelector<HTMLElement>(".parts")!;
const partsResizer = $<HTMLDivElement>("parts-resizer");
const PARTS_WIDTH_KEY = "parts-width";
const DEFAULT_PARTS_WIDTH = 220;
const MIN_PARTS_WIDTH = 160;

/** 左の欄の幅を変える。楽譜の領域が狭くなりすぎないよう、ウインドウの幅の 6 割までにする。 */
function setPartsWidth(width: number): void {
  const max = Math.max(MIN_PARTS_WIDTH, window.innerWidth * 0.6);
  partsPane.style.width = `${Math.round(Math.min(max, Math.max(MIN_PARTS_WIDTH, width)))}px`;
}

/** 幅を保存し、楽譜を新しい幅に合わせて描き直す。 */
function commitPartsWidth(): void {
  settings.setItem(PARTS_WIDTH_KEY, String(partsPane.offsetWidth));
  if (performance) {
    renderScore();
    osmd.cursor.update();
  }
}

setPartsWidth(Number(settings.getItem(PARTS_WIDTH_KEY)) || DEFAULT_PARTS_WIDTH);

partsResizer.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  event.preventDefault();
  partsResizer.setPointerCapture(event.pointerId);
  partsResizer.classList.add("dragging");
  const left = partsPane.getBoundingClientRect().left;
  const move = (e: PointerEvent) => setPartsWidth(e.clientX - left);
  const end = () => {
    partsResizer.classList.remove("dragging");
    partsResizer.removeEventListener("pointermove", move);
    partsResizer.removeEventListener("pointerup", end);
    partsResizer.removeEventListener("pointercancel", end);
    commitPartsWidth();
  };
  partsResizer.addEventListener("pointermove", move);
  partsResizer.addEventListener("pointerup", end);
  partsResizer.addEventListener("pointercancel", end);
});
partsResizer.addEventListener("dblclick", () => {
  setPartsWidth(DEFAULT_PARTS_WIDTH);
  commitPartsWidth();
});

// ---- 楽器の動きの表示（楽譜の下のパネル） ----

const visualSection = $<HTMLElement>("visual");
const visualToggle = $<HTMLButtonElement>("visual-toggle");
const visualPartSelect = $<HTMLSelectElement>("visual-part");
const visualNote = $<HTMLSpanElement>("visual-note");
const instrumentPanel = new InstrumentPanel($<HTMLCanvasElement>("visual-canvas"));
player.onVisual = (snapshots) => instrumentPanel.push(snapshots);

const settingVisual = $<HTMLInputElement>("setting-visual");
const settingSeed = $<HTMLInputElement>("setting-seed");
const settingSeedRandom = $<HTMLButtonElement>("setting-seed-random");
const settingVibrato = $<HTMLInputElement>("setting-vibrato");
const settingVibratoValue = $<HTMLOutputElement>("setting-vibrato-value");
const settingHumanize = $<HTMLInputElement>("setting-humanize");
const settingHumanizeValue = $<HTMLOutputElement>("setting-humanize-value");
const INSTRUMENT_SEED_KEY = "instrument-seed";
const DEFAULT_INSTRUMENT_SEED = 1;
const VIBRATO_SCALE_KEY = "vibrato-scale";
const DEFAULT_VIBRATO_SCALE = 100;
const HUMANIZE_KEY = "humanize";
const DEFAULT_HUMANIZE = 50;
const VISUAL_OPEN_KEY = "visual-open";
let visualOpen = settings.getItem(VISUAL_OPEN_KEY) !== "0";

function setVibratoPercent(percent: number, save = true): void {
  const value = Math.min(200, Math.max(0, Math.round(percent)));
  settingVibrato.value = String(value);
  settingVibratoValue.textContent = `${value}%`;
  player.setVibratoScale(value / 100);
  if (save) settings.setItem(VIBRATO_SCALE_KEY, String(value));
}
const savedVibrato = Number(settings.getItem(VIBRATO_SCALE_KEY));
setVibratoPercent(Number.isFinite(savedVibrato) && settings.getItem(VIBRATO_SCALE_KEY) !== null ? savedVibrato : DEFAULT_VIBRATO_SCALE, false);
settingVibrato.addEventListener("input", () => setVibratoPercent(Number(settingVibrato.value)));

function setHumanizePercent(percent: number, save = true): void {
  const value = Math.min(100, Math.max(0, Math.round(percent)));
  settingHumanize.value = String(value);
  settingHumanizeValue.textContent = `${value}%`;
  player.setHumanize(value / 100);
  if (save) settings.setItem(HUMANIZE_KEY, String(value));
}
const savedHumanize = Number(settings.getItem(HUMANIZE_KEY));
setHumanizePercent(Number.isFinite(savedHumanize) && settings.getItem(HUMANIZE_KEY) !== null ? savedHumanize : DEFAULT_HUMANIZE, false);
settingHumanize.addEventListener("input", () => setHumanizePercent(Number(settingHumanize.value)));

function parseSeed(raw: string | null): number {
  if (raw === null || raw.trim() === "") return DEFAULT_INSTRUMENT_SEED;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(9999, Math.max(0, Math.round(n))) : DEFAULT_INSTRUMENT_SEED;
}
const initialSeed = parseSeed(settings.getItem(INSTRUMENT_SEED_KEY));
settingSeed.value = String(initialSeed);
player.setInstrumentSeed(initialSeed);

/** パネルの開閉・表示するパート・そのパートの音源に合わせて、表示と音源からのデータの送信を切り替える。 */
function updateVisual(): void {
  settingVisual.checked = visualOpen;
  visualSection.classList.toggle("collapsed", !visualOpen);
  visualToggle.textContent = `${visualOpen ? "▾" : "▸"} 楽器の動き`;
  visualToggle.setAttribute("aria-expanded", String(visualOpen));
  const partIndex = visualPartSelect.value === "" ? undefined : Number(visualPartSelect.value);
  const engine = partIndex === undefined ? undefined : player.getEngine(partIndex);
  const shown = visualOpen && engine !== undefined;
  instrumentPanel.setInstrument(shown ? engine : null, partIndex === undefined ? 0 : player.partSeed(partIndex));
  // 閉じている間は、音源からデータを送らせない。
  player.setVisualPart(shown ? partIndex! : null);
  visualNote.textContent =
    engine === undefined ? "楽譜を開くと表示されます" : visualNoteFor(engine);
}

function setInstrumentSeed(seed: number): void {
  const value = Math.min(9999, Math.max(0, Math.round(seed) || 0));
  settingSeed.value = String(value);
  player.setInstrumentSeed(value);
  settings.setItem(INSTRUMENT_SEED_KEY, String(value));
  updateVisual();
}
settingSeed.addEventListener("change", () => setInstrumentSeed(Number(settingSeed.value)));
settingSeedRandom.addEventListener("click", () => {
  const next = 1 + Math.floor(Math.random() * 9999);
  setInstrumentSeed(next);
});

/** 表示するパートの選択肢を作り直す。最初のパートを選ぶ。 */
function setupVisualParts(perf: Performance): void {
  const parts = perf.parts.filter((part) => !part.isDrum);
  visualPartSelect.replaceChildren(...parts.map((part) => new Option(part.name, String(part.index))));
  visualPartSelect.disabled = parts.length === 0;
  visualPartSelect.value = parts[0] ? String(parts[0].index) : "";
  updateVisual();
}

function setVisualOpen(open: boolean): void {
  visualOpen = open;
  settings.setItem(VISUAL_OPEN_KEY, open ? "1" : "0");
  updateVisual();
}
visualToggle.addEventListener("click", () => setVisualOpen(!visualOpen));
settingVisual.addEventListener("change", () => setVisualOpen(settingVisual.checked));
visualPartSelect.addEventListener("change", updateVisual);
updateVisual();

// ---- 表示倍率 ----

const ZOOM_KEY = "zoom";
const DEFAULT_ZOOM = 0.7;
const MIN_ZOOM = 0.3;
const MAX_ZOOM = 2;
const ZOOM_STEP = 0.1;

function clampZoom(value: number): number {
  return Math.round(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value)) * 10) / 10;
}

const settingZoom = $<HTMLSelectElement>("setting-zoom");
for (let percent = MIN_ZOOM * 100; percent <= MAX_ZOOM * 100 + 0.5; percent += ZOOM_STEP * 100) {
  settingZoom.add(new Option(`${Math.round(percent)}%`, String(Math.round(percent) / 100)));
}
settingZoom.addEventListener("change", () => setZoom(Number(settingZoom.value)));

let zoom = clampZoom(Number(settings.getItem(ZOOM_KEY)) || DEFAULT_ZOOM);
osmd.Zoom = zoom;

function setZoom(value: number): void {
  zoom = clampZoom(value);
  settings.setItem(ZOOM_KEY, String(zoom));
  zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
  settingZoom.value = String(zoom);
  zoomOutButton.disabled = zoom <= MIN_ZOOM;
  zoomInButton.disabled = zoom >= MAX_ZOOM;
  if (osmd.Zoom === zoom) return;
  osmd.Zoom = zoom;
  if (performance) {
    renderScore();
    osmd.cursor.update();
  }
}

zoomOutButton.addEventListener("click", () => setZoom(zoom - ZOOM_STEP));
zoomInButton.addEventListener("click", () => setZoom(zoom + ZOOM_STEP));
window.api.onZoom((action) => {
  if (action === "in") setZoom(zoom + ZOOM_STEP);
  else if (action === "out") setZoom(zoom - ZOOM_STEP);
  else setZoom(1);
});

// ---- 2D の楽譜の左右の余白 ----
// OSMD の PageLeftMargin / PageRightMargin で変える。単位は OSMD の 1 単位 = 表示倍率 100% で 10px なので、設定は px で持ち、10 で割って渡す。

const DEFAULT_SCORE_MARGIN = 50;
const SCORE_MARGINS: { id: string; storageKey: string; apply: (units: number) => void }[] = [
  { id: "setting-margin-left", storageKey: "score-margin-left", apply: (units) => (osmd.EngravingRules.PageLeftMargin = units) },
  { id: "setting-margin-right", storageKey: "score-margin-right", apply: (units) => (osmd.EngravingRules.PageRightMargin = units) },
];
const scoreMarginInputs: HTMLInputElement[] = [];
for (const { id, storageKey, apply } of SCORE_MARGINS) {
  const input = $<HTMLInputElement>(id);
  const output = $<HTMLOutputElement>(id + "-value");
  scoreMarginInputs.push(input);
  const stored = settings.getItem(storageKey);
  const saved = stored === null ? NaN : Number(stored);
  const set = (px: number, save: boolean) => {
    input.value = String(px);
    output.value = `${input.valueAsNumber}px`;
    apply(input.valueAsNumber / 10);
    if (save) settings.setItem(storageKey, input.value);
  };
  set(Number.isFinite(saved) ? saved : DEFAULT_SCORE_MARGIN, false);
  input.addEventListener("input", () => {
    set(input.valueAsNumber, true);
    if (performance) {
      renderScore();
      osmd.cursor.update();
    }
  });
}

function showMessage(text: string, isError = false): void {
  message.textContent = text;
  message.classList.toggle("error", isError);
  message.hidden = text === "";
}

function formatTime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function updateButtons(): void {
  const ready = !!performance && player.isReady;
  playButton.disabled = !ready;
  stopButton.disabled = !ready;
  seekInput.disabled = !ready;
  // アイコンは再生と一時停止の両方を置いておき、クラスで切り替える（src/style.css）。
  const label = player.isPlaying ? "一時停止" : "再生";
  playButton.classList.toggle("playing", player.isPlaying);
  playButton.title = label;
  playButton.setAttribute("aria-label", label);
}

// ---- パートごとの音源 ----

/**
 * 楽器（カテゴリ）と、その楽器のモデル（音源）。パートの欄では、楽器とモデルを別々のプルダウンで選ぶ。
 * モデルは古い順に並べ、並び順から「Ver.1」「Ver.2」…と表示する（modelLabel）。新しいモデルは末尾に足す。
 * 楽器を切り替えたときは同じ番号のモデルを選び、その楽器になければ最新のモデルを選ぶ。
 */
const INSTRUMENTS: { label: string; models: Engine[] }[] = [
  { label: "ピアノ", models: ["piano", "piano2"] },
  { label: "バイオリン", models: ["violin", "violin2", "violin3"] },
  { label: "ビオラ", models: ["viola", "viola2", "viola3"] },
  { label: "チェロ", models: ["cello", "cello2", "cello3"] },
  { label: "コントラバス", models: ["contrabass", "contrabass2", "contrabass3"] },
  { label: "チェンバロ", models: ["harpsichord", "harpsichord2"] },
  { label: "フルート", models: ["flute"] },
];

/** モデルの表示名（model は 0 から数えた番号）。 */
function modelLabel(model: number): string {
  return `Ver.${model + 1}`;
}

/** 音源から、その楽器の番号（INSTRUMENTS の位置）とモデルの番号を引く。 */
function findEngine(engine: string): { instrument: number; model: number } | undefined {
  for (const [instrument, { models }] of INSTRUMENTS.entries()) {
    const model = models.indexOf(engine as Engine);
    if (model >= 0) return { instrument, model };
  }
  return undefined;
}

/** 音源の選択は楽譜のファイル名とパートごとに覚えておく。 */
function engineKey(scoreName: string, partIndex: number): string {
  return `engine:${scoreName}:${partIndex}`;
}

/** パートの左右の位置（-100 = 左、0 = 中央、100 = 右）も、楽譜のファイル名とパートごとに覚えておく。 */
function panKey(scoreName: string, partIndex: number): string {
  return `pan:${scoreName}:${partIndex}`;
}

/** パートの音量（0〜150。100 = 楽譜どおり）も、楽譜のファイル名とパートごとに覚えておく。 */
function partVolumeKey(scoreName: string, partIndex: number): string {
  return `part-volume:${scoreName}:${partIndex}`;
}

/** パートの合奏（アンサンブル）設定も、楽譜のファイル名とパートごとに覚えておく。 */
function ensembleKey(scoreName: string, partIndex: number): string {
  return `ensemble:${scoreName}:${partIndex}`;
}

function isBowedEngine(engine: Engine): boolean {
  return (
    engine === "violin" ||
    engine === "violin2" ||
    engine === "violin3" ||
    engine === "viola" ||
    engine === "viola2" ||
    engine === "viola3" ||
    engine === "cello" ||
    engine === "cello2" ||
    engine === "cello3" ||
    engine === "contrabass" ||
    engine === "contrabass2" ||
    engine === "contrabass3"
  );
}

/** 合奏の既定値。Solo パートや少人数編成はオフ、strings.group や 4 パート以上の合奏の擦弦パートはオン。 */
function defaultEnsemble(part: Part, sound: string, totalParts: number): boolean {
  if (/\bsolo\b|ソロ/i.test(part.name)) return false;
  if (sound === "strings.group") return true;
  return totalParts >= 4;
}

/**
 * 左右の位置の既定値。バイオリンのパートは、同じ音を重ねたときに聞き分けられるよう、パートごとに少し左右に振る
 * （以前は音源の中で付けていたずれと同じ向き・同じくらいの大きさ。スライダーの刻みに丸める）。ほかの楽器は中央。
 */
function defaultPan(engine: Engine, partIndex: number): number {
  return engine === "violin" || engine === "violin2" || engine === "violin3" ? Math.round((-28 * Math.sin(partIndex * 2.4)) / 5) * 5 : 0;
}

function panLabel(value: number): string {
  return value === 0 ? "中央" : `${value < 0 ? "左" : "右"} ${Math.abs(value)}`;
}

/** スライダーを動かしている間、つまみの上に値を出す吹き出し（全部のスライダーで 1 つを使い回す）。 */
const sliderBubble = document.createElement("div");
sliderBubble.className = "slider-bubble";
sliderBubble.hidden = true;
document.body.append(sliderBubble);
let sliderBubbleTimer: number | undefined;
/** つまみを押している間は出したままにする。 */
let sliderBubbleHeld = false;
/** いま吹き出しを出しているスライダー。 */
let sliderBubbleInput: HTMLInputElement | undefined;
/** 押していないとき（キーの操作、ダブルクリック）に、吹き出しを出しておく時間（ミリ秒）。 */
const SLIDER_BUBBLE_TIME = 900;

function hideSliderBubble(): void {
  window.clearTimeout(sliderBubbleTimer);
  sliderBubbleHeld = false;
  sliderBubble.hidden = true;
}
window.addEventListener("pointerup", hideSliderBubble);
window.addEventListener("pointercancel", hideSliderBubble);

/** スライダーを動かしたときに、値（text が返す文字）を吹き出しで出すようにする。値を変える処理より後に呼ぶこと。 */
function attachSliderBubble(input: HTMLInputElement, text: () => string): void {
  const show = () => {
    sliderBubbleInput = input;
    const rect = input.getBoundingClientRect();
    const range = Number(input.max) - Number(input.min);
    const ratio = range > 0 ? (input.valueAsNumber - Number(input.min)) / range : 0;
    sliderBubble.textContent = text();
    // つまみの中心は、両端からつまみの半分（5px）だけ内側を動く（style.css）。
    sliderBubble.style.left = `${rect.left + 5 + (rect.width - 10) * ratio}px`;
    sliderBubble.style.top = `${rect.top - 4}px`;
    sliderBubble.hidden = false;
    window.clearTimeout(sliderBubbleTimer);
    if (!sliderBubbleHeld) sliderBubbleTimer = window.setTimeout(hideSliderBubble, SLIDER_BUBBLE_TIME);
  };
  input.addEventListener("pointerdown", () => {
    sliderBubbleInput = input;
    sliderBubbleHeld = true;
    // 押した場所へつまみが動いたあとの値を出す。
    window.setTimeout(() => {
      if (sliderBubbleHeld) show();
    });
  });
  input.addEventListener("input", show);
  input.addEventListener("dblclick", show);
  // 別のスライダーを押したときは、前のスライダーがあとからフォーカスを失う。そのときは消さない。
  input.addEventListener("blur", () => {
    if (sliderBubbleInput === input) hideSliderBubble();
  });
}

/**
 * 物理モデルのある楽器の見分け方。sound は instrument-sound の先頭、name はパート名、
 * programs は General MIDI のプログラム番号。上から順に調べる。
 * バイオリンの名前には、チェロ（violoncello / violoncelle）を含めない。
 */
const ENGINE_RULES: { engine: Engine; sound: string; name: RegExp; programs: number[] }[] = [
  { engine: "contrabass", sound: "strings.contrabass", name: /contrabass|contrabbass|contrebasse|kontrabass|double ?bass|コントラバス/i, programs: [43] },
  { engine: "cello", sound: "strings.cello", name: /cello|violoncell|チェロ/i, programs: [42] },
  { engine: "viola", sound: "strings.viola", name: /viola|bratsche|ヴィオラ|ビオラ/i, programs: [41] },
  { engine: "violin", sound: "strings.violin", name: /violin|violon(?!c)|geige|fiddle|ヴァイオリン|バイオリン/i, programs: [40, 110] },
  { engine: "flute", sound: "wind.flutes", name: /flute|fl[öo]te|flauto|flûte|piccolo|フルート|ピッコロ/i, programs: [72, 73] },
  { engine: "harpsichord", sound: "keyboard.harpsichord", name: /cembalo|harpsichord|clavecin|clavicembalo|チェンバロ|ハープシコード/i, programs: [6] },
  { engine: "piano", sound: "keyboard.piano", name: /piano|klavier|ピアノ/i, programs: [0, 1, 2, 3, 4, 5, 7] },
];

/** 物理モデルのない楽器のパートを鳴らす音源。 */
const FALLBACK_ENGINE: Engine = "piano";

/**
 * 物理モデルのある楽器（ピアノ、チェンバロ、バイオリン、ビオラ、チェロ、コントラバス、フルート）のパートは、選択がなければ物理モデルで鳴らす。
 * 楽器は、instrument-sound（例: strings.violin）、パート名、MIDI の音色番号の順に見て決める。
 * MuseScore 4 の書き出しでは音色番号がどの楽器もピアノになることがあるので、音色番号は最後に見る。
 * 物理モデルのない楽器（管楽器など）は、音が出なくならないように FALLBACK_ENGINE で鳴らす。
 */
function defaultEngine(part: Part, sound: string): Engine {
  const bySound = sound ? ENGINE_RULES.find((rule) => sound.startsWith(rule.sound)) : undefined;
  if (bySound) return bySound.engine;
  // 楽器の種類が合奏（strings.group など）の場合もあるので、合わなければパート名を見る（Violin 1 など）。
  const byName = ENGINE_RULES.find((rule) => rule.name.test(part.name));
  if (byName) return byName.engine;
  // 楽器の種類が書いてある楽譜では、音色番号は当てにしない。
  if (sound) return FALLBACK_ENGINE;
  return ENGINE_RULES.find((rule) => rule.programs.includes(part.program))?.engine ?? FALLBACK_ENGINE;
}

function savedEngine(scoreName: string, part: Part, sound: string): Engine {
  const saved = settings.getItem(engineKey(scoreName, part.index));
  return saved !== null && findEngine(saved) ? (saved as Engine) : defaultEngine(part, sound);
}

/** 鳴らないパート（オフ、またはほかのパートがソロ）の名前を薄くする。 */
function updatePartStates(): void {
  for (const li of partsList.querySelectorAll<HTMLLIElement>("li[data-part]")) {
    li.classList.toggle("silent", player.isSilent(Number(li.dataset.part)));
  }
}

function renderParts(perf: Performance, scoreName: string, partSounds: string[]): void {
  // パート数が合わない場合は対応が取れないので、instrument-sound は使わない。
  const sounds = partSounds.length === perf.parts.length ? partSounds : [];
  partsList.replaceChildren(
    ...perf.parts.map((part) => {
      const li = document.createElement("li");
      const row = document.createElement("div");
      row.className = "part-row";
      const name = document.createElement("span");
      name.className = "part-name";
      // 打楽器の物理モデルはまだないので、音は出ない。
      name.textContent = part.isDrum ? `${part.name}（打楽器・音なし）` : part.name;
      // ミュート: 押したパートを鳴らさない。ソロ: 押したパートだけを鳴らす（どちらも複数のパートで押せる）。
      const muteButton = document.createElement("button");
      muteButton.type = "button";
      muteButton.className = "part-mute";
      muteButton.textContent = "M";
      muteButton.setAttribute("aria-pressed", "false");
      muteButton.setAttribute("aria-label", `${part.name} をミュートにする`);
      muteButton.title = "ミュート（押したパートを鳴らさない）";
      muteButton.addEventListener("click", () => {
        const muted = muteButton.getAttribute("aria-pressed") !== "true";
        muteButton.setAttribute("aria-pressed", String(muted));
        player.setMuted(part.index, muted);
        updatePartStates();
      });
      const soloButton = document.createElement("button");
      soloButton.type = "button";
      soloButton.className = "part-solo";
      soloButton.textContent = "S";
      soloButton.setAttribute("aria-pressed", "false");
      soloButton.setAttribute("aria-label", `${part.name} をソロにする`);
      soloButton.title = "ソロ（押したパートだけを鳴らす。複数のパートで押せる）";
      soloButton.addEventListener("click", () => {
        const solo = soloButton.getAttribute("aria-pressed") !== "true";
        soloButton.setAttribute("aria-pressed", String(solo));
        player.setSolo(part.index, solo);
        updatePartStates();
      });
      const initialEngine = savedEngine(scoreName, part, sounds[part.index] ?? "");
      const savedEns = settings.getItem(ensembleKey(scoreName, part.index));
      let ensemble =
        savedEns !== null
          ? savedEns === "1"
          : isBowedEngine(initialEngine) && defaultEnsemble(part, sounds[part.index] ?? "", perf.parts.length);
      player.setEnsemble(part.index, ensemble);
      const ensembleButton = document.createElement("button");
      ensembleButton.type = "button";
      ensembleButton.className = "part-ensemble";
      ensembleButton.textContent = "合";
      ensembleButton.hidden = part.isDrum || !isBowedEngine(initialEngine);
      ensembleButton.setAttribute("aria-pressed", String(ensemble));
      ensembleButton.setAttribute("aria-label", `${part.name} を合奏（アンサンブル）にする`);
      ensembleButton.title = "合奏（アンサンブル: 複数人の弦の厚みと広がりを付ける）";
      ensembleButton.addEventListener("click", () => {
        ensemble = !ensemble;
        ensembleButton.setAttribute("aria-pressed", String(ensemble));
        player.setEnsemble(part.index, ensemble);
        settings.setItem(ensembleKey(scoreName, part.index), ensemble ? "1" : "0");
      });
      const svgNS = "http://www.w3.org/2000/svg";
      const icon = document.createElementNS(svgNS, "svg");
      icon.classList.add("part-icon");
      icon.setAttribute("aria-hidden", "true");
      const glyph = document.createElementNS(svgNS, "use");
      const showInstrument = (engine: Engine | "drum") => {
        // アイコンは楽器ごとに 1 つ。どのモデルでも、その楽器の最初のモデルの名前で引く。
        const found = engine === "drum" ? undefined : findEngine(engine);
        glyph.setAttribute("href", "#instrument-" + (found ? INSTRUMENTS[found.instrument].models[0] : engine));
      };
      showInstrument(part.isDrum ? "drum" : initialEngine);
      icon.append(glyph);
      name.title = name.textContent;
      // 「合」は擦弦楽器のパートにしか出ないので左に置き、M と S の位置がパートごとにずれないようにする。
      row.append(icon, name, ensembleButton, muteButton, soloButton);
      li.dataset.part = String(part.index);
      li.append(row);
      if (!part.isDrum) {
        // 楽器（カテゴリ）とモデルを、横に並べた 2 つのプルダウンで選ぶ。モデルが 1 つしかない楽器では、モデルの欄は選べない。
        const engineRow = document.createElement("div");
        engineRow.className = "part-engine";
        const instrumentSelect = document.createElement("select");
        instrumentSelect.className = "part-instrument";
        instrumentSelect.title = "このパートを鳴らす楽器";
        instrumentSelect.setAttribute("aria-label", `${part.name} の楽器`);
        for (const [i, instrument] of INSTRUMENTS.entries()) instrumentSelect.add(new Option(instrument.label, String(i)));
        const modelSelect = document.createElement("select");
        modelSelect.className = "part-model";
        modelSelect.title = "この楽器のモデル（音源）";
        modelSelect.setAttribute("aria-label", `${part.name} の楽器のモデル`);
        let currentEngine: Engine = initialEngine;
        const fillModels = (instrument: number, model: number) => {
          const { models } = INSTRUMENTS[instrument];
          modelSelect.replaceChildren(...models.map((engine, i) => new Option(modelLabel(i), engine)));
          modelSelect.value = models[Math.min(model, models.length - 1)];
          modelSelect.disabled = models.length < 2;
        };
        const initial = findEngine(initialEngine) ?? { instrument: 0, model: 0 };
        instrumentSelect.value = String(initial.instrument);
        fillModels(initial.instrument, initial.model);
        player.setEngine(part.index, currentEngine);
        const changeEngine = () => {
          const engine = modelSelect.value as Engine;
          currentEngine = engine;
          showInstrument(engine);
          ensembleButton.hidden = !isBowedEngine(engine);
          player.setEngine(part.index, engine);
          settings.setItem(engineKey(scoreName, part.index), engine);
          // 左右の位置を自分で決めていなければ、新しい音源の既定の位置にする。
          if (settings.getItem(panKey(scoreName, part.index)) === null) applyPan(defaultPan(engine, part.index));
          updateVisual();
        };
        instrumentSelect.addEventListener("change", () => {
          // 楽器を切り替えたら、いま選んでいるのと同じ番号のモデル（Ver.2 なら Ver.2）にする。なければその楽器の最新のモデル。
          fillModels(Number(instrumentSelect.value), findEngine(currentEngine)?.model ?? 0);
          changeEngine();
        });
        modelSelect.addEventListener("change", changeEngine);
        engineRow.append(instrumentSelect, modelSelect);
        li.append(engineRow);

        // 音量と左右の位置は、欄を増やさないように 1 行に並べる。数値は出さず、マウスを乗せたときの説明に入れる。
        const mixRow = document.createElement("div");
        mixRow.className = "part-mix";

        // 音量。ダブルクリックで 100%（楽譜どおり）に戻す。
        const volumeRow = document.createElement("label");
        volumeRow.className = "part-volume";
        const volume = document.createElement("input");
        volume.type = "range";
        volume.min = "0";
        volume.max = "150";
        volume.step = "5";
        volume.setAttribute("aria-label", `${part.name} の音量`);
        const applyVolume = (value: number) => {
          volume.value = String(value);
          volumeRow.title = `このパートの音量: ${volume.valueAsNumber}%（ダブルクリックで 100% に戻す）`;
          player.setPartVolume(part.index, volume.valueAsNumber / 100);
        };
        const savedVolume = Number(settings.getItem(partVolumeKey(scoreName, part.index)) ?? "100");
        applyVolume(Number.isFinite(savedVolume) ? savedVolume : 100);
        volume.addEventListener("input", () => {
          applyVolume(volume.valueAsNumber);
          settings.setItem(partVolumeKey(scoreName, part.index), volume.value);
        });
        volume.addEventListener("dblclick", () => {
          settings.removeItem(partVolumeKey(scoreName, part.index));
          applyVolume(100);
        });
        attachSliderBubble(volume, () => `${volume.valueAsNumber}%`);
        volumeRow.append("音量", volume);

        // 左右の位置。ダブルクリックで既定の位置（バイオリン以外は中央）に戻す。
        const panRow = document.createElement("label");
        panRow.className = "part-pan";
        const pan = document.createElement("input");
        pan.type = "range";
        pan.min = "-100";
        pan.max = "100";
        pan.step = "5";
        pan.setAttribute("aria-label", `${part.name} の左右の位置`);
        const applyPan = (value: number) => {
          pan.value = String(value);
          panRow.title = `このパートの左右の位置: ${panLabel(pan.valueAsNumber)}（ダブルクリックで既定の位置に戻す）`;
          player.setPan(part.index, pan.valueAsNumber / 100);
        };
        const savedPan = settings.getItem(panKey(scoreName, part.index));
        applyPan(savedPan === null ? defaultPan(currentEngine, part.index) : Number(savedPan) || 0);
        pan.addEventListener("input", () => {
          applyPan(pan.valueAsNumber);
          settings.setItem(panKey(scoreName, part.index), pan.value);
        });
        pan.addEventListener("dblclick", () => {
          settings.removeItem(panKey(scoreName, part.index));
          applyPan(defaultPan(currentEngine, part.index));
        });
        attachSliderBubble(pan, () => panLabel(pan.valueAsNumber));
        panRow.append("左右", pan);
        mixRow.append(volumeRow, panRow);
        li.append(mixRow);
      }
      return li;
    }),
  );
}

// ---- 楽譜の 3D 表示（実験的） ----

const view2dButton = $<HTMLButtonElement>("view-2d");
const view3dButton = $<HTMLButtonElement>("view-3d");
const score3dEl = $<HTMLDivElement>("score-3d");
const score3dHint = $<HTMLDivElement>("score-3d-hint");
const score3d = new Score3D(score3dEl, () => player.position);
const settingView3d = $<HTMLInputElement>("setting-view-3d");
const settingFps = $<HTMLSelectElement>("setting-fps");
const VIEW_3D_KEY = "view-3d";
const FPS_LIMIT_KEY = "view-3d-fps";
const DEFAULT_FPS_LIMIT = "60";
const SCORE_3D_HINT = "ドラッグ: 回転　ホイール: 拡大・縮小　ダブルクリック: 視点を戻す";
let view3d = settings.getItem(VIEW_3D_KEY) === "1";
/** いま開いている楽譜の中身。3D 表示に切り替えたときに、1 段の横長の楽譜を作るのに使う。 */
let scoreSource: { content: string | Blob; name: string } | undefined;
/** 3D 表示に読み込んである楽譜（scoreSource と同じなら、作り直さない）。 */
let score3dSource: typeof scoreSource;

/** 2D / 3D の表示を切り替える。3D の図形は、最初に 3D にしたときに作る。 */
async function updateView3d(): Promise<void> {
  view2dButton.setAttribute("aria-pressed", String(!view3d));
  view3dButton.setAttribute("aria-pressed", String(view3d));
  settingView3d.checked = view3d;
  updateLayoutSelect();
  score3dEl.hidden = !view3d;
  score3d.setActive(view3d);
  if (!view3d) return;
  const source = scoreSource;
  if (!source || !performance) {
    score3dHint.textContent = "楽譜を開くと表示されます";
    return;
  }
  if (score3dSource === source) return;
  score3dSource = source;
  score3dHint.classList.remove("error");
  score3dHint.textContent = "3D 表示を準備中…";
  // 準備中の表示を出してから、重い処理を始める。
  await new Promise((resolve) => setTimeout(resolve, 30));
  try {
    await score3d.load(source.content, source.name, performance.steps, performance.totalTime);
    if (score3dSource === source) score3dHint.textContent = SCORE_3D_HINT;
  } catch (error) {
    if (score3dSource !== source) return;
    score3d.clear();
    score3dHint.classList.add("error");
    score3dHint.textContent = `3D 表示を作れませんでした。
${error instanceof Error ? error.message : String(error)}`;
  }
}

function setView3d(on: boolean): void {
  if (view3d === on) return;
  view3d = on;
  settings.setItem(VIEW_3D_KEY, on ? "1" : "0");
  void updateView3d();
}
view2dButton.addEventListener("click", () => setView3d(false));
view3dButton.addEventListener("click", () => setView3d(true));
settingView3d.addEventListener("change", () => setView3d(settingView3d.checked));

/**
 * 楽譜の並べ方。ツールバーの 2D / 3D の右のプルダウンで選ぶ。中身は 2D / 3D で入れ替え、選んだものはそれぞれ覚えておく。
 * 2D: 縦にスクロール／見開き。3D: 横に流れる／段で表示。
 */
const viewLayoutSelect = $<HTMLSelectElement>("view-layout");
const LAYOUT_3D_KEY = "view-3d-layout";
const isScore3DLayout = (value: string | null): value is Score3DLayout => (SCORE_3D_LAYOUTS as readonly string[]).includes(value ?? "");
const LAYOUT_OPTIONS_2D: [Score2DLayout, string][] = [
  ["scroll", "縦にスクロール"],
  ["spread", "見開き"],
];
const LAYOUT_OPTIONS_3D: [Score3DLayout, string][] = [
  ["flow", "横に流れる"],
  ["rows", "段で表示（下へ進む）"],
];
let layout3d: Score3DLayout = isScore3DLayout(settings.getItem(LAYOUT_3D_KEY)) ? (settings.getItem(LAYOUT_3D_KEY) as Score3DLayout) : SCORE_3D_LAYOUTS[0];
score3d.setLayout(layout3d);

/** プルダウンの中身を、いまの 2D / 3D に合わせる。 */
function updateLayoutSelect(): void {
  const options = view3d ? LAYOUT_OPTIONS_3D : LAYOUT_OPTIONS_2D;
  viewLayoutSelect.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
  viewLayoutSelect.value = view3d ? layout3d : layout2d;
  viewLayoutSelect.title = view3d ? "3D 表示での楽譜の並べ方" : "2D の楽譜の並べ方";
}

function setLayout2d(value: Score2DLayout): void {
  if (layout2d === value) return;
  layout2d = value;
  settings.setItem(LAYOUT_2D_KEY, value);
  if (!performance) {
    applyScoreLayout2d();
    return;
  }
  renderScore();
  osmd.cursor.update();
  if (value === "spread") {
    reattachCursor();
    osmd.cursor.update();
    updateSpread(true);
  }
}

viewLayoutSelect.addEventListener("change", () => {
  const value = viewLayoutSelect.value;
  if (view3d) {
    if (!isScore3DLayout(value)) return;
    layout3d = value;
    score3d.setLayout(value);
    settings.setItem(LAYOUT_3D_KEY, value);
  } else if (isScore2DLayout(value)) {
    setLayout2d(value);
  }
  // 選んだあとは、左右のキーで前後の音符へ移れるように、フォーカスを外す。
  viewLayoutSelect.blur();
});
updateLayoutSelect();
applyScoreLayout2d();

/** 見開きのめくり方（設定のウインドウの「2D の楽譜」）。 */
const settingPageTurn = $<HTMLSelectElement>("setting-page-turn");
settingPageTurn.value = pageTurn;
settingPageTurn.addEventListener("change", () => {
  pageTurn = settingPageTurn.value === "one" ? "one" : "two";
  settings.setItem(PAGE_TURN_KEY, pageTurn);
  updateSpread(true);
});

// 見開きでは、楽譜の領域の大きさが変わったら、ページの大きさを合わせて描き直す（縦にスクロールのときは OSMD が自分で描き直す）。
{
  let timer: number | undefined;
  new ResizeObserver(() => {
    if (layout2d !== "spread" || !performance) return;
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      const size = spreadPageSizeFor();
      if (size.width === spreadPageSize.width && size.height === spreadPageSize.height) return;
      renderScore();
      osmd.cursor.update();
      reattachCursor();
      osmd.cursor.update();
      updateSpread(true);
    }, 200);
  }).observe(scoreWrap);
}

// 見開きは、ホイールでもめくれる。1 回の操作で何ページも進まないよう、めくったあと少しのあいだは受け付けない。
{
  let lastTurn = 0;
  scoreWrap.addEventListener(
    "wheel",
    (event) => {
      if (layout2d !== "spread" || !performance || Math.abs(event.deltaY) < 1) return;
      event.preventDefault();
      const now = Date.now();
      if (now - lastTurn < 400) return;
      lastTurn = now;
      turnSpread(event.deltaY > 0 ? 1 : -1);
    },
    { passive: false },
  );
}

/** 3D 表示で、再生位置が通り過ぎた音符の見せ方。 */
{
  const settingEffect = $<HTMLSelectElement>("setting-effect");
  const EFFECT_KEY = "view-3d-effect";
  const isEffect = (value: string | null): value is Score3DEffect => (SCORE_3D_EFFECTS as readonly string[]).includes(value ?? "");
  const saved = settings.getItem(EFFECT_KEY);
  settingEffect.value = isEffect(saved) ? saved : SCORE_3D_EFFECTS[0];
  score3d.setEffect(settingEffect.value as Score3DEffect);
  settingEffect.addEventListener("change", () => {
    if (!isEffect(settingEffect.value)) return;
    score3d.setEffect(settingEffect.value);
    settings.setItem(EFFECT_KEY, settingEffect.value);
  });
}

/** 3D 表示で 1 秒に描く回数の上限（30 / 60 / 0 = 上限なし）。 */
{
  const saved = settings.getItem(FPS_LIMIT_KEY);
  settingFps.value = saved !== null && [...settingFps.options].some((option) => option.value === saved) ? saved : DEFAULT_FPS_LIMIT;
  score3d.setFpsLimit(Number(settingFps.value));
  settingFps.addEventListener("change", () => {
    score3d.setFpsLimit(Number(settingFps.value));
    settings.setItem(FPS_LIMIT_KEY, settingFps.value);
  });
}

/** 3D 表示で、文字（練習番号、強弱、速度など）、運指、小節番号を表示するかどうか。どれも既定は表示。 */
{
  const settingLabels = $<HTMLInputElement>("setting-3d-labels");
  const settingFingerings = $<HTMLInputElement>("setting-3d-fingerings");
  const LABELS_KEY = "view-3d-labels";
  const FINGERINGS_KEY = "view-3d-fingerings";
  const settingMeasureNumbers = $<HTMLInputElement>("setting-3d-measure-numbers");
  const MEASURE_NUMBERS_KEY = "view-3d-measure-numbers";
  settingLabels.checked = settings.getItem(LABELS_KEY) !== "0";
  settingFingerings.checked = settings.getItem(FINGERINGS_KEY) !== "0";
  settingMeasureNumbers.checked = settings.getItem(MEASURE_NUMBERS_KEY) !== "0";
  const apply = (): void => {
    score3d.setLayerVisible("labels", settingLabels.checked);
    score3d.setLayerVisible("fingerings", settingFingerings.checked);
    score3d.setLayerVisible("measureNumbers", settingMeasureNumbers.checked);
  };
  apply();
  settingMeasureNumbers.addEventListener("change", () => {
    apply();
    settings.setItem(MEASURE_NUMBERS_KEY, settingMeasureNumbers.checked ? "1" : "0");
  });
  settingLabels.addEventListener("change", () => {
    apply();
    settings.setItem(LABELS_KEY, settingLabels.checked ? "1" : "0");
  });
  settingFingerings.addEventListener("change", () => {
    apply();
    settings.setItem(FINGERINGS_KEY, settingFingerings.checked ? "1" : "0");
  });
}

/**
 * 楽譜に描き足す記号（スピッカートの印など）を表示するかどうか。2D と 3D の両方に効く。どれも既定は表示。
 * 項目は SCORE_MARKS から作るので、記号の種類を増やせば、ここにも並ぶ。
 */
{
  const list = $<HTMLDivElement>("setting-marks");
  for (const { id, label, title } of SCORE_MARKS) {
    const storageKey = `score-mark:${id}`;
    const row = document.createElement("label");
    row.className = "setting";
    const text = document.createElement("span");
    text.textContent = label;
    text.title = title;
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = settings.getItem(storageKey) !== "0";
    row.append(text, input);
    list.append(row);
    const apply = (): void => {
      // 2D は、楽譜の要素に付けたクラスで隠す（src/style.css）。
      scoreEl.classList.toggle(`hide-${markClass(id)}`, !input.checked);
      score3d.setLayerVisible(id, input.checked);
    };
    apply();
    input.addEventListener("change", () => {
      apply();
      settings.setItem(storageKey, input.checked ? "1" : "0");
    });
  }
}
void updateView3d();

// ---- 配色（テーマ） ----

const THEME_KEY = "theme";
const settingTheme = $<HTMLSelectElement>("setting-theme");
for (const id of Object.keys(THEMES)) settingTheme.add(new Option(id[0].toUpperCase() + id.slice(1), id));
settingTheme.addEventListener("change", () => {
  if (isThemeId(settingTheme.value)) applyTheme(settingTheme.value);
});

/** 画面全体、楽譜、楽器の動きの表示の色を切り替える。メニューの「表示 → テーマ」から選ぶ。 */
function applyTheme(id: ThemeId): void {
  const theme = THEMES[id];
  const root = document.documentElement;
  for (const [name, value] of Object.entries(theme.vars)) root.style.setProperty(name, value);
  root.style.colorScheme = theme.dark ? "dark" : "light";
  // 楽譜の背景は CSS（--score-bg）で塗る。
  const rules = osmd.EngravingRules;
  rules.applyDefaultColorMusic(theme.score.music);
  rules.StaffLineColor = theme.score.staffLine;
  // 再生位置の帯。描き直しで作り直されるカーソルにも、いまあるカーソルにも同じ色を渡す。
  const cursorOptions = { ...osmd.cursorsOptions[0], color: theme.score.cursor, alpha: theme.score.cursorAlpha };
  osmd.cursorsOptions[0] = cursorOptions;
  if (osmd.cursor) osmd.cursor.CursorOptions = cursorOptions;
  instrumentPanel.setColors(theme.visual);
  score3d.setColors({
    music: theme.score.music,
    staffLine: theme.score.staffLine,
    background: theme.vars["--score-bg"],
    accent: theme.score.cursor,
  });
  if (performance) {
    // 五線は楽譜の配置を計算するときに色が決まるので、計算からやり直す。
    osmd.updateGraphic();
    renderScore();
    // 計算をやり直すとカーソルが隠れて先頭に戻る。表示し直せば、次の画面更新で再生位置へ進む。
    osmd.cursor.show();
  }
  settingTheme.value = id;
  settings.setItem(THEME_KEY, id);
  // メニューの選択の印を合わせる。
  window.api.setTheme(id);
}

{
  const saved = settings.getItem(THEME_KEY);
  applyTheme(isThemeId(saved) ? saved : DEFAULT_THEME);
}
window.api.onTheme((id) => {
  if (isThemeId(id)) applyTheme(id);
});

// ---- 画面全体の倍率 ----
// 実際の画素に対する倍率（%）。保存がなければ Windows の拡大率に従う。倍率を掛けるのはメインプロセス（electron/main.ts）で、
// 設定（ui-scale）が変わると掛け直す。いまの倍率は devicePixelRatio に出る。

const UI_SCALE_KEY = "ui-scale";
const settingUiScale = $<HTMLInputElement>("setting-ui-scale");
const settingUiScaleValue = $<HTMLOutputElement>("setting-ui-scale-value");
let uiScale: number | null = (() => {
  const saved = Number(settings.getItem(UI_SCALE_KEY) ?? NaN);
  return Number.isFinite(saved) ? saved : null;
})();

function showUiScale(): void {
  settingUiScale.value = String(uiScale ?? Math.round(window.devicePixelRatio * 100));
  settingUiScaleValue.value = `${settingUiScale.valueAsNumber}%`;
}

function setUiScale(value: number | null): void {
  uiScale = value;
  if (value === null) settings.removeItem(UI_SCALE_KEY);
  else settings.setItem(UI_SCALE_KEY, String(value));
  showUiScale();
}

// 動かしている間に倍率を変えると、スライダーそのものの大きさが変わってつまみが逃げるので、離したときに変える。
settingUiScale.addEventListener("input", () => (settingUiScaleValue.value = `${settingUiScale.valueAsNumber}%`));
settingUiScale.addEventListener("change", () => setUiScale(settingUiScale.valueAsNumber));
// Windows の拡大率に従っているときは、倍率が変わったら（画面の大きさが変わる）表示を合わせる。
window.addEventListener("resize", () => {
  if (uiScale === null) showUiScale();
});
showUiScale();

// メニューバーを隠す。隠すのはメインプロセスで、設定（menu-bar-hidden）が変わると合わせ直す。
const MENU_HIDDEN_KEY = "menu-bar-hidden";
const settingMenuHidden = $<HTMLInputElement>("setting-menu-hidden");
settingMenuHidden.checked = settings.getItem(MENU_HIDDEN_KEY) === "1";
settingMenuHidden.addEventListener("change", () => {
  if (settingMenuHidden.checked) settings.setItem(MENU_HIDDEN_KEY, "1");
  else settings.removeItem(MENU_HIDDEN_KEY);
});

$<HTMLButtonElement>("setting-window-1080").addEventListener("click", () => window.api.setWindowPixelSize(1920, 1080));

// ---- 設定のウインドウ ----

const settingsDialog = $<HTMLDialogElement>("settings");
const settingsResetAll = $<HTMLButtonElement>("settings-reset-all");
const settingResets: { button: HTMLButtonElement; isDefault: () => boolean; reset: () => void }[] = [];

function createResetIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.6");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  path.setAttribute("d", "M3.2 7.2a5 5 0 1 1 1.1 4.1M3.2 3.8v3.4h3.4");
  svg.append(path);
  return svg;
}

function refreshSettingResets(): void {
  let anyChanged = false;
  for (const item of settingResets) {
    const def = item.isDefault();
    item.button.disabled = def;
    if (!def) anyChanged = true;
  }
  settingsResetAll.disabled = !anyChanged;
}

function attachSettingReset(control: HTMLElement, label: string, isDefault: () => boolean, reset: () => void): void {
  const row = control.closest(".setting");
  if (!row) return;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "setting-reset";
  button.title = `${label}を既定値に戻す`;
  button.setAttribute("aria-label", `${label}を既定値に戻す`);
  button.append(createResetIcon());
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (!isDefault()) {
      reset();
      refreshSettingResets();
    }
  });
  row.append(button);
  settingResets.push({ button, isDefault, reset });
}

{
  const resetSelect = (el: HTMLSelectElement, def: string, label: string) =>
    attachSettingReset(el, label, () => el.value === def, () => {
      el.value = def;
      el.dispatchEvent(new Event("change"));
    });
  const resetCheck = (el: HTMLInputElement, def: boolean, label: string) =>
    attachSettingReset(el, label, () => el.checked === def, () => {
      el.checked = def;
      el.dispatchEvent(new Event("change"));
    });
  const resetRange = (el: HTMLInputElement, def: number, label: string) =>
    attachSettingReset(el, label, () => el.valueAsNumber === def, () => {
      el.value = String(def);
      el.dispatchEvent(new Event("input"));
    });

  resetSelect(settingTheme, DEFAULT_THEME, "テーマ");
  attachSettingReset(settingUiScale, "画面全体の倍率", () => uiScale === null, () => setUiScale(null));
  resetCheck(settingMenuHidden, false, "メニューバーを隠す設定");
  resetSelect(settingZoom, String(DEFAULT_ZOOM), "楽譜の表示倍率");
  resetRange(scoreMarginInputs[0], DEFAULT_SCORE_MARGIN, "左の余白");
  resetRange(scoreMarginInputs[1], DEFAULT_SCORE_MARGIN, "右の余白");
  resetSelect(settingPageTurn, "two", "見開きのページのめくり方");
  resetCheck(settingVisual, true, "「楽器の動き」のパネル");
  for (const input of $<HTMLDivElement>("setting-marks").querySelectorAll<HTMLInputElement>("input[type='checkbox']")) {
    const name = input.closest(".setting")?.querySelector("span")?.textContent ?? "記号の表示";
    resetCheck(input, true, name);
  }
  resetCheck(settingView3d, false, "3D 表示");
  resetSelect($<HTMLSelectElement>("setting-effect"), SCORE_3D_EFFECTS[0], "通り過ぎた音符");
  resetCheck($<HTMLInputElement>("setting-3d-labels"), true, "文字の表示");
  resetCheck($<HTMLInputElement>("setting-3d-fingerings"), true, "運指の表示");
  resetSelect(settingFps, DEFAULT_FPS_LIMIT, "FPS の上限");
  resetRange($<HTMLInputElement>("setting-volume"), 100, "全体の音量");
  resetRange($<HTMLInputElement>("setting-hall"), 0, "コンサートホール");
  resetRange($<HTMLInputElement>("setting-echo"), 0, "エコー");
  resetRange(settingVibrato, DEFAULT_VIBRATO_SCALE, "ビブラートの強さ");
  resetRange(settingHumanize, DEFAULT_HUMANIZE, "ヒューマナイズ");
  attachSettingReset(
    settingSeed,
    "楽器の個体シード",
    () => Number(settingSeed.value) === DEFAULT_INSTRUMENT_SEED,
    () => setInstrumentSeed(DEFAULT_INSTRUMENT_SEED),
  );
  refreshSettingResets();
}

settingsDialog.addEventListener("input", refreshSettingResets);
settingsDialog.addEventListener("change", refreshSettingResets);
settingSeedRandom.addEventListener("click", refreshSettingResets);
settingsResetAll.addEventListener("click", () => {
  for (const item of settingResets) {
    if (!item.isDefault()) item.reset();
  }
  refreshSettingResets();
});

// 設定のウインドウのタブ。開いていたタブは、ウインドウを閉じても次に開くまで覚えておく。
const settingsTabs = [...settingsDialog.querySelectorAll<HTMLButtonElement>(".settings-tabs [role='tab']")];

function selectSettingsTab(tab: HTMLButtonElement, focus = false): void {
  for (const other of settingsTabs) {
    const selected = other === tab;
    other.setAttribute("aria-selected", String(selected));
    other.tabIndex = selected ? 0 : -1;
    $<HTMLDivElement>(other.getAttribute("aria-controls")!).hidden = !selected;
  }
  if (focus) tab.focus();
}

for (const tab of settingsTabs) {
  tab.addEventListener("click", () => selectSettingsTab(tab));
  // 左右の矢印、Home、End でタブを移る。
  tab.addEventListener("keydown", (event) => {
    const index = settingsTabs.indexOf(tab);
    const last = settingsTabs.length - 1;
    const next =
      event.key === "ArrowRight" ? (index + 1) % settingsTabs.length
      : event.key === "ArrowLeft" ? (index + last) % settingsTabs.length
      : event.key === "Home" ? 0
      : event.key === "End" ? last
      : -1;
    if (next < 0) return;
    event.preventDefault();
    selectSettingsTab(settingsTabs[next], true);
  });
}
selectSettingsTab(settingsTabs[0]);

$<HTMLButtonElement>("settings-open").addEventListener("click", () => {
  refreshSettingResets();
  settingsDialog.showModal();
});
$<HTMLButtonElement>("settings-close").addEventListener("click", () => settingsDialog.close());
// ウインドウの外（暗くなっているところ）を押したら閉じる。
settingsDialog.addEventListener("click", (event) => {
  if (event.target === settingsDialog) settingsDialog.close();
});

// ---- 楽譜 ----

async function loadScore(file: ScoreFile): Promise<void> {
  player.stop();
  showMessage(`${file.name} を読み込み中…`);
  const content =
    file.format === "mxl"
      ? new Blob([file.data as BlobPart], { type: "application/vnd.recordare.musicxml" })
      : new TextDecoder().decode(file.data);
  await osmd.load(content, file.name);
  renderScore();
  performance = buildPerformance(osmd);
  osmd.cursor.show();
  scoreSource = { content, name: file.name };
  void updateView3d();
  player.setPerformance(performance);
  renderParts(performance, file.name, file.partSounds ?? []);
  setupVisualParts(performance);
  seekInput.max = String(performance.totalTime);
  seekInput.value = "0";
  renderSeekMarks();
  setupTempo(performance.initialBpm);
  showMessage(performance.notes.length === 0 ? "演奏できる音符が見つかりませんでした。" : "");
  updateButtons();
}

function showScoreError(error: unknown): void {
  const text = error instanceof Error ? error.message : String(error);
  showMessage(`楽譜を開けませんでした。\n${text}`, true);
}

// メニュー（楽譜を開く / 最近開いたファイル）から開かれたとき
window.api.onScoreLoading((name) => {
  player.stop();
  showMessage(`${name} を読み込み中…`);
});
window.api.onScoreLoaded((file) => {
  loadScore(file).catch(showScoreError);
});
window.api.onScoreError(showScoreError);


// ---- 再生操作 ----

playButton.addEventListener("click", async () => {
  if (player.isPlaying) player.pause();
  else await player.play();
  updateButtons();
});

stopButton.addEventListener("click", () => {
  player.stop();
  osmd.cursor.reset();
  updateButtons();
});

player.onEnd = () => {
  osmd.cursor.reset();
  updateButtons();
};

/** 再生位置のスライダーの目盛りの、最低限の間隔（px）。これより詰まるときは、小節を間引く。 */
const SEEK_MARK_SPACING = 4;
/** 練習番号の文字どうしの、最低限の間隔（px）。 */
const SEEK_LABEL_SPACING = 14;

/**
 * 再生位置のスライダーに、小節の目盛りと練習番号（A、B、C など）を置く。
 * 小節が多くて目盛りが詰まるときは、2・5・10… 小節おきに間引く（練習番号のある小節は必ず置く）。
 * 練習番号の文字は押せる（その小節の頭へ移る）。
 */
function renderSeekMarks(): void {
  seekMarks.replaceChildren();
  const width = seekMarks.clientWidth;
  if (!performance || performance.totalTime <= 0 || width <= 0) return;
  const { measures, totalTime } = performance;
  const spacing = width / Math.max(1, measures.length);
  const every = [1, 2, 5, 10, 20, 50].find((n) => spacing * n >= SEEK_MARK_SPACING) ?? 100;
  let lastLabel = -Infinity;
  for (const measure of measures) {
    if (!measure.rehearsal && measure.number % every !== 0) continue;
    const ratio = Math.min(1, measure.time / totalTime);
    const mark = document.createElement("span");
    mark.className = measure.rehearsal ? "seek-mark rehearsal" : "seek-mark";
    mark.style.left = `${ratio * 100}%`;
    seekMarks.append(mark);
    if (!measure.rehearsal || ratio * width - lastLabel < SEEK_LABEL_SPACING) continue;
    lastLabel = ratio * width;
    const label = document.createElement("span");
    label.className = "seek-label";
    label.textContent = measure.rehearsal;
    label.style.left = `${ratio * 100}%`;
    label.title = `${measure.rehearsal}（${measure.number} 小節）へ移る`;
    // 文字を押したら、その練習番号の小節の頭へ再生位置を移す。
    label.addEventListener("click", () => {
      void player.seek(measure.time).then(updateButtons);
    });
    seekMarks.append(label);
  }
}
// スライダーの幅が変わったら、間引き方を決め直す。
new ResizeObserver(renderSeekMarks).observe(seekMarks);

seekInput.addEventListener("input", () => {
  seeking = true;
});
seekInput.addEventListener("change", () => {
  seeking = false;
  void player.seek(Number(seekInput.value)).then(updateButtons);
});

// ---- メトロノーム ----

const METRONOME_KEY = "metronome";

function setMetronome(on: boolean): void {
  metronomeButton.setAttribute("aria-pressed", String(on));
  metronomeButton.title = on ? "メトロノーム（オン）" : "メトロノーム（オフ）";
  player.setMetronome(on);
}
setMetronome(settings.getItem(METRONOME_KEY) === "1");
metronomeButton.addEventListener("click", () => {
  const on = metronomeButton.getAttribute("aria-pressed") !== "true";
  setMetronome(on);
  settings.setItem(METRONOME_KEY, on ? "1" : "0");
});

// ---- 楽譜のクリックで再生位置を移動 ----

/**
 * クリックした場所に最も近い音符・休符の位置へ再生位置を移す。
 * 反復で同じ箇所を何度も通る場合は、いまの再生位置に最も近い回を選ぶ。
 */
/** 五線の上下どこまでのクリックを受け付けるか（OSMD の単位。五線の線の間隔が 1）。 */
const CLICK_MARGIN = 8;

scoreEl.addEventListener("click", (event) => {
  if (!performance || !osmd.GraphicSheet) return;
  const sheet = osmd.GraphicSheet;
  // 見開きではページごとに SVG が分かれ、位置もページごとに測る。押したページの SVG で、OSMD の座標に直す。
  const pageEl = event.target instanceof Element ? event.target.closest<HTMLElement>("[id^='osmdCanvasPage']") : null;
  const svg = pageEl?.querySelector("svg");
  const ctm = svg?.getScreenCTM();
  if (!pageEl || !svg || !ctm) return;
  const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(ctm.inverse());
  const position = sheet.svgToOsmd(new PointF2D(point.x, point.y));
  const pageNumber = Number(pageEl.id.slice("osmdCanvasPage".length));
  const page = sheet.MusicPages.find((p) => p.PageNumber === pageNumber);
  const entry = sheet.GetNearestStaffEntry(position, page);
  const sourceTime = entry?.getAbsoluteTimestamp()?.RealValue;
  if (!entry || sourceTime === undefined) return;
  // タイトルや余白など、五線から縦に離れた場所のクリックは無視する（五線の高さは 4）。
  const staffTop = entry.PositionAndShape.AbsolutePosition.y;
  if (position.y < staffTop - CLICK_MARGIN || position.y > staffTop + 4 + CLICK_MARGIN) return;

  const current = player.position;
  let target: Step | undefined;
  for (const step of performance.steps) {
    if (Math.abs(step.sourceTime - sourceTime) > 1e-6) continue;
    if (!target || Math.abs(step.time - current) < Math.abs(target.time - current)) target = step;
  }
  if (!target) return;
  moveTo(target.time);
});

/** 再生位置を移す。再生中はそこから再生を続け、止まっているときは、その位置の音を鳴らす。 */
function moveTo(time: number): void {
  void player.seek(time).then(() => {
    updateButtons();
    return player.preview(time);
  });
}

// ---- 左右のキーで前後の音符へ移動 ----

/**
 * 右キーで次の音符、左キーで前の音符の位置へ移る（どれかのパートで音が鳴り始める位置。休符だけの位置は飛ばす）。
 * プルダウンやテンポのスライダーを操作しているときは、そちらのキー操作を優先する。
 */
// 見開きは、PageDown / PageUp でもめくれる。
window.addEventListener("keydown", (event) => {
  if (event.key !== "PageDown" && event.key !== "PageUp") return;
  if (layout2d !== "spread" || view3d || settingsDialog.open || event.ctrlKey || event.altKey || event.metaKey) return;
  event.preventDefault();
  turnSpread(event.key === "PageDown" ? 1 : -1);
});

window.addEventListener("keydown", (event) => {
  if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
  if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || !performance || settingsDialog.open) return;
  const focused = document.activeElement;
  // プルダウンとスライダーにフォーカスがあるときは、そちらのキー操作を優先する。
  if (focused instanceof HTMLSelectElement || (focused instanceof HTMLInputElement && focused.type === "range")) return;
  event.preventDefault();
  // 音が鳴り始める時刻（昇順、重複なし）。
  const onsets = [...new Set(performance.notes.map((n) => n.time))].sort((a, b) => a - b);
  const current = player.position;
  const target =
    event.key === "ArrowRight"
      ? onsets.find((t) => t > current + 1e-6)
      : onsets.filter((t) => t < current - 1e-6).pop();
  if (target !== undefined) moveTo(target);
});

// ---- テンポ（BPM） ----

/** 曲頭のテンポを基準に、スライダーの BPM との比率で再生速度を決める。 */
let baseBpm = 120;

function setupTempo(initialBpm: number): void {
  baseBpm = initialBpm;
  tempoInput.min = String(Math.max(10, Math.round(initialBpm * 0.25)));
  tempoInput.max = String(Math.round(initialBpm * 2));
  tempoInput.value = String(Math.round(initialBpm));
  tempoInput.disabled = false;
  tempoResetButton.disabled = false;
  player.setRate(1);
  updateTempoLabel(0);
}

/** 今の位置のテンポ（曲中のテンポ変化 × 速度倍率）を BPM で表示する。 */
function updateTempoLabel(seconds: number): void {
  if (!performance) return;
  const rate = Number(tempoInput.value) / baseBpm;
  const bpm = Math.round(stepAt(seconds).bpm * rate);
  tempoLabel.textContent = `♩ = ${bpm} BPM`;
}

tempoInput.addEventListener("input", () => {
  player.setRate(Number(tempoInput.value) / baseBpm);
  updateTempoLabel(player.position);
});

tempoResetButton.addEventListener("click", () => {
  tempoInput.value = String(Math.round(baseBpm));
  player.setRate(1);
  updateTempoLabel(player.position);
});

// ---- カーソル追従 ----

/** 再生位置の秒から、その時点で鳴っているステップを探す。 */
function stepAt(seconds: number): Step {
  const steps = performance?.steps ?? [];
  let lo = 0;
  let hi = steps.length - 1;
  let found = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (steps[mid].time <= seconds + 1e-6) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return steps[found] ?? { time: 0, enrolledTime: 0, sourceTime: 0, bpm: baseBpm };
}

function syncCursor(seconds: number): void {
  const target = stepAt(seconds).enrolledTime;
  const cursor = osmd.cursor;
  if (!cursor.Iterator) return;
  if (cursor.Iterator.CurrentEnrolledTimestamp.RealValue > target + 1e-9) cursor.reset();
  let guard = 0;
  while (!cursor.Iterator.EndReached && cursor.Iterator.CurrentEnrolledTimestamp.RealValue < target - 1e-9 && guard++ < 10000) {
    cursor.next();
  }
}

/** スライダーの、つまみより左に色を付ける範囲（style.css の --ratio）を、いまの値に合わせる。 */
function syncSliders(): void {
  for (const input of document.querySelectorAll<HTMLInputElement>('input[type="range"]')) {
    const min = Number(input.min);
    const range = Number(input.max) - min;
    const ratio = range > 0 ? (input.valueAsNumber - min) / range : 0;
    input.style.setProperty("--ratio", String(Math.min(1, Math.max(0, ratio))));
  }
}
// 操作中はすぐに反映する。プログラムから値を変えた場合は、次の画面更新（frame）で反映される。
document.addEventListener("input", syncSliders);

/** 画面の再生位置・カーソルを更新する。rAF はウィンドウが隠れると止まるのでタイマーで回す。 */
function frame(): void {
  if (performance) {
    const pos = player.position;
    if (!seeking) seekInput.value = String(pos);
    timeLabel.textContent = `${formatTime(pos)} / ${formatTime(performance.totalTime)}`;
    syncCursor(pos);
    if (layout2d === "spread" && cursorPage() !== spreadCursorPage) updateSpread();
    updateTempoLabel(pos);
  }
  syncSliders();
}

async function openInitialScore(): Promise<void> {
  try {
    const file = await window.api.initialScore();
    if (file) await loadScore(file);
  } catch (error) {
    showScoreError(error);
  }
}

setZoom(zoom);
updateButtons();
void player.init().then(updateButtons, (error) => showMessage(`音声出力を初期化できませんでした。\n${(error as Error).message}`, true));
void openInitialScore();
window.setInterval(frame, 30);
