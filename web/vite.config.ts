import { defineConfig } from "vite";
import { resolve } from "node:path";

export default defineConfig({
  root: __dirname,
  build: {
    outDir: resolve(__dirname, "../dist/web"),
    emptyOutDir: true,
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: { check: resolve(__dirname, "check/index.html") },
    },
  },
});
