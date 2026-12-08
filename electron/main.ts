import { app, BrowserWindow, dialog, ipcMain, Menu, type MenuItemConstructorOptions } from "electron";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

const here = path.dirname(fileURLToPath(import.meta.url));

/** 画面に渡す楽譜データ。MusicXML（非圧縮）か MXL（ZIP 圧縮）のどちらか。 */
interface ScoreFile {
  name: string;
  format: "xml" | "mxl";
  data: Uint8Array;
  /** パートごとの楽器の種類（MusicXML の instrument-sound。例: strings.violin）。指定がなければ空文字。 */
  partSounds: string[];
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

/** MXL（ZIP）から楽譜本体の MusicXML を取り出す。 */
function extractMxl(data: Uint8Array): string | undefined {
  const zip = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) return undefined;
  const count = zip.readUInt16LE(end + 10);
  const entries = new Map<string, { method: number; size: number; offset: number }>();
  let pos = zip.readUInt32LE(end + 16);
  for (let i = 0; i < count && zip.readUInt32LE(pos) === 0x02014b50; i++) {
    const nameLength = zip.readUInt16LE(pos + 28);
    const name = zip.toString("utf8", pos + 46, pos + 46 + nameLength);
    entries.set(name, { method: zip.readUInt16LE(pos + 10), size: zip.readUInt32LE(pos + 20), offset: zip.readUInt32LE(pos + 42) });
    pos += 46 + nameLength + zip.readUInt16LE(pos + 30) + zip.readUInt16LE(pos + 32);
  }
  const read = (name: string): string | undefined => {
    const entry = entries.get(name);
    if (!entry) return undefined;
    const start = entry.offset + 30 + zip.readUInt16LE(entry.offset + 26) + zip.readUInt16LE(entry.offset + 28);
    const raw = zip.subarray(start, start + entry.size);
    return (entry.method === 0 ? raw : inflateRawSync(raw)).toString("utf8");
  };
  // 楽譜本体の場所は META-INF/container.xml に書かれている。
  const rootPath = /<rootfile\b[^>]*full-path="([^"]+)"/.exec(read("META-INF/container.xml") ?? "")?.[1];
  const fallback = [...entries.keys()].find((n) => !n.startsWith("META-INF/") && /\.(musicxml|xml)$/i.test(n));
  return read(rootPath ?? fallback ?? "");
}

/**
 * パートごとの instrument-sound を、パート一覧の順に読み取る。
 * MuseScore 4 の書き出しでは MIDI の音色番号が当てにならない（どの楽器もピアノの番号になることがある）ので、
 * 楽器の判定にはこちらを使う。読み取れなくても楽譜は開けるよう、失敗時は空にする。
 */
