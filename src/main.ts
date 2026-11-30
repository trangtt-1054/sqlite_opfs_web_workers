import "./styles.css";
import { dbWorker, proxy } from "./db/client.ts";
import { clear, duration, el, qs } from "./ui/dom.ts";
import { startFpsMeter } from "./ui/fps.ts";
import { SqlEditor } from "./ui/editor.ts";
import { ResultsView } from "./ui/results.ts";
import { openAccusation } from "./ui/accuse.ts";
import { openModal, closeModal, promptModal } from "./ui/modal.ts";
import {
  renderPanel, TABS, TAB_LABELS, type PanelContext, type PrecinctView, type Tab,
} from "./ui/panels.ts";
import { readSeat } from "./precinct/identity.ts";
// Yjs, y-websocket and the collaborative editor are loaded only when a window
// actually joins a room — about 200 KB the solo game never downloads, and the
// README's "no server, no network" claim stays literally true when playing alone.
import type {
  Precinct, Accusation, PrecinctEvent, Presence, Relay, SharedNote,
} from "./precinct/room.ts";
import type { WarRoomEditor } from "./ui/war-room.ts";
import type { CaseBriefing, CaseStats, Row, StorageInfo, TableInfo } from "./db/types.ts";

/** Which window this is, which evidence file it owns, which room it joins. */
const seat = readSeat(window.location, window.history);

const OPENING_QUERY = `-- Halvard Precinct, 1928. Everything the city knows is in here.
-- ⌘/Ctrl + Enter runs the statement under the cursor.

SELECT * FROM case_files;
`;

const state = {
  storage: null as StorageInfo | null,
  sqliteVersion: "",
  briefing: null as CaseBriefing | null,
  stats: null as CaseStats | null,
  tables: [] as TableInfo[],
  notes: [] as Row[],
  history: [] as Row[],
  closed: [] as Row[],
  hints: [] as { step: number; text: string }[],
  hintTotal: 5,
  tab: "case" as Tab,

  // Precinct mode. All of it is a view of the Y.Doc; none of it is authored here.
  roster: [] as Presence[],
  feed: [] as PrecinctEvent[],
  board: [] as SharedNote[],
  charges: [] as Accusation[],
  hintOwners: new Map<number, { by: string; name: string; at: string }>(),
  relay: "offline" as Relay,
  openedBy: null as string | null,
};

let editor: SqlEditor;
let results: ResultsView;
let precinct: Precinct | null = null;
let warRoom: WarRoomEditor | null = null;
/** True while a city is being rebuilt, so a second trigger cannot overlap. */
let rebuilding = false;

// ---------------------------------------------------------------- app chrome

function shell(): HTMLElement {
  return el(
    "div",
    { class: "layout" },
    el(
      "header",
      { class: "top" },
      el(
        "div",
        { class: "brand" },
        el("span", { class: "logo" }, "◍"),
        el("h1", {}, "Nightwatch"),
        el("span", { class: "tagline" }, "a murder you solve in SQL"),
      ),
      el("div", { class: "badges", id: "badges" }),
      el("ul", { class: "roster-strip", id: "roster-strip" }),
      el(
        "div",
        { class: "top-actions" },
        el("button", { class: "ghost-button", id: "new-case" }, "New case"),
        el("button", { class: "primary-button", id: "accuse" }, "File charges"),
      ),
    ),
    el(
      "main",
      {},
      el(
        "aside",
        { class: "sidebar" },
        el("nav", { class: "tabs", id: "tabs" }),
        el("div", { class: "panel-host", id: "panel-host" }),
      ),
      el(
        "section",
        { class: "workspace" },
        el(
          "div",
          { class: "editor-wrap" },
          el("div", { class: "editor-host", id: "editor-host" }),
          el(
            "div",
            { class: "editor-bar" },
            el("button", { class: "primary-button", id: "run" }, "Run ⌘⏎"),
            el("button", { class: "ghost-button", id: "save-note" }, "Save to notebook ⌘S"),
            seat.room
              ? el("button", { class: "ghost-button", id: "war-toggle" }, "War room")
              : "",
            el("span", { class: "editor-hint" }, "queries run in a worker — this window never blocks"),
          ),
        ),
        // The second editor. Each detective keeps their own prompt above —
        // parallel work is the point of having four of them — and this one is
        // the shared surface where two people build one query together.
        seat.room
          ? el(
              "div",
              { class: "war-room", id: "war-room", hidden: true },
              el(
                "div",
                { class: "war-head" },
                el("h3", {}, "War room"),
                el("span", { class: "war-note" }, "one scratchpad, everyone's hands"),
                el("button", { class: "ghost-button tiny", id: "war-run" }, "Run ⌘⏎"),
                el("button", { class: "ghost-button tiny", id: "war-pin" }, "Pin to board"),
              ),
              el("div", { class: "war-host", id: "war-host" }),
            )
          : "",
        el("div", { class: "results", id: "results" }),
      ),
    ),
  );
}

