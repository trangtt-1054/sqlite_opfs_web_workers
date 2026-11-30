import type { TableInfo } from "../../src/db/types.ts";

/** Stands in for CodeMirror, which wants a real layout engine. */
export class SqlEditor {
  schema: TableInfo[] = [];
  focused = false;
  private text: string;

  readonly host: HTMLElement;
  readonly onRun: () => void;

  constructor(host: HTMLElement, initial: string, onRun: () => void) {
    this.host = host;
    this.onRun = onRun;
    this.text = initial;
    host.textContent = "[editor]";
  }

  useSchema(tables: TableInfo[]): void {
    this.schema = tables;
  }

  get value(): string {
    return this.text;
  }

  set value(text: string) {
    this.text = text;
  }

  /** The real editor returns the statement under the cursor; here, everything. */
  get current(): string {
    return this.text;
  }

  insert(text: string): void {
    this.text += text;
  }

  focus(): void {
    this.focused = true;
  }
}
