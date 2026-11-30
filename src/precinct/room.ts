/**
 * The precinct room: everything four detectives share, and nothing they don't.
 *
 * Yjs owns the collaborative state and SQLite projects it, not the reverse.
 * Rows are not CRDTs, and going the other way would mean hand-rolling change
 * capture over every write the game makes.
 *
 * What crosses the wire is the seed, the notes, the war-room text, who took
 * which hint, who filed which charge, and an activity feed. A couple of KB. The
 * 25 MB city is never sent: it is rebuilt locally from `caseSeed`, because
 * `src/game/rng.ts` is a seeded mulberry32 and the generator is pure.
 *
 * This module runs on the **main thread**. The worker stays SQLite-only, so the
 * "UI never touches SQLite" rule survives — the UI now also owns a CRDT, and
 * pushes projections down through the existing Comlink bridge.
 */
import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import { Awareness } from "y-protocols/awareness";
import { colourFor, colourLight, type Detective } from "./identity.ts";
import type { EventKind, PrecinctEvent, SharedNote } from "../db/types.ts";

export type { EventKind, PrecinctEvent, SharedNote };

// ------------------------------------------------------------------ the shapes

export interface Accusation {
  id: string;
  at: string;
  detective: string;
  detectiveName: string;
  culprit: string;
  mastermind: string;
  solved: boolean;
}

export interface Presence {
  detective: Detective;
  /** What they are doing right now — never persisted, never in the doc. */
  activity: string;
  self: boolean;
}

/** Where a room's Y.Doc is kept between visits. Backed by SQLite, via the worker. */
export interface RoomStorage {
  load(room: string): Promise<Uint8Array | null>;
  save(room: string, state: Uint8Array): Promise<void>;
}

export type Relay = "connecting" | "connected" | "offline";

export interface PrecinctOptions {
  room: string;
  relay: string;
  me: Detective;
  storage?: RoomStorage;
  /**
   * `"none"` builds the room with no provider at all — the document and its
   * rules, with nothing carrying updates anywhere. The test suite drives two of
   * these and wires them together by hand, which is how the merge behaviour
   * gets asserted without a network.
   */
  transport?: "websocket" | "none";
  /** Fired for anything a renderer would care about. Coalesced by the caller. */
  onChange(what: "roster" | "notes" | "events" | "hints" | "accusations" | "seed" | "relay"): void;
}

const SAVE_DEBOUNCE_MS = 1200;
/** The feed is a feed, not a ledger — charges live in their own array. */
const FEED_CAP = 300;
const FEED_TRIM = 100;
/** How long to wait for the relay before deciding this detective is first in. */
const HANDSHAKE_TIMEOUT_MS = 2500;

const newId = () =>
  globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

// ------------------------------------------------------------------- the room

export class Precinct {
  readonly room: string;
  readonly me: Detective;
  readonly doc: Y.Doc;
  readonly awareness: Awareness;

  /** The co-edited scratchpad. Bound to CodeMirror in `ui/war-room.ts`. */
  readonly warRoom: Y.Text;

  private readonly provider: WebsocketProvider | null;
  private readonly caseMap: Y.Map<unknown>;
  private readonly notesArray: Y.Array<Y.Map<string>>;
  private readonly hintsMap: Y.Map<{ by: string; name: string; at: string }>;
  private readonly eventsArray: Y.Array<PrecinctEvent>;
  private readonly accusationsArray: Y.Array<Accusation>;
  private readonly storage?: RoomStorage;
  private readonly onChange: PrecinctOptions["onChange"];

  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private relayState: Relay = "connecting";

