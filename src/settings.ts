/**
 * 設定の保存。
 *
 * 設定は、アプリのデータのフォルダの settings.json に、メインプロセス（electron/main.ts）が書く。
 * 以前はブラウザの localStorage に入れていたが、アプリを二重に起動したときなどに、まるごと作り直されて消えることがあった。
 * 使い方は localStorage と同じ（文字列のキーと値。読み書きは待たずに済む）。値は起動時にまとめて読み、変えたぶんだけメインプロセスへ送る。
 */
const loaded = window.api.loadSettings();
const values = new Map<string, string>(Object.entries(loaded.values));

// settings.json がまだないとき（この仕組みにしてから最初の起動）は、localStorage に残っている設定を引き継ぐ。
if (!loaded.exists) {
  const old: Record<string, string> = {};
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    const value = key === null ? null : localStorage.getItem(key);
    if (key !== null && value !== null) old[key] = value;
  }
  for (const [key, value] of Object.entries(old)) values.set(key, value);
  window.api.importSettings(old);
}

export const settings = {
  getItem(key: string): string | null {
    return values.get(key) ?? null;
  },
  setItem(key: string, value: string): void {
    if (values.get(key) === value) return;
    values.set(key, value);
    window.api.setSetting(key, value);
  },
  removeItem(key: string): void {
    if (!values.delete(key)) return;
    window.api.setSetting(key, null);
  },
};
