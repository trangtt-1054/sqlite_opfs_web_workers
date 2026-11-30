import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { createBureau } from "./src/db/bureau.ts";
import { readFileSync } from "node:fs";

const sqlite3 = await sqlite3InitModule();
const db = new sqlite3.oo1.DB(":memory:");
const bureau = createBureau({
  db, sqlite3,
  storage: { mode: "memory", crossOriginIsolated: false, path: "/q.sqlite3", note: "qcheck" },
});
const t0 = Date.now();
const made = bureau.newCase(40817, undefined, 1);
console.log(`generated ${made.stats.rowCount} rows in ${Date.now() - t0} ms`);
console.log(`victim: ${made.briefing.victim} · ${made.briefing.venue}\n`);

const QUERIES: [string, string][] = JSON.parse(readFileSync(process.argv[2], "utf8"));
for (const [label, sql] of QUERIES) {
  const r = bureau.query(sql);
  if (r.error) {
    console.log(`FAIL ${label}\n   ERROR: ${r.error}\n`);
  } else {
    console.log(`OK   ${label} — ${r.rows.length} rows · ${r.elapsedMs.toFixed(1)} ms${r.truncated ? " (truncated)" : ""}`);
    console.log(`     cols: ${r.columns.join(", ")}`);
    if (r.rows[0]) console.log(`     row0: ${JSON.stringify(r.rows[0]).slice(0, 180)}`);
    console.log();
  }
}
