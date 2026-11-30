/**
 * Cheap reversible obfuscation. This is not security — it exists so that
 * `SELECT * FROM case_solution` spoils nothing at a glance, while the worker
 * can still check an accusation synchronously and offline.
 */
const ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/";

export function obfuscate(text: string, salt: number): string {
  const bytes = new TextEncoder().encode(text);
  let key = (salt ^ 0x5bf03635) >>> 0;
  let out = "";
  for (const byte of bytes) {
    key = (Math.imul(key, 1664525) + 1013904223) >>> 0;
    const mixed = (byte ^ (key & 0xff)) & 0xff;
    out += ALPHABET[mixed >> 6] + ALPHABET[mixed & 0x3f];
  }
  return out;
}

export function deobfuscate(token: string, salt: number): string {
  let key = (salt ^ 0x5bf03635) >>> 0;
  const bytes: number[] = [];
  for (let i = 0; i + 1 < token.length; i += 2) {
    const mixed = (ALPHABET.indexOf(token[i]) << 6) | ALPHABET.indexOf(token[i + 1]);
    key = (Math.imul(key, 1664525) + 1013904223) >>> 0;
    bytes.push((mixed ^ (key & 0xff)) & 0xff);
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}