function readPartSounds(data: Uint8Array, format: ScoreFile["format"]): string[] {
  try {
    const xml = format === "mxl" ? extractMxl(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
    const partList = /<part-list>([\s\S]*?)<\/part-list>/.exec(xml ?? "")?.[1] ?? "";
    return [...partList.matchAll(/<score-part\b[\s\S]*?<\/score-part>/g)].map(
      (part) => /<instrument-sound>\s*([^<]*?)\s*<\/instrument-sound>/.exec(part[0])?.[1] ?? "",
    );
  } catch {
    return [];
  }
}

async function loadScore(filePath: string): Promise<ScoreFile> {
  const ext = path.extname(filePath).toLowerCase();
  const name = path.basename(filePath);
  const format = ext === ".mscz" || ext === ".mxl" ? "mxl" : "xml";
  const data = ext === ".mscz" ? await convertMscz(filePath) : new Uint8Array(await readFile(filePath));
  return { name, format, data, partSounds: readPartSounds(data, format) };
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

// ---- 設定 ----
// 画面の設定（テーマ、表示倍率、音量、パートごとの楽器など）は、ここでファイルに書く。
// ブラウザの localStorage は、アプリを二重に起動したときなどに、まるごと作り直されて消えることがあった。

const settingsFile = (): string => path.join(app.getPath("userData"), "settings.json");
let settings: Record<string, string> = {};
/** 設定のファイルがあったか。なければ、画面が localStorage の設定を引き継いで送ってくる。 */
let settingsExist = false;
let settingsTimer: NodeJS.Timeout | undefined;

function loadSettings(): void {
  if (!existsSync(settingsFile())) return;
  settingsExist = true;
  try {
    const parsed = (JSON.parse(readFileSync(settingsFile(), "utf8")) as { values?: unknown }).values;
    if (parsed && typeof parsed === "object") {
      settings = Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    }
  } catch (error) {
    // 読めないファイルは、上書きする前に取っておく。
    console.error("設定を読めませんでした", error);
    try {
      renameSync(settingsFile(), `${settingsFile()}.broken`);
    } catch {
      // 取っておけなくても、起動は続ける。
    }
  }
}

/** 設定を書く。書いている途中で止まってもファイルが壊れないよう、別の名前で書いてから入れ替える。 */
function saveSettings(): void {
  clearTimeout(settingsTimer);
  settingsTimer = undefined;
  try {
    const temporary = `${settingsFile()}.tmp`;
    writeFileSync(temporary, JSON.stringify({ version: 1, values: settings }, null, 2), "utf8");
    renameSync(temporary, settingsFile());
    settingsExist = true;
  } catch (error) {
    console.error("設定を保存できませんでした", error);
  }
}

/** スライダーを動かしている間は続けて変わるので、少し待ってからまとめて書く。 */
function scheduleSaveSettings(): void {
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(saveSettings, 300);
}

/** 楽譜を読み込み、成功したら最近開いたファイルに加える。 */
async function openScorePath(filePath: string): Promise<ScoreFile> {
  const file = await loadScore(filePath);
  await addRecent(filePath);
  return file;
}

async function showOpenScoreDialog(): Promise<string | undefined> {
  // 最後に開いた楽譜のフォルダから始める。指定しないと Windows 任せになり、毎回同じ場所（ダウンロードなど）が開く。
  const lastFolder = recentPaths.map((p) => path.dirname(p)).find((dir) => existsSync(dir));
  const options: Electron.OpenDialogOptions = {
    title: "楽譜を開く",
    defaultPath: lastFolder,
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

/** 配色（テーマ）。色の定義は src/theme.ts。選んだテーマは画面側が保存し、起動時にここへ伝える。 */
const THEMES: ReadonlyArray<readonly [id: string, label: string]> = [
  ["classic", "Classic"],
  ["modern", "Modern"],
  ["dark", "Dark"],
  ["sepia", "Sepia"],
];
let currentTheme = "classic";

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
        {
          label: "テーマ(&T)",
          submenu: THEMES.map(([id, label]): MenuItemConstructorOptions => ({
            label,
            type: "radio",
            checked: id === currentTheme,
            click: () => {
              currentTheme = id;
              mainWindow?.webContents.send("view:theme", id);
            },
          })),
        },
        { type: "separator" },
        { label: "開発者ツール", accelerator: "F12", role: "toggleDevTools" },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

const SCORE_EXTENSIONS = [".mscz", ".mxl", ".musicxml", ".xml"];

/** コマンドライン引数で渡された楽譜ファイル（例: electron . path/to/score.mscz）。 */
function initialScorePath(argv: string[], workingDirectory = process.cwd()): string | undefined {
  return argv
    .slice(1)
    .filter((arg) => SCORE_EXTENSIONS.includes(path.extname(arg).toLowerCase()))
    .map((arg) => path.resolve(workingDirectory, arg))
    .find((arg) => existsSync(arg));
}

function registerIpc(): void {
  ipcMain.on("view:theme-current", (_event, id: unknown) => {
    if (typeof id !== "string" || id === currentTheme || !THEMES.some(([theme]) => theme === id)) return;
    currentTheme = id;
    buildMenu();
  });

  ipcMain.on("settings:load", (event) => {
    event.returnValue = { values: settings, exists: settingsExist };
  });
  ipcMain.on("settings:set", (_event, key: unknown, value: unknown) => {
    if (typeof key !== "string") return;
    if (typeof value === "string") settings[key] = value;
    else delete settings[key];
    scheduleSaveSettings();
  });
  ipcMain.on("settings:import", (_event, values: unknown) => {
    if (settingsExist || !values || typeof values !== "object") return;
    for (const [key, value] of Object.entries(values)) {
      if (typeof value === "string" && !(key in settings)) settings[key] = value;
    }
    saveSettings();
  });

  ipcMain.handle("score:initial", async (): Promise<ScoreFile | null> => {
    const initial = initialScorePath(process.argv);
    return initial ? openScorePath(initial) : null;
  });
}

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1920,
    height: 1080,
    title: "Music Sheet Player",
    icon: path.join(here, "..", "public", process.platform === "win32" ? "app-icon.ico" : "app-icon.png"),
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
  registerIpc();

  const devUrl = process.env["VITE_DEV_SERVER_URL"];
  if (devUrl) {
    void win.loadURL(devUrl);
  } else {
    void win.loadFile(path.join(here, "..", "dist", "index.html"));
  }
}

// 二重に起動させない。2 つ目は、開いているウインドウを前に出して（楽譜が指定されていれば、それを開いて）終わる。
// 同じ保存先を 2 つのアプリが使うと、設定などが壊れる。
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv, workingDirectory) => {
    const win = mainWindow;
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
    void openFromMenu(initialScorePath(argv, workingDirectory));
  });
  app.whenReady().then(async () => {
    loadSettings();
    await loadRecent();
    buildMenu();
    createWindow();
  });
  // 待っている書き込みがあれば、終わる前に書く。
  app.on("before-quit", () => {
    if (settingsTimer) saveSettings();
  });
  app.on("window-all-closed", () => app.quit());
}
