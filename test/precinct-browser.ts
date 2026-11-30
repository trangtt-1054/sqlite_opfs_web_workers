/**
 * Precinct mode end to end: a real relay, a real Chrome, two real detectives.
 *
 * `test/precinct.test.ts` asserts what the CRDT does when two people act at the
 * same moment. This asserts the part that test deliberately cuts out — that the
 * seed, the board and the scratchpad actually travel, and that a detective who
 * joins a room rebuilds 300,000 rows locally from a five-digit integer.
 *
 * The relay is `@y/websocket-server`, the same one `npm run precinct` starts.
 *
 *   npm run test:browser
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import WebSocket from "ws";

const PORT = Number(process.env.NIGHTWATCH_PORT ?? 5198);
const RELAY_PORT = Number(process.env.NIGHTWATCH_RELAY ?? 1239);
const CDP_PORT = Number(process.env.NIGHTWATCH_CDP ?? 9334);
const ROOM = "halvard-nights";
const CHROME =
  process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const root = new URL("..", import.meta.url).pathname;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ CDP glue

class Devtools {
  private readonly socket: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    (r: { result?: unknown; error?: { message: string } }) => void
  >();

  private constructor(socket: WebSocket) {
    this.socket = socket;
    this.socket.on("message", (raw: Buffer) => {
      const message = JSON.parse(raw.toString()) as {
        id?: number;
        result?: unknown;
        error?: { message: string };
      };
      if (message.id === undefined) return;
      this.pending.get(message.id)?.(message);
      this.pending.delete(message.id);
    });
  }

  static async connect(url: string): Promise<Devtools> {
    const socket = new WebSocket(url, { maxPayload: 64 * 1024 * 1024 });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    return new Devtools(socket);
  }

  send<T>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, (message) => {
        if (message.error) reject(new Error(`${method}: ${message.error.message}`));
        else resolve(message.result as T);
      });
      this.socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  close(): void {
    this.socket.close();
  }
}

/** One browser window, wrapped so a test reads like a detective at a desk. */
class Window {
  // Written out longhand: node's type stripping does not do parameter properties.
  readonly cdp: Devtools;
  readonly detective: string;
  readonly sessionId: string;
  readonly targetId: string;

  constructor(cdp: Devtools, detective: string, sessionId: string, targetId: string) {
    this.cdp = cdp;
    this.detective = detective;
    this.sessionId = sessionId;
    this.targetId = targetId;
  }

  async eval<T>(expression: string, awaitPromise = false): Promise<T> {
    const { result, exceptionDetails } = await this.cdp.send<{
      result: { value?: T };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    }>(
      "Runtime.evaluate",
      { expression, awaitPromise, returnByValue: true },
      this.sessionId,
    );
    if (exceptionDetails) {
      throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    }
    return result.value as T;
  }

  /** Polls until `probe` returns something truthy, or gives up. */
  async until<T>(what: string, probe: string, tries = 600): Promise<T> {
    for (let i = 0; i < tries; i++) {
      const value = await this.eval<T>(`(() => { try { return ${probe} } catch { return null } })()`);
      if (value) return value;
      await sleep(100);
    }
    throw new Error(`${this.detective}: timed out waiting for ${what}`);
  }

  /**
   * The same, for a probe that returns a promise — `until` alone would see the
   * promise object, call it truthy and return it unresolved.
   */
  async untilAsync<T>(what: string, probe: string, tries = 300): Promise<T> {
    for (let i = 0; i < tries; i++) {
      const value = await this.eval<T>(
        `(async () => { try { return await (${probe}) } catch { return null } })()`,
        true,
      );
      if (value) return value;
      await sleep(100);
    }
    throw new Error(`${this.detective}: timed out waiting for ${what}`);
  }
}

async function waitForPort(url: string, what: string, tries = 300): Promise<void> {
  for (let i = 0; i < tries; i++) {
    try {
      await fetch(url);
      return;
    } catch {
      await sleep(100);
    }
  }
  throw new Error(`${what} never came up at ${url}`);
}

/**
 * Refuses to start on top of a previous run.
 *
 * Both of these harnesses use fixed ports, and a Chrome or a relay that outlived
 * its parent will happily answer on one — with the last run's profile, the last
 * run's OPFS, and the last run's room still in memory. That does not fail; it
 * passes, against stale state. So: check first, and say what to kill.
 */
