import type { Doc } from "../src/core/doc.ts";

/** Small seeded generator (mulberry32), so any failure can be replayed from its seed. */
export function random(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]! };
}

/** Everything a user could see, in a form that can be compared. */
export const snapshot = (doc: Doc) =>
  [...doc.shapes.values()].map((s) => ({ id: s.id, kind: s.kind, ...s.props, text: s.text?.toString() })).sort((a, b) => (a.id < b.id ? -1 : 1));
