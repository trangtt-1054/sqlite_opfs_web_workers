import { duration, el, plural } from "./dom.ts";
import { openModal } from "./modal.ts";
import type { CaseBriefing, CaseStats, Row, StorageInfo, TableInfo } from "../db/types.ts";
import type { Detective } from "../precinct/identity.ts";
import type { Accusation, Presence, PrecinctEvent, Relay, SharedNote } from "../precinct/room.ts";

export interface PanelActions {
  loadIntoEditor(sql: string): void;
  runNow(sql: string): void;
  revealHint(step: number): void;
  deleteNote(id: number): void;
  exportDb(): void;
  newCase(): void;
  /** Precinct mode only — no-ops when this window is playing alone. */
  pinToBoard(title: string, sql: string): void;
  unpinFromBoard(sharedId: string): void;
  loadIntoWarRoom(sql: string): void;
}

/** Everything the sidebar knows about the room. Null when playing alone. */
export interface PrecinctView {
  room: string;
  relay: Relay;
  me: Detective;
  seed: number | null;
  openedBy: string | null;
  roster: Presence[];
  feed: PrecinctEvent[];
  sharedNotes: SharedNote[];
  accusations: Accusation[];
  hintOwners: Map<number, { by: string; name: string; at: string }>;
}

export interface PanelContext {
  briefing: CaseBriefing | null;
  stats: CaseStats | null;
  storage: StorageInfo | null;
  sqliteVersion: string;
  tables: TableInfo[];
  notes: Row[];
  history: Row[];
  closed: Row[];
  hints: { step: number; text: string }[];
  hintTotal: number;
  precinct: PrecinctView | null;
  actions: PanelActions;
}

export const TABS = ["case", "schema", "notes", "hints", "precinct", "record"] as const;
export type Tab = (typeof TABS)[number];

export const TAB_LABELS: Record<Tab, string> = {
  case: "Case file",
  schema: "Evidence",
  notes: "Notebook",
  hints: "Hints",
  precinct: "Precinct",
  record: "Record",
};

export function renderPanel(tab: Tab, ctx: PanelContext): HTMLElement {
  switch (tab) {
    case "case":
      return casePanel(ctx);
    case "schema":
      return schemaPanel(ctx);
    case "notes":
      return notesPanel(ctx);
    case "hints":
      return hintsPanel(ctx);
    case "precinct":
      return precinctPanel(ctx);
    case "record":
      return recordPanel(ctx);
  }
}

// ------------------------------------------------------------------ case file

function casePanel(ctx: PanelContext): HTMLElement {
  const { briefing } = ctx;
  if (!briefing) return el("div", { class: "panel" }, el("p", { class: "empty" }, "No case loaded."));

  return el(
    "div",
    { class: "panel" },
    el(
      "div",
      { class: "stamp" },
      el("span", {}, briefing.caseNo),
      el("span", { class: "stamp-offense" }, briefing.offense),
    ),
    el(
      "dl",
      { class: "facts" },
      ...factRows([
        ["Deceased", briefing.victim],
        ["Where", `${briefing.venue}, ${briefing.district}`],
        ["When", briefing.occurredOn],
        ["Seed", String(briefing.seed)],
      ]),
    ),
    el("article", { class: "document" }, briefing.summary),
    el(
      "div",
      { class: "howto" },
      el("h3", {}, "How this works"),
      el(
        "p",
        {},
        "Everything the city knows is in the database on the ",
        el("em", {}, "Evidence"),
        " tab. Ask it questions. Nothing is hidden from you except the answer.",
      ),
      el(
        "p",
        {},
        "Two things will close this case: the man who did it, and the man who paid for it. ",
        "When you have both names, file charges.",
      ),
      el(
        "button",
        {
          class: "ghost-button",
          onclick: () => ctx.actions.runNow("SELECT * FROM case_files;"),
        },
        "Start with the paperwork →",
      ),
    ),
  );
}

function factRows(pairs: [string, string][]): HTMLElement[] {
  return pairs.flatMap(([key, value]) => [el("dt", {}, key), el("dd", {}, value)]);
}

// -------------------------------------------------------------------- schema

function schemaPanel(ctx: PanelContext): HTMLElement {
  const total = ctx.tables.reduce((sum, t) => sum + t.rows, 0);
  const gameTables = ctx.tables.filter((t) => !PLAYER_TABLES.has(t.name));
  const ownTables = ctx.tables.filter((t) => PLAYER_TABLES.has(t.name));

  return el(
    "div",
    { class: "panel" },
    el(
      "p",
      { class: "panel-note" },
      plural(total, "row"),
      " of evidence across ",
      plural(ctx.tables.length, "table"),
      ". Click a table to query it; click a column to paste its name.",
    ),
    ...gameTables.map((table) => tableCard(table, ctx)),
    el("h3", { class: "panel-heading" }, "Your own tables"),
    ...ownTables.map((table) => tableCard(table, ctx)),
  );
}

