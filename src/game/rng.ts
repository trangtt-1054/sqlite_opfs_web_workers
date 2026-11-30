/**
 * Deterministic RNG. A case is fully described by its seed, so a player can
 * share "seed 40817" and a friend gets the identical city, down to the plates.
 */
export class Rng {
  private state: number;

  constructor(seed: number) {
    // Scramble the seed so nearby seeds don't produce similar cities.
    this.state = (seed ^ 0x9e3779b9) >>> 0;
    for (let i = 0; i < 4; i++) this.next();
  }

  /** mulberry32 */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Integer in [min, max] inclusive. */
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)];
  }

  /** Pick n distinct items. */
  sample<T>(items: readonly T[], n: number): T[] {
    const pool = items.slice();
    const out: T[] = [];
    while (out.length < n && pool.length) {
      out.push(pool.splice(Math.floor(this.next() * pool.length), 1)[0]);
    }
    return out;
  }

  chance(p: number): boolean {
    return this.next() < p;
  }

  /** Biased towards the low end — good for "most people do this rarely". */
  weightedInt(min: number, max: number, bias = 2): number {
    let r = 1;
    for (let i = 0; i < bias; i++) r = Math.min(r, this.next());
    return min + Math.floor(r * (max - min + 1));
  }
}

export function randomSeed(): number {
  return Math.floor(Math.random() * 90000) + 10000;
}