// ------------------------------------------------------------- precinct chrome

function renderRoster(): void {
  const host = document.getElementById("roster-strip");
  if (!host) return;
  clear(host);
  if (!precinct) return;

  for (const who of state.roster) {
    host.appendChild(
      el(
        "li",
        { class: `roster-chip ${who.self ? "self" : ""}`, title: who.activity },
        el("span", { class: "dot", style: `background:${who.detective.colour}` }),
        who.detective.name,
      ),
    );
  }
  host.appendChild(
    el(
      "li",
      {
        class: `badge relay-${state.relay}`,
        title:
          state.relay === "connected"
            ? `relay ${seat.relay} · only the seed, the notes and the feed cross it`
            : "no relay — windows on this machine still sync over BroadcastChannel",
      },
      state.relay === "connected" ? `room ${precinct.room}` : `room ${precinct.room} · offline`,
    ),
  );
}

function precinctView(): PrecinctView | null {
  if (!precinct) return null;
  return {
    room: precinct.room,
    relay: state.relay,
    me: seat.detective,
    seed: precinct.seed(),
    openedBy: state.openedBy,
    roster: state.roster,
    feed: state.feed,
    sharedNotes: state.board,
    accusations: state.charges,
    hintOwners: state.hintOwners,
  };
}

function renderBadges(): void {
  const host = qs("#badges");
  clear(host);
  const { storage, stats } = state;
  if (storage) {
    host.appendChild(
      el(
        "span",
        {
          class: `badge ${storage.mode === "memory" ? "badge-warn" : "badge-good"}`,
          title: storage.note,
        },
        storage.mode === "memory" ? "in-memory (not saved)" : `persisted · ${storage.mode}`,
      ),
    );
  }
  if (stats) {
    host.appendChild(
      el(
        "span",
        { class: "badge", title: `generated in ${stats.generatedMs} ms inside the worker` },
        `${stats.rowCount.toLocaleString()} rows`,
      ),
    );
    host.appendChild(
      el("span", { class: "badge", id: "clock" }, duration(Date.now() - new Date(stats.startedAt).getTime())),
    );
  }
  host.appendChild(el("span", { class: "badge badge-fps", id: "fps" }, "— fps"));
}

function renderTabs(): void {
  const host = qs("#tabs");
  clear(host);
  for (const tab of TABS) {
    if (tab === "precinct" && !precinct) continue;
    host.appendChild(
      el(
        "button",
        {
          class: `tab ${state.tab === tab ? "active" : ""}`,
          onclick: () => {
            state.tab = tab;
            renderTabs();
            renderSidebar();
          },
        },
        TAB_LABELS[tab],
        tab === "hints" && state.hints.length
          ? el("span", { class: "tab-count" }, String(state.hints.length))
          : "",
        tab === "precinct" && state.roster.length
          ? el("span", { class: "tab-count" }, String(state.roster.length))
          : "",
      ),
    );
  }
}

function panelContext(): PanelContext {
  return {
    ...state,
    precinct: precinctView(),
    actions: {
      loadIntoEditor: (text) => editor.insert(text),
      runNow: (text) => {
        editor.value = text;
        void run();
      },
      revealHint: async (step) => {
        // In a room the hint set is the tally, so the claim goes to the CRDT
        // and the text is fetched without bumping the local counter. The
        // `hints` observer then does the same thing in every other window.
        if (precinct) {
          precinct.claimHint(step);
          await followHints();
        } else {
          const hint = await dbWorker.revealHint(step);
          state.hints.push({ step: hint.step, text: hint.text });
        }
        await refreshStats();
        renderTabs();
        renderSidebar();
      },
      deleteNote: async (id) => {
        state.notes = await dbWorker.deleteNote(id);
        renderSidebar();
      },
      exportDb: exportDatabase,
      newCase: promptNewCase,
      pinToBoard: (title, text) => {
        precinct?.shareNote(title, text);
      },
      unpinFromBoard: (id) => {
        precinct?.unshareNote(id);
      },
      loadIntoWarRoom: (text) => {
        void openWarRoom().then((editor) => editor?.append(text));
      },
    },
  };
}

