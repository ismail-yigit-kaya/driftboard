import { compareStamps, type CharRange, type CharRef } from "./ops.ts";

interface Char { l: number; c: string; i: number; ch: string; dead: boolean }

/**
 * Collaborative text as a replicated growable array (RGA).
 *
 * A character is inserted after the one its author saw on its left. Deleted characters stay as
 * tombstones, because others may still insert after them. When several people insert at the same
 * place, the newest insert goes first; a run typed by one person always stays together.
 */
export class Text {
  #chars: Char[] = [];
  #cached: string | undefined;

  #find([l, c, i]: CharRef): number {
    return this.#chars.findIndex((x) => x.l === l && x.i === i && x.c === c);
  }
  has(ref: CharRef): boolean {
    return this.#find(ref) >= 0;
  }

  insert(l: number, c: string, after: CharRef | null, text: string): void {
    let at = after ? this.#find(after) + 1 : 0;
    // Anything newer here is a concurrent insert, or text attached to one: its clock is higher still.
    while (at < this.#chars.length && compareStamps(this.#chars[at]!.l, this.#chars[at]!.c, l, c) > 0) at++;
    const added = Array.from(text, (ch, i): Char => ({ l, c, i, ch, dead: false }));
    this.#chars = [...this.#chars.slice(0, at), ...added, ...this.#chars.slice(at)];
    this.#cached = undefined;
  }

  remove(ranges: CharRange[]): void {
    for (const x of this.#chars)
      if (ranges.some(([l, c, from, to]) => x.l === l && x.c === c && x.i >= from && x.i < to)) x.dead = true;
    this.#cached = undefined;
  }

  /** The visible character at a position, or null before the first one. */
  refAt(index: number): CharRef | null {
    const x = this.#chars.filter((x) => !x.dead)[index];
    return x ? [x.l, x.c, x.i] : null;
  }
  /** Visible position just after a character. If it was deleted, where it used to be. */
  positionAfter(ref: CharRef | null): number {
    if (!ref) return 0;
    return this.#chars.slice(0, this.#find(ref) + 1).filter((x) => !x.dead).length;
  }
  ranges(start: number, count: number): CharRange[] {
    const out: CharRange[] = [];
    for (const { l, c, i } of this.#chars.filter((x) => !x.dead).slice(start, start + count)) {
      const last = out.at(-1);
      if (last && last[0] === l && last[1] === c && last[3] === i) last[3]++;
      else out.push([l, c, i, i + 1]);
    }
    return out;
  }
  toString(): string {
    return (this.#cached ??= this.#chars.filter((x) => !x.dead).map((x) => x.ch).join(""));
  }
}
