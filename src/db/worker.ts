/// <reference lib="webworker" />
import * as Comlink from "comlink";
import sqlite3InitModule, { type Database, type Sqlite3Static } from "@sqlite.org/sqlite-wasm";
import type { CaseBriefing, PrecinctEvent, SharedNote, StorageInfo } from "./types.ts";
import { createBureau, type Bureau } from "./bureau.ts";
import type { IntegrityCheck } from "../game/generate.ts";

/**
 * One evidence room per detective.
 *
 * The synchronous OPFS VFS takes an *exclusive* sync access handle on its file,
 * and the access-handle pool claims its directory by name. Two windows sharing
 * either would leave the second on the memory rung. Precinct mode runs four
 * windows on one laptop, so the detective's id goes into both names.
 */
const dbPath = (detective: string) => `/nightwatch-${detective}.sqlite3`;
const poolName = (detective: string) => `nightwatch-sahpool-${detective}`;

let bureau: Bureau | null = null;
let storage: StorageInfo | null = null;

/**
 * Picks the best available storage, in order of preference. The article's
 * point in one function: SQLite wants a real file and synchronous I/O, which
 * only a worker may have.
 */
async function open(
  sqlite3: Sqlite3Static,
  detective: string,
): Promise<{ db: Database; storage: StorageInfo }> {
  const isolated = typeof crossOriginIsolated === "boolean" ? crossOriginIsolated : false;
  const path = dbPath(detective);

  // Preferred: the synchronous OPFS VFS. It needs SharedArrayBuffer + Atomics,
  // which browsers only grant to cross-origin-isolated contexts.
  if (sqlite3.capi.sqlite3_vfs_find("opfs")) {
    try {
      return {
        db: new sqlite3.oo1.OpfsDb(path),
        storage: {
          mode: "opfs",
          crossOriginIsolated: isolated,
          path,
          note: "Synchronous OPFS VFS. Your case file is a real SQLite database on disk.",
        },
      };
    } catch (error) {
      // Most likely another tab is holding the sync access handle on the file.
      // Fall through rather than dying: the pool VFS or memory will still play.
      console.warn("[nightwatch] OPFS VFS unavailable, falling back", error);
    }
  }

  // Second best: the access-handle pool VFS. Still OPFS-backed and still
  // persistent, but it needs no cross-origin isolation — useful on hosts that
  // will not set COOP/COEP headers.
  try {
    const pool = await sqlite3.installOpfsSAHPoolVfs({
      name: poolName(detective),
      initialCapacity: 6,
    });
    return {
      db: new pool.OpfsSAHPoolDb(path),
      storage: {
        mode: "opfs-sahpool",
        crossOriginIsolated: isolated,
        path,
        note: "OPFS access-handle pool (no SharedArrayBuffer needed). Still persistent.",
      },
    };
  } catch {
    // Last resort: run in RAM so the game is playable, and say so plainly.
    return {
      db: new sqlite3.oo1.DB(path, "ct"),
      storage: {
        mode: "memory",
        crossOriginIsolated: isolated,
        path,
        note: "OPFS unavailable — transient in-memory database. This case dies with the tab.",
      },
    };
  }
}

function open_or_throw(): Bureau {
  if (!bureau) throw new Error("Call init() first");
  return bureau;
}

const api = {
  async init(detective = "solo"): Promise<StorageInfo> {
    if (!storage) {
      const sqlite3 = await sqlite3InitModule();
      const opened = await open(sqlite3, detective);
      storage = opened.storage;
      bureau = createBureau({ db: opened.db, sqlite3, storage });
    }
    return storage;
  },

  status: () => open_or_throw().status(),

  newCase: (
    seed: number,
    onProgress?: (fraction: number, label: string) => void,
  ): { briefing: CaseBriefing; stats: ReturnType<Bureau["status"]>["stats"]; checks: IntegrityCheck[] } =>
    open_or_throw().newCase(seed, onProgress),

  query: (text: string) => open_or_throw().query(text),
  tables: () => open_or_throw().tables(),
  hintCount: () => open_or_throw().hintCount(),
  revealHint: (step: number, count?: boolean) => open_or_throw().revealHint(step, count),
  setHintsUsed: (used: number) => open_or_throw().setHintsUsed(used),
  suspects: (term: string) => open_or_throw().suspects(term),
  accuse: (culpritId: number, mastermindId: number | null) =>
    open_or_throw().accuse(culpritId, mastermindId),
  saveNote: (title: string, text: string) => open_or_throw().saveNote(title, text),
  notes: () => open_or_throw().notes(),
  deleteNote: (id: number) => open_or_throw().deleteNote(id),
  history: (limit?: number) => open_or_throw().history(limit),
  closedCases: () => open_or_throw().closedCases(),
  exportDb: () => open_or_throw().exportDb(),

  // Precinct mode. The Y.Doc stays on the main thread; only its projection and
  // its persisted update blob come down here.
  projectRoom: (room: string, events: PrecinctEvent[], notes: SharedNote[]) =>
    open_or_throw().projectRoom(room, events, notes),
  precinctEvents: (room: string, limit?: number) => open_or_throw().precinctEvents(room, limit),
  saveRoomState: (room: string, state: Uint8Array) => open_or_throw().saveRoomState(room, state),
  loadRoomState: (room: string) => open_or_throw().loadRoomState(room),
};

export type DbWorkerApi = typeof api;
Comlink.expose(api);
