import type { Doc } from "../core/doc.ts";
import type { CharRef, Kind, Props } from "../core/ops.ts";
import type { Presence } from "../core/sync.ts";
import type { Editing } from "../core/undo.ts";
import { boundsOf, drawn, hits, overlaps, polyline, simplify, union, type Box, type Drawn } from "../render/geometry.ts";
import type { GlyphAtlas } from "../render/glyphs.ts";
import type { Camera } from "../render/renderer.ts";
import type { Scene } from "../render/scene.ts";

export type Tool = "select" | "hand" | Kind;
export type Style = Pick<Props, "fill" | "stroke" | "strokeWidth" | "radius" | "fontSize">;
type Point = [number, number];
type Drag =
  | { type: "pan"; last: Point }
  | { type: "marquee"; from: Point; to: Point; base: Set<string> }
  | { type: "move"; from: Point; items: [string, Props][] }
  | { type: "resize"; handle: number; box: Box; items: [string, Props][] }
  | { type: "make"; kind: Kind; from: Point; id: string | null }
  | { type: "pen"; points: number[] };

const COMMIT_MS = 50;
const WORLD = 1e6;
export const MIN_ZOOM = 0.02;
export const MAX_ZOOM = 64;
/** Which edges each handle moves: [left, top, right, bottom]. */
const HANDLES: [number, number, number, number][] = [
  [1, 1, 0, 0], [0, 1, 0, 0], [0, 1, 1, 0], [0, 0, 1, 0], [0, 0, 1, 1], [0, 0, 0, 1], [1, 0, 0, 1], [1, 0, 0, 0],
];
const CURSORS = ["nwse-resize", "ns-resize", "nesw-resize", "ew-resize"];

export class Editor {
  tool: Tool = "select";
  selection = new Set<string>();
  camera: Camera = { x: 0, y: 0, zoom: 1 };
  style: Style = { fill: "#ffd166", stroke: "#22313a", strokeWidth: 2, radius: 6, fontSize: 24 };
  /** A past version while the history is open. Nothing can be edited then. */
  past: Doc | null = null;
  others: Iterable<Presence> = [];
  editing: { id: string; caret: [CharRef | null, CharRef | null] } | null = null;
  /** Called when the canvas needs repainting. */
  invalidate = () => {};
  /** Called when the tool, the selection or a style changed. */
  onState = () => {};

  readonly #doc: Doc;
  readonly #edit: Editing;
  readonly #scene: Scene;
  readonly #atlas: GlyphAtlas;
  readonly #host: HTMLElement;
  readonly #textarea: HTMLTextAreaElement;
  readonly #presence: (p: Partial<Presence>) => void;
  #drag: Drag | null = null;
  #pointers = new Map<number, Point>();
  #space = false;
  #lastCommit = 0;
  #clipboard: { kind: Kind; props: Partial<Props>; text: string }[] = [];