function renderSidebar(): void {
  const host = qs("#panel-host");
  clear(host);
  host.appendChild(renderPanel(state.tab, panelContext()));
}

/**
 * The room changes far more often than anything needs redrawing — every
 * keystroke a collaborator makes is an awareness update — so renders are
 * coalesced.
 *
 * Deliberately a timer and not `requestAnimationFrame`: three of the four
 * windows in a precinct demo are behind another one, and a background tab gets
 * no frames at all. The roster has to keep moving there too.
 */
let paintQueued: ReturnType<typeof setTimeout> | null = null;
function repaint(): void {
  if (paintQueued) return;
  paintQueued = setTimeout(() => {
    paintQueued = null;
    renderRoster();
    renderTabs();
    renderSidebar();
  }, 16);
}

// -------------------------------------------------------------------- actions

async function run(text = editor.current.trim(), where = "their own prompt"): Promise<void> {
  if (!text) return;
  results.pending();
  precinct?.setActivity(`running ${oneLine(text)}`);
  const outcome = await dbWorker.query(text);
  results.render(outcome);
  precinct?.setActivity(
    outcome.error ? "arguing with SQLite" : `read ${outcome.rows.length} rows`,
  );
  if (precinct && !outcome.error) {
    precinct.log("query", `ran ${oneLine(text)} in ${where} — ${outcome.rows.length} rows`);
  }
  void refreshStats();
  if (state.tab === "notes") void refreshNotes().then(renderSidebar);
}

const oneLine = (text: string) => {
  const flat = text.replace(/--[^\n]*/g, "").replace(/\s+/g, " ").trim();
  return flat.length > 64 ? `${flat.slice(0, 64)}…` : flat;
};

async function refreshStats(): Promise<void> {
  const status = await dbWorker.status();
  state.stats = status.stats;
  state.sqliteVersion = status.sqliteVersion;
  renderBadges();
}

async function refreshNotes(): Promise<void> {
  state.notes = await dbWorker.notes();
  state.history = await dbWorker.history(12);
}

function saveNote(): void {
  const text = editor.current.trim();
  if (!text) return;
  promptModal({
    title: "Save to notebook",
    label: "Name this query",
    initial: suggestTitle(text),
    onSubmit: async (title) => {
      state.notes = await dbWorker.saveNote(title, text);
      state.history = await dbWorker.history(12);
      state.tab = "notes";
      renderTabs();
      renderSidebar();
    },
  });
}

const suggestTitle = (text: string) =>
  text.replace(/--[^\n]*/g, "").replace(/\s+/g, " ").trim().slice(0, 48);

async function exportDatabase(): Promise<void> {
  const bytes = await dbWorker.exportDb();
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  const url = URL.createObjectURL(new Blob([buffer], { type: "application/x-sqlite3" }));
  const link = el("a", { href: url, download: `nightwatch-${state.stats?.seed ?? "case"}.sqlite3` });
  link.click();
  URL.revokeObjectURL(url);
}

function promptNewCase(): void {
  const input = el("input", {
    type: "text",
    inputmode: "numeric",
    placeholder: "leave blank for a random case",
  });
  openModal(
    "New case",
    [
      el(
        "p",
        { class: "panel-note" },
        "A seed is a whole city: the same number always produces the same murder, ",
        "so a case can be shared. Your notebook and your record are kept.",
      ),
      el("label", { class: "picker" }, el("span", { class: "picker-label" }, "Seed"), input),
      el(
        "div",
        { class: "button-row right" },
        el(
          "button",
          {
            class: "primary-button",
            onclick: () => {
              const seed = Number(input.value.trim());
              closeModal();
              void newCase(Number.isFinite(seed) && seed > 0 ? Math.floor(seed) : undefined);
            },
          },
          "Open the file",
        ),
      ),
    ],
  );
}

// ------------------------------------------------------------ precinct mode

/**
 * Joins the room named in the URL.
 *
 * The Y.Doc is restored from SQLite first, then the relay is connected, so a
 * reload shows the room as it was before the first sync message lands. The
 * database itself is never restored from anywhere: it is rebuilt from the seed.
 */
