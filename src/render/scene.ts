import type { Doc, Shape } from "../core/doc.ts";
import type { Props } from "../core/ops.ts";
import { drawn, polyline } from "./geometry.ts";
import { ATLAS, type GlyphAtlas } from "./glyphs.ts";

/**
 * One instance is one quad, 40 bytes:
 *   0  f32x4   box (x, y, w, h), or segment (x0, y0, x1, y1)
 *  16  f32x3   corner radius or glyph scale, stroke width, kind
 *  28  u16x2   atlas position, normalised
 *  32  u8x4 x2 fill, stroke
 */
export const STRIDE = 40;
const WORDS = STRIDE / 4;
export const RECT = 0, ELLIPSE = 1, SEGMENT = 2, GLYPH = 3;

interface Slot { start: number; count: number; z: number }

/** 0xAABBGGRR, so the bytes in memory are r, g, b, a. */
function rgba(hex: string): number {
  if (!hex) return 0;
  const n = parseInt(hex.slice(1), 16);
  return (0xff000000 | ((n & 0xff) << 16) | (n & 0xff00) | (n >> 16)) >>> 0;
}

/** Keeps the GPU instance list, sorted back to front, in step with the document. */
export class Scene {
  count = 0;
  floats = new Float32Array(1024 * WORDS);
  #words = new Uint32Array(this.floats.buffer);
  /** Instances changed since the last upload: [from, to). */
  dirty: [number, number] | null = null;
  /** Live positions during a drag, before they are committed to the document. */
  overrides = new Map<string, Partial<Props>>();
  /** Shape ids back to front. */
  order: string[] = [];
  #slots = new Map<string, Slot>();
  #atlas: GlyphAtlas;

  constructor(atlas: GlyphAtlas) {
    this.#atlas = atlas;
  }

  /** Pass the changed ids when known. Most edits then rewrite a few instances in place. */
  sync(doc: Doc, changed?: Iterable<string>): void {
    const ids = changed && [...changed];
    if (!ids || ids.length > 5000 + this.order.length / 4 || !ids.every((id) => this.#patch(doc, id))) this.#rebuild(doc);
  }

  #rebuild(doc: Doc): void {
    const list: { shape: Shape; z: number }[] = [];
    for (const shape of doc.shapes.values()) {
      const z = this.overrides.get(shape.id)?.z ?? shape.props.z;
      if (!shape.props.deleted) list.push({ shape, z });
    }
    list.sort((a, b) => a.z - b.z || (a.shape.id < b.shape.id ? -1 : 1));
    this.count = 0;
    this.#slots.clear();
    this.order = list.map(({ shape }) => shape.id);
    for (const { shape } of list) this.#append(shape);
    this.dirty = [0, this.count];
  }

  #append(shape: Shape): void {
    const start = this.count;
    const z = this.overrides.get(shape.id)?.z ?? shape.props.z;
    this.#write(shape);
    this.#slots.set(shape.id, { start, count: this.count - start, z });
    this.#touch(start, this.count);
  }

  /** Returns false when the change cannot be made in place. */
  #patch(doc: Doc, id: string): boolean {
    const shape = doc.shapes.get(id)!;
    const slot = this.#slots.get(id);
    if (shape.props.deleted) return !slot;
    const z = this.overrides.get(id)?.z ?? shape.props.z;
    const top = this.order.at(-1);
    if (!slot) {
      if (top !== undefined && !(z > this.#slots.get(top)!.z || (z === this.#slots.get(top)!.z && id > top))) return false;
      this.order.push(id);
      this.#append(shape);
      return true;
    }
    if (z !== slot.z) return false;
    const end = this.count;
    this.count = slot.start;
    // The topmost shape may change its size freely: it is what people are usually typing or drawing.
    if (id === top) {
      this.#append(shape);
      return true;
    }
    // Written after the live data first, so a shape that has grown cannot overwrite its neighbour.
    this.count = end;
    this.#write(shape);
    const written = this.count - end;
    this.count = end;
    if (written !== slot.count) return false;
    this.floats.copyWithin(slot.start * WORDS, end * WORDS, (end + written) * WORDS);
    this.#touch(slot.start, slot.start + slot.count);
    return true;
  }

  #touch(from: number, to: number): void {
    this.dirty = this.dirty ? [Math.min(this.dirty[0], from), Math.max(this.dirty[1], to)] : [from, to];
  }

  #write(shape: Shape): void {
    const s = drawn(shape, this.overrides.get(shape.id));
    const p = s.props;
    if (s.kind === "rect" || s.kind === "ellipse") {
      this.#push(p.x, p.y, p.w, p.h, p.radius, p.stroke ? p.strokeWidth : 0, s.kind === "rect" ? RECT : ELLIPSE, 0, 0, rgba(p.fill), rgba(p.stroke));
    } else if (s.kind === "text") {
      const color = rgba(p.fill);
      this.#atlas.layout(s.text, p.x, p.y, p.fontSize, (x, y, size, scale, g) => this.#push(x, y, size, size, scale, 0, GLYPH, g.u, g.v, color, 0));
    } else {
      const pts = polyline(s);
      const color = rgba(p.stroke);
      if (pts.length === 2) pts.push(pts[0]!, pts[1]!);
      for (let i = 0; i + 3 < pts.length; i += 2) this.#push(pts[i]!, pts[i + 1]!, pts[i + 2]!, pts[i + 3]!, 0, p.strokeWidth, SEGMENT, 0, 0, color, 0);
    }
  }

  #push(a: number, b: number, c: number, d: number, radius: number, stroke: number, kind: number, u: number, v: number, fill: number, line: number): void {
    const at = this.count++ * WORDS;
    if (at + WORDS > this.floats.length) {
      const grown = new Float32Array(this.floats.length * 2);
      grown.set(this.floats);
      this.floats = grown;
      this.#words = new Uint32Array(grown.buffer);
    }
    const f = this.floats;
    f[at] = a; f[at + 1] = b; f[at + 2] = c; f[at + 3] = d;
    f[at + 4] = radius; f[at + 5] = stroke; f[at + 6] = kind;
    this.#words[at + 7] = Math.round((u / ATLAS) * 65535) | (Math.round((v / ATLAS) * 65535) << 16);
    this.#words[at + 8] = fill;
    this.#words[at + 9] = line;
  }
}
