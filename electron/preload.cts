import { contextBridge, ipcRenderer } from "electron";

// 画面（renderer）から使える API。型は src/api.d.ts に合わせる。
contextBridge.exposeInMainWorld("api", {
  initialScore: () => ipcRenderer.invoke("score:initial"),
  // メニュー（最近開いたファイルなど）から楽譜が開かれたときの通知
  onScoreLoading: (callback: (name: string) => void) => {
    ipcRenderer.on("score:loading", (_event, name: string) => callback(name));
  },
  onScoreLoaded: (callback: (file: unknown) => void) => {
    ipcRenderer.on("score:loaded", (_event, file: unknown) => callback(file));
  },
  onScoreError: (callback: (message: string) => void) => {
    ipcRenderer.on("score:error", (_event, message: string) => callback(message));
  },
  onZoom: (callback: (action: "in" | "out" | "reset") => void) => {
    ipcRenderer.on("view:zoom", (_event, action: "in" | "out" | "reset") => callback(action));
  },
  onTheme: (callback: (id: string) => void) => {
    ipcRenderer.on("view:theme", (_event, id: string) => callback(id));
  },
  setTheme: (id: string) => ipcRenderer.send("view:theme-current", id),
  // 設定（settings.json）。読むのは起動時の 1 回だけなので、返事を待つ形にしている。
  loadSettings: (): unknown => ipcRenderer.sendSync("settings:load"),
  setSetting: (key: string, value: string | null) => ipcRenderer.send("settings:set", key, value),
  importSettings: (values: Record<string, string>) => ipcRenderer.send("settings:import", values),
  // スクリーンショット（F12）を保存したときの通知と、保存先を開く操作
  onScreenshot: (callback: (filePath: string | null) => void) => {
    ipcRenderer.on("screenshot:done", (_event, filePath: string | null) => callback(filePath));
  },
  revealScreenshot: (filePath: string) => ipcRenderer.send("screenshot:reveal", filePath),});
