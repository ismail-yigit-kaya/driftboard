import type { Doc } from "../core/doc.ts";
import { boundsOf, drawn, polyline, union, type Box } from "../render/geometry.ts";
import { FONT, LINE_HEIGHT, type GlyphAtlas } from "../render/glyphs.ts";

const escape = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const n = (v: number) => String(Math.round(v * 100) / 100);

export function toSvg(doc: Doc, order: string[], atlas: GlyphAtlas): string {
  let box = null as Box | null;
  const body = order.map((id) => {
    const s = drawn(doc.shapes.get(id)!);
    const p = s.props;
    const pad = p.strokeWidth / 2;
    const [x0, y0, x1, y1] = boundsOf(s, atlas);
    box = union(box, [x0 - pad, y0 - pad, x1 + pad, y1 + pad]);
    const paint = `fill="${p.fill || "none"}" stroke="${p.stroke || "none"}" stroke-width="${n(p.strokeWidth)}"`;
    switch (s.kind) {
      case "rect": return `<rect x="${n(p.x)}" y="${n(p.y)}" width="${n(p.w)}" height="${n(p.h)}" rx="${n(Math.min(p.radius, p.w / 2, p.h / 2))}" ${paint}/>`;
      case "ellipse": return `<ellipse cx="${n(p.x + p.w / 2)}" cy="${n(p.y + p.h / 2)}" rx="${n(p.w / 2)}" ry="${n(p.h / 2)}" ${paint}/>`;
      case "text": return `<text font-size="${n(p.fontSize)}" fill="${p.fill}" xml:space="preserve">${s.text.split("\n").map((line, i) =>
        `<tspan x="${n(p.x)}" y="${n(p.y + p.fontSize * LINE_HEIGHT * (0.78 + i))}">${escape(line)}</tspan>`).join("")}</text>`;
      default: return `<polyline points="${polyline(s).map(n).join(" ")}" fill="none" stroke="${p.stroke}" stroke-width="${n(p.strokeWidth)}" stroke-linecap="round" stroke-linejoin="round"/>`;
    }
  });
  const [x0, y0, x1, y1] = box ?? ([0, 0, 100, 100] as Box);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${n(x0 - 20)} ${n(y0 - 20)} ${n(x1 - x0 + 40)} ${n(y1 - y0 + 40)}" font-family="${escape(FONT)}">\n${body.join("\n")}\n</svg>\n`;
}
