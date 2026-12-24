export const FONT = '"Segoe UI", system-ui, sans-serif';
export const LINE_HEIGHT = 1.25;

export const ATLAS = 2048;
const CELL = 64;
const EM = 40;
const LEFT = 10;
const BASELINE = 44;
/** Distance range stored around the outline, in atlas pixels. The shaders use the same number. */
export const SPREAD = 8;
const PER_ROW = ATLAS / CELL;
const FAR = 1e10;

export interface Glyph { u: number; v: number; advance: number }

/**
 * Glyphs as signed distance fields: rasterised once with a 2D canvas, then sharp at every zoom level.
 * Any character the system can draw works, because cells are filled on demand.
 */
export class GlyphAtlas {
  readonly pixels = new Uint8Array(ATLAS * ATLAS);
  /** Set when `pixels` has changed since the last upload. */
  dirty = false;
  #glyphs = new Map<string, Glyph>();
  #ctx: CanvasRenderingContext2D;
  #cells = 0;

  constructor() {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = CELL;
    this.#ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    this.#ctx.font = `${EM}px ${FONT}`;
    this.#ctx.fontKerning = "none";
  }

  get(ch: string): Glyph {
    const known = this.#glyphs.get(ch);
    if (known) return known;
    const advance = this.#ctx.measureText(ch).width / EM;
    // A full atlas (1024 distinct characters) leaves later ones blank but correctly spaced.
    const cell = this.#cells < PER_ROW * PER_ROW && ch.trim() ? this.#cells++ : -1;
    const glyph = { u: (cell % PER_ROW) * CELL, v: Math.floor(cell / PER_ROW) * CELL, advance };
    if (cell < 0) glyph.u = -1;
    else this.#raster(ch, glyph);
    this.#glyphs.set(ch, glyph);
    return glyph;
  }

  #raster(ch: string, { u, v }: Glyph): void {
    const ctx = this.#ctx;
    ctx.clearRect(0, 0, CELL, CELL);
    ctx.fillText(ch, LEFT, BASELINE);
    const { data } = ctx.getImageData(0, 0, CELL, CELL);
    const outside = new Float64Array(CELL * CELL);
    const inside = new Float64Array(CELL * CELL);
    for (let i = 0; i < CELL * CELL; i++) {
      const a = data[i * 4 + 3]! / 255;
      // Partly covered pixels place the outline between pixel centres.
      outside[i] = a === 1 ? 0 : a === 0 ? FAR : Math.max(0, 0.5 - a) ** 2;
      inside[i] = a === 1 ? FAR : a === 0 ? 0 : Math.max(0, a - 0.5) ** 2;
    }
    distanceTransform(outside);
    distanceTransform(inside);
    for (let y = 0; y < CELL; y++) {
      for (let x = 0; x < CELL; x++) {
        const i = y * CELL + x;
        const d = Math.sqrt(outside[i]!) - Math.sqrt(inside[i]!);
        this.pixels[(v + y) * ATLAS + u + x] = Math.round(255 * Math.min(1, Math.max(0, 0.5 - d / (2 * SPREAD))));
      }
    }
    this.dirty = true;
  }

  measure(text: string, fontSize: number): { width: number; height: number } {
    let width = 0;
    let lines = 0;
    for (const line of text.split("\n")) {
      let w = 0;
      for (const ch of line) w += this.get(ch).advance;
      width = Math.max(width, w);
      lines++;
    }
    return { width: width * fontSize, height: lines * LINE_HEIGHT * fontSize };
  }

  /** Calls back with the quad of every visible character. */
  layout(text: string, x: number, y: number, fontSize: number, quad: (x: number, y: number, size: number, scale: number, g: Glyph) => void): void {
    const scale = fontSize / EM;
    let penY = y + fontSize * LINE_HEIGHT * 0.78;
    for (const line of text.split("\n")) {
      let penX = x;
      for (const ch of line) {
        const g = this.get(ch);
        if (g.u >= 0) quad(penX - LEFT * scale, penY - BASELINE * scale, CELL * scale, scale, g);
        penX += g.advance * fontSize;
      }
      penY += fontSize * LINE_HEIGHT;
    }
  }
}
export const CELL_UV = CELL / ATLAS;

/** Exact squared Euclidean distance transform (Felzenszwalb & Huttenlocher), columns then rows. */
function distanceTransform(grid: Float64Array): void {
  for (let x = 0; x < CELL; x++) transform1d(grid, x, CELL);
  for (let y = 0; y < CELL; y++) transform1d(grid, y * CELL, 1);
}
const f = new Float64Array(CELL);
const hull = new Int32Array(CELL);
const bounds = new Float64Array(CELL + 1);
function transform1d(grid: Float64Array, offset: number, stride: number): void {
  for (let i = 0; i < CELL; i++) f[i] = grid[offset + i * stride]!;
  let k = 0;
  hull[0] = 0;
  bounds[0] = -Infinity;
  bounds[1] = Infinity;
  for (let q = 1; q < CELL; q++) {
    let s: number;
    do {
      const r = hull[k]!;
      s = (f[q]! - f[r]! + q * q - r * r) / (2 * (q - r));
    } while (s <= bounds[k]! && --k >= 0);
    hull[++k] = q;
    bounds[k] = s;
    bounds[k + 1] = Infinity;
  }
  for (let q = 0, j = 0; q < CELL; q++) {
    while (bounds[j + 1]! < q) j++;
    const r = hull[j]!;
    grid[offset + q * stride] = f[r]! + (q - r) ** 2;
  }
}
