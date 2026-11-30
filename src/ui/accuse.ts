import { clear, el } from "./dom.ts";
import { openModal, replaceModalBody } from "./modal.ts";
import type { Row, Verdict } from "../db/types.ts";

interface AccuseOptions {
  search(term: string): Promise<Row[]>;
  submit(culpritId: number, mastermindId: number | null): Promise<Verdict>;
  onSolved(verdict: Verdict): void;
  onNewCase(): void;
  /** Every filing, stuck or thrown out — the precinct room records both. */
  onFiled?(charge: { culprit: string; mastermind: string; verdict: Verdict }): void;
}

/** Two names, one charge sheet. */
export function openAccusation(options: AccuseOptions): void {
  let culprit: Row | null = null;
  let mastermind: Row | null = null;

  const feedback = el("p", { class: "charge-feedback" });
  const submit = el(
    "button",
    { class: "primary-button", disabled: true, onclick: () => file() },
    "File charges",
  );

  const refresh = () => {
    submit.toggleAttribute("disabled", !culprit || !mastermind);
  };

  const culpritPicker = picker("Who killed the auditor?", options.search, (row) => {
    culprit = row;
    refresh();
  });
  const mastermindPicker = picker("Who paid for it?", options.search, (row) => {
    mastermind = row;
    refresh();
  });

  const file = async () => {
    if (!culprit || !mastermind) return;
    submit.toggleAttribute("disabled", true);
    submit.textContent = "Filing…";
    const verdict = await options.submit(Number(culprit.id), Number(mastermind.id));
    submit.textContent = "File charges";
    refresh();
    options.onFiled?.({
      culprit: String(culprit.name),
      mastermind: String(mastermind.name),
      verdict,
    });

    if (verdict.solved) {
      replaceModalBody([solvedContent(verdict, options.onNewCase)]);
      options.onSolved(verdict);
      return;
    }

    clear(feedback);
    feedback.className = "charge-feedback bad";
    feedback.append(
      el("strong", {}, "Charges thrown out. "),
      verdict.correctCulprit
        ? "The man in the dock is the right one — but the money behind him is not who you say."
        : verdict.correctMastermind
          ? "You have the paymaster right. The hand that did it is somebody else."
          : "Neither name holds. Go back to the statements.",
    );
  };

  openModal(
    "Charge sheet",
    [
      el(
        "p",
        { class: "panel-note" },
        "Both names, or neither charge sticks. Every filing goes on your record.",
      ),
      culpritPicker,
      mastermindPicker,
      feedback,
      el("div", { class: "button-row right" }, submit),
    ],
    { wide: true },
  );
}

function picker(
  label: string,
  search: (term: string) => Promise<Row[]>,
  onPick: (row: Row) => void,
): HTMLElement {
  const results = el("ul", { class: "suspect-results" });
  const chosen = el("div", { class: "chosen" });
  const input = el("input", {
    type: "search",
    placeholder: "start typing a name…",
    autocomplete: "off",
    spellcheck: "false",
  });

  let timer: number | undefined;
  input.addEventListener("input", () => {
    window.clearTimeout(timer);
    const term = input.value.trim();
    if (term.length < 2) {
      clear(results);
      return;
    }
    timer = window.setTimeout(async () => {
      const rows = await search(term);
      clear(results);
      if (!rows.length) {
        results.appendChild(el("li", { class: "empty" }, "Nobody of that name in the city."));
        return;
      }
      for (const row of rows) {
        results.appendChild(
          el(
            "li",
            {},
            el(
              "button",
              {
                onclick: () => {
                  onPick(row);
                  clear(results);
                  input.value = "";
                  clear(chosen);
                  chosen.append(
                    el("span", { class: "chip" }, `${row.name}`),
                    el("span", { class: "chip-meta" }, `${row.occupation} · ${row.district}`),
                  );
                },
              },
              el("strong", {}, String(row.name)),
              el("span", {}, ` — ${row.occupation}, ${row.district}`),
            ),
          ),
        );
      }
    }, 120);
  });

  return el("label", { class: "picker" }, el("span", { class: "picker-label" }, label), input, chosen, results);
}

function solvedContent(verdict: Verdict, onNewCase: () => void): HTMLElement {
  return el(
    "div",
    { class: "solved" },
    el("div", { class: "solved-banner" }, "CASE CLOSED"),
    el(
      "dl",
      { class: "facts" },
      el("dt", {}, "Convicted"),
      el("dd", {}, verdict.culpritName ?? ""),
      el("dt", {}, "Conspiracy to murder"),
      el("dd", {}, verdict.mastermindName ?? ""),
    ),
    el("article", { class: "document" }, verdict.epilogue ?? ""),
    el(
      "div",
      { class: "button-row right" },
      el("button", { class: "primary-button", onclick: onNewCase }, "Take the next case"),
    ),
  );
}