async function joinRoom(): Promise<void> {
  if (!seat.room) return;

  const { Precinct } = await import("./precinct/room.ts");
  precinct = new Precinct({
    room: seat.room,
    relay: seat.relay,
    me: seat.detective,
    // Step 7: no y-indexeddb. The room lives in the same OPFS database as the
    // evidence, and travels inside the exported .sqlite3 with it.
    storage: {
      load: (room) => dbWorker.loadRoomState(room),
      save: (room, update) => dbWorker.saveRoomState(room, update),
    },
    onChange: (what) => void onRoomChange(what),
  });

  await precinct.open();
  readRoom();
  precinct.log("join", "reported for duty");
}

/** Pulls the room's state out of the CRDT into the render state. */
function readRoom(): void {
  if (!precinct) return;
  state.roster = precinct.roster();
  state.feed = precinct.events();
  state.board = precinct.sharedNotes();
  state.charges = precinct.accusations();
  state.hintOwners = precinct.hintOwners();
  state.relay = precinct.relay();
  const openedBy = precinct.doc.getMap("case").get("openedBy");
  state.openedBy = typeof openedBy === "string" ? openedBy : null;
}

async function onRoomChange(
  what: "roster" | "notes" | "events" | "hints" | "accusations" | "seed" | "relay",
): Promise<void> {
  if (!precinct) return;
  readRoom();

  if (what === "seed") await followRoomSeed();
  if (what === "hints") await followHints();
  if (what === "notes" || what === "events") scheduleProjection();

  repaint();
}

/**
 * **The join handshake.** Somebody else picked a five-digit number; this window
 * rebuilds their city from it. Nothing but the number crossed the wire — the
 * generator is a seeded mulberry32 and every date in it is derived, so the
 * 300,000 rows that come out here are byte-for-byte the ones over there.
 */
async function followRoomSeed(): Promise<void> {
  const roomSeed = precinct?.seed();
  if (roomSeed === null || roomSeed === undefined) return;
  if (rebuilding || roomSeed === state.stats?.seed) return;
  await newCase(roomSeed, { announce: false });
}

/**
 * Trap 1, on the reading side. `hints_used` in SQLite is now a projection of
 * the set's size, never a counter this window increments.
 */
async function followHints(): Promise<void> {
  if (!precinct || !state.stats) return;
  const owners = precinct.hintOwners();
  state.hintOwners = owners;
  await dbWorker.setHintsUsed(owners.size);

  // Keyed by step, not appended: claiming a hint fires the observer *and*
  // returns to the caller, so two passes over this can be in flight at once.
  // Both then reach the same answer instead of showing the hint twice.
  const texts = new Map(state.hints.map((hint) => [hint.step, hint.text]));
  for (const step of owners.keys()) {
    if (texts.has(step)) continue;
    try {
      texts.set(step, (await dbWorker.revealHint(step, false)).text);
    } catch {
      // The city is mid-rebuild and has no hints in it yet. The next change
      // to the hint set replays this.
      return;
    }
  }
  state.hints = [...texts]
    .map(([step, text]) => ({ step, text }))
    .sort((a, b) => a.step - b.step);
  await refreshStats();
}

/**
 * Yjs → SQLite, one direction. Rows are not CRDTs, so nothing here ever writes
 * back; `projectRoom` is written as upserts keyed on the document's own ids and
 * can be replayed from scratch at any moment.
 */
let projectionQueued: ReturnType<typeof setTimeout> | null = null;
function scheduleProjection(): void {
  if (projectionQueued) clearTimeout(projectionQueued);
  projectionQueued = setTimeout(() => {
    projectionQueued = null;
    void projectRoom();
  }, 250);
}

async function projectRoom(): Promise<void> {
  if (!precinct) return;
  await dbWorker.projectRoom(precinct.room, precinct.events(), precinct.sharedNotes());
  await refreshNotes();
  repaint();
}

// ----------------------------------------------------------------- war room

async function openWarRoom(): Promise<WarRoomEditor | null> {
  const host = document.getElementById("war-room");
  if (!host || !precinct) return null;
  host.removeAttribute("hidden");
  host.parentElement?.classList.add("war-open");
  if (!warRoom) {
    const { WarRoomEditor } = await import("./ui/war-room.ts");
    warRoom = new WarRoomEditor({
      parent: qs("#war-host"),
      text: precinct.warRoom,
      awareness: precinct.awareness,
      tables: state.tables,
      onRun: () => void run(warRoom?.current ?? "", "the war room"),
      onActivity: () => precinct?.setActivity("typing in the war room"),
    });
  }
  warRoom.focus();
  return warRoom;
}

