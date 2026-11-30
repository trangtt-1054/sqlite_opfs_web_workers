import * as Comlink from "comlink";
import type { DbWorkerApi } from "./worker.ts";

/**
 * The only bridge between the UI and SQLite. Everything below this line runs
 * on another thread, so no query — however wasteful — can drop a frame here.
 */
const worker = new Worker(new URL("./worker.ts", import.meta.url), {
  type: "module",
  name: "nightwatch-db",
});

export const dbWorker = Comlink.wrap<DbWorkerApi>(worker);
export const proxy = Comlink.proxy;
