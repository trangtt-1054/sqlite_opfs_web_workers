/**
 * Step 1 of the precinct plan, as a spike: **do four tabs actually coexist?**
 *
 * Precinct mode runs four windows on one laptop, all on one origin, all wanting
 * the synchronous OPFS VFS. Before any collaboration code is written on top of
 * that assumption, this drives a real Chrome against the real dev server and
 * measures it. Each run is a pair:
 *
 *   control  — four windows on one shared file path
 *   fixed    — four windows, one file per detective
 *
 * ...and each pair is measured twice: which storage rung the window reached at
 * boot, and whether a concurrent write storm survives. The second measurement
 * is the one that matters. The OPFS VFS acquires its sync access handle lazily
 * and drops it again between operations (see `releaseImplicitLock` in
 * sqlite3-opfs-async-proxy.js), so a window that shares a path still *reports*
 * `opfs` — it only comes apart when four writers actually overlap.
 *
 * The control is the point. Without it, "four tabs got OPFS" proves nothing.
 *
 *   npm run test:multitab
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";

const PORT = Number(process.env.NIGHTWATCH_PORT ?? 5199);
const CDP_PORT = Number(process.env.NIGHTWATCH_CDP ?? 9333);
const WINDOWS = Number(process.env.NIGHTWATCH_WINDOWS ?? 4);
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const WRITES = Number(process.env.NIGHTWATCH_WRITES ?? 150);

const root = new URL("..", import.meta.url).pathname;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ CDP glue

/** Just enough Chrome DevTools Protocol to open tabs and read a variable. */
class Devtools {
  private readonly socket: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<number, (r: { result?: unknown; error?: { message: string } }) => void>();

