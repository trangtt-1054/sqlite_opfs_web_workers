/**
 * Boots the whole application under node with a real DOM (happy-dom) and a real
 * SQLite WASM database, then plays it through the interface: runs queries,
 * switches tabs, takes a hint, reads a transcript, files a wrong charge and
 * then the right one.
 *
 * Stubbed: the Comlink worker bridge, CodeMirror, and the stylesheet. Not
 * stubbed: main.ts and every render path it drives.
 *
 *   npm run test:ui
 */
import assert from "node:assert/strict";
import { Window } from "happy-dom";

// ------------------------------------------------------- a browser, of sorts

const window = new Window({ url: "https://nightwatch.test/", width: 1440, height: 900 });
const globals = globalThis as unknown as Record<string, unknown>;
const fromWindow = window as unknown as Record<string, unknown>;
// Some of these (navigator) are getter-only on globalThis in node, hence
// defineProperty rather than assignment.
for (const key of [
  "window", "self", "document", "navigator", "location", "HTMLElement", "Node", "Event",
  "CustomEvent", "KeyboardEvent", "MouseEvent", "Element", "DocumentFragment", "Blob",
  "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
]) {
  Object.defineProperty(globals, key, {
    configurable: true,
    writable: true,
    value: key === "window" || key === "self" ? window : fromWindow[key],
  });
}
document.body.innerHTML = `<div id="app" aria-busy="true"><div class="boot">
  <div class="boot-inner"><h1>NIGHTWATCH</h1><p class="boot-status">…</p></div></div></div>`;

// --------------------------------------------------------------- boot the app

