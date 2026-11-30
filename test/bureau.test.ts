/**
 * Drives the worker's actual logic against the actual SQLite WASM build — the
 * same `@sqlite.org/sqlite-wasm` package the browser loads, running here on
 * node with an in-memory database.
 *
 * What this covers that the browser would: the oo1 adapter (exec/prepare/bind/
 * stepReset/columnNames/callback), FTS5 in the WASM build, the result cap, the
 * hint and accusation bookkeeping, and the export. What it cannot cover: OPFS
 * itself, Comlink's postMessage bridge, and the DOM.
 *
 *   npm run test:wasm
 */
import assert from "node:assert/strict";
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { adapt, createBureau } from "../src/db/bureau.ts";
import { deobfuscate } from "../src/game/obfuscate.ts";
import { investigate } from "./solve.ts";

let failures = 0;
function test(name: string, fn: () => void): void {
  try {
    fn();
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } catch (error) {
    failures++;
    console.log(`  \x1b[31m✗\x1b[0m ${name}`);
    console.log(`    ${(error as Error).message.split("\n").join("\n    ")}`);
  }
}

const sqlite3 = await sqlite3InitModule();
console.log(`SQLite ${sqlite3.version.libVersion} (WASM build)\n`);

const db = new sqlite3.oo1.DB(":memory:");
const bureau = createBureau({
  db,
  sqlite3,
  storage: { mode: "memory", crossOriginIsolated: false,
    path: "/nightwatch-test.sqlite3", note: "test harness" },
});

// ---------------------------------------------------------------- generation

const SEED = 40817;
const progress: { fraction: number; label: string }[] = [];
const created = bureau.newCase(SEED, (fraction, label) => progress.push({ fraction, label }), 0.3);

test("a case is generated through the real WASM build", () => {
  assert.equal(created.stats.seed, SEED);
  assert.ok(created.stats.rowCount > 50_000, `only ${created.stats.rowCount} rows`);
  assert.ok(created.briefing.summary.includes("HALVARD PRECINCT"));
  assert.ok(created.briefing.victim.length > 3);
});

test("progress is reported monotonically from inside the worker", () => {
  assert.ok(progress.length >= 8, `only ${progress.length} progress callbacks`);
  const fractions = progress.map((p) => p.fraction);
  for (let i = 1; i < fractions.length; i++) {
    assert.ok(fractions[i] >= fractions[i - 1], `progress went backwards at ${i}`);
  }
  assert.equal(fractions.at(-1), 1);
  assert.ok(progress.some((p) => /CCTV/i.test(p.label)), "no CCTV phase reported");
});

test("every integrity check came out unambiguous", () => {
  for (const check of created.checks) {
    assert.equal(check.found, check.expected, `${check.label}: ${check.found}`);
  }
});

// ------------------------------------------------------------- schema browser

test("the schema browser hides the answer and shows the evidence", () => {
  const names = bureau.tables().map((t) => t.name);
  assert.ok(names.includes("people"));
  assert.ok(names.includes("cctv_sightings"));
  assert.ok(names.includes("notebook"), "player tables should be listed");
  assert.ok(!names.includes("case_solution"), "case_solution must stay hidden");
  assert.ok(!names.includes("case_hints"), "case_hints must stay hidden");
  assert.ok(!names.some((n) => n.includes("_fts")), `fts shadow tables leaked: ${names}`);
});

test("table metadata carries row counts and typed columns", () => {
  const people = bureau.tables().find((t) => t.name === "people")!;
  assert.ok(people.rows > 100, `people has ${people.rows} rows`);
  assert.deepEqual(
    people.columns.slice(0, 3).map((c) => c.name),
    ["id", "name", "birth_year"],
  );
  assert.ok(people.columns.every((c) => c.type.length > 0));
});

// -------------------------------------------------------------------- queries

test("a SELECT comes back with columns and rows", () => {
  const out = bureau.query("SELECT id, name FROM people ORDER BY id LIMIT 3");
  assert.deepEqual(out.columns, ["id", "name"]);
  assert.equal(out.rows.length, 3);
  assert.equal(typeof out.rows[0][0], "number");
  assert.equal(typeof out.rows[0][1], "string");
  assert.ok(!out.error);
});