  constructor(options: PrecinctOptions) {
    this.room = options.room;
    this.me = options.me;
    this.storage = options.storage;
    this.onChange = options.onChange;

    this.doc = new Y.Doc();
    this.caseMap = this.doc.getMap("case");
    this.notesArray = this.doc.getArray("notes");
    this.warRoom = this.doc.getText("warRoom");
    this.hintsMap = this.doc.getMap("hints");
    this.eventsArray = this.doc.getArray("events");
    this.accusationsArray = this.doc.getArray("accusations");

    // `connect: false` so a persisted Y.Doc can be applied before the first
    // sync message arrives — otherwise a reload briefly shows an empty room.
    this.provider =
      options.transport === "none"
        ? null
        : new WebsocketProvider(options.relay, options.room, this.doc, { connect: false });
    this.awareness = this.provider?.awareness ?? new Awareness(this.doc);

    this.caseMap.observe(() => this.onChange("seed"));
    this.notesArray.observeDeep(() => this.onChange("notes"));
    this.hintsMap.observe(() => this.onChange("hints"));
    this.eventsArray.observe(() => this.onChange("events"));
    this.accusationsArray.observe(() => this.onChange("accusations"));
    this.awareness.on("change", () => this.onChange("roster"));

    if (this.provider) {
      this.provider.on("status", ({ status }: { status: string }) => {
        this.relayState = status === "connected" ? "connected" : "connecting";
        this.onChange("relay");
      });
      this.provider.on("connection-close", () => {
        this.relayState = "offline";
        this.onChange("relay");
      });
    } else {
      this.relayState = "offline";
    }

    // Step 7: the Y.Doc lives in SQLite alongside the evidence. One storage
    // substrate, still OPFS, still inside the exported .sqlite3 file.
    this.doc.on("update", () => this.scheduleSave());
  }

