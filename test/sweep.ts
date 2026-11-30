/**
 * Brute-force confidence check: generate a lot of cases and have the robot
 * detective close every one of them.
 *
 *   npm run test:sweep      (or: node --no-warnings test/sweep.ts 1000)
 */
import { DatabaseSync } from "node:sqlite";
import { generateCase } from "../src/game/generate.ts";
import { deobfuscate } from "../src/game/obfuscate.ts";
import { adaptNode } from "./node-sqlite.ts";
import { investigate } from "./solve.ts";

const count = Number(process.argv[2] ?? 200);
let bad = 0;
let repairs = 0;
const started = Date.now();

for (let i = 0; i < count; i++) {
  const seed = 10000 + Math.floor((i * 90000) / count);
  const db = new DatabaseSync(":memory:");
  const sql = adaptNode(db);
  const result = generateCase(sql, { seed, scale: 0.06 });
  for (const check of result.checks) {
    repairs += check.repaired;
    if (check.found !== check.expected) {
      bad++;
      console.log(`seed ${seed}: ${check.label} → found ${check.found}`);
    }
  }

  // And actually solve it, the way a player would.
  const solved = investigate(sql);
  const culprit = Number(
    deobfuscate(
      sql.one<{ culprit_token: string }>("SELECT culprit_token FROM case_solution")!.culprit_token,
      seed,
    ),
  );
  if (solved.failedAt) {
    bad++;
    console.log(`seed ${seed}: unsolvable — ${solved.failedAt}`);
  } else if (solved.culpritId !== culprit) {
    bad++;
    console.log(`seed ${seed}: evidence points at ${solved.culpritId}, not ${culprit}`);
  }
  db.close();
  if (i % 50 === 0) process.stdout.write(`${i}… `);
}

console.log(
  `\n${count} cases in ${((Date.now() - started) / 1000).toFixed(1)}s — ` +
    `${repairs} coincidences repaired, ${bad} ambiguous`,
);
process.exit(bad ? 1 : 0);