function toggleWarRoom(): void {
  const host = document.getElementById("war-room");
  if (!host) return;
  if (host.hasAttribute("hidden")) void openWarRoom();
  else {
    host.setAttribute("hidden", "");
    host.parentElement?.classList.remove("war-open");
  }
}

// ------------------------------------------------------------- case lifecycle

function overlay(): { set(fraction: number, label: string): void; done(): void } {
  const bar = el("div", { class: "bar-fill" });
  const label = el("p", { class: "overlay-label" }, "Waking the precinct…");
  const host = el(
    "div",
    { class: "overlay" },
    el(
      "div",
      { class: "overlay-inner" },
      el("h2", {}, "Assembling a city"),
      el("div", { class: "bar" }, bar),
      label,
      el(
        "p",
        { class: "overlay-note" },
        "Three hundred thousand rows are being written to SQLite in a worker thread. ",
        "Watch the frame counter: the main thread hasn't noticed a thing.",
      ),
      el("div", { class: "spinner-big" }),
    ),
  );
  document.body.appendChild(host);
  return {
    set(fraction, text) {
      bar.style.width = `${Math.round(fraction * 100)}%`;
      label.textContent = text;
    },
    done() {
      host.remove();
    },
  };
}

/**
 * Builds a city.
 *
 * `announce` is false when this window is *following* the room — the seed
 * already came from the Y.Doc, and writing it back would be a loop.
 */
async function newCase(seed?: number, options: { announce?: boolean } = {}): Promise<void> {
  const announce = options.announce ?? true;
  const chosen = seed ?? Math.floor(Math.random() * 90000) + 10000;
  const progress = overlay();
  rebuilding = true;
  try {
    if (precinct) {
      precinct.setActivity(announce ? `opening case ${chosen}` : `rebuilding case ${chosen}`);
    }
    const created = await dbWorker.newCase(
      chosen,
      proxy((fraction: number, label: string) => progress.set(fraction, label)),
    );
    state.briefing = created.briefing;
    state.stats = created.stats;
    state.hints = [];
    state.tables = await dbWorker.tables();
    state.hintTotal = await dbWorker.hintCount();
    state.closed = await dbWorker.closedCases();
    await refreshNotes();
    editor.useSchema(state.tables);
    editor.value = OPENING_QUERY;
    state.tab = "case";
    renderBadges();
    renderTabs();
    renderSidebar();
    results.render({ columns: [], rows: [], elapsedMs: 0, truncated: false, changes: 0 });
    // Announcing after the local rebuild means the observer that fires in this
    // window finds the seed it already has, and does nothing.
    if (precinct && announce) precinct.claimSeed(chosen);
    precinct?.setActivity("reading the case file");
    await run();
    // A rebuild wipes the local hint texts; the room still knows who took what.
    if (precinct) await followHints();
  } finally {
    rebuilding = false;
    progress.done();
  }
}

function openAccuseDialog(): void {
  openAccusation({
    search: (term) => dbWorker.suspects(term),
    submit: (culpritId, mastermindId) => dbWorker.accuse(culpritId, mastermindId),
    // Trap 2: this is not a merge. Every filing is appended, and the array
    // keeps the disagreement rather than resolving it away.
    onFiled: ({ culprit, mastermind, verdict }) =>
      precinct?.fileAccusation({ culprit, mastermind, solved: verdict.solved }),
    onSolved: async () => {
      state.closed = await dbWorker.closedCases();
      await refreshStats();
      state.tab = "record";
      renderTabs();
      renderSidebar();
    },
    onNewCase: () => {
      closeModal();
      void newCase();
    },
  });
}

/**
 * Which city this window ends up holding.
 *
 * Alone, that is whatever is already in OPFS. In a room it is whatever the room
 * says — and if the room has not picked yet, this detective picks for everyone.
 */
async function openTheCase(): Promise<void> {
  const roomSeed = precinct?.seed() ?? null;
  const local = state.stats;

  if (precinct && roomSeed === null) {
    // First one through the door. An open case gets adopted so a detective who
    // was midway through does not lose it just by inviting someone.
    if (local && state.briefing) {
      await resumeCase();
      precinct.claimSeed(local.seed);
    } else {
      await newCase();
    }
    return;
  }

  if (precinct && roomSeed !== null && roomSeed !== local?.seed) {
    // The handshake: a five-digit integer arrives, 300,000 rows come out.
    await newCase(roomSeed, { announce: false });
    return;
  }

  if (state.briefing && state.stats) await resumeCase();
  else {
    renderSidebar();
    await newCase();
  }
}