test("a huge result is capped instead of wedging the bridge", () => {
  const out = bureau.query("SELECT * FROM cctv_sightings");
  assert.equal(out.rows.length, 500);
  assert.equal(out.truncated, true);
});

test("NULLs survive the trip as nulls", () => {
  const out = bureau.query("SELECT person_id FROM cctv_sightings WHERE person_id IS NULL LIMIT 1");
  assert.equal(out.rows.length, 1);
  assert.equal(out.rows[0][0], null);
});

test("blobs are described rather than shipped", () => {
  const out = bureau.query("SELECT randomblob(24) AS b");
  assert.match(String(out.rows[0][0]), /^«blob, 24 bytes»$/);
});

test("a broken query returns an error instead of throwing", () => {
  const out = bureau.query("SELECT * FROM witnesses_i_wish_existed");
  assert.ok(out.error, "expected an error message");
  assert.match(out.error, /no such table/i);
  assert.equal(out.rows.length, 0);
});

test("a write reports how much it changed", () => {
  const out = bureau.query("UPDATE people SET quirk = 'a gold tooth' WHERE id = 1");
  assert.deepEqual(out.columns, []);
  assert.equal(out.changes, 1);
});

test("FTS5 works in the WASM build", () => {
  const out = bureau.query(
    "SELECT rowid FROM interviews_fts WHERE interviews_fts MATCH 'kit AND bag'",
  );
  assert.ok(!out.error, out.error);
  assert.ok(out.rows.length >= 1, "no full-text hit on the witness statement");
});

test("window functions and CTEs work (this is a real SQLite, not a shim)", () => {
  const out = bureau.query(`
    WITH busiest AS (
      SELECT station_id, COUNT(*) AS taps,
             RANK() OVER (ORDER BY COUNT(*) DESC) AS place
        FROM transit_taps GROUP BY station_id
    )
    SELECT s.name, b.taps, b.place FROM busiest b
      JOIN stations s ON s.id = b.station_id WHERE b.place <= 3 ORDER BY b.place`);
  assert.ok(!out.error, out.error);
  assert.equal(out.rows.length, 3);
});

test("queries are logged and counted", () => {
  const before = bureau.status().stats!.queriesRun;
  bureau.query("SELECT 1");
  const after = bureau.status().stats!;
  assert.equal(after.queriesRun, before + 1);
  assert.match(String(bureau.history(1)[0].sql), /SELECT 1/);
});

// ------------------------------------------------------------------ notebook

test("the notebook saves, lists and deletes", () => {
  const saved = bureau.saveNote("suspect shortlist", "SELECT * FROM people LIMIT 1");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].title, "suspect shortlist");
  const after = bureau.deleteNote(Number(saved[0].id));
  assert.equal(after.length, 0);
});

// --------------------------------------------------------------------- hints

test("hints decode in order and only charge you once", () => {
  assert.equal(bureau.hintCount(), 5);
  const first = bureau.revealHint(1);
  assert.match(first.text, /case_files/);
  assert.equal(first.hintsUsed, 1);
  assert.equal(bureau.revealHint(1).hintsUsed, 1, "re-reading a hint charged again");
  assert.equal(bureau.revealHint(3).hintsUsed, 3);
  assert.equal(bureau.status().stats!.hintsUsed, 3);
});

test("the hint table gives nothing away to a nosy player", () => {
  const out = bureau.query("SELECT payload FROM case_hints WHERE step = 1");
  assert.ok(!out.error, "the player may read the table…");
  assert.ok(!String(out.rows[0][0]).includes("case_files"), "…but it must be unreadable");
});

// ------------------------------------------------------------------ suspects

test("suspect lookup finds people by partial name", () => {
  const anyone = bureau.query("SELECT name FROM people LIMIT 1").rows[0][0] as string;
  const surname = anyone.split(" ")[1];
  const found = bureau.suspects(surname);
  assert.ok(found.length >= 1);
  assert.ok(found.every((row) => String(row.name).includes(surname)));
  assert.ok(found[0].district, "suspects should carry a district for the charge sheet");
  assert.ok(bureau.suspects("Zzzzz").length === 0);
});

