import type { Doc } from "./doc.ts";
import { same } from "./history.ts";
import type { Kind, Props } from "./ops.ts";

interface Change { before: Partial<Props>; after: Partial<Props>; text?: [before: string, after: string] }
type Step = Map<string, Change>;

/**
 * Undo for one person in a shared document. It only takes back values that are still the ones this
 * person set: work someone else has done on top is left alone. Undoing is an ordinary edit.
 */
export class Editing {
  readonly doc: Doc;
  #undo: Step[] = [];
  #redo: Step[] = [];
  #open: Step | null = null;

  constructor(doc: Doc) {
    this.doc = doc;
  }

  /** Edits until `end` become one undo step, such as all the moves of one drag. */
  begin(): void {
    this.end();
    this.#open = new Map();
  }
  end(): void {
    const step = this.#open;
    this.#open = null;
    if (step) this.#push(step);
  }
  #push(step: Step): void {
    if (!step.size) return;
    this.#undo.push(step);
    if (this.#undo.length > 200) this.#undo.shift();
    this.#redo = [];
  }
  #record(fn: (step: Step) => void): void {
    if (this.#open) return fn(this.#open);
    const step: Step = new Map();
    fn(step);
    this.#push(step);
  }
  #change(step: Step, id: string): Change {
    let change = step.get(id);
    if (!change) step.set(id, (change = { before: {}, after: {} }));
    return change;
  }

  create(shapes: [Kind, Partial<Props>][]): string[] {
    const ids = this.doc.create(shapes);
    this.#record((step) => ids.forEach((id) => step.set(id, { before: { deleted: true }, after: { deleted: false } })));
    return ids;
  }
  set(entries: [string, Partial<Props>][]): void {
    this.#record((step) => {
      for (const [id, props] of entries) {
        const shape = this.doc.shapes.get(id);
        if (!shape) continue;
        const { before, after } = this.#change(step, id);
        for (const key of Object.keys(props) as (keyof Props)[]) if (!(key in before)) Object.assign(before, { [key]: shape.props[key] });
        Object.assign(after, props);
      }
    });
    this.doc.set(entries);
  }
  text(id: string, next: string): void {
    const now = this.doc.shapes.get(id)?.text?.toString();
    if (now === undefined || now === next) return;
    this.#record((step) => {
      const change = this.#change(step, id);
      change.text = [change.text?.[0] ?? now, next];
    });
    this.doc.replaceText(id, next);
  }

  get canUndo() { return this.#undo.length > 0; }
  get canRedo() { return this.#redo.length > 0; }
  undo(): void { this.#travel(this.#undo, this.#redo, true); }
  redo(): void { this.#travel(this.#redo, this.#undo, false); }

  #travel(from: Step[], to: Step[], back: boolean): void {
    this.end();
    const step = from.pop();
    if (!step) return;
    to.push(step);
    const entries: [string, Partial<Props>][] = [];
    for (const [id, change] of step) {
      const shape = this.doc.shapes.get(id);
      if (!shape) continue;
      const [expected, wanted] = back ? [change.after, change.before] : [change.before, change.after];
      const keys = (Object.keys(wanted) as (keyof Props)[]).filter((k) => same(shape.props[k], expected[k]));
      if (keys.length) entries.push([id, Object.fromEntries(keys.map((k) => [k, wanted[k]]))]);
      if (change.text) {
        const [was, target] = back ? [change.text[1], change.text[0]] : change.text;
        if (shape.text!.toString() === was) this.doc.replaceText(id, target);
      }
    }
    this.doc.set(entries);
  }
}
