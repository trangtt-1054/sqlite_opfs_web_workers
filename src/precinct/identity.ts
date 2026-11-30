/**
 * Who is sitting at this window.
 *
 * Four detectives on one laptop means four browser windows on one origin, so
 * identity cannot come from localStorage — they all share it. It comes from the
 * URL, which also makes a detective's seat bookmarkable and shareable:
 *
 *   /?d=rourke&room=halvard-nights
 *
 * A window that arrives without `?d` is assigned a badge number and the URL is
 * rewritten in place, so a reload keeps the same evidence room.
 */

export interface Detective {
  /** Slug used for the OPFS path and the SAH pool name. `[a-z0-9-]` only. */
  readonly id: string;
  /** What the roster calls them. */
  readonly name: string;
  /** Awareness colour — remote cursors, roster dots, event feed. */
  readonly colour: string;
}

/** Legible against `--panel` and distinct from `--amber` (the app's own accent). */
const COLOURS = [
  "#e8b44c", // amber
  "#6fb3d6", // cold blue
  "#c07fd0", // violet
  "#7bab74", // green
  "#e08a5a", // rust
  "#8f9ee8", // periwinkle
  "#d4736f", // blood
  "#5fc0b0", // teal
];

const BADGE_NAMES = [
  "Rourke", "Vasey", "Calloway", "Dunmore", "Okonkwo", "Strand",
  "Mercier", "Halloran", "Iwasaki", "Petrova", "Nkemdi", "Vance",
];

export const slug = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);

/** Stable colour for an id, so the same detective looks the same in every window. */
export function colourFor(id: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return COLOURS[hash % COLOURS.length];
}

/** A lighter wash of the same colour, for selection highlights behind text. */
export const colourLight = (colour: string): string => `${colour}33`;

function randomName(): string {
  const name = BADGE_NAMES[Math.floor(Math.random() * BADGE_NAMES.length)];
  const badge = String(Math.floor(Math.random() * 900) + 100);
  return `${name} ${badge}`;
}

export interface Seat {
  detective: Detective;
  /** The precinct room to join, or null for the original solo game. */
  room: string | null;
  /** Where the relay lives. `?relay=` overrides the default. */
  relay: string;
}

const DEFAULT_RELAY = "ws://localhost:1234";

/**
 * Reads the seat out of the URL, filling in and writing back anything missing.
 * Called once, before anything touches storage — the detective id decides which
 * OPFS file this window opens.
 */
export function readSeat(location: Location, history?: History): Seat {
  const params = new URLSearchParams(location.search);

  const asked = params.get("d")?.trim();
  const name = asked && slug(asked) ? asked : randomName();
  const id = slug(name) || "detective";

  if (!asked || slug(asked) !== id) {
    params.set("d", name);
    history?.replaceState(null, "", `${location.pathname}?${params}${location.hash}`);
  }

  const room = params.get("room")?.trim() || null;

  return {
    detective: { id, name, colour: colourFor(id) },
    room: room ? slug(room) : null,
    relay: params.get("relay")?.trim() || DEFAULT_RELAY,
  };
}