// -------------------------------------------------- the full playthrough

const solution = investigate(adapt(db));

test("the robot detective closes the case from public evidence alone", () => {
  assert.ok(!solution.failedAt, `investigation stalled: ${solution.failedAt}`);
  assert.equal(solution.suspectIds.length, 1);
  assert.equal(solution.paymasterIds.length, 1);
  assert.ok(solution.cardOnlyMatches >= 4, `card prefix alone: ${solution.cardOnlyMatches}`);
  assert.ok(solution.plateOnlyMatches >= 4, `car alone: ${solution.plateOnlyMatches}`);
});

test("its answer matches the sealed solution", () => {
  const row = bureau.query("SELECT culprit_token, mastermind_token FROM case_solution").rows[0];
  assert.equal(Number(deobfuscate(String(row[0]), SEED)), solution.culpritId);
  assert.equal(Number(deobfuscate(String(row[1]), SEED)), solution.mastermindId);
});

test("a wrong charge is thrown out, with a hint of which half was wrong", () => {
  const wrongBoth = bureau.accuse(solution.culpritId! + 1, solution.mastermindId! + 1);
  assert.equal(wrongBoth.solved, false);
  assert.equal(wrongBoth.correctCulprit, false);
  assert.equal(wrongBoth.correctMastermind, false);
  assert.equal(wrongBoth.epilogue, undefined, "a failed charge must not leak the epilogue");

  const halfRight = bureau.accuse(solution.culpritId!, solution.mastermindId! + 1);
  assert.equal(halfRight.solved, false);
  assert.equal(halfRight.correctCulprit, true);
  assert.equal(halfRight.correctMastermind, false);
});

test("the right charge closes the case", () => {
  const verdict = bureau.accuse(solution.culpritId!, solution.mastermindId!);
  assert.equal(verdict.solved, true);
  assert.ok(verdict.culpritName && verdict.mastermindName);
  assert.ok(verdict.epilogue!.includes(verdict.culpritName!), "epilogue omits the culprit");
  assert.ok(verdict.epilogue!.includes(verdict.mastermindName!), "epilogue omits the paymaster");

  const stats = bureau.status().stats!;
  assert.ok(stats.solvedAt, "solved_at was not recorded");
  assert.equal(stats.accusations, 3);

  const closed = bureau.closedCases();
  assert.equal(closed.length, 1);
  assert.equal(Number(closed[0].seed), SEED);
  assert.equal(Number(closed[0].full_marks), 0, "hints were used — not full marks");
});

// --------------------------------------------------------------- persistence

test("the export is a file any SQLite tool can open", () => {
  const bytes = bureau.exportDb();
  assert.ok(bytes.byteLength > 100_000, `export is only ${bytes.byteLength} bytes`);
  assert.equal(new TextDecoder().decode(bytes.subarray(0, 15)), "SQLite format 3");
});

test("a new case keeps the notebook and the record", () => {
  bureau.saveNote("keep me", "SELECT 1");
  const next = bureau.newCase(SEED + 7, undefined, 0.1);
  assert.equal(next.stats.seed, SEED + 7);
  assert.equal(next.stats.hintsUsed, 0, "hint count should reset with a new case");
  assert.equal(bureau.notes().length, 1, "notebook was wiped");
  assert.equal(bureau.closedCases().length, 1, "record was wiped");
  assert.equal(bureau.status().stats!.solvedAt, null, "new case should not be pre-solved");
});

test("the new case is a different city, solvable on its own terms", () => {
  const second = investigate(adapt(db));
  assert.ok(!second.failedAt, `second case stalled: ${second.failedAt}`);
  assert.notEqual(second.culpritId, solution.culpritId);
});

db.close();
console.log(
  failures ? `\n\x1b[31m${failures} failing\x1b[0m\n` : `\n\x1b[32mall checks passed\x1b[0m\n`,
);
process.exit(failures ? 1 : 0);