const PLAYER_TABLES = new Set([
  "notebook", "query_log", "progress", "closed_cases", "precinct_events",
]);

function tableCard(table: TableInfo, ctx: PanelContext): HTMLElement {
  return el(
    "details",
    { class: "table-card" },
    el(
      "summary",
      {},
      el(
        "button",
        {
          class: "table-name",
          title: `SELECT * FROM ${table.name} LIMIT 20`,
          onclick: (event: Event) => {
            event.preventDefault();
            event.stopPropagation();
            ctx.actions.runNow(`SELECT * FROM ${table.name} LIMIT 20;`);
          },
        },
        table.name,
      ),
      el("span", { class: "table-rows" }, table.rows.toLocaleString()),
    ),
    el(
      "ul",
      { class: "columns" },
      ...table.columns.map((column) =>
        el(
          "li",
          {},
          el(
            "button",
            { class: "column-name", onclick: () => ctx.actions.loadIntoEditor(column.name) },
            column.name,
          ),
          el("span", { class: "column-type" }, column.type.toLowerCase()),
        ),
      ),
    ),
  );
}

// ------------------------------------------------------------------- notebook

function notesPanel(ctx: PanelContext): HTMLElement {
  // Notes pinned to the precinct board are projected into this same table, but
  // they belong to the room and are shown there; these are the private ones.
  const mine = ctx.notes.filter((note) => !note.shared_id);

  return el(
    "div",
    { class: "panel" },
    el(
      "p",
      { class: "panel-note" },
      "Saved queries live in the same database as the evidence — they survive ",
      "a reload, and a new case.",
    ),
    mine.length
      ? el(
          "ul",
          { class: "note-list" },
          ...mine.map((note) =>
            el(
              "li",
              {},
              el(
                "button",
                { class: "note-title", onclick: () => ctx.actions.loadIntoEditor(String(note.sql)) },
                String(note.title),
              ),
              el("code", { class: "note-sql" }, String(note.sql).slice(0, 90)),
              ctx.precinct
                ? el(
                    "button",
                    {
                      class: "icon-button tiny",
                      title: "Pin to the precinct board",
                      onclick: () =>
                        ctx.actions.pinToBoard(String(note.title), String(note.sql)),
                    },
                    "⇪",
                  )
                : "",
              el(
                "button",
                {
                  class: "icon-button tiny",
                  title: "Delete",
                  onclick: () => ctx.actions.deleteNote(Number(note.id)),
                },
                "×",
              ),
            ),
          ),
        )
      : el("p", { class: "empty" }, "Nothing saved yet. Press ⌘S over the editor."),
    el("h3", { class: "panel-heading" }, "Recently run"),
    ctx.history.length
      ? el(
          "ul",
          { class: "history" },
          ...ctx.history.map((row) =>
            el(
              "li",
              { class: Number(row.ok) ? "" : "failed" },
              el(
                "button",
                { onclick: () => ctx.actions.loadIntoEditor(String(row.sql)) },
                el("code", {}, oneLine(String(row.sql))),
              ),
              el("span", { class: "history-meta" }, `${Number(row.rows)} rows · ${Number(row.ms).toFixed(1)}ms`),
            ),
          ),
        )
      : el("p", { class: "empty" }, "No queries yet."),
  );
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 80);

// ---------------------------------------------------------------------- hints

function hintsPanel(ctx: PanelContext): HTMLElement {
  const next = ctx.hints.length + 1;
  return el(
    "div",
    { class: "panel" },
    el(
      "p",
      { class: "panel-note" },
      ctx.precinct
        ? "Hints are stored in the database, obfuscated. In a precinct room they are a " +
          "shared set — one detective asking spends it for everybody, and the tally is " +
          "the size of the set, not a counter two people can overwrite."
        : "Hints are stored in the database, obfuscated. Asking for one goes on your record.",
    ),
    ...ctx.hints.map((hint) => {
      const who = ctx.precinct?.hintOwners.get(hint.step);
      return el(
        "div",
        { class: "hint" },
        el("span", { class: "hint-step" }, `Hint ${hint.step}`),
        who ? el("span", { class: "hint-who" }, `asked for by ${who.name}`) : "",
        el("p", { html: markup(hint.text) }),
      );
    }),
    next <= ctx.hintTotal
      ? el(
          "button",
          { class: "ghost-button", onclick: () => ctx.actions.revealHint(next) },
          `Ask D.I. Rourke for hint ${next} of ${ctx.hintTotal}`,
        )
      : el("p", { class: "empty" }, "That is every hint there is. You are on your own now."),
  );
}

