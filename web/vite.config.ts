import { defineConfig } from "vite";
import { resolve } from "node:path";

export default defineConfig({
  root: __dirname,
  server: { proxy: { "/api": "http://127.0.0.1:8787" } },
  build: {
    outDir: resolve(__dirname, "../dist/web"),
    emptyOutDir: true,
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        check: resolve(__dirname, "check/index.html"),
      },
    },
  },
});
