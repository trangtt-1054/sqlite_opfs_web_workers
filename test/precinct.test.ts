/**
 * The collaboration rules, asserted where they are actually decided: in the
 * CRDT, with two detectives working at the same moment.
 *
 * Every test here partitions the two documents, has both sides act, and then
 * reconnects them — because the interesting behaviour of a CRDT is never
 * visible while everyone is online and taking turns. The three traps in the
 * plan are the three things that break exactly here.
 *
 * No relay and no browser: `transport: "none"` builds the room with no provider
 * and updates are carried by hand, so the merge is the only thing under test.
 * The wire itself is proved end-to-end by `npm run test:precinct:browser`.
 *
 *   npm run test:precinct
 */
import assert from "node:assert/strict";
import * as Y from "yjs";
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { Precinct } from "../src/precinct/room.ts";
import { colourFor, readSeat, slug } from "../src/precinct/identity.ts";
import { createBureau } from "../src/db/bureau.ts";
import type { StorageInfo } from "../src/db/types.ts";

let failures = 0;
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } catch (error) {
    failures++;
    console.log(`  \x1b[31m✗\x1b[0m ${name}`);
    console.log(`    ${(error as Error).message.split("\n").join("\n    ")}`);
  }
}

// ------------------------------------------------------------ two detectives

function detective(id: string, name: string) {
  return { id, name, colour: colourFor(id) };
}

function room(who: { id: string; name: string; colour: string }): Precinct {
  return new Precinct({
    room: "halvard-nights",
    relay: "ws://unused",
    me: who,
    transport: "none",
    onChange: () => {},
  });
}

/**
 * A link between two documents that can be cut. While it is down both sides keep
 * working; bringing it up exchanges everything either side missed.
 */
function link(a: Precinct, b: Precinct) {
  let up = false;
  const carry = (to: Y.Doc) => (update: Uint8Array, origin: unknown) => {
    if (up && origin !== "link") Y.applyUpdate(to, update, "link");
  };
  a.doc.on("update", carry(b.doc));
  b.doc.on("update", carry(a.doc));
  return {
    connect() {
      up = true;
      // Catch up in both directions, the way a relay does on reconnect.
      Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(a.doc, Y.encodeStateVector(b.doc)), "link");
      Y.applyUpdate(a.doc, Y.encodeStateAsUpdate(b.doc, Y.encodeStateVector(a.doc)), "link");
    },
    disconnect() {
      up = false;
    },
  };
}

const rourke = detective("rourke", "Rourke 114");
const vasey = detective("vasey", "Vasey 207");

console.log("\n  identity");

await test("a seat comes out of the URL, and a missing one is written back", () => {
  const url = new URL("https://nightwatch.test/?d=Vasey%20207&room=Halvard%20Nights");
  let replaced = "";
  const seat = readSeat(url as unknown as Location, {
    replaceState: (_s: unknown, _t: string, path: string) => (replaced = path),
  } as unknown as History);
  assert.equal(seat.detective.id, "vasey-207");
  assert.equal(seat.detective.name, "Vasey 207");
  assert.equal(seat.room, "halvard-nights");
  assert.equal(replaced, "", "a seat that was already in the URL should not be rewritten");

  const blank = new URL("https://nightwatch.test/");
  const assigned = readSeat(blank as unknown as Location, {
    replaceState: (_s: unknown, _t: string, path: string) => (replaced = path),
  } as unknown as History);
  assert.match(replaced, /\?d=/, "an unnamed window should be given a badge and keep it");
  assert.equal(assigned.room, null, "no room means the original solo game");
  assert.equal(slug(assigned.detective.name), assigned.detective.id);
});

await test("the detective id is safe to use as a file path", () => {
  assert.equal(slug("D.I. O'Rourke / 114"), "d-i-o-rourke-114");
  assert.equal(slug("../../etc/passwd"), "etc-passwd");
});

console.log("\n  the join handshake");

await test("the seed crosses the wire and nothing else has to", () => {
  const a = room(rourke);
  const b = room(vasey);
  const wire = link(a, b);
  wire.connect();

  assert.equal(b.seed(), null, "an empty room has not picked a case");
  a.claimSeed(40817);
  assert.equal(b.seed(), 40817, "the second detective should read the seed off the doc");

  // What a joining detective actually downloads, with a case already open and
  // a few notes on the board. The city it rebuilds from this is ~25 MB.
  a.shareNote("gym members near the wharf", "SELECT * FROM memberships LIMIT 20;");
  a.warRoom.insert(0, "SELECT * FROM cctv_sightings WHERE seen_at > '1928-06-11';");
  const payload = Y.encodeStateAsUpdate(a.doc);
  assert.ok(payload.byteLength < 4096, `join payload was ${payload.byteLength} bytes`);

  a.destroy();
  b.destroy();
});