  constructor(options: {
    doc: Doc; edit: Editing; scene: Scene; atlas: GlyphAtlas; host: HTMLElement; textarea: HTMLTextAreaElement;
    presence: (p: Partial<Presence>) => void;
  }) {
    this.#doc = options.doc;
    this.#edit = options.edit;
    this.#scene = options.scene;
    this.#atlas = options.atlas;
    this.#host = options.host;
    this.#textarea = options.textarea;
    this.#presence = options.presence;
    const host = this.#host;
    host.addEventListener("pointerdown", (e) => this.#down(e));
    host.addEventListener("pointermove", (e) => this.#move(e));
    host.addEventListener("pointerup", (e) => this.#up(e));
    host.addEventListener("pointercancel", (e) => this.#up(e));
    host.addEventListener("pointerleave", () => this.#presence({ cursor: null }));
    host.addEventListener("dblclick", (e) => this.#doubleClick(e));
    host.addEventListener("wheel", (e) => this.#wheel(e), { passive: false });
    addEventListener("keydown", (e) => this.#key(e));
    addEventListener("keyup", (e) => { if (e.code === "Space") { this.#space = false; this.#updateCursor(); } });
    addEventListener("blur", () => { this.#space = false; });
    this.#textarea.addEventListener("input", () => this.#typed());
    this.#textarea.addEventListener("blur", () => this.stopText());
    this.#textarea.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") this.stopText();
    });
    document.addEventListener("selectionchange", () => this.#rememberCaret());
    this.#doc.onChange((changed, _, local) => {
      for (const id of changed) if (this.#doc.shapes.get(id)?.props.deleted) this.selection.delete(id);
      if (this.editing && changed.has(this.editing.id)) {
        if (this.#doc.shapes.get(this.editing.id)!.props.deleted) this.stopText();
        else if (!local) this.#refreshText();
      }
      this.onState();
    });
  }

  // ---- Coordinates and camera ----

  toWorld([sx, sy]: Point): Point {
    return [sx / this.camera.zoom + this.camera.x, sy / this.camera.zoom + this.camera.y];
  }
  toScreen(x: number, y: number): Point {
    return [(x - this.camera.x) * this.camera.zoom, (y - this.camera.y) * this.camera.zoom];
  }
  #point(e: MouseEvent): Point {
    const r = this.#host.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }
  zoomAt([sx, sy]: Point, factor: number): void {
    const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, this.camera.zoom * factor));
    const [x, y] = this.toWorld([sx, sy]);
    this.camera = { zoom, x: x - sx / zoom, y: y - sy / zoom };
    this.#viewChanged();
  }
  zoomCentre(factor: number): void {
    this.zoomAt([this.#host.clientWidth / 2, this.#host.clientHeight / 2], factor);
  }
  #viewChanged(): void {
    // Keeps coordinates well inside what the format and 32-bit floats on the GPU can hold.
    this.camera.x = Math.min(WORLD, Math.max(-WORLD, this.camera.x));
    this.camera.y = Math.min(WORLD, Math.max(-WORLD, this.camera.y));
    this.#placeText();
    this.invalidate();
    this.onState();
  }
  zoomToFit(): void {
    const box = this.bounds(this.#scene.order);
    if (!box) return;
    const { clientWidth: w, clientHeight: h } = this.#host;
    // Leaves room for the toolbar on the left and the bars above and below.
    const left = 76;
    const zoom = Math.min(2, Math.max(MIN_ZOOM, Math.min((w - left) / (box[2] - box[0] + 1), (h - 130) / (box[3] - box[1] + 1)) * 0.92));
    this.camera = { zoom, x: (box[0] + box[2]) / 2 - (w + left) / 2 / zoom, y: (box[1] + box[3]) / 2 - h / 2 / zoom };
    this.#viewChanged();
  }
  #wheel(e: WheelEvent): void {
    e.preventDefault();
    const scale = e.deltaMode === 1 ? 16 : 1;
    if (e.ctrlKey || e.metaKey) return this.zoomAt(this.#point(e), Math.exp(-Math.max(-60, Math.min(60, e.deltaY * scale)) * 0.01));
    const [dx, dy] = e.shiftKey && !e.deltaX ? [e.deltaY, 0] : [e.deltaX, e.deltaY];
    this.camera = { ...this.camera, x: this.camera.x + (dx * scale) / this.camera.zoom, y: this.camera.y + (dy * scale) / this.camera.zoom };
    this.#viewChanged();
  }

  // ---- Shapes ----

  drawn(id: string): Drawn | null {
    const shape = (this.past ?? this.#doc).shapes.get(id);
    return shape && !shape.props.deleted ? drawn(shape, this.#scene.overrides.get(id)) : null;
  }
  bounds(ids: Iterable<string>): Box | null {
    let box: Box | null = null;
    for (const id of ids) {
      const s = this.drawn(id);
      if (s) box = union(box, boundsOf(s, this.#atlas));
    }
    return box;
  }
  /** Checks every shape from the top. 100,000 box tests take a few milliseconds, so no spatial index is kept. */
  #pick([x, y]: Point): string | null {
    const { order } = this.#scene;
    for (let i = order.length - 1; i >= 0; i--) {
      const s = this.drawn(order[i]!);
      if (s && hits(s, x, y, 5 / this.camera.zoom, this.#atlas)) return order[i]!;
    }
    return null;
  }
  select(ids: Iterable<string>): void {
    this.selection = new Set(ids);
    this.#presence({ selection: [...this.selection].slice(0, 200) });
    this.invalidate();
    this.onState();
  }
  setTool(tool: Tool): void {
    this.stopText();
    this.tool = tool;
    if (tool !== "select" && tool !== "hand") this.select([]);
    this.#updateCursor();
    this.onState();
  }
  #topZ(): number {
    let z = 0;
    for (const s of this.#doc.shapes.values()) if (!s.props.deleted) z = Math.max(z, s.props.z);
    return z;
  }
  #selected(): [string, Props][] {
    return [...this.selection].flatMap((id) => {
      const s = this.#doc.shapes.get(id);
      return s && !s.props.deleted ? [[id, { ...s.props }] as [string, Props]] : [];
    });
  }

  setStyle(change: Partial<Style>): void {
    Object.assign(this.style, change);
    const entries = this.#selected().map(([id]): [string, Partial<Props>] => {
      const kind = this.#doc.shapes.get(id)!.kind;
      // Text is filled and lines are stroked, so the one colour a person picks goes where it shows.
      if (kind === "text") return [id, { ...(change.fill && { fill: change.fill }), ...(change.stroke && { fill: change.stroke }), ...(change.fontSize && { fontSize: change.fontSize }) }];
      if (kind === "line" || kind === "pen") return [id, { ...(change.stroke && { stroke: change.stroke }), ...(change.fill && { stroke: change.fill }), ...(change.strokeWidth && { strokeWidth: change.strokeWidth }) }];
      const { fontSize: _, ...rest } = change;
      return [id, rest];
    }).filter(([, p]) => Object.keys(p).length);
    if (entries.length) this.#edit.set(entries);
    this.onState();
  }
  remove(): void {
    this.#edit.set(this.#selected().map(([id]) => [id, { deleted: true }]));
    this.select([]);
  }
  arrange(front: boolean): void {
    const items = this.#selected().sort((a, b) => a[1].z - b[1].z);
    let edge = this.#topZ();
    if (!front) {
      for (const s of this.#doc.shapes.values()) if (!s.props.deleted) edge = Math.min(edge, s.props.z);
      edge -= items.length + 1;
    }
    this.#edit.set(items.map(([id], i) => [id, { z: edge + 1 + i }]));
  }
  copy(): void {
    this.#clipboard = this.#selected().sort((a, b) => a[1].z - b[1].z).map(([id, props]) => {
      const s = this.#doc.shapes.get(id)!;
      return { kind: s.kind, props, text: s.text?.toString() ?? "" };
    });
  }
  paste(): void {
    if (!this.#clipboard.length || this.past) return;
    const z = this.#topZ();
    this.#clipboard = this.#clipboard.map((c) => ({ ...c, props: { ...c.props, x: c.props.x! + 16, y: c.props.y! + 16 } }));
    this.#edit.begin();
    const ids = this.#edit.create(this.#clipboard.map((c, i) => [c.kind, { ...c.props, z: z + 1 + i }]));
    this.#clipboard.forEach((c, i) => c.text && this.#edit.text(ids[i]!, c.text));
    this.#edit.end();
    this.select(ids);
  }
  undo(): void { this.stopText(); this.#edit.undo(); }
  redo(): void { this.stopText(); this.#edit.redo(); }

  // ---- Pointer ----

  #down(e: PointerEvent): void {
    if (e.button === 2) return;
    this.#host.focus({ preventScroll: true });
    const p = this.#point(e);
    this.#pointers.set(e.pointerId, p);
    this.#host.setPointerCapture(e.pointerId);
    if (this.#pointers.size === 2) return this.#cancel();
    if (this.#pointers.size > 2) return;
    const wasEditing = this.editing;
    this.stopText();
    if (e.button === 1 || this.#space || this.tool === "hand" || this.past) {
      this.#drag = { type: "pan", last: p };
      return this.#updateCursor();
    }
    const world = this.toWorld(p);
    if (this.tool === "pen") {
      this.#drag = { type: "pen", points: [...world] };
    } else if (this.tool === "text") {
      e.preventDefault();
      if (wasEditing) return this.setTool("select");
      const hit = this.#pick(world);
      if (hit && this.#doc.shapes.get(hit)!.kind === "text") return this.startText(hit);
      const [id] = this.#edit.create([["text", { x: world[0], y: world[1] - this.style.fontSize * 0.6, fontSize: this.style.fontSize, fill: this.style.stroke || "#22313a", z: this.#topZ() + 1 }]]);
      this.tool = "select";
      this.startText(id!);
    } else if (this.tool !== "select") {
      this.#edit.begin();
      this.#drag = { type: "make", kind: this.tool, from: world, id: null };
    } else {
      const handle = this.#handleAt(p);
      if (handle >= 0) {
        this.#edit.begin();
        this.#drag = { type: "resize", handle, box: this.bounds(this.selection)!, items: this.#selected() };
        return;
      }
      const hit = this.#pick(world);
      if (!hit) {
        this.#drag = { type: "marquee", from: world, to: world, base: e.shiftKey ? new Set(this.selection) : new Set() };
        if (!e.shiftKey) this.select([]);
        return;
      }
      if (e.shiftKey) {
        const next = new Set(this.selection);
        if (!next.delete(hit)) next.add(hit);
        this.select(next);
        if (!next.has(hit)) return;
      } else if (!this.selection.has(hit)) this.select([hit]);
      this.#edit.begin();
      this.#drag = { type: "move", from: world, items: this.#selected() };
    }
  }

  #move(e: PointerEvent): void {
    const p = this.#point(e);
    const world = this.toWorld(p);
    this.#presence({ cursor: world });
    if (this.#pointers.has(e.pointerId)) {
      if (this.#pointers.size === 2) this.#pinch(e.pointerId, p);
      this.#pointers.set(e.pointerId, p);
    }
    const drag = this.#drag;
    if (!drag) return this.#updateCursor(p);
    switch (drag.type) {
      case "pan":
        this.camera = { ...this.camera, x: this.camera.x - (p[0] - drag.last[0]) / this.camera.zoom, y: this.camera.y - (p[1] - drag.last[1]) / this.camera.zoom };
        drag.last = p;
        return this.#viewChanged();
      case "pen":
        for (const c of e.getCoalescedEvents?.() ?? [e]) drag.points.push(...this.toWorld(this.#point(c)));
        return this.invalidate();
      case "marquee": {
        drag.to = world;
        const box: Box = [Math.min(drag.from[0], world[0]), Math.min(drag.from[1], world[1]), Math.max(drag.from[0], world[0]), Math.max(drag.from[1], world[1])];
        this.select([...drag.base, ...this.#scene.order.filter((id) => overlaps(boundsOf(this.drawn(id)!, this.#atlas), box))]);
        return;
      }
      case "move": {
        let dx = world[0] - drag.from[0], dy = world[1] - drag.from[1];
        if (e.shiftKey) Math.abs(dx) > Math.abs(dy) ? (dy = 0) : (dx = 0);
        return this.#preview(drag.items.map(([id, s]) => [id, { x: s.x + dx, y: s.y + dy }]));
      }
      case "resize":
        return this.#preview(this.#resized(drag, world, e.shiftKey));
      case "make": {
        const [x, y] = drag.from;
        let w = world[0] - x, h = world[1] - y;
        if (!drag.id) {
          if (Math.hypot(w, h) * this.camera.zoom < 3) return;
          const { fontSize: _, ...style } = this.style;
          drag.id = this.#edit.create([[drag.kind, { ...style, x, y, z: this.#topZ() + 1, ...(drag.kind === "line" && { fill: "", stroke: style.stroke || "#22313a" }) }]])[0]!;
        }
        if (drag.kind === "line") {
          if (e.shiftKey) {
            const angle = Math.round(Math.atan2(h, w) / (Math.PI / 12)) * (Math.PI / 12), length = Math.hypot(w, h);
            w = Math.cos(angle) * length;
            h = Math.sin(angle) * length;
          }
          return this.#preview([[drag.id, { w, h }]]);
        }
        if (e.shiftKey) {
          const side = Math.max(Math.abs(w), Math.abs(h));
          w = side * (Math.sign(w) || 1);
          h = side * (Math.sign(h) || 1);
        }
        return this.#preview([[drag.id, { x: Math.min(x, x + w), y: Math.min(y, y + h), w: Math.abs(w), h: Math.abs(h) }]]);
      }
    }
  }

  #resized(drag: Drag & { type: "resize" }, [px, py]: Point, square: boolean): [string, Partial<Props>][] {
    const [x0, y0, x1, y1] = drag.box;
    const [l, t, r, b] = HANDLES[drag.handle]!;
    const w = x1 - x0, h = y1 - y0;
    const min = 1 / this.camera.zoom;
    let sx = l ? (x1 - px) / w : r ? (px - x0) / w : 1;
    let sy = t ? (y1 - py) / h : b ? (py - y0) / h : 1;
    // A perfectly straight line has no width or height to scale.
    sx = w > 0 ? Math.max(min / w, sx) : 1;
    sy = h > 0 ? Math.max(min / h, sy) : 1;
    const hasText = drag.items.some(([id]) => this.#doc.shapes.get(id)!.kind === "text");
    if (square || hasText) {
      const s = (l || r) && (t || b) ? Math.max(sx, sy) : l || r ? sx : sy;
      sx = sy = s;
    }
    const ox = l ? x1 : x0, oy = t ? y1 : y0;
    return drag.items.map(([id, s]) => [id, {
      x: ox + (s.x - ox) * sx, y: oy + (s.y - oy) * sy, w: s.w * sx, h: s.h * sy,
      ...(this.#doc.shapes.get(id)!.kind === "text" && { fontSize: Math.min(10_000, Math.max(1, s.fontSize * sx)) }),
    }]);
  }

  /** Shows a drag at full frame rate, while others receive it 20 times a second. */
  #preview(entries: [string, Partial<Props>][]): void {
    for (const [id, props] of entries) this.#scene.overrides.set(id, props);
    // Very large selections are only sent when the drag ends.
    if (entries.length <= 500 && performance.now() - this.#lastCommit > COMMIT_MS) {
      this.#lastCommit = performance.now();
      this.#edit.set(entries);
    } else this.#scene.sync(this.#doc, entries.map(([id]) => id));
    this.invalidate();
  }
  #settle(): void {
    const entries = [...this.#scene.overrides];
    this.#scene.overrides.clear();
    if (entries.length) this.#edit.set(entries);
    this.#edit.end();
  }

  #up(e: PointerEvent): void {
    this.#pointers.delete(e.pointerId);
    const drag = this.#drag;
    this.#drag = null;
    if (!drag) return;
    if (drag.type === "move" || drag.type === "resize" || drag.type === "make") this.#settle();
    if (drag.type === "make") {
      this.setTool("select");
      if (drag.id) this.select([drag.id]);
    } else if (drag.type === "pen") this.#finishStroke(drag.points);
    this.#updateCursor(this.#point(e));
    this.invalidate();
  }
  /** A second finger turns whatever the first one was doing into a pinch. */
  #cancel(): void {
    const drag = this.#drag;
    this.#drag = null;
    if (drag && (drag.type === "move" || drag.type === "resize" || drag.type === "make")) this.#settle();
    this.invalidate();
  }
  #pinch(id: number, now: Point): void {
    const before = this.#pointers.get(id)!;
    const other = [...this.#pointers].find(([key]) => key !== id)![1];
    const spread = (p: Point) => Math.max(20, Math.hypot(p[0] - other[0], p[1] - other[1]));
    this.camera = { ...this.camera, x: this.camera.x - (now[0] - before[0]) / 2 / this.camera.zoom, y: this.camera.y - (now[1] - before[1]) / 2 / this.camera.zoom };
    this.zoomAt([(now[0] + other[0]) / 2, (now[1] + other[1]) / 2], spread(now) / spread(before));
  }

  #finishStroke(raw: number[]): void {
    let points = simplify(raw, 0.6 / this.camera.zoom);
    // The format allows 10,000 points; only an extremely long stroke gets there.
    while (points.length > 20_000) points = points.filter((_, i) => (i >> 1) % 2 === 0);
    const xs = points.filter((_, i) => i % 2 === 0), ys = points.filter((_, i) => i % 2 === 1);
    const x = xs.reduce((a, b) => Math.min(a, b)), y = ys.reduce((a, b) => Math.min(a, b));
    const w = xs.reduce((a, b) => Math.max(a, b)) - x, h = ys.reduce((a, b) => Math.max(a, b)) - y;
    const fraction = (v: number, i: number) => Math.round((i % 2 ? (v - y) / (h || 1) : (v - x) / (w || 1)) * 1e4) / 1e4;
    this.#edit.create([["pen", { x, y, w, h, z: this.#topZ() + 1, points: points.map(fraction), stroke: this.style.stroke || "#22313a", strokeWidth: Math.max(1, this.style.strokeWidth) }]]);
  }
  #doubleClick(e: MouseEvent): void {
    if (this.past || this.tool !== "select") return;
    const hit = this.#pick(this.toWorld(this.#point(e)));
    if (hit && this.#doc.shapes.get(hit)!.kind === "text") this.startText(hit);
  }

  /** Handle positions on screen, clockwise from the top left. */
  handles(): Point[] {
    const box = this.tool === "select" && !this.past && !this.editing ? this.bounds(this.selection) : null;
    if (!box) return [];
    const [x0, y0] = this.toScreen(box[0], box[1]), [x1, y1] = this.toScreen(box[2], box[3]);
    const mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
    return [[x0, y0], [mx, y0], [x1, y0], [x1, my], [x1, y1], [mx, y1], [x0, y1], [x0, my]];
  }
  #handleAt([x, y]: Point): number {
    const all = this.handles();
    if (!all.length) return -1;
    // Handles of a tiny shape would cover it completely; leave room to move it.
    if (all[4]![0] - all[0]![0] < 16 && all[4]![1] - all[0]![1] < 16) return -1;
    return all.findIndex(([hx, hy]) => Math.abs(hx - x) <= 7 && Math.abs(hy - y) <= 7);
  }
  #updateCursor(p?: Point): void {
    const handle = p && this.tool === "select" && !this.#space ? this.#handleAt(p) : -1;
    this.#host.style.cursor = this.#drag?.type === "pan" ? "grabbing"
      : this.#space || this.tool === "hand" || this.past ? "grab"
      : handle >= 0 ? CURSORS[handle % 4]!
      : this.tool === "select" ? "default" : this.tool === "text" ? "text" : "crosshair";
  }

  // ---- Text ----

  startText(id: string): void {
    this.select([id]);
    this.editing = { id, caret: [null, null] };
    const text = this.#doc.shapes.get(id)!.text!.toString();
    this.#textarea.value = text;
    this.#textarea.hidden = false;
    this.#edit.begin();
    this.#placeText();
    this.#textarea.focus({ preventScroll: true });
    this.#textarea.setSelectionRange(text.length, text.length);
    this.onState();
  }
  stopText(): void {
    if (!this.editing) return;
    const { id } = this.editing;
    this.editing = null;
    this.#textarea.hidden = true;
    const shape = this.#doc.shapes.get(id)!;
    if (!shape.text!.toString().trim() && !shape.props.deleted) this.#edit.set([[id, { deleted: true }]]);
    this.#edit.end();
    this.invalidate();
    this.onState();
  }
  #typed(): void {
    if (!this.editing) return;
    this.#edit.text(this.editing.id, this.#textarea.value);
    this.#rememberCaret();
    this.#placeText();
  }
  /** Ties the caret to characters instead of offsets, so typing by others does not push it around. */
  #rememberCaret(): void {
    if (!this.editing) return;
    const text = this.#doc.shapes.get(this.editing.id)!.text!;
    const value = this.#textarea.value;
    if (value !== text.toString()) return;
    const ref = (offset: number) => (offset ? text.refAt(Array.from(value.slice(0, offset)).length - 1) : null);
    this.editing.caret = [ref(this.#textarea.selectionStart), ref(this.#textarea.selectionEnd)];
  }
  #refreshText(): void {
    const { id, caret } = this.editing!;
    const text = this.#doc.shapes.get(id)!.text!;
    const chars = Array.from(text.toString());
    if (this.#textarea.value !== chars.join("")) {
      this.#textarea.value = chars.join("");
      const offset = (ref: CharRef | null) => chars.slice(0, text.positionAfter(ref)).join("").length;
      this.#textarea.setSelectionRange(offset(caret[0]), offset(caret[1]));
    }
    this.#placeText();
  }
  /** The textarea is invisible apart from its caret: the GPU draws the letters underneath it. */
  #placeText(): void {
    if (!this.editing) return;
    const s = this.drawn(this.editing.id);
    if (!s) return;
    const [x0, y0, x1, y1] = boundsOf(s, this.#atlas);
    const [left, top] = this.toScreen(x0, y0);
    const { zoom } = this.camera;
    Object.assign(this.#textarea.style, {
      left: `${left}px`, top: `${top}px`, fontSize: `${s.props.fontSize * zoom}px`, caretColor: s.props.fill,
      width: `${(x1 - x0) * zoom + s.props.fontSize * zoom}px`, height: `${(y1 - y0) * zoom}px`,
    });
  }

  // ---- Keyboard ----

  #key(e: KeyboardEvent): void {
    const target = e.target as HTMLElement;
    if (target.matches("input, textarea, select")) return;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (e.code === "Space" && !target.matches("button")) {
      e.preventDefault();
      this.#space = true;
      return this.#updateCursor();
    }
    const run = (fn: () => void) => { e.preventDefault(); fn(); };
    if (mod && (key === "=" || key === "+")) return run(() => this.zoomCentre(1.25));
    if (mod && key === "-") return run(() => this.zoomCentre(0.8));
    if (e.shiftKey && e.code === "Digit1") return run(() => this.zoomToFit());
    if (this.past || this.#drag) return;
    if (mod) {
      switch (key) {
        case "z": return run(() => (e.shiftKey ? this.redo() : this.undo()));
        case "y": return run(() => this.redo());
        case "a": return run(() => this.select(this.#scene.order));
        case "c": return this.copy();
        case "x": return run(() => { this.copy(); this.remove(); });
        case "v": return run(() => this.paste());
        case "d": return run(() => { this.copy(); this.paste(); });
      }
      return;
    }
    const tools: Record<string, Tool> = { v: "select", h: "hand", r: "rect", o: "ellipse", l: "line", p: "pen", t: "text" };
    if (tools[key]) return run(() => this.setTool(tools[key]!));
    if (key === "escape") { this.setTool("select"); return this.select([]); }
    if (!this.selection.size) return;
    if (key === "delete" || key === "backspace") return run(() => this.remove());
    if (key === "]" || key === "[") return run(() => this.arrange(key === "]"));
    if (key === "enter") {
      const [id] = this.selection;
      if (this.selection.size === 1 && this.#doc.shapes.get(id!)!.kind === "text" && !target.matches("button")) run(() => this.startText(id!));
      return;
    }
    const step = e.shiftKey ? 10 : 1;
    const arrows: Record<string, Point> = { arrowleft: [-step, 0], arrowright: [step, 0], arrowup: [0, -step], arrowdown: [0, step] };
    const by = arrows[key];
    if (by) run(() => this.#edit.set(this.#selected().map(([id, s]) => [id, { x: s.x + by[0], y: s.y + by[1] }])));
  }

  // ---- What is drawn on top of the document ----

  paintOverlay(ctx: CanvasRenderingContext2D): void {
    const { zoom } = this.camera;
    const outline = (id: string, color: string) => {
      const s = this.drawn(id);
      if (!s) return;
      ctx.strokeStyle = color;
      ctx.beginPath();
      if (s.kind === "line") {
        const [x0, y0, x1, y1] = polyline(s) as [number, number, number, number];
        ctx.moveTo(...this.toScreen(x0, y0));
        ctx.lineTo(...this.toScreen(x1, y1));
      } else {
        const [x0, y0, x1, y1] = boundsOf(s, this.#atlas);
        ctx.rect(...this.toScreen(x0, y0), (x1 - x0) * zoom, (y1 - y0) * zoom);
      }
      ctx.stroke();
    };
    ctx.lineWidth = 1.5;
    if (!this.past) for (const other of this.others) for (const id of other.selection) outline(id, other.color);
    if (!this.past && this.selection.size <= 200) for (const id of this.selection) outline(id, "#0b7285");

    const handles = this.handles();
    if (handles.length) {
      ctx.strokeStyle = "#0b7285";
      ctx.fillStyle = "#ffffff";
      const [[x0, y0], , , , [x1, y1]] = handles as [Point, Point, Point, Point, Point];
      if (this.selection.size > 1) ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
      for (const [x, y] of handles) {
        ctx.beginPath();
        ctx.rect(x - 4, y - 4, 8, 8);
        ctx.fill();
        ctx.stroke();
      }
    }
    const drag = this.#drag;
    if (drag?.type === "marquee") {
      const [x0, y0] = this.toScreen(...drag.from), [x1, y1] = this.toScreen(...drag.to);
      ctx.strokeStyle = "#0b7285";
      ctx.fillStyle = "rgb(11 114 133 / .1)";
      ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
      ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
    }
    if (drag?.type === "pen") {
      ctx.strokeStyle = this.style.stroke || "#22313a";
      ctx.lineWidth = Math.max(1, this.style.strokeWidth) * zoom;
      ctx.lineCap = ctx.lineJoin = "round";
      ctx.beginPath();
      for (let i = 0; i < drag.points.length; i += 2) ctx.lineTo(...this.toScreen(drag.points[i]!, drag.points[i + 1]!));
      ctx.stroke();
    }
    if (this.past) return;
    ctx.font = '600 13px "Segoe UI", system-ui, sans-serif';
    for (const { cursor, name, color } of this.others) {
      if (!cursor) continue;
      const [x, y] = this.toScreen(...cursor);
      ctx.fillStyle = color;
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x, y); ctx.lineTo(x + 5, y + 17); ctx.lineTo(x + 9, y + 10); ctx.lineTo(x + 17, y + 9);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.roundRect(x + 12, y + 16, ctx.measureText(name).width + 14, 22, 5);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      ctx.fillText(name, x + 19, y + 31.5);
    }
  }
}
