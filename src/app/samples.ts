import type { Editing } from "../core/undo.ts";
import type { Kind, Props } from "../core/ops.ts";
import type { Doc } from "../core/doc.ts";

const INK = "#22313a";
/** What a new board starts with. Also a tour of the features. */
export function welcome(edit: Editing): void {
  let z = 0;
  const box = (x: number, y: number, w: number, h: number, fill: string, more: Partial<Props> = {}): [Kind, Partial<Props>] =>
    ["rect", { x, y, w, h, fill, stroke: INK, strokeWidth: 2, radius: 8, z: z++, ...more }];
  const line = (x: number, y: number, w: number, h: number): [Kind, Partial<Props>] => ["line", { x, y, w, h, stroke: INK, strokeWidth: 2, z: z++ }];
  const wave = Array.from({ length: 60 }, (_, i) => [i / 59, 0.5 + 0.5 * Math.sin(i / 4.2) * (1 - i / 90)]).flat().map((v) => Math.round(v * 1e4) / 1e4);
  edit.doc.create([
    line(290, 250, 110, 0), line(620, 250, 110, 0), line(510, 310, 0, 90),
    box(70, 190, 220, 120, "#ffd166"), box(400, 190, 220, 120, "#8ecae6"), box(730, 190, 220, 120, "#b7e4c7"),
    ["ellipse", { x: 410, y: 400, w: 200, h: 110, fill: "#ffadad", stroke: INK, strokeWidth: 2, z: z++ }],
    ["pen", { x: 72, y: 132, w: 330, h: 16, points: wave, stroke: "#d9480f", strokeWidth: 4, z: z++ }],
  ]);
  const texts: [number, number, number, string][] = [
    [70, 66, 44, "Draw together"],
    [96, 215, 22, "You draw,\noffline or not"], [426, 215, 22, "Changes merge\nwithout conflicts"], [756, 215, 22, "Everyone sees\nthe same board"],
    [446, 440, 22, "Rewind it all"],
    [70, 560, 18, "Open this link in a second tab, or choose Split view, and move something.\nGo offline in one of them, edit both, then reconnect."],
  ];
  const ids = edit.doc.create(texts.map(([x, y, fontSize]) => ["text", { x, y, fontSize, fill: INK, z: z++ }]));
  texts.forEach(([, , , text], i) => edit.doc.replaceText(ids[i]!, text));
}

/** A deterministic field of shapes for measuring. */
export function stress(doc: Doc, count: number): void {
  const colors = ["#ffd166", "#8ecae6", "#b7e4c7", "#ffadad", "#cdb4db", "#f4a261"];
  const columns = Math.ceil(Math.sqrt(count * 1.6));
  doc.create(Array.from({ length: count }, (_, i) => {
    const [x, y] = [(i % columns) * 60, Math.floor(i / columns) * 60];
    const size = 24 + ((i * 7919) % 30);
    const common = { x, y, w: size, h: size * (0.6 + ((i * 31) % 10) / 20), z: i, strokeWidth: 1.5 };
    if (i % 8 === 7) return ["line", { ...common, stroke: colors[i % 6]! }];
    return [i % 3 ? "rect" : "ellipse", { ...common, fill: colors[i % 6]!, stroke: INK, radius: 5 }];
  }));
}
