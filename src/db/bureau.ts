import type {
  Database, Sqlite3Static, SqlValue as WasmValue,
} from "@sqlite.org/sqlite-wasm";
import type {
  CaseBriefing, CaseStats, DbLike, PrecinctEvent, QueryResult, Row, SharedNote, SqlValue,
  StorageInfo, TableInfo, Verdict,
} from "./types.ts";
import {
  HIDDEN_TABLES, NOTEBOOK_COLUMNS, NOTEBOOK_SHARED_INDEX, PLAYER_SQL, SCHEMA_VERSION,
} from "../game/schema.ts";
import { generateCase, type IntegrityCheck } from "../game/generate.ts";
import { deobfuscate } from "../game/obfuscate.ts";

const MAX_RESULT_ROWS = 500;
const QUERY_LOG_LIMIT = 300;

export type QueryOutcome = QueryResult & { changes?: number; error?: string };

/**
 * Everything the game does to the database, in one object.
 *
 * It knows nothing about workers or Comlink, which is what lets the test suite
 * drive the real thing under node with an in-memory database.
 */
export interface Bureau {
  status(): {
    storage: StorageInfo;
    briefing: CaseBriefing | null;
    stats: CaseStats | null;
    sqliteVersion: string;
  };
  newCase(
    seed: number,
    onProgress?: (fraction: number, label: string) => void,
    scale?: number,
  ): { briefing: CaseBriefing; stats: CaseStats; checks: IntegrityCheck[] };
  query(text: string): QueryOutcome;
  tables(): TableInfo[];
  hintCount(): number;
  /**
   * @param count  false when the room's Y.Map owns the tally — see
   *               `setHintsUsed`. A number in `progress` is last-write-wins and
   *               would lose a hint when two detectives ask at once.
   */
  revealHint(step: number, count?: boolean): { step: number; text: string; hintsUsed: number };
  setHintsUsed(used: number): void;
  suspects(term: string): Row[];
  accuse(culpritId: number, mastermindId: number | null): Verdict;
  saveNote(title: string, text: string): Row[];
  notes(): Row[];
  deleteNote(id: number): Row[];
  history(limit?: number): Row[];
  closedCases(): Row[];
  exportDb(): Uint8Array;

  // ----------------------------------------------------------- precinct mode
  /** Writes the room's activity feed and note board into queryable tables. */
  projectRoom(room: string, events: PrecinctEvent[], notes: SharedNote[]): void;
  precinctEvents(room: string, limit?: number): Row[];
  /** The room's Y.Doc, as a Yjs update blob, kept beside the evidence. */
  saveRoomState(room: string, state: Uint8Array): void;
  loadRoomState(room: string): Uint8Array | null;
}

/** Adapts the oo1 API to the narrow interface the generator is written against. */
export function adapt(handle: Database): DbLike {
  return {
    exec: (text) => void handle.exec(text),
    run: (text, params) =>
      void (params?.length ? handle.exec({ sql: text, bind: params }) : handle.exec(text)),
    all: <T>(text: string, params?: SqlValue[]) =>
      handle.exec({
        sql: text,
        ...(params?.length ? { bind: params } : {}),
        rowMode: "object",
        returnValue: "resultRows",
      }) as T[],
    one: <T>(text: string, params?: SqlValue[]) => {
      const rows = handle.exec({
        sql: text,
        ...(params?.length ? { bind: params } : {}),
        rowMode: "object",
        returnValue: "resultRows",
      }) as T[];
      return rows[0];
    },
    prepare: (text) => {
      const stmt = handle.prepare(text);
      return {
        run: (params) => void stmt.bind(params).stepReset(),
        finalize: () => void stmt.finalize(),
      };
    },
  };
}

