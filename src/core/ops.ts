/** Operations are the only thing replicas exchange, store and replay. */

export const KINDS = ["rect", "ellipse", "line", "pen", "text"] as const;
export type Kind = (typeof KINDS)[number];

export interface Props {
  x: number;
  y: number;
  /** Lines run from (x, y) to (x + w, y + h), so theirs may be negative. */
  w: number;
  h: number;
  z: number;
  /** "#rrggbb", or "" for none. */
  fill: string;
  stroke: string;
  strokeWidth: number;
  radius: number;
  fontSize: number;
  /** Pen strokes: x, y pairs as fractions of w and h, so resizing never touches them. */
  points: number[];
  deleted: boolean;
}
export const DEFAULTS: Readonly<Props> = {
  x: 0, y: 0, w: 0, h: 0, z: 0, fill: "", stroke: "", strokeWidth: 2, radius: 0, fontSize: 24, points: [], deleted: false,
};

/** A character, named by the insert that created it: [lamport, client, index]. */
export type CharRef = [number, string, number];
/** Consecutive characters of one insert: [lamport, client, from, to), `to` excluded. */
export type CharRange = [number, string, number, number];

export type Body =
  | { k: "new"; v: [Kind, Partial<Props>][] }
  | { k: "set"; v: [string, Partial<Props>][] }
  | { k: "ins"; id: string; a: CharRef | null; x: string }
  | { k: "cut"; id: string; v: CharRange[] };

export type Op = Body & {
  /** Client that made the operation. */
  c: string;
  /** Position in that client's own sequence, from 1 without gaps. */
  s: number;
  /** Lamport clock: greater than that of everything the client had seen. */
  l: number;
  /** Wall-clock time. Shown in the history, never used for ordering. */
  t: number;
};

/** The total order every replica agrees on. It extends causality. */
export const compareStamps = (l1: number, c1: string, l2: number, c2: string) => l1 - l2 || (c1 < c2 ? -1 : c1 > c2 ? 1 : 0);
export const compareOps = (a: Op, b: Op) => compareStamps(a.l, a.c, b.l, b.c);
export const shapeId = (l: number, c: string, i: number) => `${c}-${l}-${i}`;

// ---- Validation: operations arrive from other people's browsers ----

const CLIENT = /^[a-z0-9]{1,32}$/;
const COLOR = /^(#[0-9a-f]{6})?$/;
const LIMIT = 1e7;
const MAX_CLOCK = 2 ** 48;
const MAX_ITEMS = 10_000;
/** Larger edits are split into several operations of this many items. */
export const BATCH = 5000;

const isInt = (v: unknown, min: number, max: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const isCoord = (v: unknown): v is number => typeof v === "number" && Math.abs(v) <= LIMIT;
const isClient = (v: unknown): v is string => typeof v === "string" && CLIENT.test(v);
const isList = (v: unknown, max = MAX_ITEMS): v is unknown[] => Array.isArray(v) && v.length > 0 && v.length <= max;

const CHECKS: Record<keyof Props, (v: unknown) => boolean> = {
  x: isCoord, y: isCoord, w: isCoord, h: isCoord,
  z: (v) => typeof v === "number" && Number.isFinite(v),
  fill: (v) => typeof v === "string" && COLOR.test(v),
  stroke: (v) => typeof v === "string" && COLOR.test(v),
  strokeWidth: (v) => isCoord(v) && v >= 0 && v <= 1000,
  radius: (v) => isCoord(v) && v >= 0,
  fontSize: (v) => isCoord(v) && v >= 1 && v <= 10_000,
  points: (v) => Array.isArray(v) && v.length <= 2 * MAX_ITEMS && v.length % 2 === 0 && v.every(isCoord),
  deleted: (v) => typeof v === "boolean",
};
function isProps(v: unknown): v is Partial<Props> {
  if (typeof v !== "object" || v === null) return false;
  return Object.entries(v).every(([k, value]) => Object.hasOwn(CHECKS, k) && CHECKS[k as keyof Props](value));
}
const isRef = (v: unknown): v is CharRef => Array.isArray(v) && v.length === 3 && isInt(v[0], 1, MAX_CLOCK) && isClient(v[1]) && isInt(v[2], 0, MAX_ITEMS);
const isRange = (v: unknown): v is CharRange =>
  Array.isArray(v) && v.length === 4 && isInt(v[0], 1, MAX_CLOCK) && isClient(v[1]) && isInt(v[2], 0, MAX_ITEMS) && isInt(v[3], 0, MAX_ITEMS);
const isId = (v: unknown): v is string => typeof v === "string" && v.length <= 80;

export function isOp(v: unknown): v is Op {
  if (typeof v !== "object" || v === null) return false;
  const op = v as Record<string, unknown>;
  if (!isClient(op.c) || !isInt(op.s, 1, MAX_CLOCK) || !isInt(op.l, 1, MAX_CLOCK) || !isInt(op.t, 0, Number.MAX_SAFE_INTEGER)) return false;
  switch (op.k) {
    case "new": return isList(op.v) && op.v.every((e) => Array.isArray(e) && KINDS.includes(e[0]) && isProps(e[1]));
    case "set": return isList(op.v) && op.v.every((e) => Array.isArray(e) && isId(e[0]) && isProps(e[1]));
    case "ins": return isId(op.id) && (op.a === null || isRef(op.a)) && typeof op.x === "string" && op.x.length > 0 && op.x.length <= MAX_ITEMS;
    case "cut": return isId(op.id) && isList(op.v) && op.v.every(isRange);
    default: return false;
  }
}