  /**
   * Restores this room from SQLite, connects, and waits for the relay to answer.
   *
   * Resolves either way: a precinct with no relay reachable is still a precinct,
   * it is just one detective and whatever the last visit left behind.
   */
  async open(): Promise<void> {
    if (this.storage) {
      const saved = await this.storage.load(this.room);
      if (saved?.byteLength) Y.applyUpdate(this.doc, saved, "storage");
    }

    this.awareness.setLocalStateField("user", {
      name: this.me.name,
      color: this.me.colour,
      colorLight: colourLight(this.me.colour),
    });
    this.awareness.setLocalStateField("detective", this.me);
    this.awareness.setLocalStateField("activity", "just arrived");

    const provider = this.provider;
    if (!provider) return;
    provider.connect();

    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        provider.off("sync", onSync);
        resolve();
      };
      const onSync = () => done();
      const timer = setTimeout(() => {
        this.relayState = "offline";
        this.onChange("relay");
        done();
      }, HANDSHAKE_TIMEOUT_MS);
      provider.on("sync", onSync);
    });
  }

  // ------------------------------------------------------------------- state

  relay(): Relay {
    return this.provider?.wsconnected ? "connected" : this.relayState;
  }

  /** The seed everyone in this room is working, or null if nobody has set one. */
  seed(): number | null {
    const seed = this.caseMap.get("caseSeed");
    return typeof seed === "number" ? seed : null;
  }

  /**
   * Announces the case this room is working on.
   *
   * If two detectives arrive at an empty room together, both write and Yjs
   * picks one deterministically. The loser's `seed` observer then fires with
   * the winning number and regenerates — self-correcting, no coordination.
   */
  claimSeed(seed: number): void {
    this.doc.transact(() => {
      this.caseMap.set("caseSeed", seed);
      this.caseMap.set("openedBy", this.me.name);
      this.caseMap.set("openedAt", new Date().toISOString());
      // A new city means the old room's hints and charges are about a dead case.
      this.hintsMap.clear();
      this.accusationsArray.delete(0, this.accusationsArray.length);
    });
    this.log("case", `opened case ${seed}`);
  }

  // ------------------------------------------------------------------- hints
  //
  // Trap 1: `hints_used` as a number would be last-write-wins, and two
  // detectives burning a hint at the same moment would lose one of them. Yjs
  // has no counter type. The standard fix is a set keyed by what was revealed;
  // the count is derived from its size.

  hintOwners(): Map<number, { by: string; name: string; at: string }> {
    const owners = new Map<number, { by: string; name: string; at: string }>();
    for (const [step, who] of this.hintsMap.entries()) owners.set(Number(step), who);
    return owners;
  }

  hintsUsed(): number {
    return this.hintsMap.size;
  }

  claimHint(step: number): void {
    if (this.hintsMap.has(String(step))) return;
    this.hintsMap.set(String(step), {
      by: this.me.id,
      name: this.me.name,
      at: new Date().toISOString(),
    });
    this.log("hint", `asked D.I. Rourke for hint ${step}`);
  }

  // ------------------------------------------------------------- accusations
  //
  // Trap 2: two detectives naming different suspects at once is a real
  // disagreement, not something to merge. An append-only array keeps both and
  // lets document order decide who filed first.

  fileAccusation(entry: Omit<Accusation, "id" | "at" | "detective" | "detectiveName">): void {
    this.accusationsArray.push([
      {
        ...entry,
        id: newId(),
        at: new Date().toISOString(),
        detective: this.me.id,
        detectiveName: this.me.name,
      },
    ]);
    this.log(
      entry.solved ? "solved" : "accusation",
      entry.solved
        ? `closed the case — ${entry.culprit}, paid by ${entry.mastermind}`
        : `charged ${entry.culprit} and ${entry.mastermind}; thrown out`,
    );
  }

  accusations(): Accusation[] {
    return this.accusationsArray.toArray();
  }

  /** Whoever the CRDT put first. Ties are broken by Yjs, identically everywhere. */
  firstToClose(): Accusation | null {
    return this.accusationsArray.toArray().find((a) => a.solved) ?? null;
  }

  // ------------------------------------------------------------------- notes

  sharedNotes(): SharedNote[] {
    return this.notesArray.toArray().map((note) => note.toJSON() as unknown as SharedNote);
  }

  shareNote(title: string, sql: string): void {
    const note = new Y.Map<string>();
    note.set("id", newId());
    note.set("title", title);
    note.set("sql", sql);
    note.set("author", this.me.id);
    note.set("authorName", this.me.name);
    note.set("createdAt", new Date().toISOString());
    this.notesArray.push([note]);
    this.log("note", `pinned “${title}” to the board`);
  }

  unshareNote(id: string): void {
    const index = this.notesArray.toArray().findIndex((note) => note.get("id") === id);
    if (index >= 0) this.notesArray.delete(index, 1);
  }

  // ------------------------------------------------------------- the feed

  log(kind: EventKind, detail: string): void {
    this.doc.transact(() => {
      this.eventsArray.push([
        {
          id: newId(),
          at: new Date().toISOString(),
          detective: this.me.id,
          detectiveName: this.me.name,
          kind,
          detail,
        },
      ]);
      // Left alone this array only grows, and every byte of it is replayed to
      // the next detective who joins. Two peers trimming at once may take a few
      // extra lines off the top; for a scrollback of who did what, that is fine.
      if (this.eventsArray.length > FEED_CAP) this.eventsArray.delete(0, FEED_TRIM);
    });
  }

  events(): PrecinctEvent[] {
    return this.eventsArray.toArray();
  }

  // ---------------------------------------------------------------- presence
  //
  // Awareness is not part of the document: presence is ephemeral, and writing
  // it into the Y.Doc would mean persisting "who was typing in 1928" forever.

  roster(): Presence[] {
    const seen = new Map<string, Presence>();
    for (const [clientId, raw] of this.awareness.getStates()) {
      const state = raw as { detective?: Detective; activity?: string };
      if (!state.detective) continue;
      const self = clientId === this.doc.clientID;
      const existing = seen.get(state.detective.id);
      // One detective in two windows is one detective on the roster.
      if (existing && !self) continue;
      seen.set(state.detective.id, {
        detective: {
          ...state.detective,
          colour: state.detective.colour || colourFor(state.detective.id),
        },
        activity: state.activity ?? "",
        self,
      });
    }
    return [...seen.values()].sort((a, b) =>
      a.self === b.self ? a.detective.name.localeCompare(b.detective.name) : a.self ? -1 : 1,
    );
  }

  setActivity(activity: string): void {
    this.awareness.setLocalStateField("activity", activity);
  }

  // ------------------------------------------------------------ persistence

  private scheduleSave(): void {
    if (!this.storage) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.storage?.save(this.room, Y.encodeStateAsUpdate(this.doc));
    }, SAVE_DEBOUNCE_MS);
  }

  /** Writes the room out now, without waiting for the debounce. */
  async flush(): Promise<void> {
    if (!this.storage) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    await this.storage.save(this.room, Y.encodeStateAsUpdate(this.doc));
  }

  destroy(): void {
    this.provider?.destroy();
    this.doc.destroy();
  }
}
