import { DatabaseSync } from "node:sqlite";
import type { DbLike, SqlValue } from "../src/db/types.ts";

/** DbLike over node's built-in SQLite, for tests that don't need the WASM build. */
export function adaptNode(db: DatabaseSync): DbLike {
  return {
    exec: (sql) => db.exec(sql),
    run: (sql, params = []) => void db.prepare(sql).run(...(params as never[])),
    all: <T>(sql: string, params: SqlValue[] = []) =>
      db.prepare(sql).all(...(params as never[])) as T[],
    one: <T>(sql: string, params: SqlValue[] = []) =>
      db.prepare(sql).get(...(params as never[])) as T | undefined,
    prepare: (sql) => {
      const stmt = db.prepare(sql);
      return { run: (params) => void stmt.run(...(params as never[])), finalize: () => {} };
    },
  };
}