/** Backtick spans in hint text become code. */
const markup = (text: string) =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/`([^`]+)`/g, "<code>$1</code>");

// ------------------------------------------------------------------- precinct

const RELAY_COPY: Record<Relay, string> = {
  connected: "relay connected",
  connecting: "reaching for the relay…",
  offline: "relay offline",
};

function precinctPanel(ctx: PanelContext): HTMLElement {
  const room = ctx.precinct;
  if (!room) {
    return el(
      "div",
      { class: "panel" },
      el("p", { class: "empty" }, "You are working this case alone."),
      el(
        "p",
        { class: "panel-note" },
        "Add ",
        el("code", {}, "?room=halvard-nights"),
        " to the address to open a precinct room, and send the same link to another ",
        "detective. They will not download your database — they will be handed the ",
        "seed and rebuild the city themselves.",
      ),
    );
  }

  return el(
    "div",
    { class: "panel" },
    el(
      "div",
      { class: "stamp" },
      el("span", {}, room.room),
      el("span", { class: `stamp-offense relay-${room.relay}` }, RELAY_COPY[room.relay]),
    ),
    el(
      "p",
      { class: "panel-note" },
      room.relay === "offline"
        ? "No relay. Windows on this machine still see each other over BroadcastChannel; " +
          "other machines will not. Start one with npm run precinct."
        : "The seed, the notes, the scratchpad and this feed cross the wire. " +
          "The evidence never does.",
    ),
    el(
      "dl",
      { class: "facts" },
      ...factRows([
        ["Case", room.seed === null ? "not yet chosen" : String(room.seed)],
        ["Opened by", room.openedBy ?? "—"],
        ["On duty", plural(room.roster.length, "detective")],
      ]),
    ),

    el("h3", { class: "panel-heading" }, "On duty"),
    el(
      "ul",
      { class: "roster" },
      ...room.roster.map((who) =>
        el(
          "li",
          { class: who.self ? "self" : "" },
          el("span", { class: "dot", style: `background:${who.detective.colour}` }),
          el("span", { class: "roster-name" }, who.detective.name),
          who.self ? el("span", { class: "roster-you" }, "you") : "",
          el("span", { class: "roster-activity" }, who.activity),
        ),
      ),
    ),

    el("h3", { class: "panel-heading" }, "The board"),
    room.sharedNotes.length
      ? el(
          "ul",
          { class: "note-list board" },
          ...room.sharedNotes.map((note) =>
            el(
              "li",
              {},
              el(
                "button",
                { class: "note-title", onclick: () => ctx.actions.loadIntoEditor(note.sql) },
                note.title,
              ),
              el("span", { class: "note-author" }, note.authorName),
              el("code", { class: "note-sql" }, note.sql.slice(0, 90)),
              el(
                "button",
                {
                  class: "icon-button tiny",
                  title: "Send to the war room",
                  onclick: () => ctx.actions.loadIntoWarRoom(note.sql),
                },
                "⇥",
              ),
              el(
                "button",
                {
                  class: "icon-button tiny",
                  title: "Take off the board",
                  onclick: () => ctx.actions.unpinFromBoard(note.id),
                },
                "×",
              ),
            ),
          ),
        )
      : el("p", { class: "empty" }, "Nothing pinned. Save a query, then press ⇪ on it."),

    ...(room.accusations.length
      ? [
          el("h3", { class: "panel-heading" }, "Charges filed"),
          el(
            "ul",
            { class: "charges" },
            ...room.accusations.map((charge, index) =>
              el(
                "li",
                { class: charge.solved ? "stuck" : "" },
                el("span", { class: "charge-order" }, `#${index + 1}`),
                el("strong", {}, charge.detectiveName),
                ` charged ${charge.culprit}, paid by ${charge.mastermind} — `,
                charge.solved ? "it stuck" : "thrown out",
              ),
            ),
          ),
          // Trap 2: two detectives naming different suspects at once is a real
          // disagreement. The array keeps both; document order decides.
          el(
            "p",
            { class: "panel-note" },
            "Charges are append-only. Two detectives filing at the same moment both go ",
            "on the record in the order the document settled on, the same order in every ",
            "window — nothing is merged away.",
          ),
        ]
      : []),

    el("h3", { class: "panel-heading" }, "Activity"),
    room.feed.length
      ? el(
          "ul",
          { class: "feed" },
          ...room.feed
            .slice()
            .reverse()
            .slice(0, 40)
            .map((event) =>
              el(
                "li",
                {},
                el("span", { class: "feed-time" }, new Date(event.at).toLocaleTimeString()),
                el("strong", {}, event.detectiveName),
                ` ${event.detail}`,
              ),
            ),
        )
      : el("p", { class: "empty" }, "Nothing has happened yet."),
    el(
      "button",
      {
        class: "ghost-button",
        onclick: () =>
          ctx.actions.runNow(
            "SELECT at, who, kind, detail FROM precinct_events\n" +
              `WHERE room = '${room.room.replace(/'/g, "''")}'\n` +
              "ORDER BY at DESC LIMIT 50;",
          ),
      },
      "Query the feed in SQL →",
    ),
  );
}

