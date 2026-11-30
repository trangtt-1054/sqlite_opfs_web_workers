/**
 * Bumped whenever the evidence tables change shape. A database left in OPFS by
 * an older build is treated as "no case" rather than half-read.
 */
export const SCHEMA_VERSION = 1;

/**
 * The city's evidence schema. Everything the player can query lives here.
 *
 * Deliberately normalised: the whole point of the game is that the answer is
 * only reachable through joins, LIKE patterns, time windows and full-text
 * search — the access patterns a key/value store in the browser cannot serve.
 */
export const SCHEMA_SQL = `
PRAGMA journal_mode = MEMORY;
PRAGMA synchronous = OFF;
-- The REFERENCES clauses below are documentation for the player (and for
-- anyone who opens the exported file in a real tool). Enforcement stays off so
-- that regenerating a case can drop the tables in any order.
PRAGMA foreign_keys = OFF;

DROP TABLE IF EXISTS districts;
DROP TABLE IF EXISTS streets;
DROP TABLE IF EXISTS addresses;
DROP TABLE IF EXISTS people;
DROP TABLE IF EXISTS orgs;
DROP TABLE IF EXISTS memberships;
DROP TABLE IF EXISTS vehicles;
DROP TABLE IF EXISTS stations;
DROP TABLE IF EXISTS transit_cards;
DROP TABLE IF EXISTS transit_taps;
DROP TABLE IF EXISTS cameras;
DROP TABLE IF EXISTS cctv_sightings;
DROP TABLE IF EXISTS phone_calls;
DROP TABLE IF EXISTS shops;
DROP TABLE IF EXISTS purchases;
DROP TABLE IF EXISTS bank_transfers;
DROP TABLE IF EXISTS interviews;
DROP TABLE IF EXISTS interviews_fts;
DROP TABLE IF EXISTS press_archive;
DROP TABLE IF EXISTS press_fts;
DROP TABLE IF EXISTS case_files;
DROP TABLE IF EXISTS case_hints;
DROP TABLE IF EXISTS case_solution;

CREATE TABLE districts (
  id        INTEGER PRIMARY KEY,
  name      TEXT NOT NULL
);

CREATE TABLE streets (
  id          INTEGER PRIMARY KEY,
  district_id INTEGER NOT NULL REFERENCES districts(id),
  name        TEXT NOT NULL
);

CREATE TABLE addresses (
  id         INTEGER PRIMARY KEY,
  street_id  INTEGER NOT NULL REFERENCES streets(id),
  number     INTEGER NOT NULL
);

CREATE TABLE people (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  birth_year  INTEGER NOT NULL,
  occupation  TEXT NOT NULL,
  address_id  INTEGER REFERENCES addresses(id),
  phone       TEXT,
  height_cm   INTEGER,
  build       TEXT,
  hair        TEXT,
  quirk       TEXT
);

CREATE TABLE orgs (
  id    INTEGER PRIMARY KEY,
  name  TEXT NOT NULL,
  kind  TEXT NOT NULL
);

-- Member cards are printed "XXN-NNNN"; the three-character prefix identifies
-- the batch the card came from, which is why a witness can half-remember it.
CREATE TABLE memberships (
  id         INTEGER PRIMARY KEY,
  org_id     INTEGER NOT NULL REFERENCES orgs(id),
  person_id  INTEGER NOT NULL REFERENCES people(id),
  member_no  TEXT NOT NULL,
  joined_on  TEXT NOT NULL,
  visits_ytd INTEGER NOT NULL
);

CREATE TABLE vehicles (
  id        INTEGER PRIMARY KEY,
  owner_id  INTEGER NOT NULL REFERENCES people(id),
  make      TEXT NOT NULL,
  model     TEXT NOT NULL,
  colour    TEXT NOT NULL,
  plate     TEXT NOT NULL
);

CREATE TABLE stations (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  district_id INTEGER NOT NULL REFERENCES districts(id)
);

CREATE TABLE transit_cards (
  id         INTEGER PRIMARY KEY,
  person_id  INTEGER NOT NULL REFERENCES people(id),
  serial     TEXT NOT NULL
);

CREATE TABLE transit_taps (
  id          INTEGER PRIMARY KEY,
  card_id     INTEGER NOT NULL REFERENCES transit_cards(id),
  station_id  INTEGER NOT NULL REFERENCES stations(id),
  tapped_at   TEXT NOT NULL,
  direction   TEXT NOT NULL
);

CREATE TABLE cameras (
  id          INTEGER PRIMARY KEY,
  label       TEXT NOT NULL,
  district_id INTEGER NOT NULL REFERENCES districts(id)
);

CREATE TABLE cctv_sightings (
  id         INTEGER PRIMARY KEY,
  camera_id  INTEGER NOT NULL REFERENCES cameras(id),
  person_id  INTEGER REFERENCES people(id),
  seen_at    TEXT NOT NULL,
  confidence REAL NOT NULL
);

CREATE TABLE phone_calls (
  id           INTEGER PRIMARY KEY,
  caller_phone TEXT NOT NULL,
  callee_phone TEXT NOT NULL,
  started_at   TEXT NOT NULL,
  duration_s   INTEGER NOT NULL
);

CREATE TABLE shops (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  district_id INTEGER NOT NULL REFERENCES districts(id)
);

CREATE TABLE purchases (
  id          INTEGER PRIMARY KEY,
  shop_id     INTEGER NOT NULL REFERENCES shops(id),
  person_id   INTEGER NOT NULL REFERENCES people(id),
  item        TEXT NOT NULL,
  price_pence INTEGER NOT NULL,
  bought_at   TEXT NOT NULL
);

CREATE TABLE bank_transfers (
  id          INTEGER PRIMARY KEY,
  from_person INTEGER NOT NULL REFERENCES people(id),
  to_person   INTEGER NOT NULL REFERENCES people(id),
  amount_pence INTEGER NOT NULL,
  sent_at     TEXT NOT NULL,
  memo        TEXT NOT NULL
);

CREATE TABLE interviews (
  id         INTEGER PRIMARY KEY,
  person_id  INTEGER NOT NULL REFERENCES people(id),
  taken_on   TEXT NOT NULL,
  officer    TEXT NOT NULL,
  transcript TEXT NOT NULL
);

CREATE TABLE press_archive (
  id           INTEGER PRIMARY KEY,
  published_on TEXT NOT NULL,
  headline     TEXT NOT NULL,
  body         TEXT NOT NULL
);

CREATE TABLE case_files (
  id           INTEGER PRIMARY KEY,
  case_no      TEXT NOT NULL,
  offense      TEXT NOT NULL,
  occurred_on  TEXT NOT NULL,
  district_id  INTEGER NOT NULL REFERENCES districts(id),
  venue        TEXT NOT NULL,
  victim_id    INTEGER NOT NULL REFERENCES people(id),
  summary      TEXT NOT NULL
);

-- Hints are stored obfuscated so that reading the table is no fun; ask the
-- worker for one instead (it costs you a mark on your record).
CREATE TABLE case_hints (
  step    INTEGER PRIMARY KEY,
  payload TEXT NOT NULL
);

CREATE TABLE case_solution (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  culprit_token   TEXT NOT NULL,
  mastermind_token TEXT NOT NULL,
  epilogue_token  TEXT NOT NULL
);

CREATE INDEX idx_people_address ON people(address_id);
CREATE INDEX idx_people_name ON people(name);
CREATE INDEX idx_addresses_street ON addresses(street_id);
CREATE INDEX idx_memberships_person ON memberships(person_id);
CREATE INDEX idx_memberships_org ON memberships(org_id);
CREATE INDEX idx_vehicles_owner ON vehicles(owner_id);
CREATE INDEX idx_taps_card ON transit_taps(card_id);
CREATE INDEX idx_taps_time ON transit_taps(tapped_at);
CREATE INDEX idx_taps_station ON transit_taps(station_id);
CREATE INDEX idx_sightings_person ON cctv_sightings(person_id);
CREATE INDEX idx_sightings_time ON cctv_sightings(seen_at);
CREATE INDEX idx_calls_callee ON phone_calls(callee_phone, started_at);
CREATE INDEX idx_calls_caller ON phone_calls(caller_phone, started_at);
CREATE INDEX idx_purchases_person ON purchases(person_id);
CREATE INDEX idx_transfers_to ON bank_transfers(to_person, sent_at);
CREATE INDEX idx_interviews_person ON interviews(person_id);
`;

