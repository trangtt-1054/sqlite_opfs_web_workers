/**
 * Module resolution hooks that let the whole app boot under node.
 *
 * Only three things are swapped out: the Comlink worker bridge (replaced by the
 * real Bureau running in-thread), the CodeMirror editor (needs layout APIs),
 * and the stylesheet. Everything else — main.ts, the panels, the results grid,
 * the accusation flow — is the code the browser runs.
 */
const STUBS = [
  [/\/db\/client\.ts$/, "./stub-client.ts"],
  [/\/ui\/editor\.ts$/, "./stub-editor.ts"],
  [/\.css$/, "./empty.ts"],
];

export async function resolve(specifier, context, nextResolve) {
  for (const [pattern, replacement] of STUBS) {
    if (pattern.test(specifier)) {
      return { url: new URL(replacement, import.meta.url).href, shortCircuit: true };
    }
  }
  return nextResolve(specifier, context);
}
