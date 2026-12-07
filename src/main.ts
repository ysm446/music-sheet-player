import { OpenSheetMusicDisplay } from "opensheetmusicdisplay";
import type { ScoreFile } from "./api";
import { Player } from "./player";
import { buildPerformance, type Performance, type Step } from "./score";
import "./style.css";

function $<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} がありません`);
  return el as T;
}

const openButton = $<HTMLButtonElement>("open");
const playButton = $<HTMLButtonElement>("play");
const stopButton = $<HTMLButtonElement>("stop");
const seekInput = $<HTMLInputElement>("seek");
const timeLabel = $<HTMLSpanElement>("time");
const tempoInput = $<HTMLInputElement>("tempo");
const tempoLabel = $<HTMLSpanElement>("tempo-value");
const tempoResetButton = $<HTMLButtonElement>("tempo-reset");
const zoomOutButton = $<HTMLButtonElement>("zoom-out");
const zoomInButton = $<HTMLButtonElement>("zoom-in");
const zoomLabel = $<HTMLSpanElement>("zoom-value");
const soundFontButton = $<HTMLButtonElement>("soundfont");
const soundFontLabel = $<HTMLSpanElement>("soundfont-name");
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
let performance: Performance | undefined;
let seeking = false;

// ---- 表示倍率 ----

const ZOOM_KEY = "zoom";
const DEFAULT_ZOOM = 0.7;
const MIN_ZOOM = 0.3;
const MAX_ZOOM = 2;
const ZOOM_STEP = 0.1;

function clampZoom(value: number): number {
  return Math.round(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value)) * 10) / 10;
}

let zoom = clampZoom(Number(localStorage.getItem(ZOOM_KEY)) || DEFAULT_ZOOM);
osmd.Zoom = zoom;

function setZoom(value: number): void {
  zoom = clampZoom(value);
  localStorage.setItem(ZOOM_KEY, String(zoom));
  zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
  zoomOutButton.disabled = zoom <= MIN_ZOOM;
  zoomInButton.disabled = zoom >= MAX_ZOOM;
  if (osmd.Zoom === zoom) return;
  osmd.Zoom = zoom;
  if (performance) {
    osmd.render();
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
  playButton.textContent = player.isPlaying ? "❚❚ 一時停止" : "▶ 再生";
}

function renderParts(perf: Performance): void {
  partsList.replaceChildren(
    ...perf.parts.map((part) => {
      const li = document.createElement("li");
      const label = document.createElement("label");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = true;
      checkbox.title = "チェックを外すとミュート";
      checkbox.addEventListener("change", () => player.setMuted(part.index, !checkbox.checked));
      const name = document.createElement("span");
      name.textContent = part.isDrum ? `${part.name}（打楽器）` : part.name;
      label.append(checkbox, name);
      li.append(label);
      return li;
    }),
  );
}

// ---- 楽譜 ----

async function loadScore(file: ScoreFile): Promise<void> {
  player.stop();
  showMessage(`${file.name} を読み込み中…`);
  const content =
    file.format === "mxl"
      ? new Blob([file.data as BlobPart], { type: "application/vnd.recordare.musicxml" })
      : new TextDecoder().decode(file.data);
  await osmd.load(content, file.name);
  osmd.render();
  performance = buildPerformance(osmd);
  osmd.cursor.show();
  player.setPerformance(performance);
  renderParts(performance);
  seekInput.max = String(performance.totalTime);
  seekInput.value = "0";
  setupTempo(performance.initialBpm);
  showMessage(performance.notes.length === 0 ? "演奏できる音符が見つかりませんでした。" : "");
  updateButtons();
}

function showScoreError(error: unknown): void {
  const text = error instanceof Error ? error.message : String(error);
  showMessage(`楽譜を開けませんでした。\n${text}`, true);
}

openButton.addEventListener("click", async () => {
  try {
    const file = await window.api.openScore();
    if (file) await loadScore(file);
  } catch (error) {
    showScoreError(error);
  }
});

// メニュー（楽譜を開く / 最近開いたファイル）から開かれたとき
window.api.onScoreLoading((name) => {
  player.stop();
  showMessage(`${name} を読み込み中…`);
});
window.api.onScoreLoaded((file) => {
  loadScore(file).catch(showScoreError);
});
window.api.onScoreError(showScoreError);

// ---- 音源 ----

async function applySoundFont(file: { name: string; data: Uint8Array }): Promise<void> {
  soundFontLabel.textContent = `音源: ${file.name} を読み込み中…`;
  await player.loadSoundFont(file.data);
  soundFontLabel.textContent = `音源: ${file.name}`;
  updateButtons();
}

soundFontButton.addEventListener("click", async () => {
  try {
    const file = await window.api.openSoundFont();
    if (file) await applySoundFont(file);
  } catch (error) {
    soundFontLabel.textContent = `音源の読み込みに失敗: ${(error as Error).message}`;
  }
});

async function loadDefaultSoundFont(): Promise<void> {
  try {
    const file = await window.api.loadDefaultSoundFont();
    if (file) await applySoundFont(file);
    else soundFontLabel.textContent = "音源: 既定の SoundFont が見つかりません。「音源を選ぶ」から .sf2 / .sf3 を選んでください";
  } catch (error) {
    soundFontLabel.textContent = `音源の読み込みに失敗: ${(error as Error).message}`;
  }
}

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

seekInput.addEventListener("input", () => {
  seeking = true;
});
seekInput.addEventListener("change", () => {
  seeking = false;
  player.seek(Number(seekInput.value));
  updateButtons();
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
  return steps[found] ?? { time: 0, enrolledTime: 0, bpm: baseBpm };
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

/** 画面の再生位置・カーソルを更新する。rAF はウィンドウが隠れると止まるのでタイマーで回す。 */
function frame(): void {
  if (performance) {
    const pos = player.position;
    if (!seeking) seekInput.value = String(pos);
    timeLabel.textContent = `${formatTime(pos)} / ${formatTime(performance.totalTime)}`;
    syncCursor(pos);
    updateTempoLabel(pos);
  }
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
void loadDefaultSoundFont();
void openInitialScore();
window.setInterval(frame, 30);
