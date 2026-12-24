import type { GlyphAtlas } from "./glyphs.ts";
import type { Scene } from "./scene.ts";
import { createWebGL2 } from "./webgl2.ts";
import { createWebGPU } from "./webgpu.ts";

/** World to screen: screen = (world - (x, y)) * zoom, in CSS pixels. */
export interface Camera { x: number; y: number; zoom: number }
export interface Renderer {
  readonly name: string;
  draw(scene: Scene, atlas: GlyphAtlas, camera: Camera, dpr: number): void;
  /** Resolves when the GPU has finished everything submitted so far. */
  finish(): Promise<void>;
}

/** WebGPU where available, otherwise WebGL2. A canvas can only ever have one kind of context, hence the factory. */
export async function createRenderer(makeCanvas: () => HTMLCanvasElement, onLost: () => void, force?: string | null): Promise<Renderer> {
  if (force !== "webgl2") {
    try {
      const renderer = await createWebGPU(makeCanvas, onLost);
      if (renderer) return renderer;
    } catch (err) {
      console.warn("WebGPU is not usable, falling back to WebGL2:", err);
    }
  }
  return createWebGL2(makeCanvas(), onLost);
}
