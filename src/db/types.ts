/**
 * The narrow slice of SQLite that the case generator needs.
 *
 * The browser implements this over `sqlite3.oo1.DB` inside the worker; the
 * test suite implements it over node's built-in `node:sqlite`. Keeping the
 * generator behind this interface is what makes the clue chain testable
 * without a browser.
 */
export interface DbLike {
  /** Run one or more statements, no bindings, no results. */
  exec(sql: string): void;
  /** Run a single statement with positional bindings. */
  run(sql: string, params?: SqlValue[]): void;
  /** Rows as plain objects. */
  all<T = Row>(sql: string, params?: SqlValue[]): T[];
  /** First row, or undefined. */
  one<T = Row>(sql: string, params?: SqlValue[]): T | undefined;
  /** A reusable statement — the only way to insert 300k rows quickly. */
  prepare(sql: string): PreparedLike;
}

export interface PreparedLike {
  run(params: SqlValue[]): void;
  finalize(): void;
}

export type SqlValue = string | number | null;
export type Row = Record<string, SqlValue>;

export interface QueryResult {
  columns: string[];
  rows: SqlValue[][];
  elapsedMs: number;
  truncated: boolean;
}

export interface CaseBriefing {
  seed: number;
  caseNo: string;
  offense: string;
  venue: string;
  district: string;
  occurredOn: string;
  summary: string;
  victim: string;
}

export interface CaseStats {
  seed: number;
  startedAt: string;
  solvedAt: string | null;
  accusations: number;
  queriesRun: number;
  hintsUsed: number;
  rowCount: number;
  generatedMs: number;
}

export interface Verdict {
  correctCulprit: boolean;
  correctMastermind: boolean;
  solved: boolean;
  culpritName?: string;
  mastermindName?: string;
  epilogue?: string;
}

export interface StorageInfo {
  /** "opfs" = synchronous VFS, "opfs-sahpool" = pooled fallback, "memory" = transient. */
  mode: "opfs" | "opfs-sahpool" | "memory";
  crossOriginIsolated: boolean;
  /** The OPFS path this window claimed — one file per detective. */
  path: string;
  note: string;
}

export interface TableInfo {
  name: string;
  rows: number;
  columns: { name: string; type: string }[];
}

// ------------------------------------------------------------- precinct mode
//
// The shapes that cross the Comlink bridge when the UI projects its Y.Doc down
// into SQLite. They are declared here, and not next to the CRDT, so that the
// worker bundle never pulls in Yjs — the worker stays SQLite and nothing else.

export type EventKind =
  | "join"
  | "leave"
  | "case"
  | "query"
  | "note"
  | "hint"
  | "accusation"
  | "solved";

export interface PrecinctEvent {
  /** The CRDT's id, which is what makes re-projecting an event idempotent. */
  id: string;
  at: string;
  detective: string;
  detectiveName: string;
  kind: EventKind;
  detail: string;
}

export interface SharedNote {
  id: string;
  title: string;
  sql: string;
  author: string;
  authorName: string;
  createdAt: string;
}
