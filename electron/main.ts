import { app, BrowserWindow, dialog, ipcMain, Menu, type MenuItemConstructorOptions } from "electron";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** 画面に渡す楽譜データ。MusicXML（非圧縮）か MXL（ZIP 圧縮）のどちらか。 */
interface ScoreFile {
  name: string;
  format: "xml" | "mxl";
  data: Uint8Array;
}

interface SoundFontFile {
  name: string;
  data: Uint8Array;
}

/** MuseScore 本体の候補。環境変数 MUSESCORE_PATH で上書きできる。 */
function findMuseScore(): string | undefined {
  const programFiles = process.env["ProgramFiles"] ?? "C:\\Program Files";
  const candidates = [
    process.env["MUSESCORE_PATH"],
    path.join(programFiles, "MuseScore 4", "bin", "MuseScore4.exe"),
    path.join(programFiles, "MuseScore 3", "bin", "MuseScore3.exe"),
  ];
  return candidates.find((p): p is string => !!p && existsSync(p));
}

/** 既定の SoundFont 候補（MuseScore 付属の音源）。 */
function findDefaultSoundFont(): string | undefined {
  const programFiles = process.env["ProgramFiles"] ?? "C:\\Program Files";
  const candidates = [
    process.env["SOUNDFONT_PATH"],
    path.join(programFiles, "MuseScore 4", "sound", "MS Basic.sf3"),
    path.join(programFiles, "MuseScore 3", "sound", "MuseScore_General.sf3"),
  ];
  return candidates.find((p): p is string => !!p && existsSync(p));
}

