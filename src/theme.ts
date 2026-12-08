/**
 * 画面の配色（テーマ）。画面全体（CSS の変数）、楽譜、楽器の動きの表示の色をまとめて切り替える。
 * テーマを増やすときは、ここと electron/main.ts のメニュー（THEMES）に足す。
 */
import type { VisualColors } from "./visual";

export interface Theme {
  /** 暗い配色か（プルダウンやスライダーなど、ブラウザーが描く部品の色に使う）。 */
  dark: boolean;
  /** style.css が使う変数（--bg など）。 */
  vars: Record<string, string>;
  /** 楽譜: 音符・記号・文字の色と、五線の色、再生位置の帯の色と濃さ（0〜1）。背景は vars の --score-bg。 */
  score: { music: string; staffLine: string; cursor: string; cursorAlpha: number };
  visual: VisualColors;
}

export const THEMES = {
  classic: {
    dark: false,
    vars: {
      "--bg": "#f3f3f3",
      "--panel": "#ffffff",
      "--border": "#dddddd",
      "--text": "#222222",
      "--muted": "#666666",
      "--control": "#fafafa",
      "--control-hover": "#eaeaea",
      "--control-border": "#bbbbbb",
      "--score-bg": "#ffffff",
      "--visual-bg": "#fbfbfb",
      "--accent": "#2f6fd0",
      "--error": "#b00020",
    },
    score: { music: "#000000", staffLine: "#000000", cursor: "#2f6fd0", cursorAlpha: 0.22 },
    visual: {
      strings: ["#7c3aed", "#0d9488", "#b45309", "#c2410c", "#be185d"],
      guide: "rgba(71, 85, 105, 0.14)",
      guideStrong: "rgba(71, 85, 105, 0.34)",
      frame: "rgba(71, 85, 105, 0.75)",
      background: "#fbfbfb",
    },
  },
  modern: {
    dark: false,
    vars: {
      "--bg": "#efece6",
      "--panel": "#f6f3ee",
      "--border": "#dcd7cd",
      "--text": "#2a2d33",
      "--muted": "#6d6f76",
      "--control": "#fbf9f5",
      "--control-hover": "#ece8e0",
      "--control-border": "#c9c3b8",
      "--score-bg": "#faf8f3",
      "--visual-bg": "#f4f1eb",
      "--accent": "#3b6ea5",
      "--error": "#b3402f",
    },
    score: { music: "#23262c", staffLine: "#b3afa7", cursor: "#3b6ea5", cursorAlpha: 0.22 },
    visual: {
      strings: ["#6d4fc4", "#1f8a80", "#b0761a", "#c05a2e", "#b34a78"],
      guide: "rgba(90, 86, 78, 0.14)",
      guideStrong: "rgba(90, 86, 78, 0.34)",
      frame: "rgba(90, 86, 78, 0.75)",
      background: "#f4f1eb",
    },
  },
  dark: {
    dark: true,
    vars: {
      "--bg": "#14171d",
      "--panel": "#1a1e26",
      "--border": "#2b313d",
      "--text": "#d9dee8",
      "--muted": "#8b93a3",
      "--control": "#232833",
      "--control-hover": "#2d3340",
      "--control-border": "#3a4252",
      "--score-bg": "#1f232d",
      "--visual-bg": "#0f1218",
      "--accent": "#7fb0e6",
      "--error": "#f08a7c",
    },
    score: { music: "#e1e4ec", staffLine: "#5d6470", cursor: "#7fb0e6", cursorAlpha: 0.25 },
    visual: {
      strings: ["#a78bfa", "#2dd4bf", "#fbbf24", "#fb923c", "#f472b6"],
      guide: "rgba(148, 163, 184, 0.12)",
      guideStrong: "rgba(148, 163, 184, 0.3)",
      frame: "rgba(148, 163, 184, 0.7)",
      background: "#0f1218",
    },
  },
  sepia: {
    dark: false,
    vars: {
      "--bg": "#e0d0b0",
      "--panel": "#e8dabd",
      "--border": "#cbb991",
      "--text": "#4a3b2c",
      "--muted": "#7a6850",
      "--control": "#f0e5cc",
      "--control-hover": "#e2d3b2",
      "--control-border": "#b9a67f",
      "--score-bg": "#ecdfc4",
      "--visual-bg": "#e6d8ba",
      "--accent": "#9a5b3c",
      "--error": "#a23b2a",
    },
    score: { music: "#4a3b2c", staffLine: "#a8997e", cursor: "#9a5b3c", cursorAlpha: 0.25 },
    visual: {
      strings: ["#6d4fa3", "#2f7f73", "#9a6a12", "#b4532a", "#a03e63"],
      guide: "rgba(110, 90, 60, 0.16)",
      guideStrong: "rgba(110, 90, 60, 0.38)",
      frame: "rgba(110, 90, 60, 0.8)",
      background: "#e6d8ba",
    },
  },
} as const satisfies Record<string, Theme>;

export type ThemeId = keyof typeof THEMES;
export const DEFAULT_THEME: ThemeId = "classic";

export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === "string" && value in THEMES;
}
