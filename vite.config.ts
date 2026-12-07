import { defineConfig } from "vite";

export default defineConfig({
  // Electron から file:// で読み込むため相対パスにする
  base: "./",
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