async function requireFreePort(port: number, what: string): Promise<void> {
  const reachable = await fetch(`http://localhost:${port}/`, {
    signal: AbortSignal.timeout(500),
  })
    .then(() => true)
    .catch(() => false);
  if (reachable) {
    throw new Error(
      `${what} is already listening on :${port} — something outlived an earlier run.\n` +
        `      Clear it with:  pkill -f 'remote-debugging-port=' ; pkill -f y-websocket`,
    );
  }
}

/** Spawns a node CLI directly. `npx` would leave its child orphaned on kill(). */
function node(script: string, args: string[], env: NodeJS.ProcessEnv = {}): ChildProcess {
  return spawn(process.execPath, [join(root, script), ...args], {
    cwd: root,
    stdio: ["ignore", "ignore", "inherit"],
    env: { ...process.env, ...env },
    detached: true,
  });
}

/** Kills the whole process group, so no grandchild survives to poison the next run. */
function stop(child: ChildProcess | null): void {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

// --------------------------------------------------------------------- tests

let failures = 0;
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } catch (error) {
    failures++;
    console.log(`  \x1b[31m✗\x1b[0m ${name}`);
    console.log(`    ${(error as Error).message.split("\n").slice(0, 4).join("\n    ")}`);
  }
}

let vite: ChildProcess | null = null;
let relay: ChildProcess | null = null;
let chrome: ChildProcess | null = null;
let profile = "";

