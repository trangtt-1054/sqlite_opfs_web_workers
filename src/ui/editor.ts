import { EditorView, basicSetup } from "codemirror";
import { EditorState, Compartment } from "@codemirror/state";
import { keymap } from "@codemirror/view";
import { sql, SQLite, type SQLNamespace } from "@codemirror/lang-sql";
import { oneDark } from "@codemirror/theme-one-dark";
import type { TableInfo } from "../db/types.ts";

const language = new Compartment();

export class SqlEditor {
  readonly view: EditorView;

  constructor(parent: HTMLElement, initial: string, onRun: () => void) {
    this.view = new EditorView({
      parent,
      state: EditorState.create({
        doc: initial,
        extensions: [
          basicSetup,
          oneDark,
          language.of(sql({ dialect: SQLite, upperCaseKeywords: true })),
          keymap.of([
            { key: "Mod-Enter", preventDefault: true, run: () => (onRun(), true) },
            { key: "Shift-Enter", preventDefault: true, run: () => (onRun(), true) },
          ]),
          EditorView.theme({
            "&": { fontSize: "13.5px", height: "100%" },
            ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "1.55" },
            "&.cm-focused": { outline: "none" },
          }),
        ],
      }),
    });
  }

  /** Feed the real table/column names in so completion knows the city. */
  useSchema(tables: TableInfo[]): void {
    const schema: SQLNamespace = {};
    for (const table of tables) {
      schema[table.name] = table.columns.map((c) => c.name);
    }
    this.view.dispatch({
      effects: language.reconfigure(
        sql({ dialect: SQLite, schema, upperCaseKeywords: true }),
      ),
    });
  }

  get value(): string {
    return this.view.state.doc.toString();
  }

  /** The statement under the cursor, so a scratchpad of queries stays usable. */
  get current(): string {
    const doc = this.view.state.doc.toString();
    const selection = this.view.state.selection.main;
    if (!selection.empty) return doc.slice(selection.from, selection.to);

    const statements: { text: string; from: number; to: number }[] = [];
    let start = 0;
    let inString: string | null = null;
    for (let i = 0; i < doc.length; i++) {
      const char = doc[i];
      if (inString) {
        if (char === inString) inString = null;
        continue;
      }
      if (char === "'" || char === '"') inString = char;
      else if (char === ";") {
        statements.push({ text: doc.slice(start, i), from: start, to: i });
        start = i + 1;
      }
    }
    statements.push({ text: doc.slice(start), from: start, to: doc.length });

    const cursor = selection.head;
    const hit =
      statements.find((s) => cursor >= s.from && cursor <= s.to) ??
      statements[statements.length - 1];
    return hit.text.trim() ? hit.text : doc;
  }

  /**
   * Replaces the whole document.
   *
   * Safe **only** because this editor is private to one detective. Bound to a
   * shared Y.Text this would delete every character the room had written,
   * including whatever a collaborator was typing at that instant — running a
   * saved note or inserting a hint would quietly wipe the other side. The
   * shared scratchpad in `ui/war-room.ts` therefore has no setter like this at
   * all; the only write it offers is an insert at a position.
   */
  set value(text: string) {
    this.view.dispatch({
      changes: { from: 0, to: this.view.state.doc.length, insert: text },
      selection: { anchor: text.length },
    });
    this.view.focus();
  }

  insert(text: string): void {
    const at = this.view.state.selection.main;
    this.view.dispatch({ changes: { from: at.from, to: at.to, insert: text } });
    this.view.focus();
  }

  focus(): void {
    this.view.focus();
  }
}
