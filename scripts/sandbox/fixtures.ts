/**
 * Seeded randomness for fixtures. Every fixture is a pure function of its
 * seed, so every run of a task sees byte-identical input.
 */

/** mulberry32: small, fast, and the same sequence on every machine. */
export function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type Random = {
  next(): number;
  /** An integer from min to max inclusive. */
  int(min: number, max: number): number;
  pick<T>(items: readonly T[]): T;
  /** `count` distinct items, in a seeded order. */
  sample<T>(items: readonly T[], count: number): T[];
  /** Upper-case letters and digits, e.g. for reference codes. */
  code(length: number): string;
};

export function random(seed: number): Random {
  const next = rng(seed);
  const int = (min: number, max: number): number => min + Math.floor(next() * (max - min + 1));
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!;
  return {
    next,
    int,
    pick,
    sample<T>(items: readonly T[], count: number): T[] {
      const pool = [...items];
      for (let index = pool.length - 1; index > 0; index -= 1) {
        const other = int(0, index);
        [pool[index], pool[other]] = [pool[other]!, pool[index]!];
      }
      return pool.slice(0, count);
    },
    code(length: number): string {
      const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
      let out = "";
      for (let index = 0; index < length; index += 1) out += alphabet[int(0, alphabet.length - 1)];
      return out;
    },
  };
}

/** A rough token count for sizing fixtures: about four characters a token for English prose. */
export const roughTokens = (text: string): number => Math.round(text.length / 4);

/** Lower-case, collapse whitespace: what graders compare on. */
export const normalise = (text: string): string => text.toLowerCase().replace(/\s+/g, " ").trim();
