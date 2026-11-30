import { clear, el, plural } from "./dom.ts";
import { openModal } from "./modal.ts";
import type { QueryResult, SqlValue } from "../db/types.ts";

const CELL_CLAMP = 140;

export type QueryOutcome = QueryResult & { changes?: number; error?: string };

export class ResultsView {
  private readonly meta: HTMLElement;
  private readonly body: HTMLElement;

  constructor(root: HTMLElement) {
    this.meta = el("div", { class: "results-meta" }, "Nothing run yet.");
    this.body = el("div", { class: "results-body" });
    root.append(this.meta, this.body);
  }

  pending(): void {
    this.meta.className = "results-meta working";
    clear(this.meta);
    this.meta.append(el("span", { class: "spinner" }), "querying the archive…");
  }

  render(outcome: QueryOutcome): void {
    clear(this.body);
    clear(this.meta);
    this.meta.className = "results-meta";

    if (outcome.error) {
      this.meta.classList.add("bad");
      this.meta.textContent = `SQLite says no · ${outcome.elapsedMs.toFixed(1)} ms`;
      this.body.appendChild(el("pre", { class: "error" }, outcome.error));
      return;
    }

    if (!outcome.columns.length) {
      this.meta.textContent =
        `statement executed · ${plural(outcome.changes ?? 0, "row")} changed · ` +
        `${outcome.elapsedMs.toFixed(1)} ms`;
      this.body.appendChild(
        el("p", { class: "empty" }, "No result set. The archive has been altered."),
      );
      return;
    }

    this.meta.append(
      el("strong", {}, plural(outcome.rows.length, "row")),
      ` · ${outcome.elapsedMs.toFixed(1)} ms`,
      outcome.truncated
        ? el("span", { class: "warn" }, ` · capped at ${outcome.rows.length} — add a LIMIT or aggregate`)
        : "",
    );

    if (!outcome.rows.length) {
      this.body.appendChild(el("p", { class: "empty" }, "No rows. Nobody matches that."));
      return;
    }

    const table = el("table", { class: "grid" });
    table.appendChild(
      el(
        "thead",
        {},
        el(
          "tr",
          {},
          el("th", { class: "rownum" }, "#"),
          ...outcome.columns.map((name) => el("th", {}, name)),
        ),
      ),
    );
    const tbody = el("tbody");
    outcome.rows.forEach((row, index) => {
      tbody.appendChild(
        el(
          "tr",
          {},
          el("td", { class: "rownum" }, String(index + 1)),
          ...row.map((value, columnIndex) => cell(value, outcome.columns[columnIndex])),
        ),
      );
    });
    table.appendChild(tbody);
    this.body.appendChild(table);
  }
}

function cell(value: SqlValue, column: string): HTMLElement {
  if (value === null) return el("td", { class: "null" }, "null");
  const text = String(value);
  if (typeof value === "number") return el("td", { class: "num" }, text);
  if (text.length <= CELL_CLAMP) return el("td", {}, text);

  // Statements and newspaper copy are meant to be read, not squinted at.
  return el(
    "td",
    { class: "long" },
    el(
      "button",
      {
        class: "cell-expand",
        title: "Read in full",
        onclick: () => openModal(column, [el("article", { class: "document" }, text)], { wide: true }),
      },
      `${text.slice(0, CELL_CLAMP)}…`,
    ),
  );
}
