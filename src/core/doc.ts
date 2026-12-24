import { OpLog, type Version } from "./oplog.ts";
import { BATCH, compareStamps, DEFAULTS, isOp, shapeId, type Body, type Kind, type Op, type Props } from "./ops.ts";
import { Text } from "./text.ts";

type Stamp = [lamport: number, client: string];
export interface Shape {
  readonly id: string;
  readonly kind: Kind;
  readonly props: Props;
  readonly text: Text | null;
  /** When the shape was made: the stamp of every property not in `stamps`. */
  readonly born: Stamp;
  /** Last writer of each property changed since. */
  readonly stamps: Partial<Record<keyof Props, Stamp>>;
}
export type ChangeListener = (changed: Set<string>, ops: Op[], local: boolean) => void;

const MAX_PENDING = 50_000;

/**
 * The replicated document. Replicas that have applied the same operations are identical, whatever
 * order the network delivered them in.
 *
 * - Shape properties, including `deleted`, are last-writer-wins registers. Two people changing
 *   different properties of a shape both keep their change.
 * - Text is a sequence CRDT, so concurrent typing merges.
 */
export class Doc {
  readonly client: string;
  readonly log = new OpLog();
  readonly shapes = new Map<string, Shape>();
  #clock = 0;
  #pending = new Map<string, Map<number, Op>>();
  #pendingSize = 0;
  #listeners = new Set<ChangeListener>();

  constructor(client: string) {
    this.client = client;
  }

  onChange(listener: ChangeListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  #emit(changed: Set<string>, ops: Op[], local: boolean) {
    if (ops.length) for (const listener of this.#listeners) listener(changed, ops, local);
  }

  // ---- Local edits ----

  #commit(body: Body): Op {
    const op = { ...body, c: this.client, s: this.log.count(this.client) + 1, l: this.#clock + 1, t: Date.now() } as Op;
    // Others would refuse it, and everything this client does afterwards. Better to fail here.
    if (!isOp(op)) throw new Error(`invalid ${body.k} operation`);
    const changed = new Set<string>();
    this.#apply(op, changed);
    this.#emit(changed, [op], true);
    return op;
  }
  create(shapes: [Kind, Partial<Props>][]): string[] {
    const ids: string[] = [];
    for (let i = 0; i < shapes.length; i += BATCH) {
      const op = this.#commit({ k: "new", v: shapes.slice(i, i + BATCH) }) as Op & { k: "new" };
      op.v.forEach((_, j) => ids.push(shapeId(op.l, op.c, j)));
    }
    return ids;
  }
  set(entries: [string, Partial<Props>][]): void {
    const known = entries.filter(([id, p]) => this.shapes.has(id) && Object.keys(p).length);
    for (let i = 0; i < known.length; i += BATCH) this.#commit({ k: "set", v: known.slice(i, i + BATCH) });
  }
  /** Replaces `remove` characters (code points) at `start` with `insert`. */
  editText(id: string, start: number, remove: number, insert: string): void {
    const text = this.shapes.get(id)?.text;
    if (!text) return;
    let after = start > 0 ? text.refAt(start - 1) : null;
    const cut = text.ranges(start, remove);
    for (let i = 0; i < cut.length; i += BATCH) this.#commit({ k: "cut", id, v: cut.slice(i, i + BATCH) });
    const chars = Array.from(insert);
    for (let i = 0; i < chars.length; i += BATCH) {
      const part = chars.slice(i, i + BATCH);
      const op = this.#commit({ k: "ins", id, a: after, x: part.join("") });
      after = [op.l, op.c, part.length - 1];
    }
  }
  /** Turns the text into `next` by changing only the part that differs. */
  replaceText(id: string, next: string): void {
    const a = Array.from(this.shapes.get(id)?.text?.toString() ?? "");
    const b = Array.from(next);
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    let end = 0;
    while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
    this.editText(id, start, a.length - start - end, b.slice(start, b.length - end).join(""));
  }

  // ---- Remote operations ----

  /**
   * Applies what it can and holds back operations whose predecessors have not arrived.
   * Returns true when something is missing, so the caller can ask for it.
   */
  receive(ops: Op[]): boolean {
    const changed = new Set<string>();
    const applied: Op[] = [];
    for (const op of ops) {
      if (this.log.has(op)) continue;
      if (this.#isReady(op)) {
        this.#apply(op, changed);
        applied.push(op);
      } else if (this.#pendingSize < MAX_PENDING) {
        let queue = this.#pending.get(op.c);
        if (!queue) this.#pending.set(op.c, (queue = new Map()));
        if (!queue.has(op.s)) this.#pendingSize++;
        queue.set(op.s, op);
      }
    }
    for (let progress = this.#pendingSize > 0; progress; ) {
      progress = false;
      for (const [client, queue] of this.#pending) {
        for (let op; (op = queue.get(this.log.count(client) + 1)) && this.#isReady(op); progress = true) {
          this.#apply(op, changed);
          applied.push(op);
        }
        for (const s of queue.keys()) {
          if (s > this.log.count(client)) continue;
          queue.delete(s);
          this.#pendingSize--;
        }
        if (!queue.size) this.#pending.delete(client);
      }
    }
    this.#emit(changed, applied, false);
    return this.#pendingSize > 0;
  }
  version(): Version {
    return this.log.version();
  }
  since(version: Version): Op[] {
    return this.log.since(version);
  }
  isBehind(version: Version): boolean {
    return this.log.isBehind(version);
  }

  #isReady(op: Op): boolean {
    if (op.s !== this.log.count(op.c) + 1) return false;
    switch (op.k) {
      case "new": return true;
      case "set": return op.v.every(([id]) => this.shapes.has(id));
      case "ins": {
        const text = this.shapes.get(op.id)?.text;
        return !!text && (op.a === null || text.has(op.a));
      }
      case "cut": {
        const text = this.shapes.get(op.id)?.text;
        // An insert arrives whole, so its first character stands for all of them.
        return !!text && op.v.every(([l, c]) => text.has([l, c, 0]));
      }
    }
  }

  #apply(op: Op, changed: Set<string>): void {
    this.log.append(op);
    this.#clock = Math.max(this.#clock, op.l);
    switch (op.k) {
      case "new":
        op.v.forEach(([kind, props], i) => {
          const id = shapeId(op.l, op.c, i);
          this.shapes.set(id, { id, kind, props: { ...DEFAULTS, ...props }, text: kind === "text" ? new Text() : null, born: [op.l, op.c], stamps: {} });
          changed.add(id);
        });
        break;
      case "set":
        for (const [id, props] of op.v) {
          const shape = this.shapes.get(id)!;
          for (const key of Object.keys(props) as (keyof Props)[]) {
            const [l, c] = shape.stamps[key] ?? shape.born;
            if (compareStamps(op.l, op.c, l, c) <= 0) continue;
            shape.stamps[key] = [op.l, op.c];
            (shape.props as unknown as Record<string, unknown>)[key] = props[key];
            changed.add(id);
          }
        }
        break;
      case "ins":
        this.shapes.get(op.id)!.text!.insert(op.l, op.c, op.a, op.x);
        changed.add(op.id);
        break;
      case "cut":
        this.shapes.get(op.id)!.text!.remove(op.v);
        changed.add(op.id);
        break;
    }
  }
}
