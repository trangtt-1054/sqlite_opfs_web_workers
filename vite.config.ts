import { defineConfig } from "vite";

// The SQLite WASM build needs cross-origin isolation for its synchronous OPFS
// VFS (it relies on SharedArrayBuffer + Atomics.wait in a sub-worker).
const crossOriginIsolation = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

export default defineConfig({
  server: { headers: crossOriginIsolation },
  preview: { headers: crossOriginIsolation },
  worker: { format: "es" },
  // sqlite-wasm must not be pre-bundled: esbuild would rewrite the relative
  // URL it uses to locate sqlite3.wasm and its OPFS async-proxy worker.
  optimizeDeps: { exclude: ["@sqlite.org/sqlite-wasm"] },
  build: { target: "es2022" },
});