await test("two detectives opening an empty room together converge on one case", () => {
  const a = room(rourke);
  const b = room(vasey);
  const wire = link(a, b);

  // Both arrive at an empty room, neither can see the other yet.
  a.claimSeed(11111);
  b.claimSeed(22222);
  assert.notEqual(a.seed(), b.seed());

  wire.connect();
  assert.equal(a.seed(), b.seed(), "the room must settle on exactly one city");
  assert.ok([11111, 22222].includes(a.seed()!));
  // The loser's seed observer is what makes this self-correcting in the app:
  // it fires with the winning number and rebuilds.

  a.destroy();
  b.destroy();
});

console.log("\n  trap 1 · hints are a set, not a counter");

await test("two detectives burning a hint at the same moment lose neither", () => {
  const a = room(rourke);
  const b = room(vasey);
  const wire = link(a, b);
  wire.connect();
  a.claimSeed(40817);

  wire.disconnect();
  a.claimHint(1);
  b.claimHint(2);
  wire.connect();

  assert.equal(a.hintsUsed(), 2, "a counter would have kept one and dropped the other");
  assert.equal(b.hintsUsed(), 2);
  assert.equal(a.hintOwners().get(1)?.name, "Rourke 114");
  assert.equal(a.hintOwners().get(2)?.name, "Vasey 207");

  a.destroy();
  b.destroy();
});

await test("the same hint claimed twice is still one hint", () => {
  const a = room(rourke);
  const b = room(vasey);
  const wire = link(a, b);
  wire.connect();

  wire.disconnect();
  a.claimHint(3);
  b.claimHint(3);
  wire.connect();

  assert.equal(a.hintsUsed(), 1, "the tally is the size of the set");
  assert.equal(a.hintOwners().get(3)?.name, b.hintOwners().get(3)?.name, "and both agree who");

  a.destroy();
  b.destroy();
});

console.log("\n  trap 2 · accusations are recorded, not merged");

await test("two different charges filed at once both go on the record, in one order", () => {
  const a = room(rourke);
  const b = room(vasey);
  const wire = link(a, b);
  wire.connect();

  wire.disconnect();
  a.fileAccusation({ culprit: "Silas Marsh", mastermind: "Klaus Reinholt", solved: false });
  b.fileAccusation({ culprit: "Imogen Pell", mastermind: "Viktor Novak", solved: false });
  wire.connect();

  assert.equal(a.accusations().length, 2, "a disagreement is not something to merge away");
  assert.deepEqual(
    a.accusations().map((x) => x.culprit),
    b.accusations().map((x) => x.culprit),
    "and every window must show the same order",
  );

  a.destroy();
  b.destroy();
});

await test("whoever closed it first is decided by document order, identically everywhere", () => {
  const a = room(rourke);
  const b = room(vasey);
  const wire = link(a, b);
  wire.connect();

  wire.disconnect();
  a.fileAccusation({ culprit: "Silas Marsh", mastermind: "Klaus Reinholt", solved: true });
  b.fileAccusation({ culprit: "Silas Marsh", mastermind: "Klaus Reinholt", solved: true });
  wire.connect();

  assert.equal(a.accusations().length, 2, "both filings are kept");
  assert.equal(a.firstToClose()?.id, b.firstToClose()?.id, "both windows name the same detective");

  a.destroy();
  b.destroy();
});

console.log("\n  trap 3 · the war room is never replaced wholesale");

await test("two people typing in the scratchpad keep both sets of keystrokes", () => {
  const a = room(rourke);
  const b = room(vasey);
  const wire = link(a, b);
  wire.connect();

  a.warRoom.insert(0, "SELECT name FROM people\n");
  wire.disconnect();
  a.warRoom.insert(a.warRoom.length, "WHERE height_cm > 180\n");
  b.warRoom.insert(b.warRoom.length, "-- and cross it with the tram taps\n");
  wire.connect();

  const text = a.warRoom.toString();
  assert.equal(text, b.warRoom.toString());
  assert.ok(text.includes("height_cm > 180"), "Rourke's line was lost");
  assert.ok(text.includes("cross it with the tram taps"), "Vasey's line was lost");

  a.destroy();
  b.destroy();
});

await test("a wholesale replace eats everything the room had already written", () => {
  const a = room(rourke);
  const b = room(vasey);
  const wire = link(a, b);
  wire.connect();

  a.warRoom.insert(0, "SELECT name FROM people\n");
  b.warRoom.insert(b.warRoom.length, "-- Vasey's half of the query\n");
  assert.ok(a.warRoom.toString().includes("Vasey"), "precondition: both lines are in the room");

  // This is `SqlEditor.set value` (src/ui/editor.ts) — delete the whole
  // document, insert the new text. Harmless on a private prompt, and on a
  // shared one it takes the collaborator's work with it. Loading a hint or a
  // saved note through that setter would do exactly this.
  a.doc.transact(() => {
    a.warRoom.delete(0, a.warRoom.length);
    a.warRoom.insert(0, "SELECT * FROM case_files;\n");
  });

  assert.equal(b.warRoom.toString(), "SELECT * FROM case_files;\n");
  assert.ok(!b.warRoom.toString().includes("Vasey"), "Vasey's line should be gone — that is the trap");

  // What `WarRoomEditor` does instead. It has no `value` setter at all: the
  // only write it offers is an insert at a position, which touches nobody.
  b.warRoom.insert(b.warRoom.length, "-- Vasey, again, more carefully\n");
  a.warRoom.insert(a.warRoom.length, "-- and Rourke underneath\n");
  assert.equal(a.warRoom.toString(), b.warRoom.toString());
  assert.ok(a.warRoom.toString().includes("Vasey, again"), "targeted inserts keep both");

  a.destroy();
  b.destroy();
});

