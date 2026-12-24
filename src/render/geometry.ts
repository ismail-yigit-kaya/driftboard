import type { Shape } from "../core/doc.ts";
import type { Kind, Props } from "../core/ops.ts";
import type { GlyphAtlas } from "./glyphs.ts";

export type Box = [x0: number, y0: number, x1: number, y1: number];
/** A shape as drawn: its document state plus any drag still in progress. */
export interface Drawn { kind: Kind; props: Props; text: string }

export const drawn = (shape: Shape, override?: Partial<Props>): Drawn => ({
  kind: shape.kind, props: override ? { ...shape.props, ...override } : shape.props, text: shape.text?.toString() ?? "",
});

export function boundsOf({ kind, props: p, text }: Drawn, atlas: GlyphAtlas): Box {
  if (kind === "text") {
    const { width, height } = atlas.measure(text, p.fontSize);
    return [p.x, p.y, p.x + Math.max(width, p.fontSize * 0.3), p.y + height];
  }
  return [Math.min(p.x, p.x + p.w), Math.min(p.y, p.y + p.h), Math.max(p.x, p.x + p.w), Math.max(p.y, p.y + p.h)];
}
export const union = (a: Box | null, b: Box): Box =>
  a ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])] : b;
export const overlaps = (a: Box, b: Box) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];

/** Pen and line shapes as a flat list of absolute coordinates. */
export function polyline({ kind, props: p }: Drawn): number[] {
  if (kind === "line") return [p.x, p.y, p.x + p.w, p.y + p.h];
  return p.points.map((v, i) => (i % 2 ? p.y + v * p.h : p.x + v * p.w));
}

function segmentDistance(px: number, py: number, x0: number, y0: number, x1: number, y1: number): number {
  const dx = x1 - x0, dy = y1 - y0;
  const t = Math.min(1, Math.max(0, ((px - x0) * dx + (py - y0) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(px - x0 - t * dx, py - y0 - t * dy);
}

export function hits(s: Drawn, x: number, y: number, tolerance: number, atlas: GlyphAtlas): boolean {
  const [x0, y0, x1, y1] = boundsOf(s, atlas);
  const reach = tolerance + s.props.strokeWidth / 2;
  if (x < x0 - reach || x > x1 + reach || y < y0 - reach || y > y1 + reach) return false;
  if (s.kind === "text") return true;
  if (s.kind === "line" || s.kind === "pen") {
    const pts = polyline(s);
    if (pts.length === 2) return true;
    for (let i = 0; i + 3 < pts.length; i += 2) if (segmentDistance(x, y, pts[i]!, pts[i + 1]!, pts[i + 2]!, pts[i + 3]!) <= reach) return true;
    return false;
  }
  if (s.kind === "ellipse") {
    const radius = (grow: number) => Math.hypot((x - (x0 + x1) / 2) / Math.max(0.01, (x1 - x0) / 2 + grow), (y - (y0 + y1) / 2) / Math.max(0.01, (y1 - y0) / 2 + grow));
    return radius(reach) <= 1 && (!!s.props.fill || radius(-reach) >= 1);
  }
  return !!s.props.fill || x < x0 + reach || x > x1 - reach || y < y0 + reach || y > y1 - reach;
}

/** Ramer-Douglas-Peucker: drops points that a straight line already explains. */
export function simplify(points: number[], tolerance: number): number[] {
  const n = points.length / 2;
  if (n < 3) return points;
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack: [number, number][] = [[0, n - 1]];
  for (let range; (range = stack.pop()); ) {
    const [a, b] = range;
    let far = 0, at = -1;
    for (let i = a + 1; i < b; i++) {
      const d = segmentDistance(points[i * 2]!, points[i * 2 + 1]!, points[a * 2]!, points[a * 2 + 1]!, points[b * 2]!, points[b * 2 + 1]!);
      if (d > far) { far = d; at = i; }
    }
    if (far > tolerance) { keep[at] = 1; stack.push([a, at], [at, b]); }
  }
  return points.filter((_, i) => keep[i >> 1]);
}