/** Full-text search over statements and newspapers. Optional: FTS5 may be absent. */
export const FTS_SQL = `
CREATE VIRTUAL TABLE interviews_fts USING fts5(
  transcript, content='interviews', content_rowid='id'
);
INSERT INTO interviews_fts(rowid, transcript) SELECT id, transcript FROM interviews;

CREATE VIRTUAL TABLE press_fts USING fts5(
  headline, body, content='press_archive', content_rowid='id'
);
INSERT INTO press_fts(rowid, headline, body)
  SELECT id, headline, body FROM press_archive;
`;

/** Player-owned tables. These survive a new case — they are your own notes. */
export const PLAYER_SQL = `
CREATE TABLE IF NOT EXISTS notebook (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  title      TEXT NOT NULL,
  sql        TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS query_log (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  ran_at  TEXT NOT NULL,
  seed    INTEGER NOT NULL,
  sql     TEXT NOT NULL,
  ms      REAL NOT NULL,
  rows    INTEGER NOT NULL,
  ok      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS progress (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS closed_cases (
  seed        INTEGER PRIMARY KEY,
  closed_at   TEXT NOT NULL,
  accusations INTEGER NOT NULL,
  hints_used  INTEGER NOT NULL,
  queries_run INTEGER NOT NULL,
  full_marks  INTEGER NOT NULL
);

-- Precinct mode. The Y.Doc is the source of truth for all three of these; what
-- is here is a projection, so that a shared room is queryable in SQL like
-- everything else in the game. Ids are the CRDT's, which makes replay
-- idempotent: the same event projected twice is the same row.
CREATE TABLE IF NOT EXISTS precinct_events (
  id        TEXT PRIMARY KEY,
  room      TEXT NOT NULL,
  at        TEXT NOT NULL,
  detective TEXT NOT NULL,
  who       TEXT NOT NULL,
  kind      TEXT NOT NULL,
  detail    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_precinct_events_room ON precinct_events(room, at);

-- Step 7: the collaborative document itself, as a Yjs update blob. Keeping it
-- here rather than in IndexedDB means one storage substrate, still OPFS, and
-- the room travels inside the exported .sqlite3 with the rest of the case.
CREATE TABLE IF NOT EXISTS precinct_doc (
  room     TEXT PRIMARY KEY,
  state    BLOB NOT NULL,
  saved_at TEXT NOT NULL
);
`;

/**
 * Columns added to `notebook` after v1 shipped, so a shared note can be told
 * apart from a private one. Applied by `createBureau` when they are missing —
 * `CREATE TABLE IF NOT EXISTS` will not add a column to a table that is
 * already there, and a detective's notebook is the one thing worth keeping.
 */
export const NOTEBOOK_COLUMNS: { name: string; ddl: string }[] = [
  { name: "shared_id", ddl: "ALTER TABLE notebook ADD COLUMN shared_id TEXT" },
  { name: "room", ddl: "ALTER TABLE notebook ADD COLUMN room TEXT" },
  { name: "author", ddl: "ALTER TABLE notebook ADD COLUMN author TEXT" },
];

/** One row per shared note, however many times the room is re-projected. */
export const NOTEBOOK_SHARED_INDEX =
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_notebook_shared ON notebook(shared_id) " +
  "WHERE shared_id IS NOT NULL";

/** Tables the schema browser should hide (spoilers / plumbing). */
export const HIDDEN_TABLES = new Set([
  "case_solution",
  "precinct_doc",
  "case_hints",
  "sqlite_sequence",
  "interviews_fts",
  "press_fts",
]);