console.log("\n  the board and the feed");

await test("notes pinned at the same time both stay up", () => {
  const a = room(rourke);
  const b = room(vasey);
  const wire = link(a, b);
  wire.connect();

  wire.disconnect();
  a.shareNote("tram taps that night", "SELECT * FROM transit_taps;");
  b.shareNote("calls to the yard", "SELECT * FROM phone_calls;");
  wire.connect();

  assert.equal(a.sharedNotes().length, 2);
  assert.deepEqual(
    a.sharedNotes().map((n) => n.title).sort(),
    ["calls to the yard", "tram taps that night"],
  );

  const id = a.sharedNotes()[0].id;
  b.unshareNote(id);
  assert.equal(a.sharedNotes().length, 1, "taking a note off the board clears it everywhere");

  a.destroy();
  b.destroy();
});

await test("the feed is capped, so joining a long-running room stays cheap", () => {
  const a = room(rourke);
  for (let i = 0; i < 420; i++) a.log("query", `ran a query ${i}`);
  assert.ok(a.events().length <= 300, `feed grew to ${a.events().length}`);
  assert.ok(
    a.events().at(-1)?.detail.includes("419"),
    "the newest entries are the ones that survive",
  );
  a.destroy();
});

console.log("\n  SQLite projection");

const sqlite3 = await sqlite3InitModule();
const storage: StorageInfo = {
  mode: "memory",
  crossOriginIsolated: false,
  path: "/nightwatch-test.sqlite3",
  note: "test harness",
};
const bureau = createBureau({ db: new sqlite3.oo1.DB(":memory:"), sqlite3, storage });

await test("the room projects into queryable tables, and replaying changes nothing", () => {
  const a = room(rourke);
  a.claimSeed(40817);
  a.shareNote("gym members", "SELECT * FROM memberships;");
  a.log("hint", "asked for hint 1");
  bureau.saveNote("a private thought", "SELECT 1;");

  const project = () => bureau.projectRoom("halvard-nights", a.events(), a.sharedNotes());
  project();
  const first = bureau.precinctEvents("halvard-nights");
  project();
  project();

  assert.deepEqual(
    bureau.precinctEvents("halvard-nights").map((r) => r.id),
    first.map((r) => r.id),
    "ids come from the CRDT, so projecting twice is not two rows",
  );
  assert.ok(first.some((r) => r.kind === "case"), `kinds: ${first.map((r) => r.kind)}`);
  assert.equal(String(first[0].who), "Rourke 114");

  const notes = bureau.notes();
  assert.equal(notes.filter((n) => n.shared_id).length, 1, "the board note is in the notebook");
  assert.equal(notes.filter((n) => !n.shared_id).length, 1, "the private note is still private");

  a.unshareNote(a.sharedNotes()[0].id);
  project();
  assert.equal(bureau.notes().filter((n) => n.shared_id).length, 0, "unpinned, so unprojected");
  assert.equal(
    bureau.notes().filter((n) => !n.shared_id).length,
    1,
    "a private note must never be swept up by the room",
  );

  a.destroy();
});

await test("the Y.Doc goes into SQLite and comes back out", () => {
  const a = room(rourke);
  a.claimSeed(40817);
  a.shareNote("gym members", "SELECT * FROM memberships;");
  a.warRoom.insert(0, "SELECT * FROM interviews_fts WHERE interviews_fts MATCH 'tram';");
  a.claimHint(1);

  bureau.saveRoomState("halvard-nights", Y.encodeStateAsUpdate(a.doc));
  const blob = bureau.loadRoomState("halvard-nights");
  assert.ok(blob instanceof Uint8Array && blob.byteLength > 0, "nothing came back out of SQLite");

  const revived = room(vasey);
  Y.applyUpdate(revived.doc, blob!);
  assert.equal(revived.seed(), 40817);
  assert.equal(revived.sharedNotes()[0].title, "gym members");
  assert.match(revived.warRoom.toString(), /interviews_fts/);
  assert.equal(revived.hintsUsed(), 1);
  assert.equal(bureau.loadRoomState("no-such-room"), null);

  a.destroy();
  revived.destroy();
});

await test("precinct_doc stays out of the evidence browser; precinct_events does not", () => {
  const names = bureau.tables().map((t) => t.name);
  assert.ok(!names.includes("precinct_doc"), "the update blob is plumbing, not evidence");
  assert.ok(names.includes("precinct_events"), "the feed is meant to be queried");
});

console.log(
  failures ? `\n\x1b[31m${failures} failing\x1b[0m\n` : `\n\x1b[32mall checks passed\x1b[0m\n`,
);
process.exit(failures ? 1 : 0);
