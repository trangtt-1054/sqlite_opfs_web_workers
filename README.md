# Nightwatch

**A procedurally generated 1928 murder case, 300,000 rows of evidence, and a SQL prompt.
No server, no account. The database lives in your browser.**

Play it alone and nothing leaves the machine: no network at all. Open it with a
`?room=` and up to four detectives work one case together — and even then **the
evidence never leaves the device.** A couple of KB of detective activity crosses
the wire; the 25 MB city is rebuilt locally from a five-digit integer. See
[Precinct mode](#precinct-mode).

Built on SQLite compiled to WebAssembly, storing a real database file in the Origin Private
File System, running inside a Web Worker so its synchronous file I/O never touches
the main thread.

```
npm install
npm run dev          # http://localhost:5173
npm run precinct     # optional: the sync relay, on ws://localhost:1234
```

## At a glance

| | |
| --- | --- |
| **What it is** | A noir detective game: each case is a ~300,000-row SQLite database you interrogate with SQL to name the killer and the man who paid him. |
| **Where the data lives** | A real `.sqlite3` file in the browser's Origin Private File System. It persists across reloads and can be exported. |
| **Why it stays smooth** | SQLite (WASM) runs in a Web Worker behind a Comlink bridge, so generating and querying never block the UI thread. A live FPS counter proves it. |
| **Storage fallback** | Sync OPFS VFS (needs COOP/COEP) → OPFS access-handle pool → in-memory, feature-detected and shown in the header. |
| **Deterministic cases** | A five-digit seed rebuilds the same city byte-for-byte on any machine; the generator validates every case is solvable. |
| **Multiplayer (optional)** | `?room=` loads Yjs: up to four detectives share notes, hints, accusations and a co-edited war-room editor. Only the seed and a few KB of activity sync; the evidence never leaves each device. |
| **Stack** | TypeScript, Vite, `@sqlite.org/sqlite-wasm`, Comlink, CodeMirror 6, Yjs + y-websocket. No backend. |
| **Tests** | Node suites for the generator, the WASM build, CRDT merge rules and a full UI play-through; two Chrome-over-CDP suites for OPFS contention and real relay sync. A robot detective solves 400 seeds. |

The sections below go into each of these in depth.

---

## The game

You are handed a homicide file. It names a victim, a venue, and two witnesses —
but it identifies the witnesses only by *where they live*, because the constable
who took their details was transferred and nobody cross-referenced the index.

Everything the city knows is in the database:

| | |
| --- | --- |
| `people`, `addresses`, `streets`, `districts` | who lives where |
| `interviews` (+ FTS5) | every statement taken during the canvass |
| `orgs`, `memberships` | club and gymnasium rosters, with member card numbers |
| `vehicles` | the registration book |
| `transit_taps`, `transit_cards`, `stations` | ~90,000 tram taps |
| `cctv_sightings`, `cameras` | ~120,000 frames, 18% of them unidentified |
| `phone_calls` | ~45,000 calls from the exchange |
| `purchases`, `shops` | ~40,000 shop ledger lines |
| `bank_transfers` | ~12,000 transfers |
| `press_archive` (+ FTS5) | the newspapers, where the motive was printed a month early |

Two names will close it: the man who did it, and the man who paid for it. The
chain is deliberately un-guessable and deliberately fair — each step narrows the
city, and no step can be skipped:

1. **`case_files`** — read the report. It points at two witnesses by address.
2. **`people` → `addresses` → `streets`** — trace them. "The last house on the
   street" means the highest house number.
3. **`interviews`** — their statements give you two half-facts: the first three
   characters of a gymnasium member card, and three characters of a car plate.
   Each half matches several people. Exactly one man matches both.
4. **`phone_calls` + `bank_transfers`** — your suspect was canvassed too, and he
   talks too much. Whoever rang him that night also paid him twice.

Hints are available (four plus a spare) and go on your record. Each case is a
seed: `seed 40817` always produces the same murder, so a case can be shared.

## Why this shape of app suits the technique

- **Too big for `localStorage`.** A case is ~300k rows and ~25 MB of database.
- **Wrong shape for a key/value store.** The game *is* joins, `LIKE` patterns,
  time windows, aggregates and full-text search. IndexedDB would mean hand-rolling
  every one of them.
- **Heavy enough to prove the point.** Generating a city writes 300k rows through
  prepared statements, and querying 120k CCTV rows is a real query. Both happen in
  the worker, so the frame counter in the header never moves off 60. That counter
  is driven by `requestAnimationFrame` on the main thread — if SQLite ran there
  instead, it would flatline on every Run.
- **Offline and private by construction.** Playing alone there is no backend to
  send anything to. In a precinct room there is a relay, and it still never sees
  a row of evidence — only the seed, the notes and the activity feed.

## Architecture

| Layer | File | Responsibility |
| --- | --- | --- |
| UI | `src/main.ts`, `src/ui/*` | Renders. Never touches SQLite. |
| Bridge | `src/db/client.ts` | `Comlink.wrap` — worker methods as async functions. |
| Worker entry | `src/db/worker.ts` | Picks a VFS, opens the database, `Comlink.expose`. |
| Game logic | `src/db/bureau.ts` | Every query the game runs. Knows nothing about workers. |
| Generator | `src/game/generate.ts` | Builds and validates a case. |
| Collaboration | `src/precinct/*` | The Y.Doc, the relay, presence. Main thread only. |
| Storage | OPFS | A real `.sqlite3` file, origin-scoped *and* detective-scoped. |

`bureau.ts` is deliberately free of worker and DOM concerns, which is what lets the
test suite drive the real thing under Node (see below).

### Storage: three rungs, feature-detected

```ts
if (sqlite3.capi.sqlite3_vfs_find("opfs"))   // synchronous OPFS VFS — needs COOP/COEP
  → sqlite3.oo1.OpfsDb(path)
else await sqlite3.installOpfsSAHPoolVfs()   // access-handle pool — persistent, no SAB
  → pool.OpfsSAHPoolDb(path)
else                                          // last resort, and it says so in the header
  → sqlite3.oo1.DB(path, "ct")
```

Each window opens **its own file**, `/nightwatch-<detective>.sqlite3`, with its own
access-handle pool name. That is not decoration: see
[one file per detective](#one-file-per-detective).

The header badge tells you which rung you landed on. The middle rung is why this
repo ships no `coi-serviceworker.js`: on a static host that won't set COOP/COEP,
the pool VFS is still OPFS-backed and still persistent, without costing an extra
page reload. The synchronous VFS is preferred when isolation *is* available because
it needs no pool capacity planning.

### Cross-origin isolation

`vite.config.ts` sets the two headers on both `server` and `preview`:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

Any host serving `dist/` needs them too. Note that `require-corp` is contagious —
which is why this app loads no web fonts and no third-party scripts, and inlines
its favicon as a data URI.

## Precinct mode

```
npm run precinct                                  # relay on ws://localhost:1234
open "http://localhost:5173/?d=rourke&room=halvard-nights"
open "http://localhost:5173/?d=vasey&room=halvard-nights"
```

Four detectives, one case, four browser windows. What actually crosses the wire:

| | Size | Syncs? |
| --- | --- | --- |
| The city — `people`, `transit_taps`, `cctv_sightings`, … | ~25 MB | **No** |
| The seed | 5 digits | Yes |
| Notes, war-room text, hints, charges, activity feed | a few KB | Yes |
| Presence (who is here, what they are running) | ephemeral | Yes, outside the document |

**Ship the seed, not the database.** `src/game/rng.ts` is a mulberry32 seeded from an
integer and every date in the generator is derived, so `newCase(40817)` reconstructs a
byte-identical city on any machine. The test suite already leaned on this harder than
it meant to: `test:case` runs the generator under `node:sqlite` and `test:wasm` runs it
under sqlite-wasm, and the two agree.

So the join handshake is the whole trick. A detective opens the link, reads `caseSeed`
off the shared document, and calls `newCase(seed)` locally — 300,000 rows materialising
on their machine, with the usual progress bar, from a number somebody else picked.

### Yjs owns the state, SQLite projects it

Not the other way round: rows are not CRDTs, and going the other way would mean
hand-rolling change capture over every write the game makes.

```
Y.Doc (main thread)          ──observer──▶  worker  ──▶  precinct_events, notebook
  case:    { caseSeed }                                  (queryable projection)
  notes:   Y.Array<Y.Map>
  warRoom: Y.Text             ◀──binding──  CodeMirror
  hints:   Y.Map<step, who>
  events:  Y.Array            (append-only activity feed)
  accusations: Y.Array        (append-only, first wins by document order)
awareness                     (presence — deliberately *not* in the document)
```

Yjs stays on the main thread, so the worker remains SQLite-only and the "UI never
touches SQLite" rule survives intact — the UI just also owns a CRDT now, and pushes
projections down the existing Comlink bridge. The projection is written as upserts
keyed on the document's own ids, so it can be replayed from scratch at any time and
is a read model, never a source of truth.

The activity feed lands in a real table, so the room is queryable like everything
else:

```sql
SELECT at, who, kind, detail FROM precinct_events
 WHERE room = 'halvard-nights' ORDER BY at DESC LIMIT 50;
```

Shared notes are projected into `notebook` with a `shared_id`, alongside your private
ones. Persistence is `Y.encodeStateAsUpdate` into a `precinct_doc` blob in the same
OPFS database — no `y-indexeddb`, because adding a second storage substrate would
undercut the whole premise, and because the room then travels inside your export.

Two editors, not one: everybody keeps their own SQL prompt, because parallel work is
the point of having four detectives. The co-edited `Y.Text` is a separate **war room**
scratchpad with remote cursors, for the moments when two people build one query.

None of this loads unless you use it. `?room=` is what pulls in Yjs, y-websocket and
the collaborative editor — about 110 KB, dynamically imported.

### Three things a naive port gets wrong

1. **Hints must not be a counter.** `progress.hints_used` as a number in a `Y.Map` is
   last-write-wins, and two detectives burning a hint at the same instant lose one.
   Yjs has no counter type; the fix is `Y.Map<step → whoRevealed>` with the count
   derived from its size.
2. **Accusations are not mergeable.** Two detectives naming different suspects at
   once is a real disagreement, not a conflict to resolve. An append-only `Y.Array`
   keeps both and lets document order — identical in every window — decide who filed
   first.
3. **A whole-document replace is a broadcast.** `SqlEditor.set value` replaces the
   entire document, which is harmless on a private prompt and catastrophic on a
   shared one. `WarRoomEditor` therefore has no `value` setter at all; its only write
   is an insert at a position. It also drops `basicSetup`, whose bundled `history()`
   would let you undo other people's keystrokes, in favour of `yUndoManagerKeymap`.

`test/precinct.test.ts` asserts all three by partitioning two documents, having both
sides act, and reconnecting them — which is the only moment any of it is visible.

### One file per detective

The plan for this feature assumed that four tabs sharing one OPFS database would
leave windows 2–4 on the memory rung. **They don't, and that is worse.** The
synchronous OPFS VFS acquires its sync access handle lazily and releases it between
operations (`releaseImplicitLock` in `sqlite3-opfs-async-proxy.js`), so every window
reports `opfs` and they quietly fight over one file instead.

`npm run test:multitab` measures it — four headless windows, 150 transactions each,
started together. One run, and it is a race, so the shared-path row moves:

| | rung | statement errors | rows read back | slowest statement |
| --- | --- | --- | --- | --- |
| one shared path | `opfs` ×4 | 0 | 184 / 233 / 156 / 238 | **14,484 ms** |
| one file per detective | `opfs` ×4 | 0 | 150 / 150 / 150 / 150 | 3 ms |

Nobody errors. They just read each other's rows and wait seconds for a lock. Hence
`/nightwatch-${id}.sqlite3` and `nightwatch-sahpool-${id}`, and hence a spike before
any of the rest of this was written. The control is the part worth keeping: without
it, "all four windows got OPFS" reads as a pass.

Free second detective with no code at all: `localhost:5173` and `127.0.0.1:5173` are
different origins and get separate OPFS stores.

### The relay

`npm run precinct` runs `@y/websocket-server` — there is no relay in this repo to
write or maintain. WebSocket is not a subresource fetch, so `require-corp` does not
touch it; Yjs comes through npm and Vite rather than a CDN, which *would* be blocked.

Pinned to `0.1.1` on purpose: `0.1.5` ships a mix of two yjs 14 prereleases and throws
`store.getClock is not a function` on every update it receives.

If the relay is down, windows on the same machine still sync over `BroadcastChannel`,
which y-websocket does for free. The roster says `offline` when that is what is
happening, because a demo that looks like it is working over a network when it isn't
is worse than one that admits it.

### The generator validates the case before you see it

Random noise occasionally produces a second person who matches a clue perfectly.
Rather than reject such a seed, the generator runs the canonical solution path and
repairs the coincidence — renumbering an impostor's member card, rehousing a
same-named neighbour — until every step resolves to exactly one person:

```ts
step("Gym card prefix + plate fragment identify one man", suspectSql, culpritId, repair);
```

Across a 400-seed sweep this fires ~1.5 times per case. The checks it ran are on the
Record tab, and `npm run test:sweep` asserts that no seed escapes unsolvable.

## Tests

Four suites need no browser. Two more drive a real Chrome, because OPFS contention
and a WebSocket relay cannot be honestly faked.

```
npm test                 # case + wasm + precinct + ui — no browser
npm run test:case        # 10 seeds against node:sqlite — fast
npm run test:wasm        # the real sqlite-wasm build driving the real worker logic
npm run test:precinct    # the CRDT rules: two detectives acting at the same moment
npm run test:ui          # boots the whole app under happy-dom and plays it through
npm run test:sweep       # 400 generated cases, each one actually solved

npm run test:multitab    # four headless windows fighting over OPFS, with a control
npm run test:browser     # two windows, a real relay: handshake, board, war room
```

The two browser suites talk to Chrome over the DevTools Protocol directly (`ws`, ~90
lines); there is no Playwright in this repo. `test:browser` starts the same relay
`npm run precinct` does, opens two windows, and checks that the second one rebuilds
the first one's city from the seed alone — including that
`SELECT name FROM people WHERE id < 6` returns the same six names in both.

`test/precinct.test.ts` builds its two detectives with `transport: "none"` — no
provider, no network — and carries updates between them by hand, so it can cut the
link, have both sides act, and reconnect. That is the only way the merge behaviour is
observable; online and taking turns, every CRDT looks correct.

The interesting piece is **`test/solve.ts`** — a robot detective that closes a case
using only what a player can see (the report, the statements, the rosters, the call
log, the bank). It never reads `case_solution`. If it can't close a case, neither
can a person, which makes it the real test of the generator.

`test/ui.test.ts` boots `src/main.ts` itself under happy-dom, with a real SQLite WASM
database behind a stubbed Comlink bridge, and then plays the game through the
interface: runs the opening query, expands a transcript, takes a hint, names a
suspect, files a wrong charge, files the right one, and takes the next case.

Both are possible because the generator and the game logic are written against a
small `DbLike` interface (`src/db/types.ts`) that `sqlite3.oo1.DB` and
`node:sqlite` can both satisfy.

## Notes on the implementation

- **Results are capped at 500 rows.** `SELECT * FROM cctv_sightings` should not
  wedge the message channel; the grid says when it truncated.
- **Blobs are described, not shipped** (`«blob, 24 bytes»`).
- **Your notebook is in the same database as the evidence** — `notebook`,
  `query_log`, `progress`, `closed_cases` and `precinct_events` survive a reload
  *and* a new case. They are listed in the schema browser, because querying your own
  query log is funny and occasionally useful. `precinct_doc`, which holds the room's
  CRDT as a blob, is hidden: it is plumbing, not evidence.
- **Hints and the solution are stored obfuscated**, so reading
  `SELECT * FROM case_hints` spoils nothing. It is a toy cipher, not security;
  the point is only to make the fun path easier than the cheating path.
- **Export** hands you the whole case as a `.sqlite3` file you can open in any
  SQLite tool.
- **Foreign keys are declared but not enforced** (`PRAGMA foreign_keys = OFF`).
  The `REFERENCES` clauses are there as documentation for the player and for
  anything that opens the export.