  private constructor(socket: WebSocket) {
    this.socket = socket;
    this.socket.on("message", (raw: Buffer) => {
      const message = JSON.parse(raw.toString()) as {
        id?: number;
        result?: unknown;
        error?: { message: string };
      };
      if (message.id === undefined) return; // an event; this spike ignores them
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

// ---------------------------------------------------------------- the harness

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

interface Landing {
  detective: string;
  mode: string;
  path: string;
  /** Statements that came back with an error during the write storm. */
  writeErrors: number;
  /** Rows this window could actually read back afterwards. */
  rowsSeen: number;
  slowestMs: number;
  firstError: string;
}

/**
 * A burst of real transactions against the window's own database. All four
 * windows are told to start at once, so their locks genuinely overlap.
 */
const writeStorm = (writes: number) => `
(async () => {
  const q = window.__nightwatch.query;
  const tag = window.__nightwatch.seat.detective.id;
  let writeErrors = 0, slowestMs = 0, firstError = "";
  const note = (r) => {
    if (r.error) { writeErrors++; if (!firstError) firstError = r.error; }
    if (r.elapsedMs > slowestMs) slowestMs = r.elapsedMs;
  };
  note(await q("CREATE TABLE IF NOT EXISTS spike (tag TEXT, n INTEGER)"));
  note(await q("DELETE FROM spike"));
  for (let i = 0; i < ${writes}; i++) {
    note(await q("BEGIN IMMEDIATE"));
    note(await q("INSERT INTO spike (tag, n) VALUES ('" + tag + "', " + i + ")"));
    note(await q("COMMIT"));
  }
  const back = await q("SELECT COUNT(*) FROM spike");
  return JSON.stringify({
    detective: tag,
    mode: window.__nightwatch.storage.mode,
    path: window.__nightwatch.storage.path,
    writeErrors,
    rowsSeen: back.error ? -1 : Number(back.rows[0][0]),
    slowestMs: Math.round(slowestMs),
    firstError,
  });
})()`;

/** Opens one window per detective, waits for storage, then storms them at once. */
async function runWindows(cdp: Devtools, detectives: string[]): Promise<Landing[]> {
  const sessions: { detective: string; sessionId: string; targetId: string }[] = [];

  for (const detective of detectives) {
    const url = `http://localhost:${PORT}/?d=${encodeURIComponent(detective)}`;
    const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url });
    const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    sessions.push({ detective, sessionId, targetId });
  }

  // Every window must be past init() before the storm, or the ones still
  // booting would be measured as bystanders.
  for (const { sessionId } of sessions) {
    let ready = false;
    for (let i = 0; i < 600 && !ready; i++) {
      const { result } = await cdp.send<{ result: { value?: boolean } }>(
        "Runtime.evaluate",
        { expression: "!!(window.__nightwatch && window.__nightwatch.storage)", returnByValue: true },
        sessionId,
      );
      ready = Boolean(result.value);
      if (!ready) await sleep(100);
    }
    if (!ready) throw new Error("a window never finished opening its database");
  }

  const landings = await Promise.all(
    sessions.map(async ({ detective, sessionId }) => {
      try {
        const { result, exceptionDetails } = await cdp.send<{
          result: { value?: string };
          exceptionDetails?: { text: string };
        }>(
          "Runtime.evaluate",
          { expression: writeStorm(WRITES), awaitPromise: true, returnByValue: true },
          sessionId,
        );
        if (exceptionDetails) throw new Error(exceptionDetails.text);
        return JSON.parse(result.value!) as Landing;
      } catch (error) {
        return {
          detective,
          mode: "threw",
          path: "—",
          writeErrors: -1,
          rowsSeen: -1,
          slowestMs: -1,
          firstError: (error as Error).message,
        };
      }
    }),
  );

  for (const { targetId } of sessions) await cdp.send("Target.closeTarget", { targetId });
  return landings;
}

function report(title: string, landings: Landing[]): void {
  console.log(`\n  ${title}`);
  console.log(
    `    ${"detective".padEnd(14)}${"rung".padEnd(8)}${"errs".padEnd(6)}` +
      `${"rows".padEnd(6)}${"slowest".padEnd(9)}path`,
  );
  for (const l of landings) {
    const clean = l.mode === "opfs" && l.writeErrors === 0 && l.rowsSeen === WRITES;
    const mark = clean ? "\x1b[32m✓\x1b[0m" : "\x1b[31m✗\x1b[0m";
    console.log(
      `  ${mark} ${l.detective.padEnd(14)}${l.mode.padEnd(8)}${String(l.writeErrors).padEnd(6)}` +
        `${String(l.rowsSeen).padEnd(6)}${(l.slowestMs + "ms").padEnd(9)}${l.path}`,
    );
    if (l.firstError) console.log(`      ↳ ${l.firstError.split("\n")[0].slice(0, 96)}`);
  }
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

// --------------------------------------------------------------------- driver

let vite: ChildProcess | null = null;
let chrome: ChildProcess | null = null;
let profile = "";
let failures = 0;

try {
  await requireFreePort(PORT, "a dev server");
  await requireFreePort(CDP_PORT, "a Chrome DevTools endpoint");
  vite = node("node_modules/vite/bin/vite.js", ["--port", String(PORT), "--strictPort"]);
  await waitForPort(`http://localhost:${PORT}/`, "the dev server");

  profile = await mkdtemp(join(tmpdir(), "nightwatch-spike-"));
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
  console.log(
    `\n  ${version.Browser}, headless, fresh profile\n` +
      `  ${WINDOWS} windows · ${WRITES} transactions each · started together`,
  );

  const cdp = await Devtools.connect(version.webSocketDebuggerUrl);

  // Control: every window asks for the same evidence file.
  const control = await runWindows(cdp, Array.from({ length: WINDOWS }, () => "rourke"));
  report("control · one shared file path", control);

  // Fixed: one file per detective, which is what the plan proposes.
  const fixed = await runWindows(
    cdp,
    Array.from({ length: WINDOWS }, (_, i) => `detective-${i + 1}`),
  );
  report("fixed · one file per detective", fixed);

  cdp.close();

  // ------------------------------------------------------------- the verdict
  console.log("");
  const distinctPaths = new Set(fixed.map((l) => l.path)).size === fixed.length;
  const allOpfs = fixed.every((l) => l.mode === "opfs");
  const allClean = fixed.every((l) => l.writeErrors === 0 && l.rowsSeen === WRITES);

  const check = (ok: boolean, good: string, bad: string) => {
    if (ok) console.log(`  \x1b[32m✓\x1b[0m ${good}`);
    else {
      failures++;
      console.log(`  \x1b[31m✗\x1b[0m ${bad}`);
    }
  };

  check(
    distinctPaths,
    "each window claimed its own OPFS path",
    "windows did not claim distinct OPFS paths",
  );
  check(
    allOpfs,
    "every window reached the synchronous OPFS VFS",
    "a window fell off the synchronous OPFS VFS — precinct mode cannot assume\n" +
      "      four live tabs on one machine",
  );
  check(
    allClean,
    `every window wrote all ${WRITES} transactions and read them all back`,
    "a window lost writes or errored under load — the per-detective path is not enough",
  );

  // What the control actually did. Recorded, not asserted: a browser that
  // happens to serialise four writers onto one file is not a promise.
  const controlErrors = control.reduce((sum, l) => sum + Math.max(0, l.writeErrors), 0);
  const controlLost = control.filter((l) => l.rowsSeen !== WRITES).length;
  const controlSlowest = Math.max(...control.map((l) => l.slowestMs));
  const fixedSlowest = Math.max(...fixed.map((l) => l.slowestMs));
  console.log(
    `\n  control, for comparison: ${controlErrors} statement errors, ` +
      `${controlLost}/${WINDOWS} windows with a wrong row count,\n` +
      `  slowest statement ${controlSlowest}ms against ${fixedSlowest}ms with one file each.`,
  );
} catch (error) {
  failures++;
  console.error(`\n  \x1b[31m✗\x1b[0m spike could not run: ${(error as Error).message}`);
} finally {
  stop(chrome);
  stop(vite);
  // Chrome is still flushing its profile as it dies; a failed cleanup is not
  // a failed spike.
  if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
}

console.log(failures ? `\n\x1b[31m${failures} failing\x1b[0m\n` : `\n\x1b[32mspike passed\x1b[0m\n`);
process.exit(failures ? 1 : 0);
