/**
 * The Comlink bridge, minus Comlink: every call goes to a real Bureau backed by
 * the real SQLite WASM build, wrapped so it still returns promises.
 */
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { createBureau, type Bureau } from "../../src/db/bureau.ts";
import type { PrecinctEvent, SharedNote, StorageInfo } from "../../src/db/types.ts";

const sqlite3 = await sqlite3InitModule();
const db = new sqlite3.oo1.DB(":memory:");
const storage: StorageInfo = {
  mode: "opfs",
  crossOriginIsolated: true,
  path: "/nightwatch-test.sqlite3",
  note: "test harness pretending to be OPFS",
};

export const bureau: Bureau = createBureau({ db, sqlite3, storage });

/** Keep generated cities small so the suite stays quick. */
const SCALE = 0.05;
export const calls: string[] = [];

export const dbWorker = {
  init: async () => storage,
  status: async () => bureau.status(),
  newCase: async (seed: number, onProgress?: (f: number, l: string) => void) =>
    bureau.newCase(seed, onProgress, SCALE),
  query: async (text: string) => bureau.query(text),
  tables: async () => bureau.tables(),
  hintCount: async () => bureau.hintCount(),
  revealHint: async (step: number, count?: boolean) => bureau.revealHint(step, count),
  setHintsUsed: async (used: number) => bureau.setHintsUsed(used),
  suspects: async (term: string) => bureau.suspects(term),
  accuse: async (culprit: number, mastermind: number | null) =>
    bureau.accuse(culprit, mastermind),
  saveNote: async (title: string, text: string) => bureau.saveNote(title, text),
  notes: async () => bureau.notes(),
  deleteNote: async (id: number) => bureau.deleteNote(id),
  history: async (limit?: number) => bureau.history(limit),
  closedCases: async () => bureau.closedCases(),
  exportDb: async () => bureau.exportDb(),
  projectRoom: async (room: string, events: PrecinctEvent[], notes: SharedNote[]) =>
    bureau.projectRoom(room, events, notes),
  precinctEvents: async (room: string, limit?: number) => bureau.precinctEvents(room, limit),
  saveRoomState: async (room: string, state: Uint8Array) => bureau.saveRoomState(room, state),
  loadRoomState: async (room: string) => bureau.loadRoomState(room),
};

// Record every call so tests can assert the UI talks to the worker as expected.
for (const key of Object.keys(dbWorker) as (keyof typeof dbWorker)[]) {
  const original = dbWorker[key] as (...args: unknown[]) => unknown;
  (dbWorker[key] as unknown) = (...args: unknown[]) => {
    calls.push(key);
    return original(...args);
  };
}

/** Comlink.proxy is a no-op when there is no thread boundary. */
export const proxy = <T>(value: T): T => value;