/** Picks a case back up where OPFS left it. */
async function resumeCase(): Promise<void> {
  if (!state.stats) return;
  state.tables = await dbWorker.tables();
  state.hintTotal = await dbWorker.hintCount();
  state.closed = await dbWorker.closedCases();
  await refreshNotes();

  if (precinct) {
    // The room's hint set is the record, not this window's local counter.
    await followHints();
  } else {
    for (let step = 1; step <= state.stats.hintsUsed; step++) {
      const hint = await dbWorker.revealHint(step);
      state.hints.push({ step: hint.step, text: hint.text });
    }
  }

  editor.useSchema(state.tables);
  renderSidebar();
  results.render({ columns: [], rows: [], elapsedMs: 0, truncated: false, changes: 0 });

  if (state.stats.solvedAt) {
    openModal("Case already closed", [
      el(
        "p",
        {},
        `Seed ${state.stats.seed} was closed on ` +
          `${new Date(state.stats.solvedAt).toLocaleString()}. ` +
          `Start a new case when you're ready.`,
      ),
      el(
        "div",
        { class: "button-row right" },
        el(
          "button",
          {
            class: "primary-button",
            onclick: () => {
              closeModal();
              void newCase();
            },
          },
          "New case",
        ),
      ),
    ]);
  }
}

// ----------------------------------------------------------------------- boot

async function boot(): Promise<void> {
  const app = qs("#app");
  const bootStatus = document.querySelector(".boot-status");

  startFpsMeter((fps) => {
    const badge = document.getElementById("fps");
    if (badge) badge.textContent = `${fps} fps`;
  });

  if (bootStatus) bootStatus.textContent = "Starting SQLite in a worker…";
  state.storage = await dbWorker.init(seat.detective.id);
  // A debug handle: what this window is, and a passthrough to the worker. The
  // multi-tab spike (test/multitab.ts) drives four windows through it, and it
  // offers nothing the SQL prompt does not already offer a curious player.
  Object.assign(window as unknown as Record<string, unknown>, {
    __nightwatch: {
      seat,
      storage: state.storage,
      query: (text: string) => dbWorker.query(text),
    },
  });
  const status = await dbWorker.status();
  state.sqliteVersion = status.sqliteVersion;
  state.briefing = status.briefing;
  state.stats = status.stats;

  clear(app);
  app.removeAttribute("aria-busy");
  app.appendChild(shell());

  results = new ResultsView(qs("#results"));
  editor = new SqlEditor(qs("#editor-host"), OPENING_QUERY, () => void run());

  qs("#run").addEventListener("click", () => void run());
  qs("#save-note").addEventListener("click", saveNote);
  qs("#new-case").addEventListener("click", promptNewCase);
  qs("#accuse").addEventListener("click", openAccuseDialog);
  document.getElementById("war-toggle")?.addEventListener("click", toggleWarRoom);
  document.getElementById("war-run")?.addEventListener("click", () =>
    void run(warRoom?.current ?? "", "the war room"),
  );
  document.getElementById("war-pin")?.addEventListener("click", () => {
    const text = warRoom?.current.trim();
    if (text) precinct?.shareNote(suggestTitle(text), text);
  });
  window.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      saveNote();
    }
  });
  // The room is worth a clean goodbye: flush the Y.Doc and take this detective
  // off the roster rather than waiting for the relay to time them out.
  window.addEventListener("pagehide", () => {
    precinct?.log("leave", "went off duty");
    void precinct?.flush();
  });

  if (seat.room) {
    await joinRoom();
  }

  renderBadges();
  renderTabs();

  await openTheCase();

  // Keep the elapsed clock honest without re-rendering anything else.
  window.setInterval(() => {
    const clock = document.getElementById("clock");
    if (clock && state.stats) {
      clock.textContent = duration(Date.now() - new Date(state.stats.startedAt).getTime());
    }
  }, 1000);
}

boot().catch((error: unknown) => {
  const app = document.getElementById("app");
  if (!app) throw error;
  clear(app);
  app.appendChild(
    el(
      "div",
      { class: "boot" },
      el(
        "div",
        { class: "boot-inner" },
        el("h1", {}, "The evidence room is jammed"),
        el("pre", { class: "error" }, error instanceof Error ? error.stack ?? error.message : String(error)),
        el(
          "p",
          {},
          "If this is a storage problem, a hard reload usually clears it. A second tab ",
          "holding the same case file is the usual cause.",
        ),
      ),
    ),
  );
  console.error(error);
});
