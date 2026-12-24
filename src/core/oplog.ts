import type { Op } from "./ops.ts";

/** How many operations of each client a replica has. */
export type Version = Record<string, number>;

/** Every operation seen, without gaps per client: enough to answer "what am I missing?". */
export class OpLog {
  readonly clients = new Map<string, Op[]>();
  size = 0;

  has(op: Op): boolean {
    return op.s <= this.count(op.c);
  }
  count(client: string): number {
    return this.clients.get(client)?.length ?? 0;
  }
  /** Adds the next operation of its client. Returns false if it is known already or earlier ones are missing. */
  append(op: Op): boolean {
    if (op.s !== this.count(op.c) + 1) return false;
    const list = this.clients.get(op.c);
    if (list) list.push(op);
    else this.clients.set(op.c, [op]);
    this.size++;
    return true;
  }
  version(): Version {
    return Object.fromEntries([...this.clients].map(([c, ops]) => [c, ops.length]));
  }
  since(version: Version): Op[] {
    return [...this.clients].flatMap(([c, ops]) => ops.slice(Object.hasOwn(version, c) ? version[c] : 0));
  }
  /** True when `version` counts operations this log does not have. */
  isBehind(version: Version): boolean {
    return Object.entries(version).some(([c, n]) => n > this.count(c));
  }
}
