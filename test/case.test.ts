/**
 * Generates cases across many seeds and has the robot detective (test/solve.ts)
 * close each one, using node's built-in SQLite so it runs in milliseconds.
 *
 * The browser runs the same generator module against sqlite-wasm; see
 * test/bureau.test.ts for that. If the clue chain is ambiguous for some seed,
 * this fails long before a player hits it.
 *
 *   npm run test:case
 */
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { generateCase } from "../src/game/generate.ts";
import { deobfuscate, obfuscate } from "../src/game/obfuscate.ts";
import { PLAYER_SQL } from "../src/game/schema.ts";
import { adaptNode } from "./node-sqlite.ts";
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

test("obfuscation round-trips", () => {
  const text = "The auditor, 12 Marlowe Lane — £60,000 «consultancy»";
  assert.equal(deobfuscate(obfuscate(text, 4711), 4711), text);
  assert.notEqual(obfuscate(text, 4711), text);
  assert.notEqual(obfuscate(text, 4711), obfuscate(text, 4712));
});

// A handful of seeds at low volume (fast), plus one at full volume.
const SEEDS = [10000, 12345, 31337, 40817, 55555, 61234, 77777, 88888, 90210, 99999];

for (const seed of SEEDS) {
  const scale = seed === 40817 ? 1 : 0.08;
  const db = new DatabaseSync(":memory:");
  const sql = adaptNode(db);
  const started = Date.now();
  const generated = generateCase(sql, { seed, scale });
  sql.exec(PLAYER_SQL);
  const took = Date.now() - started;

  const culpritId = Number(
    deobfuscate(
      sql.one<{ culprit_token: string }>("SELECT culprit_token FROM case_solution")!.culprit_token,
      seed,
    ),
  );
  const mastermindId = Number(
    deobfuscate(
      sql.one<{ mastermind_token: string }>("SELECT mastermind_token FROM case_solution")!
        .mastermind_token,
      seed,
    ),
  );
  const found = investigate(sql);

  console.log(
    `\nseed ${seed} (scale ${scale}) — ${generated.rowCount.toLocaleString()} rows in ${took}ms` +
      `, fts=${generated.ftsAvailable}`,
  );

  test("every integrity check resolves to exactly one person", () => {
    for (const check of generated.checks) {
      assert.equal(
        check.found,
        check.expected,
        `${check.label}: found ${check.found}\n${check.sql}`,
      );
    }
  });

  test("the briefing names a victim, a venue and exactly one homicide", () => {
    assert.ok(generated.briefing.victim.length > 3);
    assert.ok(generated.briefing.venue.length > 3);
    assert.equal(
      sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM case_files WHERE offense = 'homicide'")?.n,
      1,
    );
    assert.ok(
      sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM case_files")!.n > 1,
      "the drawer should hold other files too",
    );
  });

  test("the case is closable from public evidence alone", () => {
    assert.ok(!found.failedAt, `investigation stalled: ${found.failedAt}`);
    assert.equal(found.witness1Matches, 1, "witness one is not uniquely described");
    assert.equal(found.witness2Matches, 1, "witness two is not uniquely described");
    assert.equal(found.culpritId, culpritId, "the evidence points at the wrong man");
    assert.equal(found.mastermindId, mastermindId, "the money points at the wrong man");
  });

  test("neither half-fact alone gives the answer away", () => {
    assert.ok(found.cardOnlyMatches >= 4, `card prefix alone matched ${found.cardOnlyMatches}`);
    assert.ok(found.plateOnlyMatches >= 4, `car alone matched ${found.plateOnlyMatches}`);
  });

  test("the culprit leaves a corroborating trail", () => {
    const crimeDay = sql.one<{ d: string }>(
      "SELECT date(occurred_on) AS d FROM case_files WHERE offense = 'homicide'",
    )!.d;
    const seen = sql.one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM cctv_sightings WHERE person_id = ? AND date(seen_at) = ?",
      [culpritId, crimeDay],
    )!.n;
    assert.ok(seen >= 1, "culprit never appears on camera on the night");
    const paid = sql.one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM bank_transfers WHERE to_person = ? AND memo = 'consultancy'",
      [culpritId],
    )!.n;
    assert.equal(paid, 2, "the two payments are missing");
    const bought = sql.one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM purchases WHERE person_id = ? AND price_pence > 500",
      [culpritId],
    )!.n;
    assert.ok(bought >= 1, "the culprit never bought his tools");
  });

  if (generated.ftsAvailable) {
    test("full-text search finds the motive in the press archive", () => {
      const victim = sql.one<{ name: string }>(
        `SELECT p.name FROM case_files c JOIN people p ON p.id = c.victim_id
          WHERE c.offense = 'homicide'`,
      )!.name;
      const surname = victim.split(" ").pop()!;
      const hits = sql.all<{ headline: string; body: string }>(
        `SELECT headline, body FROM press_archive
          WHERE id IN (SELECT rowid FROM press_fts WHERE press_fts MATCH ?)`,
        [surname],
      );
      assert.ok(hits.length >= 1, `no press coverage mentions ${surname}`);
      const mastermind = sql.one<{ name: string }>("SELECT name FROM people WHERE id = ?", [
        mastermindId,
      ])!.name;
      assert.ok(
        hits.some((h) => h.body.includes(mastermind)),
        "the motive article never names the paymaster",
      );
    });
  }

  test("hints decode, and reading the table raw spoils nothing", () => {
    const hints = sql.all<{ step: number; payload: string }>(
      "SELECT step, payload FROM case_hints ORDER BY step",
    );
    assert.ok(hints.length >= 4);
    for (const hint of hints) {
      assert.ok(deobfuscate(hint.payload, seed).length > 20, `hint ${hint.step} decoded to nothing`);
      assert.ok(!/[A-Za-z]{4} [A-Za-z]{4}/.test(hint.payload), "hint stored in the clear");
    }
  });

  test("the epilogue names both men", () => {
    const epilogue = deobfuscate(
      sql.one<{ epilogue_token: string }>("SELECT epilogue_token FROM case_solution")!
        .epilogue_token,
      seed,
    );
    for (const id of [culpritId, mastermindId]) {
      const person = sql.one<{ name: string }>("SELECT name FROM people WHERE id = ?", [id])!;
      assert.ok(epilogue.includes(person.name), `epilogue omits ${person.name}`);
    }
  });

  test("player tables survive a regenerated case", () => {
    sql.run("INSERT INTO notebook (title, sql, created_at) VALUES (?, ?, ?)", [
      "t",
      "SELECT 1",
      "now",
    ]);
    generateCase(sql, { seed: seed + 1, scale: 0.05 });
    assert.equal(
      sql.one<{ n: number }>("SELECT COUNT(*) AS n FROM notebook")!.n,
      1,
      "regenerating the case wiped the notebook",
    );
  });

  db.close();
}

console.log(
  failures ? `\n\x1b[31m${failures} failing\x1b[0m\n` : `\n\x1b[32mall checks passed\x1b[0m\n`,
);
process.exit(failures ? 1 : 0);
