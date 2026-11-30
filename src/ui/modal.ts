import { append, clear, el } from "./dom.ts";

let host: HTMLElement | null = null;

/** One modal at a time, closed by Escape, the backdrop, or the × button. */
export function openModal(
  title: string,
  body: (Node | string)[],
  options: { wide?: boolean; onClose?: () => void } = {},
): void {
  closeModal();
  const close = () => {
    closeModal();
    options.onClose?.();
  };
  const panel = el(
    "div",
    { class: `modal ${options.wide ? "modal-wide" : ""}`, role: "dialog", "aria-modal": "true" },
    el(
      "header",
      { class: "modal-head" },
      el("h2", {}, title),
      el("button", { class: "icon-button", onclick: close, "aria-label": "Close" }, "×"),
    ),
  );
  const content = el("div", { class: "modal-body" });
  append(content, body);
  panel.appendChild(content);

  host = el(
    "div",
    {
      class: "backdrop",
      onclick: (event: Event) => {
        if (event.target === host) close();
      },
    },
    panel,
  );
  document.body.appendChild(host);
  document.addEventListener("keydown", onKey);
  panel.querySelector<HTMLElement>("input, textarea, button")?.focus();
}

function onKey(event: KeyboardEvent): void {
  if (event.key === "Escape") closeModal();
}

export function closeModal(): void {
  if (!host) return;
  document.removeEventListener("keydown", onKey);
  host.remove();
  host = null;
}

/**
 * A one-field dialog, in place of window.prompt — which cannot be styled and
 * looks like a browser error next to the rest of this.
 */
export function promptModal(options: {
  title: string;
  label: string;
  initial?: string;
  confirm?: string;
  onSubmit: (value: string) => void;
}): void {
  const input = el("input", { type: "text", value: options.initial ?? "", spellcheck: "false" });
  const commit = () => {
    const value = input.value.trim();
    if (!value) return;
    closeModal();
    options.onSubmit(value);
  };
  input.addEventListener("keydown", (event) => {
    if ((event as KeyboardEvent).key === "Enter") commit();
  });
  openModal(options.title, [
    el("label", { class: "picker" }, el("span", { class: "picker-label" }, options.label), input),
    el(
      "div",
      { class: "button-row right" },
      el("button", { class: "ghost-button", onclick: () => closeModal() }, "Cancel"),
      el("button", { class: "primary-button", onclick: commit }, options.confirm ?? "Save"),
    ),
  ]);
  input.focus();
  input.select();
}

/** Replace the body of the open modal (used while a verdict is being filed). */
export function replaceModalBody(body: (Node | string)[]): void {
  const content = host?.querySelector(".modal-body");
  if (!content) return;
  clear(content);
  append(content, body);
}