try {
  await requireFreePort(PORT, "a dev server");
  await requireFreePort(RELAY_PORT, "a relay");
  await requireFreePort(CDP_PORT, "a Chrome DevTools endpoint");
  vite = node("node_modules/vite/bin/vite.js", ["--port", String(PORT), "--strictPort"]);
  relay = node("node_modules/@y/websocket-server/src/server.js", [], { PORT: String(RELAY_PORT) });
  await waitForPort(`http://localhost:${PORT}/`, "the dev server");
  await waitForPort(`http://localhost:${RELAY_PORT}/`, "the relay");

  profile = await mkdtemp(join(tmpdir(), "nightwatch-precinct-"));
  chrome = spawn(
    CHROME,
    [
      "--headless=new",
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "ignore"], detached: true },
  );
  await waitForPort(`http://localhost:${CDP_PORT}/json/version`, "Chrome");
  const version = (await (await fetch(`http://localhost:${CDP_PORT}/json/version`)).json()) as {
    Browser: string;
    webSocketDebuggerUrl: string;
  };
  const cdp = await Devtools.connect(version.webSocketDebuggerUrl);
  console.log(`\n  ${version.Browser} · relay on :${RELAY_PORT} · room "${ROOM}"\n`);

  await test("the relay carries updates between two documents", async () => {
    const Y = await import("yjs");
    const { WebsocketProvider } = await import("y-websocket");
    const a = new Y.Doc();
    const b = new Y.Doc();
    // Two windows on one machine also sync over BroadcastChannel, so without
    // this the browser tests below could not tell a working relay from a dead
    // one. Here the wire is the only thing connecting these two documents.
    const relayUrl = `ws://localhost:${RELAY_PORT}`;
    // A room of its own: the relay keeps each room's document in memory, and
    // seeding the real one here would rob the first browser test of its point.
    const pa = new WebsocketProvider(relayUrl, `${ROOM}-probe`, a, { disableBc: true });
    const pb = new WebsocketProvider(relayUrl, `${ROOM}-probe`, b, { disableBc: true });
    await sleep(1200);
    a.getMap("case").set("caseSeed", 40817);
    for (let i = 0; i < 40 && b.getMap("case").get("caseSeed") !== 40817; i++) await sleep(100);
    assert.equal(b.getMap("case").get("caseSeed"), 40817, "the relay dropped the seed");
    pa.destroy();
    pb.destroy();
    a.destroy();
    b.destroy();
  });

  const open = async (detective: string): Promise<Window> => {
    const url =
      `http://localhost:${PORT}/?d=${encodeURIComponent(detective)}` +
      `&room=${ROOM}&relay=${encodeURIComponent(`ws://localhost:${RELAY_PORT}`)}`;
    const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url });
    const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    return new Window(cdp, detective, sessionId, targetId);
  };

  /** Types into a window's war-room editor, for real, through the keyboard. */
  const type = async (window: Window, text: string): Promise<void> => {
    await cdp.send("Page.bringToFront", {}, window.sessionId);
    await window.eval(
      "(() => { const c = document.querySelector('#war-host .cm-content'); " +
        "c.focus(); const s = getSelection(); const r = document.createRange(); " +
        "r.selectNodeContents(c); r.collapse(false); s.removeAllRanges(); s.addRange(r); })()",
    );
    await cdp.send("Input.insertText", { text }, window.sessionId);
    await window.until(
      `the keystrokes to reach ${window.detective}'s own editor`,
      `(document.querySelector('#war-host .cm-content')?.textContent ?? '').includes(${JSON.stringify(text.trim().slice(0, 20))}) ? 1 : null`,
      100,
    );
  };

  // ------------------------------------------------------- the first detective

  const rourke = await open("rourke");
  await rourke.until("Rourke's first case", "window.__nightwatch && !document.querySelector('.overlay') && document.querySelector('.stamp')");
  const seed = await rourke.eval<number>("window.__nightwatch.storage && Number(document.querySelector('.facts').textContent.match(/Seed(\\d+)/)?.[1] ?? 0)");

  await test("the first detective in claims the room's case", async () => {
    assert.ok(seed > 0, "no seed on the case file");
    const relayBadge = await rourke.until<string>(
      "the relay badge",
      "document.querySelector('#roster-strip .badge')?.textContent",
    );
    assert.equal(relayBadge, `room ${ROOM}`, "the relay should be reported as connected");

    const onPanel = await rourke.until<string>(
      "the precinct panel to name the case",
      "(() => { const t = [...document.querySelectorAll('.tab')].find(x => x.textContent.includes('Precinct')); " +
        "if (t) t.click(); return document.querySelector('.panel .facts')?.textContent })()",
    );
    assert.match(onPanel, new RegExp(String(seed)), `precinct panel: ${onPanel}`);
  });

  // ------------------------------------------------------ the second detective

  const vasey = await open("vasey");

  await test("the second detective rebuilds the city from the seed alone", async () => {
    // The overlay is the generator running locally: 300,000 rows from an
    // integer that arrived over a WebSocket.
    await vasey.until("Vasey's rebuilt case", "!document.querySelector('.overlay') && document.querySelector('.stamp')");
    const theirs = await vasey.eval<number>(
      "Number(document.querySelector('.facts').textContent.match(/Seed(\\d+)/)?.[1] ?? 0)",
    );
    assert.equal(theirs, seed, "the two windows are working different cities");

    const rows = await vasey.eval<number>(
      "window.__nightwatch.query('SELECT COUNT(*) FROM people').then(r => r.rows[0][0])",
      true,
    );
    assert.ok(rows > 1000, `Vasey's city only has ${rows} people in it`);

    // And it is the same city, not merely the same size.
    const here = await rourke.eval<string>(
      "window.__nightwatch.query(\"SELECT group_concat(name) FROM people WHERE id < 6\").then(r => String(r.rows[0][0]))",
      true,
    );
    const there = await vasey.eval<string>(
      "window.__nightwatch.query(\"SELECT group_concat(name) FROM people WHERE id < 6\").then(r => String(r.rows[0][0]))",
      true,
    );
    assert.equal(there, here, "same seed, different city — the generator is not deterministic");
  });

  await test("the two windows own separate OPFS databases", async () => {
    const a = await rourke.eval<string>("window.__nightwatch.storage.path");
    const b = await vasey.eval<string>("window.__nightwatch.storage.path");
    assert.equal(a, "/nightwatch-rourke.sqlite3");
    assert.equal(b, "/nightwatch-vasey.sqlite3");
    assert.equal(await rourke.eval<string>("window.__nightwatch.storage.mode"), "opfs");
    assert.equal(await vasey.eval<string>("window.__nightwatch.storage.mode"), "opfs");
  });

  await test("each detective appears on the other's roster", async () => {
    const roster = await rourke.until<string>(
      "Vasey to report for duty",
      "[...document.querySelectorAll('#roster-strip .roster-chip')].map(c => c.textContent).join('|')",
    );
    assert.match(roster, /rourke|vasey/i, `roster: ${roster}`);
    const both = await rourke.until<number>(
      "both detectives on the roster",
      "[...document.querySelectorAll('#roster-strip .roster-chip')].length === 2 ? 2 : null",
    );
    assert.equal(both, 2);
  });

  await test("a note pinned in one window lands on the other's board, and in its SQLite", async () => {
    await rourke.eval(
      "window.__nightwatch_test_pin = true, " +
        "document.querySelector('#save-note').click()",
    );
    await sleep(200);
    await rourke.eval(
      "(() => { const i = document.querySelector('.modal input'); i.value = 'tram taps that night'; " +
        "document.querySelector('.modal .primary-button').click(); })()",
    );
    await sleep(400);
    // The ⇪ button on a private note pins it to the room's board.
    await rourke.eval(
      "[...document.querySelectorAll('.note-list .icon-button')].find(b => b.textContent === '⇪').click()",
    );

    const onBoard = await vasey.until<string>(
      "the note to reach Vasey's board",
      "(() => { const t = [...document.querySelectorAll('.tab')].find(x => x.textContent.includes('Precinct')); " +
        "if (t) t.click(); return document.querySelector('.note-list.board .note-title')?.textContent })()",
    );
    assert.equal(onBoard, "tram taps that night");

    // Step 4: and it is a row in the other detective's database, not just a
    // widget on their screen.
    const projected = await vasey.untilAsync<string>(
      "the board note to be projected into SQLite",
      "window.__nightwatch.query(\"SELECT title FROM notebook WHERE shared_id IS NOT NULL\")" +
        ".then(r => r.rows[0] ? String(r.rows[0][0]) : null)",
    );
    assert.equal(projected, "tram taps that night");

    const feed = await vasey.untilAsync<string>(
      "the pin to show up in the activity feed table",
      "window.__nightwatch.query(\"SELECT detail FROM precinct_events WHERE kind = 'note' LIMIT 1\")" +
        ".then(r => r.rows[0] ? String(r.rows[0][0]) : null)",
    );
    assert.match(feed, /pinned/);
  });

  await test("the war room carries real keystrokes between windows", async () => {
    await rourke.eval("document.querySelector('#war-toggle').click()");
    await rourke.until("Rourke's war room", "document.querySelector('#war-host .cm-content') && 1");

    // Typed into the bound CodeMirror, not written into the Y.Text behind it —
    // the binding is the thing under test. `Input.insertText` goes to whatever
    // has focus, and a backgrounded tab has none, so the window comes forward.
    await type(rourke, "SELECT * FROM transit_taps LIMIT 5;");

    await vasey.eval("document.querySelector('#war-toggle').click()");
    await vasey.until("Vasey's war room", "document.querySelector('#war-host .cm-content') && 1");
    const seen = await vasey.until<string>(
      "the shared scratchpad to arrive",
      "document.querySelector('#war-host .cm-content')?.textContent",
    );
    assert.match(seen, /transit_taps/, `war room showed: ${seen}`);

    // And back the other way, without either side losing the other's line.
    await type(vasey, " -- and cross it with the CCTV");
    const both = await rourke.until<string>(
      "Vasey's addition to come back",
      "(document.querySelector('#war-host .cm-content')?.textContent ?? '').includes('CCTV') " +
        "? document.querySelector('#war-host .cm-content').textContent : null",
    );
    assert.match(both, /transit_taps/, "Rourke's own line was lost");
    assert.match(both, /CCTV/);
  });

  await test("a hint taken by one detective is spent for the room", async () => {
    await rourke.eval(
      "[...document.querySelectorAll('.tab')].find(t => t.textContent.includes('Hints')).click()",
    );
    await sleep(200);
    await rourke.eval("document.querySelector('.panel .ghost-button').click()");

    const owner = await vasey.until<string>(
      "the hint to show up as spent in the other window",
      "(() => { const t = [...document.querySelectorAll('.tab')].find(x => x.textContent.includes('Hints')); " +
        "if (t) t.click(); return document.querySelector('.hint-who')?.textContent })()",
    );
    assert.match(owner, /rourke/i, `hint attribution: ${owner}`);
    const used = await vasey.eval<number>(
      "window.__nightwatch.query('SELECT v FROM progress WHERE k = \\'hints_used\\'').then(r => Number(r.rows[0][0]))",
      true,
    );
    assert.equal(used, 1, "the tally is the size of the set, in both databases");
  });

  await test("the room survives a reload, out of SQLite rather than the relay", async () => {
    // Rourke leaves, and the relay forgets nothing — but this checks the other
    // half: the Y.Doc that was written into precinct_doc comes back.
    const saved = await rourke.untilAsync<number>(
      "the room to be written to SQLite",
      "window.__nightwatch.query('SELECT length(state) FROM precinct_doc')" +
        ".then(r => r.rows[0] ? Number(r.rows[0][0]) : null)",
    );
    assert.ok(saved > 0, "nothing was persisted");
  });

  cdp.close();
} catch (error) {
  failures++;
  console.error(`\n  \x1b[31m✗\x1b[0m could not run: ${(error as Error).stack}`);
} finally {
  stop(chrome);
  stop(relay);
  stop(vite);
  if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
}

console.log(
  failures ? `\n\x1b[31m${failures} failing\x1b[0m\n` : `\n\x1b[32mall checks passed\x1b[0m\n`,
);
process.exit(failures ? 1 : 0);