// --------------------------------------------------------------------- record

function recordPanel(ctx: PanelContext): HTMLElement {
  const { stats, storage } = ctx;
  return el(
    "div",
    { class: "panel" },
    el(
      "dl",
      { class: "facts" },
      ...factRows([
        ["Storage", storage ? `${storage.mode}` : "—"],
        ["Cross-origin isolated", storage ? String(storage.crossOriginIsolated) : "—"],
        ["SQLite", ctx.sqliteVersion || "—"],
        ["Rows generated", stats ? stats.rowCount.toLocaleString() : "—"],
        ["Generation time", stats ? `${stats.generatedMs.toLocaleString()} ms` : "—"],
        ["Queries run", stats ? String(stats.queriesRun) : "—"],
        ["Hints used", stats ? String(stats.hintsUsed) : "—"],
        ["Charges filed", stats ? String(stats.accusations) : "—"],
        [
          "On the case",
          stats ? duration(Date.now() - new Date(stats.startedAt).getTime()) : "—",
        ],
      ]),
    ),
    storage ? el("p", { class: "panel-note" }, storage.note) : "",
    el(
      "div",
      { class: "button-row" },
      el("button", { class: "ghost-button", onclick: () => ctx.actions.exportDb() }, "Export .sqlite3"),
      el("button", { class: "ghost-button", onclick: () => ctx.actions.newCase() }, "New case…"),
    ),
    el("h3", { class: "panel-heading" }, "Closed cases"),
    ctx.closed.length
      ? el(
          "ul",
          { class: "closed-list" },
          ...ctx.closed.map((row) =>
            el(
              "li",
              {},
              el("strong", {}, `seed ${row.seed}`),
              ` · ${plural(Number(row.queries_run), "query", "queries")} · ` +
                `${plural(Number(row.hints_used), "hint")} · ` +
                `${plural(Number(row.accusations), "charge")}`,
              Number(row.full_marks)
                ? el("span", { class: "full-marks", title: "First charge, no hints" }, "clean")
                : "",
            ),
          ),
        )
      : el("p", { class: "empty" }, "No cases closed yet."),
    el(
      "button",
      {
        class: "text-button",
        onclick: () =>
          openModal("About Nightwatch", [aboutContent(ctx)], { wide: true }),
      },
      "How this app is built →",
    ),
  );
}

function aboutContent(ctx: PanelContext): HTMLElement {
  return el(
    "div",
    { class: "about" },
    el("p", {}, el("strong", {}, "Nightwatch"), " is a detective game with no server in it."),
    el(
      "p",
      {},
      "Each case is a synthetic 1928 city — people, addresses, club rosters, vehicle ",
      "registrations, tram taps, CCTV sightings, telephone logs, bank transfers, witness ",
      "statements and newspaper archives — generated from a seed and written into a real ",
      "SQLite database in your browser's origin-private file system.",
    ),
    el(
      "ul",
      {},
      el("li", {}, "The generator and every query run inside a Web Worker, reached over Comlink."),
      el("li", {}, "The worker owns an OPFS-backed SQLite database via ", el("code", {}, "sqlite3.oo1.OpfsDb"), "."),
      el("li", {}, "Blocking, synchronous file I/O in that worker is harmless: the main thread only draws."),
      el("li", {}, "Full-text search over statements and press cuttings uses FTS5."),
      el(
        "li",
        {},
        "Before a case is handed to you, the generator runs the canonical solution path and ",
        "repairs any coincidence that made a step ambiguous.",
      ),
    ),
    el(
      "p",
      { class: "panel-note" },
      `Storage mode: ${ctx.storage?.mode ?? "?"} · crossOriginIsolated: ` +
        `${ctx.storage?.crossOriginIsolated ?? "?"} · SQLite ${ctx.sqliteVersion}`,
    ),
  );
}
