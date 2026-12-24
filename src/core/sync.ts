import type { Version } from "./oplog.ts";
import { isOp, type Op } from "./ops.ts";

export interface Presence { client: string; name: string; color: string; cursor: [number, number] | null; selection: string[] }
export type Message =
  /** "This is what I have." Whoever has more sends it; `ask` invites the same question back. */
  | { type: "hello"; version: Version; ask: boolean }
  | { type: "ops"; ops: Op[] }
  | { type: "presence"; presence: Presence }
  | { type: "leave"; client: string };

/** A document in a browser, or just an operation log on the server. */
export interface Replica {
  version(): Version;
  since(version: Version): Op[];
  isBehind(version: Version): boolean;
  /** Returns true when earlier operations are missing. */
  receive(ops: Op[]): boolean;
}

const CHUNK_ITEMS = 5000;

/** Splits by shapes rather than operations, because one operation can create thousands of them. */
export function* chunk(ops: Op[]): Generator<Op[]> {
  let part: Op[] = [];
  let weight = 0;
  for (const op of ops) {
    const w = "v" in op ? op.v.length : 1;
    if (part.length && weight + w > CHUNK_ITEMS) {
      yield part;
      part = [];
      weight = 0;
    }
    part.push(op);
    weight += w;
  }
  if (part.length) yield part;
}

/**
 * Anti-entropy between replicas. New operations are pushed at once; anything lost, duplicated or
 * reordered is repaired by comparing versions, so the link may be unreliable or a broadcast.
 */
export class Peer {
  #replica: Replica;
  #send: (m: Message) => void;

  constructor(replica: Replica, send: (m: Message) => void) {
    this.#replica = replica;
    this.#send = send;
  }
  hello(ask = true): void {
    this.#send({ type: "hello", version: this.#replica.version(), ask });
  }
  push(ops: Op[]): void {
    for (const part of chunk(ops)) this.#send({ type: "ops", ops: part });
  }
  receive(m: Message): void {
    if (m.type === "hello") {
      this.push(this.#replica.since(m.version));
      if (m.ask && this.#replica.isBehind(m.version)) this.hello(false);
    } else if (m.type === "ops") {
      if (this.#replica.receive(m.ops)) this.hello(false);
    }
  }
}

/** Parses a message from the network. Returns null for anything malformed. */
export function parseMessage(raw: unknown): Message | null {
  let m: Record<string, unknown>;
  try {
    m = (typeof raw === "string" ? JSON.parse(raw) : raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof m !== "object" || m === null) return null;
  switch (m.type) {
    case "hello":
      return typeof m.version === "object" && m.version !== null && Object.values(m.version).every((n) => Number.isInteger(n) && n >= 0)
        ? { type: "hello", version: m.version as Version, ask: m.ask === true } : null;
    case "ops":
      return Array.isArray(m.ops) && m.ops.every(isOp) ? { type: "ops", ops: m.ops } : null;
    case "leave":
      return typeof m.client === "string" ? { type: "leave", client: m.client.slice(0, 32) } : null;
    case "presence": {
      const p = m.presence as Partial<Presence> | null;
      if (typeof p !== "object" || p === null || typeof p.client !== "string" || typeof p.name !== "string") return null;
      if (typeof p.color !== "string" || !/^#[0-9a-f]{6}$/.test(p.color)) return null;
      const c = p.cursor;
      const cursor: [number, number] | null = Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1]) ? [c[0], c[1]] : null;
      const selection = Array.isArray(p.selection) ? p.selection.filter((s) => typeof s === "string").slice(0, 200) : [];
      return { type: "presence", presence: { client: p.client.slice(0, 32), name: p.name.slice(0, 40), color: p.color, cursor, selection } };
    }
    default: return null;
  }
}
