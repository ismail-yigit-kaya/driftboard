import { Doc } from "./doc.ts";
import { compareOps, type Op, type Props } from "./ops.ts";

/**
 * Time travel. Sorting operations by Lamport stamp gives one order that respects causality, so every
 * prefix of it is a valid document, and every replica sees the same past.
 */
export class History {
  readonly ops: Op[];
  view = new Doc("history");
  position = 0;

  constructor(doc: Doc) {
    this.ops = doc.log.since({}).sort(compareOps);
  }
  seek(position: number): Doc {
    const target = Math.min(Math.max(0, Math.round(position)), this.ops.length);
    if (target < this.position) {
      this.view = new Doc("history");
      this.position = 0;
    }
    this.view.receive(this.ops.slice(this.position, target));
    this.position = target;
    return this.view;
  }
}

/** Edits that make `doc` look like `past`. The past is not erased: restoring is a new change on top. */
export function restore(doc: Doc, past: Doc): { set: [string, Partial<Props>][]; text: [string, string][] } {
  const set: [string, Partial<Props>][] = [];
  const text: [string, string][] = [];
  for (const [id, shape] of doc.shapes) {
    const old = past.shapes.get(id);
    if (!old || old.props.deleted) {
      if (!shape.props.deleted) set.push([id, { deleted: true }]);
      continue;
    }
    const diff = Object.entries(old.props).filter(([k, v]) => !same(v, shape.props[k as keyof Props]));
    if (diff.length) set.push([id, Object.fromEntries(diff)]);
    if (old.text && old.text.toString() !== shape.text!.toString()) text.push([id, old.text.toString()]);
  }
  return { set, text };
}

export const same = (a: unknown, b: unknown): boolean =>
  a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]));