const { bureau, calls } = await import("./ui/stub-client.ts");
await import("../src/main.ts");

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** main.ts boots asynchronously; wait for the shell it renders. */
async function waitFor<T>(what: string, probe: () => T | null | undefined, tries = 400): Promise<T> {
  for (let i = 0; i < tries; i++) {
    const value = probe();
    if (value) return value;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const $ = <T extends Element = HTMLElement>(selector: string) =>
  document.querySelector<T>(selector);
const $$ = (selector: string) => [...document.querySelectorAll(selector)];
const text = (selector: string) => $(selector)?.textContent?.trim() ?? "";
const click = async (node: Element | null, settle = 60) => {
  assert.ok(node, "tried to click something that isn't there");
  // happy-dom's event classes are structurally close enough, not identical.
  const event = new window.MouseEvent("click", { bubbles: true }) as unknown as Event;
  (node as HTMLElement).dispatchEvent(event);
  await sleep(settle);
};
const tabNamed = (label: string) =>
  $$(".tab").find((tab) => tab.textContent?.toLowerCase().includes(label)) ?? null;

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

await waitFor("the case file panel", () => $(".stamp"));

// ---------------------------------------------------------------------- tests

await test("the app boots, replaces the splash and builds its first case", () => {
  assert.ok(!$("#app")?.hasAttribute("aria-busy"), "app still marked busy");
  assert.equal(text(".brand h1"), "Nightwatch");
  assert.ok(!$(".boot"), "the boot splash is still up");
  assert.ok(!$(".overlay"), "the generation overlay never came down");
  assert.ok(calls.includes("init") && calls.includes("newCase"), `calls: ${calls.join()}`);
  assert.ok(bureau.status().stats!.rowCount > 5000, "no city was generated");
});

await test("the header reports persistence, volume and frame rate", () => {
  const badges = $$(".badge").map((b) => b.textContent ?? "");
  assert.ok(badges.some((b) => b.includes("persisted")), `badges: ${badges}`);
  assert.ok(badges.some((b) => /rows$/.test(b)), `badges: ${badges}`);
  assert.ok(badges.some((b) => /fps$/.test(b)), `badges: ${badges}`);
});

await test("the case file shows the briefing and the deceased", () => {
  const briefing = bureau.status().briefing!;
  assert.ok(text(".stamp").includes(briefing.caseNo), `stamp: ${text(".stamp")}`);
  assert.ok(text(".document").includes("HALVARD PRECINCT"));
  assert.ok(text(".facts").includes(briefing.victim), "the victim is not named");
});

await test("the opening query ran on its own and rendered a grid", () => {
  assert.ok($(".grid"), "no results grid");
  const headers = $$(".grid thead th").map((th) => th.textContent);
  assert.deepEqual(headers.slice(0, 3), ["#", "id", "case_no"]);
  assert.ok($$(".grid tbody tr").length >= 5, "case_files should hold several files");
  assert.match(text(".results-meta"), /rows · [\d.]+ ms/);
});

await test("a long cell opens the full document instead of truncating it", async () => {
  const expandable = $$(".cell-expand")[0];
  assert.ok(expandable, "no expandable cell in the case file grid");
  await click(expandable);
  assert.ok($(".backdrop"), "no modal opened");
  assert.ok(text(".modal-body .document").length > 400, "the modal shows a truncated document");
  await click($(".modal-head .icon-button"));
  assert.ok(!$(".backdrop"), "the modal did not close");
});

await test("the evidence tab lists tables with row counts, and querying one works", async () => {
  await click(tabNamed("evidence"));
  const names = $$(".table-name").map((b) => b.textContent);
  assert.ok(names.includes("cctv_sightings"), `tables: ${names}`);
  assert.ok(!names.includes("case_solution"), "the solution table is on show");
  assert.ok($$(".table-rows").some((r) => Number(r.textContent?.replace(/,/g, "")) > 1000));

  const people = $$(".table-name").find((b) => b.textContent === "people")!;
  await click(people, 150);
  assert.match(text(".results-meta"), /^20 rows/, `meta: ${text(".results-meta")}`);
  assert.ok(
    $$(".grid thead th").map((th) => th.textContent).includes("occupation"),
    "not the people table",
  );
});

await test("a query capped at 500 rows says so", async () => {
  const outcome = await import("./ui/stub-client.ts").then(({ dbWorker }) =>
    dbWorker.query("SELECT * FROM cctv_sightings"),
  );
  assert.equal(outcome.truncated, true);
  assert.equal(outcome.rows.length, 500);
});

await test("hints are revealed one at a time and counted against you", async () => {
  await click(tabNamed("hints"));
  assert.equal($$(".hint").length, 0, "hints should start hidden");
  await click($(".panel .ghost-button"), 120);
  assert.equal($$(".hint").length, 1, "no hint appeared");
  assert.match(text(".hint p"), /case_files/);
  assert.ok($(".hint code"), "backticked table names should render as code");
  assert.equal(bureau.status().stats!.hintsUsed, 1);
  assert.equal(text(".tab-count"), "1", "the tab badge should show the hint count");
});

await test("the notebook saves the current query under a name you choose", async () => {
  await click(tabNamed("notebook"), 120);
  assert.ok(text(".panel").includes("Nothing saved yet"), "notebook should start empty");

  await click($("#save-note"), 80);
  const nameField = $<HTMLInputElement>(".modal input");
  assert.ok(nameField, "no save dialog");
  assert.ok(nameField.value.length > 3, "the dialog should suggest a name");
  nameField.value = "shortlist of gym members";
  await click($(".modal .primary-button"), 150);

  assert.ok(!$(".backdrop"), "the save dialog stayed open");
  assert.equal(text(".note-title"), "shortlist of gym members");
  assert.equal(bureau.notes().length, 1);
  assert.ok($$(".history li").length >= 1, "recently-run list is empty");
});

await test("cancelling the save dialog saves nothing", async () => {
  await click($("#save-note"), 80);
  await click($$(".modal .ghost-button").at(-1) ?? null, 120);
  assert.ok(!$(".backdrop"), "cancel did not close the dialog");
  assert.equal(bureau.notes().length, 1, "a cancelled dialog still saved");
});

await test("deleting a note removes it", async () => {
  await click($(".note-list .icon-button"), 120);
  assert.equal(bureau.notes().length, 0);
  assert.ok(text(".panel").includes("Nothing saved yet"));
});

await test("the record tab reports the storage mode and the SQLite version", async () => {
  await click(tabNamed("record"), 120);
  const facts = text(".facts");
  assert.ok(facts.includes("opfs"), `facts: ${facts}`);
  assert.ok(/3\.\d+\.\d+/.test(facts), "no SQLite version on the record");
  assert.ok(facts.includes("Queries run"), "query count missing");
  assert.ok(text(".panel").includes("No cases closed yet"));
});

await test("the about dialog explains the architecture", async () => {
  await click($(".text-button"), 80);
  const about = text(".about");
  assert.ok(about.includes("Web Worker"), `about: ${about.slice(0, 120)}`);
  assert.ok(about.includes("OpfsDb"));
  await click($(".modal-head .icon-button"));
});

// --------------------------------------------------- filing charges, for real

await test("the charge sheet refuses to submit until both names are chosen", async () => {
  await click($("#accuse"), 80);
  assert.ok($(".backdrop"), "the charge sheet did not open");
  assert.equal($$(".picker").length, 2, "both names should be asked for");
  assert.ok($<HTMLButtonElement>(".modal .primary-button")?.hasAttribute("disabled"));
});

const solution = (() => {
  // Read the sealed answer the same way the tests elsewhere do, to drive the UI.
  const row = bureau.query("SELECT culprit_token, mastermind_token FROM case_solution").rows[0];
  return { culpritToken: String(row[0]), mastermindToken: String(row[1]) };
})();

async function chooseSuspect(pickerIndex: number, name: string): Promise<void> {
  const picker = $$(".picker")[pickerIndex];
  const input = picker.querySelector("input") as HTMLInputElement;
  input.value = name;
  input.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
  await sleep(250);
  const option = picker.querySelector(".suspect-results button");
  assert.ok(option, `no suspect suggestion for "${name}"`);
  await click(option, 40);
}

await test("searching by name suggests suspects from the city", async () => {
  const someone = String(bureau.query("SELECT name FROM people LIMIT 1").rows[0][0]);
  await chooseSuspect(0, someone.split(" ")[1]);
  assert.ok(text(".picker .chip").length > 3, "no suspect chip after choosing");
});

await test("a wrong charge is thrown out and the case stays open", async () => {
  const { deobfuscate } = await import("../src/game/obfuscate.ts");
  const seed = bureau.status().stats!.seed;
  const innocent = bureau.query(
    `SELECT name FROM people
      WHERE id NOT IN (${Number(deobfuscate(solution.culpritToken, seed))},
                       ${Number(deobfuscate(solution.mastermindToken, seed))})
      LIMIT 1`,
  ).rows[0][0];
  await chooseSuspect(1, String(innocent).split(" ")[1]);
  await click($(".modal .primary-button"), 150);
  assert.ok(text(".charge-feedback").includes("thrown out"), text(".charge-feedback"));
  assert.ok(text(".charge-feedback").length > 10, "no feedback on a failed charge");
  assert.ok(!$(".solved-banner"), "a wrong charge closed the case");
  assert.equal(bureau.status().stats!.solvedAt, null);
});

await test("the right charge closes the case and prints the epilogue", async () => {
  const { deobfuscate } = await import("../src/game/obfuscate.ts");
  const seed = bureau.status().stats!.seed;
  const culpritId = Number(deobfuscate(solution.culpritToken, seed));
  const mastermindId = Number(deobfuscate(solution.mastermindToken, seed));
  const nameOf = (id: number) =>
    String(bureau.query(`SELECT name FROM people WHERE id = ${id}`).rows[0][0]);

  // Go through the interface, not the API: type each name, pick the match, file.
  await chooseSuspect(0, nameOf(culpritId));
  await chooseSuspect(1, nameOf(mastermindId));
  await click($(".modal .primary-button"), 250);

  assert.equal(text(".solved-banner"), "CASE CLOSED");
  assert.ok(text(".modal .document").includes(nameOf(culpritId)), "epilogue omits the culprit");
  assert.ok(text(".modal .facts").includes(nameOf(mastermindId)), "paymaster not named");
  assert.ok(bureau.status().stats!.solvedAt, "solved_at was not written");
});

await test("closing the case updates the record behind the dialog", () => {
  assert.ok(text(".panel").includes("seed "), "the closed-case list is empty");
  assert.ok($$(".closed-list li").length === 1);
});

await test("taking the next case builds a different city and reopens the file", async () => {
  const firstSeed = bureau.status().stats!.seed;
  await click($(".solved .primary-button"), 80);
  await waitFor("the new case file", () => (!$(".overlay") && $(".stamp") ? $(".stamp") : null));
  const stats = bureau.status().stats!;
  assert.notEqual(stats.seed, firstSeed, "the same case came back");
  assert.equal(stats.solvedAt, null, "the new case is pre-solved");
  assert.equal(stats.hintsUsed, 0);
  assert.equal($$(".hint").length, 0);
  assert.ok(!$(".backdrop"), "a dialog was left open");
  assert.ok(text(".document").includes("HALVARD PRECINCT"), "no new briefing");
});

console.log(
  failures ? `\n\x1b[31m${failures} failing\x1b[0m\n` : `\n\x1b[32mall checks passed\x1b[0m\n`,
);
process.exit(failures ? 1 : 0);
