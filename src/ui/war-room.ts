/**
 * The war-room scratchpad: one query, two pairs of hands.
 *
 * Each detective keeps their own SQL prompt — parallel work is the whole point
 * of having four of them. This is the other editor: a single Y.Text everyone
 * shares, with remote cursors and selections, for the moments where two people
 * build one query together.
 *
 * Two things here are deliberate, and both are the same mistake avoided twice:
 *
 *  - There is **no `value` setter.** `SqlEditor` has one, and it replaces the
 *    entire document; bound to a Y.Text that would delete whatever a
 *    collaborator was in the middle of typing. Everything here is a targeted
 *    transaction at a known position.
 *  - There is **no `basicSetup`.** It bundles CodeMirror's own `history()`,
 *    which undoes other people's keystrokes because it has no idea they were
 *    other people's. `yUndoManagerKeymap` over a `Y.UndoManager` undoes only
 *    what this detective typed.
 */
import { EditorView, keymap, lineNumbers, drawSelection, highlightActiveLine } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { defaultKeymap, indentWithTab } from "@codemirror/commands";
import { sql, SQLite, type SQLNamespace } from "@codemirror/lang-sql";
import { oneDark } from "@codemirror/theme-one-dark";
import { yCollab, yUndoManagerKeymap } from "y-codemirror.next";
import * as Y from "yjs";
import type { Awareness } from "y-protocols/awareness";
import type { TableInfo } from "../db/types.ts";

export class WarRoomEditor {
  readonly view: EditorView;
  private readonly text: Y.Text;
  private readonly undoManager: Y.UndoManager;

  constructor(options: {
    parent: HTMLElement;
    text: Y.Text;
    awareness: Awareness;
    tables: TableInfo[];
    onRun: () => void;
    onActivity?: (typing: boolean) => void;
  }) {
    this.text = options.text;
    this.undoManager = new Y.UndoManager(options.text);

    const schema: SQLNamespace = {};
    for (const table of options.tables) {
      schema[table.name] = table.columns.map((c) => c.name);
    }

    this.view = new EditorView({
      parent: options.parent,
      state: EditorState.create({
        // The binding only carries *deltas*. Opening the panel into an empty
        // document when the room has already written something would show a
        // blank pad, and then compute the next local edit against the wrong
        // offsets — so the current text is the starting document.
        doc: options.text.toString(),
        extensions: [
          lineNumbers(),
          drawSelection(),
          highlightActiveLine(),
          oneDark,
          sql({ dialect: SQLite, schema, upperCaseKeywords: true }),
          yCollab(options.text, options.awareness, { undoManager: this.undoManager }),
          keymap.of([
            { key: "Mod-Enter", preventDefault: true, run: () => (options.onRun(), true) },
            { key: "Shift-Enter", preventDefault: true, run: () => (options.onRun(), true) },
            ...yUndoManagerKeymap,
            indentWithTab,
            // Last, so the bindings above win: defaultKeymap also claims
            // Mod-Z, and CodeMirror's undo is not the collaborative one.
            ...defaultKeymap,
          ]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged && update.transactions.some((t) => t.isUserEvent("input"))) {
              options.onActivity?.(true);
            }
          }),
          EditorView.theme({
            "&": { fontSize: "13px", height: "100%" },
            ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "1.55" },
            "&.cm-focused": { outline: "none" },
          }),
        ],
      }),
    });
  }

  /** The statement under the cursor — the same rule the private editor uses. */
  get current(): string {
    const doc = this.view.state.doc.toString();
    const selection = this.view.state.selection.main;
    if (!selection.empty) return doc.slice(selection.from, selection.to).trim();

    let start = 0;
    let end = doc.length;
    const cursor = selection.head;
    for (let i = 0; i < doc.length; i++) {
      if (doc[i] !== ";") continue;
      if (i >= cursor) {
        end = i;
        break;
      }
      start = i + 1;
    }
    const statement = doc.slice(start, end).trim();
    return statement || doc.trim();
  }

  /**
   * Adds text without touching a character anyone else wrote — the only kind of
   * write this editor allows.
   */
  append(text: string): void {
    const doc = this.text.toString();
    const separator = doc.length === 0 || doc.endsWith("\n") ? "" : "\n";
    this.text.insert(this.text.length, `${separator}${text}`);
    const at = this.view.state.doc.length;
    this.view.dispatch({ selection: { anchor: at }, scrollIntoView: true });
    this.view.focus();
  }

  focus(): void {
    this.view.focus();
  }

  destroy(): void {
    this.undoManager.destroy();
    this.view.destroy();
  }
}