/** MuseScore の CLI で .mscz を MXL に変換して読み込む。 */
async function convertMscz(input: string): Promise<Uint8Array> {
  const exe = findMuseScore();
  if (!exe) {
    throw new Error(
      "MuseScore が見つからないため .mscz を変換できません。MuseScore をインストールするか、MuseScore で MusicXML に書き出してから開いてください。",
    );
  }
  const dir = await mkdtemp(path.join(tmpdir(), "music-sheet-player-"));
  const output = path.join(dir, "score.mxl");
  try {
    await new Promise<void>((resolve, reject) => {
      execFile(exe, ["-o", output, input], { timeout: 120_000, windowsHide: true }, (error, _stdout, stderr) => {
        if (error && !existsSync(output)) {
          reject(new Error(`MuseScore での変換に失敗しました: ${stderr || error.message}`));
        } else {
          resolve();
        }
      });
    });
    return new Uint8Array(await readFile(output));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function loadScore(filePath: string): Promise<ScoreFile> {
  const ext = path.extname(filePath).toLowerCase();
  const name = path.basename(filePath);
  if (ext === ".mscz") {
    return { name, format: "mxl", data: await convertMscz(filePath) };
  }
  const data = new Uint8Array(await readFile(filePath));
  return { name, format: ext === ".mxl" ? "mxl" : "xml", data };
}

// ---- 最近開いたファイル ----

const MAX_RECENT = 10;
const recentFile = (): string => path.join(app.getPath("userData"), "recent-files.json");
let recentPaths: string[] = [];

async function loadRecent(): Promise<void> {
  try {
    const parsed: unknown = JSON.parse(await readFile(recentFile(), "utf8"));
    recentPaths = Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string") : [];
  } catch {
    recentPaths = [];
  }
}

async function saveRecent(): Promise<void> {
  await writeFile(recentFile(), JSON.stringify(recentPaths, null, 2), "utf8");
  buildMenu();
}

async function addRecent(filePath: string): Promise<void> {
  const full = path.resolve(filePath);
  recentPaths = [full, ...recentPaths.filter((p) => p.toLowerCase() !== full.toLowerCase())].slice(0, MAX_RECENT);
  app.addRecentDocument(full); // Windows のジャンプリストにも載せる
  await saveRecent();
}

async function removeRecent(filePath: string): Promise<void> {
  recentPaths = recentPaths.filter((p) => p !== filePath);
  await saveRecent();
}

async function clearRecent(): Promise<void> {
  recentPaths = [];
  app.clearRecentDocuments();
  await saveRecent();
}

/** 楽譜を読み込み、成功したら最近開いたファイルに加える。 */
async function openScorePath(filePath: string): Promise<ScoreFile> {
  const file = await loadScore(filePath);
  await addRecent(filePath);
  return file;
}

async function showOpenScoreDialog(): Promise<string | undefined> {
  const options: Electron.OpenDialogOptions = {
    title: "楽譜を開く",
    properties: ["openFile"],
    filters: [
      { name: "楽譜ファイル", extensions: ["mscz", "mxl", "musicxml", "xml"] },
      { name: "すべてのファイル", extensions: ["*"] },
    ],
  };
  const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
  return result.canceled ? undefined : result.filePaths[0];
}

/** メニューから開いた楽譜を画面に送る。 */
async function openFromMenu(filePath: string | undefined): Promise<void> {
  if (!filePath || !mainWindow) return;
  const win = mainWindow;
  if (!existsSync(filePath)) {
    await removeRecent(filePath);
    win.webContents.send("score:error", `ファイルが見つかりません: ${filePath}`);
    return;
  }
  try {
    win.webContents.send("score:loading", path.basename(filePath));
    win.webContents.send("score:loaded", await openScorePath(filePath));
  } catch (error) {
    win.webContents.send("score:error", (error as Error).message);
  }
}

// ---- メニュー ----

let mainWindow: BrowserWindow | undefined;

function sendZoom(action: "in" | "out" | "reset"): void {
  mainWindow?.webContents.send("view:zoom", action);
}

function buildMenu(): void {
  const recentItems: MenuItemConstructorOptions[] =
    recentPaths.length === 0
      ? [{ label: "（なし）", enabled: false }]
      : [
          ...recentPaths.map((p, i): MenuItemConstructorOptions => ({
            // & はメニューのアクセスキー記号なので二重にしてそのまま表示する
            label: `&${(i + 1) % 10} ${path.basename(p).replace(/&/g, "&&")}`,
            toolTip: p,
            click: () => void openFromMenu(p),
          })),
          { type: "separator" },
          { label: "履歴を消去", click: () => void clearRecent() },
        ];

  const template: MenuItemConstructorOptions[] = [
    {
      label: "ファイル(&F)",
      submenu: [
        {
          label: "楽譜を開く(&O)…",
          accelerator: "CmdOrCtrl+O",
          click: async () => void openFromMenu(await showOpenScoreDialog()),
        },
        { label: "最近開いたファイル(&R)", submenu: recentItems },
        { type: "separator" },
        { label: "終了(&X)", role: "quit" },
      ],
    },
    {
      label: "表示(&V)",
      submenu: [
        { label: "楽譜を拡大", accelerator: "CmdOrCtrl+=", click: () => sendZoom("in") },
        { label: "楽譜を縮小", accelerator: "CmdOrCtrl+-", click: () => sendZoom("out") },
        { label: "楽譜を標準サイズに戻す", accelerator: "CmdOrCtrl+0", click: () => sendZoom("reset") },
        { type: "separator" },
        { label: "開発者ツール", accelerator: "F12", role: "toggleDevTools" },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function loadSoundFont(filePath: string): Promise<SoundFontFile> {
  return { name: path.basename(filePath), data: new Uint8Array(await readFile(filePath)) };
}

const SCORE_EXTENSIONS = [".mscz", ".mxl", ".musicxml", ".xml"];

/** コマンドライン引数で渡された楽譜ファイル（例: electron . path/to/score.mscz）。 */
function initialScorePath(): string | undefined {
  return process.argv
    .slice(1)
    .find((arg) => SCORE_EXTENSIONS.includes(path.extname(arg).toLowerCase()) && existsSync(arg));
}

function registerIpc(win: BrowserWindow): void {
  ipcMain.handle("score:initial", async (): Promise<ScoreFile | null> => {
    const initial = initialScorePath();
    return initial ? openScorePath(initial) : null;
  });

  ipcMain.handle("score:open", async (): Promise<ScoreFile | null> => {
    const filePath = await showOpenScoreDialog();
    return filePath ? openScorePath(filePath) : null;
  });

  ipcMain.handle("soundfont:default", async (): Promise<SoundFontFile | null> => {
    const found = findDefaultSoundFont();
    return found ? loadSoundFont(found) : null;
  });

  ipcMain.handle("soundfont:open", async (): Promise<SoundFontFile | null> => {
    const result = await dialog.showOpenDialog(win, {
      title: "SoundFont を選ぶ",
      properties: ["openFile"],
      filters: [{ name: "SoundFont", extensions: ["sf2", "sf3", "dls"] }],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return loadSoundFont(result.filePaths[0]);
  });
}

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1920,
    height: 1080,
    title: "Music Sheet Player",
    webPreferences: {
      preload: path.join(here, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      // ウィンドウが裏にあってもタイマーを間引かせない（音の予約が遅れて途切れるのを防ぐ）
      backgroundThrottling: false,
    },
  });
  mainWindow = win;
  win.on("closed", () => (mainWindow = undefined));
  registerIpc(win);

  const devUrl = process.env["VITE_DEV_SERVER_URL"];
  if (devUrl) {
    void win.loadURL(devUrl);
  } else {
    void win.loadFile(path.join(here, "..", "dist", "index.html"));
  }
}

app.whenReady().then(async () => {
  await loadRecent();
  buildMenu();
  createWindow();
});
app.on("window-all-closed", () => app.quit());
