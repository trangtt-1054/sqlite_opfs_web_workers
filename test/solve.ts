/**
 * A robot detective.
 *
 * It solves a case using nothing but what a human player can see: the case
 * file, the two witness statements, the club rosters, the vehicle register,
 * the call log and the bank. It never looks at `case_solution`.
 *
 * If this cannot close a case, neither can a person — which makes it the real
 * test of the generator.
 */
import type { DbLike } from "../src/db/types.ts";

export interface Investigation {
  street1?: string;
  firstName?: string;
  street2?: string;
  witness1?: { id: number; transcript: string };
  witness2?: { id: number; transcript: string };
  witness1Matches: number;
  witness2Matches: number;
  gym?: string;
  cardPrefix?: string;
  plateFragment?: string;
  carColour?: string;
  /** How many people each half-fact matches on its own. */
  cardOnlyMatches: number;
  plateOnlyMatches: number;
  suspectIds: number[];
  paymasterIds: number[];
  culpritId?: number;
  mastermindId?: number;
  failedAt?: string;
}

export function investigate(sql: DbLike): Investigation {
  const out: Investigation = {
    witness1Matches: 0,
    witness2Matches: 0,
    cardOnlyMatches: 0,
    plateOnlyMatches: 0,
    suspectIds: [],
    paymasterIds: [],
  };

  // 1. The paperwork.
  const file = sql.one<{ summary: string }>(
    "SELECT summary FROM case_files WHERE offense = 'homicide'",
  );
  if (!file) return { ...out, failedAt: "no homicide in case_files" };

  out.street1 = /last house on ([^—]+) —/.exec(file.summary)?.[1].trim();
  out.firstName = /first name as (\w+)/.exec(file.summary)?.[1];
  out.street2 = /She lives somewhere on ([^.\n]+)\./.exec(file.summary)?.[1].trim();
  if (!out.street1 || !out.firstName || !out.street2) {
    return { ...out, failedAt: "could not read the witness descriptions" };
  }

  // 2. Trace the witnesses by where they live, then read their statements.
  const w1 = sql.all<{ id: number; transcript: string }>(
    `SELECT p.id, i.transcript FROM people p
       JOIN addresses a ON a.id = p.address_id
       JOIN streets s ON s.id = a.street_id
       JOIN interviews i ON i.person_id = p.id
      WHERE s.name = ?
        AND a.number = (SELECT MAX(number) FROM addresses x WHERE x.street_id = s.id)`,
    [out.street1],
  );
  const w2 = sql.all<{ id: number; transcript: string }>(
    `SELECT p.id, i.transcript FROM people p
       JOIN addresses a ON a.id = p.address_id
       JOIN streets s ON s.id = a.street_id
       JOIN interviews i ON i.person_id = p.id
      WHERE s.name = ? AND p.name LIKE ?`,
    [out.street2, `${out.firstName} %`],
  );
  out.witness1Matches = w1.length;
  out.witness2Matches = w2.length;
  out.witness1 = w1[0];
  out.witness2 = w2[0];
  if (!out.witness1 || !out.witness2) return { ...out, failedAt: "a witness has no statement" };

  // 3. Lift the two half-facts out of the statements.
  out.cardPrefix = /It started (\w{3})\./.exec(out.witness1.transcript)?.[1];
  out.gym = /badge of (.+?) on it/.exec(out.witness1.transcript)?.[1];
  out.plateFragment = /The plate had (\w{3}) in the middle/.exec(out.witness2.transcript)?.[1];
  out.carColour = /touch: ([a-z ]+), a big thing/.exec(out.witness2.transcript)?.[1];
  if (!out.cardPrefix || !out.gym || !out.plateFragment || !out.carColour) {
    return { ...out, failedAt: "the statements do not yield usable patterns" };
  }

  out.cardOnlyMatches = Number(
    sql.one<{ n: number }>(
      `SELECT COUNT(DISTINCT m.person_id) AS n FROM memberships m
         JOIN orgs o ON o.id = m.org_id
        WHERE o.name = ? AND m.member_no LIKE ?`,
      [out.gym, `${out.cardPrefix}%`],
    )?.n ?? 0,
  );
  out.plateOnlyMatches = Number(
    sql.one<{ n: number }>(
      "SELECT COUNT(DISTINCT owner_id) AS n FROM vehicles WHERE colour = ? AND plate LIKE ?",
      [out.carColour, `%${out.plateFragment}%`],
    )?.n ?? 0,
  );

  // 4. Only one man is in both halves.
  out.suspectIds = sql
    .all<{ id: number }>(
      `SELECT DISTINCT p.id FROM people p
         JOIN memberships m ON m.person_id = p.id
         JOIN orgs o ON o.id = m.org_id
         JOIN vehicles v ON v.owner_id = p.id
        WHERE o.name = ? AND m.member_no LIKE ? AND v.colour = ? AND v.plate LIKE ?`,
      [out.gym, `${out.cardPrefix}%`, out.carColour, `%${out.plateFragment}%`],
    )
    .map((r) => r.id);
  if (out.suspectIds.length !== 1) return { ...out, failedAt: "the intersection is ambiguous" };
  out.culpritId = out.suspectIds[0];

  // 5. Who rang him, and who paid him.
  out.paymasterIds = sql
    .all<{ id: number }>(
      `SELECT DISTINCT caller.id FROM phone_calls c
         JOIN people caller ON caller.phone = c.caller_phone
         JOIN people target ON target.phone = c.callee_phone
         JOIN bank_transfers t ON t.from_person = caller.id AND t.to_person = target.id
        WHERE target.id = ?`,
      [out.culpritId],
    )
    .map((r) => r.id);
  if (out.paymasterIds.length !== 1) return { ...out, failedAt: "the paymaster is ambiguous" };
  out.mastermindId = out.paymasterIds[0];

  return out;
}