export function createBureau(options: {
  db: Database;
  sqlite3: Sqlite3Static;
  storage: StorageInfo;
}): Bureau {
  const { db, sqlite3, storage } = options;
  const sql = adapt(db);
  sql.exec(PLAYER_SQL);

  // A notebook written by an older build predates precinct mode. Adding the
  // columns beats dropping the table: those are the player's own notes.
  const notebookColumns = new Set(
    sql.all<{ name: string }>("PRAGMA table_info(notebook)").map((c) => c.name),
  );
  for (const column of NOTEBOOK_COLUMNS) {
    if (!notebookColumns.has(column.name)) sql.exec(column.ddl);
  }
  sql.exec(NOTEBOOK_SHARED_INDEX);

  // ------------------------------------------------------------- progress KV

  const setMeta = (key: string, value: string | number) =>
    sql.run(
      "INSERT INTO progress (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
      [key, String(value)],
    );

  const getMeta = (key: string): string | null =>
    sql.one<{ v: string }>("SELECT v FROM progress WHERE k = ?", [key])?.v ?? null;

  const bumpMeta = (key: string, by = 1): number => {
    const next = Number(getMeta(key) ?? 0) + by;
    setMeta(key, next);
    return next;
  };

  const tableExists = (name: string): boolean =>
    Boolean(sql.one("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?", [name]));

  const currentStats = (): CaseStats | null => {
    const seed = getMeta("seed");
    if (!seed) return null;
    if (Number(getMeta("schema_version") ?? 0) !== SCHEMA_VERSION) return null;
    return {
      seed: Number(seed),
      startedAt: getMeta("started_at") ?? "",
      solvedAt: getMeta("solved_at"),
      accusations: Number(getMeta("accusations") ?? 0),
      queriesRun: Number(getMeta("queries_run") ?? 0),
      hintsUsed: Number(getMeta("hints_used") ?? 0),
      rowCount: Number(getMeta("row_count") ?? 0),
      generatedMs: Number(getMeta("generated_ms") ?? 0),
    };
  };

  const currentBriefing = (): CaseBriefing | null => {
    if (!tableExists("case_files")) return null;
    // A case written by an older build may not match these columns; a missing
    // briefing simply means "generate a fresh one".
    try {
      return readBriefing();
    } catch (error) {
      console.warn("[nightwatch] could not read the stored case file", error);
      return null;
    }
  };

  const readBriefing = (): CaseBriefing | null => {
    const row = sql.one<Row>(
      `SELECT c.case_no, c.offense, c.occurred_on, c.venue, c.summary,
              d.name AS district, p.name AS victim
         FROM case_files c
         JOIN districts d ON d.id = c.district_id
         JOIN people p ON p.id = c.victim_id
        WHERE c.offense = 'homicide'
        ORDER BY c.id LIMIT 1`,
    );
    if (!row) return null;
    return {
      seed: Number(getMeta("seed") ?? 0),
      caseNo: String(row.case_no),
      offense: String(row.offense),
      venue: String(row.venue),
      district: String(row.district),
      occurredOn: String(row.occurred_on),
      summary: String(row.summary),
      victim: String(row.victim),
    };
  };

  const logQuery = (text: string, ms: number, rows: number, ok: boolean): void => {
    if (!tableExists("query_log")) return;
    sql.run("INSERT INTO query_log (ran_at, seed, sql, ms, rows, ok) VALUES (?, ?, ?, ?, ?, ?)", [
      new Date().toISOString(),
      Number(getMeta("seed") ?? 0),
      text.slice(0, 4000),
      Number(ms.toFixed(2)),
      rows,
      ok ? 1 : 0,
    ]);
    sql.run("DELETE FROM query_log WHERE id <= (SELECT MAX(id) - ? FROM query_log)", [
      QUERY_LOG_LIMIT,
    ]);
    if (getMeta("seed")) bumpMeta("queries_run");
  };

  const nameOf = (id: number) =>
    String(sql.one<Row>("SELECT name FROM people WHERE id = ?", [id])?.name ?? "?");

  const bureau: Bureau = {
    status: () => ({
      storage,
      briefing: currentBriefing(),
      stats: currentStats(),
      sqliteVersion: sqlite3.version.libVersion,
    }),

    /** Builds a whole city. Blocking, heavy, and invisible to the main thread. */
    newCase(seed, onProgress, scale) {
      const started = Date.now();
      setMeta("schema_version", SCHEMA_VERSION);
      const result = generateCase(sql, {
        seed,
        scale,
        onProgress: (fraction, label) => void onProgress?.(fraction, label),
      });
      const elapsed = Date.now() - started;

      setMeta("seed", seed);
      setMeta("started_at", new Date().toISOString());
      setMeta("accusations", 0);
      setMeta("queries_run", 0);
      setMeta("hints_used", 0);
      setMeta("row_count", result.rowCount);
      setMeta("generated_ms", elapsed);
      setMeta("fts", result.ftsAvailable ? "1" : "0");
      sql.run("DELETE FROM progress WHERE k = 'solved_at'");
      sql.run("DELETE FROM query_log WHERE seed = ?", [seed]);

      return { briefing: result.briefing, stats: currentStats()!, checks: result.checks };
    },

    /** Runs whatever the detective typed. Results are capped so a stray
     *  `SELECT * FROM cctv_sightings` can't wedge the message channel. */
    query(text) {
      const columns: string[] = [];
      const rows: SqlValue[][] = [];
      let truncated = false;
      const started = Date.now();

      try {
        db.exec(text, {
          rowMode: "array",
          columnNames: columns,
          callback: (row: WasmValue[]): void | false => {
            if (rows.length >= MAX_RESULT_ROWS) {
              truncated = true;
              return false; // tells sqlite to stop walking the result set
            }
            rows.push(row.map(displayable));
          },
        });
      } catch (error) {
        const elapsedMs = Date.now() - started;
        logQuery(text, elapsedMs, 0, false);
        return {
          columns: [],
          rows: [],
          elapsedMs,
          truncated: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }

      const elapsedMs = Date.now() - started;
      logQuery(text, elapsedMs, rows.length, true);
      const changes = columns.length === 0 ? Number(db.changes(false, false)) : undefined;
      return { columns, rows, elapsedMs, truncated, changes };
    },

    tables() {
      const names = sql
        .all<{ name: string }>(
          `SELECT name FROM sqlite_master
            WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%'
            ORDER BY name`,
        )
        .map((r) => r.name)
        .filter((name) => !HIDDEN_TABLES.has(name));

      return names.map((name) => ({
        name,
        rows: Number(sql.one<{ n: number }>(`SELECT COUNT(*) AS n FROM "${name}"`)?.n ?? 0),
        columns: sql
          .all<{ name: string; type: string }>(`PRAGMA table_info("${name}")`)
          .map((c) => ({ name: c.name, type: c.type || "ANY" })),
      }));
    },

    hintCount: () =>
      Number(sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM case_hints")?.n ?? 0),

    revealHint(step, count = true) {
      const row = sql.one<{ payload: string }>("SELECT payload FROM case_hints WHERE step = ?", [
        step,
      ]);
      if (!row) throw new Error(`No hint ${step}`);
      const already = Number(getMeta("hints_used") ?? 0);
      const hintsUsed =
        count && step > already ? bumpMeta("hints_used", step - already) : already;
      return { step, text: deobfuscate(row.payload, Number(getMeta("seed") ?? 0)), hintsUsed };
    },

    /** The room derived this from the size of its hint set; just record it. */
    setHintsUsed(used) {
      setMeta("hints_used", used);
    },

    suspects: (term) =>
      sql.all<Row>(
        `SELECT p.id, p.name, p.occupation, d.name AS district
           FROM people p
           JOIN addresses a ON a.id = p.address_id
           JOIN streets s ON s.id = a.street_id
           JOIN districts d ON d.id = s.district_id
          WHERE p.name LIKE ? ORDER BY p.name LIMIT 8`,
        [`%${term}%`],
      ),

    accuse(culpritId, mastermindId) {
      const seed = Number(getMeta("seed") ?? 0);
      const row = sql.one<{
        culprit_token: string;
        mastermind_token: string;
        epilogue_token: string;
      }>("SELECT culprit_token, mastermind_token, epilogue_token FROM case_solution WHERE id = 1");
      if (!row) throw new Error("No case loaded");

      const trueCulprit = Number(deobfuscate(row.culprit_token, seed));
      const trueMastermind = Number(deobfuscate(row.mastermind_token, seed));
      const accusations = bumpMeta("accusations");

      const correctCulprit = culpritId === trueCulprit;
      const correctMastermind = mastermindId === trueMastermind;
      if (!(correctCulprit && correctMastermind)) {
        return { correctCulprit, correctMastermind, solved: false };
      }

      setMeta("solved_at", new Date().toISOString());
      const hintsUsed = Number(getMeta("hints_used") ?? 0);
      const queriesRun = Number(getMeta("queries_run") ?? 0);
      sql.run(
        `INSERT INTO closed_cases (seed, closed_at, accusations, hints_used, queries_run, full_marks)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(seed) DO UPDATE SET closed_at = excluded.closed_at`,
        [
          seed,
          new Date().toISOString(),
          accusations,
          hintsUsed,
          queriesRun,
          accusations === 1 && hintsUsed === 0 ? 1 : 0,
        ],
      );

      return {
        correctCulprit,
        correctMastermind,
        solved: true,
        culpritName: nameOf(trueCulprit),
        mastermindName: nameOf(trueMastermind),
        epilogue: deobfuscate(row.epilogue_token, seed),
      };
    },

    saveNote(title, text) {
      sql.run("INSERT INTO notebook (title, sql, created_at) VALUES (?, ?, ?)", [
        title,
        text,
        new Date().toISOString(),
      ]);
      return bureau.notes();
    },

    notes: () =>
      sql.all<Row>(
        `SELECT id, title, sql, created_at, shared_id, room, author
           FROM notebook ORDER BY id DESC`,
      ),

    deleteNote(id) {
      sql.run("DELETE FROM notebook WHERE id = ?", [id]);
      return bureau.notes();
    },

    history: (limit = 25) =>
      sql.all<Row>("SELECT id, sql, ms, rows, ok, ran_at FROM query_log ORDER BY id DESC LIMIT ?", [
        limit,
      ]),

    closedCases: () =>
      sql.all<Row>("SELECT * FROM closed_cases ORDER BY closed_at DESC LIMIT 20"),

    /** Hand the whole case file over as a .sqlite3 you can open in any tool. */
    exportDb: () => sqlite3.capi.sqlite3_js_db_export(db.pointer!),

    // --------------------------------------------------------- precinct mode

    /**
     * Projects the room's CRDT state into SQL. One direction only: the Y.Doc is
     * the truth and these rows are a read model, so the whole thing is written
     * as upserts keyed on the CRDT's own ids and can be replayed at any time.
     */
    projectRoom(room, events, notes) {
      sql.exec("BEGIN");
      try {
        for (const event of events) {
          sql.run(
            `INSERT INTO precinct_events (id, room, at, detective, who, kind, detail)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO NOTHING`,
            [event.id, room, event.at, event.detective, event.detectiveName, event.kind, event.detail],
          );
        }

        for (const note of notes) {
          sql.run(
            // The conflict target repeats the partial index's WHERE clause —
            // without it SQLite will not match a partial unique index at all.
            `INSERT INTO notebook (title, sql, created_at, shared_id, room, author)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(shared_id) WHERE shared_id IS NOT NULL DO UPDATE SET
               title = excluded.title, sql = excluded.sql, author = excluded.author`,
            [note.title, note.sql, note.createdAt, note.id, room, note.authorName],
          );
        }

        // A note taken off the board comes off every detective's notebook too;
        // private notes (shared_id IS NULL) are never touched. An empty board
        // drops the NOT IN entirely — `NOT IN ()` would have to be written as
        // `NOT IN (NULL)`, which is NULL, which deletes nothing.
        const keep = notes.map((n) => n.id);
        sql.run(
          `DELETE FROM notebook WHERE room = ? AND shared_id IS NOT NULL` +
            (keep.length ? ` AND shared_id NOT IN (${keep.map(() => "?").join(",")})` : ""),
          [room, ...keep],
        );
        sql.exec("COMMIT");
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    },

    precinctEvents: (room, limit = 40) =>
      sql.all<Row>(
        `SELECT id, at, detective, who, kind, detail FROM precinct_events
          WHERE room = ? ORDER BY at DESC, rowid DESC LIMIT ?`,
        [room, limit],
      ),

    saveRoomState(room, state) {
      // Blobs do not fit SqlValue, so this one goes straight at the handle.
      db.exec({
        sql: `INSERT INTO precinct_doc (room, state, saved_at) VALUES (?, ?, ?)
              ON CONFLICT(room) DO UPDATE SET state = excluded.state, saved_at = excluded.saved_at`,
        bind: [room, state, new Date().toISOString()],
      });
    },

    loadRoomState(room) {
      const rows = db.exec({
        sql: "SELECT state FROM precinct_doc WHERE room = ?",
        bind: [room],
        rowMode: "array",
        returnValue: "resultRows",
      }) as WasmValue[][];
      const blob = rows[0]?.[0];
      // A copy: the caller postMessages this across a thread boundary.
      return blob instanceof Uint8Array ? blob.slice() : null;
    },
  };

  return bureau;
}

/** Not everything SQLite can return survives a postMessage in a useful shape. */
function displayable(value: WasmValue): SqlValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" || typeof value === "number") return value;
  return `«blob, ${value.byteLength} bytes»`;
}
