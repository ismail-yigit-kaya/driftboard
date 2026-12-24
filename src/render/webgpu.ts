import { ATLAS, CELL_UV, SPREAD } from "./glyphs.ts";
import type { Renderer } from "./renderer.ts";
import { STRIDE } from "./scene.ts";

// Everything is an instanced quad whose pixels are decided by a distance function, so edges are
// antialiased at any zoom and the whole document is a single draw call.
const SHADER = /* wgsl */ `
struct View { camera: vec2f, zoom: f32, pad: f32, size: vec2f }
@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var atlas: texture_2d<f32>;
@group(0) @binding(2) var smooth_sampler: sampler;

struct In {
  @location(0) box: vec4f, @location(1) params: vec3f, @location(2) uv: vec2f,
  @location(3) fill: vec4f, @location(4) stroke: vec4f,
}
struct Out {
  @builtin(position) position: vec4f,
  @location(0) p: vec2f, @location(1) uv: vec2f,
  @location(2) @interpolate(flat) half: vec2f, @location(3) @interpolate(flat) params: vec3f,
  @location(4) @interpolate(flat) fill: vec4f, @location(5) @interpolate(flat) stroke: vec4f,
}

@vertex fn vs(@builtin(vertex_index) i: u32, in: In) -> Out {
  let corner = vec2f(f32(i & 1u), f32(i >> 1u)) * 2.0 - 1.0;
  let reach = in.params.y * 0.5 + 1.0 / view.zoom;
  var half = in.box.zw * 0.5;
  var center = in.box.xy + half;
  var axis = vec2f(1.0, 0.0);
  var out: Out;
  if (in.params.z == 2.0) {
    let d = in.box.zw - in.box.xy;
    let len = length(d);
    if (len > 0.0) { axis = d / len; }
    half = vec2f(len * 0.5, 0.0);
    center = (in.box.xy + in.box.zw) * 0.5;
  }
  var p = corner * (half + reach);
  if (in.params.z == 3.0) { p = corner * half; }
  let world = center + axis * p.x + vec2f(-axis.y, axis.x) * p.y;
  let ndc = (world - view.camera) * view.zoom / view.size * 2.0 - 1.0;
  out.position = vec4f(ndc.x, -ndc.y, 0.0, 1.0);
  out.p = p;
  out.uv = in.uv + (corner * 0.5 + 0.5) * ${CELL_UV};
  out.half = half; out.params = in.params; out.fill = in.fill; out.stroke = in.stroke;
  return out;
}

fn coverage(d: f32) -> f32 { return clamp(0.5 - d * view.zoom, 0.0, 1.0); }

@fragment fn fs(in: Out) -> @location(0) vec4f {
  let kind = in.params.z;
  if (kind == 3.0) {
    let d = (0.5 - textureSampleLevel(atlas, smooth_sampler, in.uv, 0.0).r) * ${2 * SPREAD}.0 * in.params.x;
    return vec4f(in.fill.rgb, 1.0) * in.fill.a * coverage(d);
  }
  var d: f32;
  if (kind == 2.0) {
    d = length(vec2f(max(abs(in.p.x) - in.half.x, 0.0), in.p.y)) - in.params.y * 0.5;
    return vec4f(in.fill.rgb, 1.0) * in.fill.a * coverage(d);
  }
  if (kind == 1.0) {
    let r = max(in.half, vec2f(0.001));
    let k1 = length(in.p / r);
    let k2 = length(in.p / (r * r));
    d = select(k1 * (k1 - 1.0) / k2, -min(r.x, r.y), k2 < 1e-9);
  } else {
    let radius = min(in.params.x, min(in.half.x, in.half.y));
    let q = abs(in.p) - in.half + radius;
    d = length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0) - radius;
  }
  let fill = vec4f(in.fill.rgb, 1.0) * in.fill.a * coverage(d);
  let stroke_alpha = select(0.0, in.stroke.a * coverage(abs(d) - in.params.y * 0.5), in.params.y > 0.0);
  return fill * (1.0 - stroke_alpha) + vec4f(in.stroke.rgb, 1.0) * stroke_alpha;
}`;

export async function createWebGPU(makeCanvas: () => HTMLCanvasElement, onLost: () => void): Promise<Renderer | null> {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) return null;
  const { maxBufferSize } = adapter.limits;
  const device = await adapter.requestDevice({ requiredLimits: { maxBufferSize } });
  const canvas = makeCanvas();
  const context = canvas.getContext("webgpu");
  if (!context) return null;
  void device.lost.then((info) => info.reason !== "destroyed" && onLost());
  device.addEventListener("uncapturederror", (e) => console.error("WebGPU:", (e as GPUUncapturedErrorEvent).error.message));

  const format = navigator.gpu.getPreferredCanvasFormat();
  context.configure({ device, format, alphaMode: "premultiplied" });
  const module = device.createShaderModule({ code: SHADER });
  const over: GPUBlendComponent = { srcFactor: "one", dstFactor: "one-minus-src-alpha" };
  const pipeline = await device.createRenderPipelineAsync({
    layout: "auto",
    vertex: {
      module,
      buffers: [{
        arrayStride: STRIDE, stepMode: "instance",
        attributes: [
          { shaderLocation: 0, offset: 0, format: "float32x4" }, { shaderLocation: 1, offset: 16, format: "float32x3" },
          { shaderLocation: 2, offset: 28, format: "unorm16x2" }, { shaderLocation: 3, offset: 32, format: "unorm8x4" },
          { shaderLocation: 4, offset: 36, format: "unorm8x4" },
        ],
      }],
    },
    fragment: { module, targets: [{ format, blend: { color: over, alpha: over } }] },
    primitive: { topology: "triangle-strip" },
  });
  const uniforms = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const texture = device.createTexture({ size: [ATLAS, ATLAS], format: "r8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  const group = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: uniforms } }, { binding: 1, resource: texture.createView() },
      { binding: 2, resource: device.createSampler({ magFilter: "linear", minFilter: "linear" }) },
    ],
  });
  let instances: GPUBuffer | undefined;

  return {
    name: "WebGPU",
    draw(scene, atlas, camera, dpr) {
      if (atlas.dirty) {
        device.queue.writeTexture({ texture }, atlas.pixels, { bytesPerRow: ATLAS }, [ATLAS, ATLAS]);
        atlas.dirty = false;
      }
      let dirty = scene.dirty;
      if (!instances || instances.size < scene.count * STRIDE) {
        instances?.destroy();
        const size = Math.min(maxBufferSize, scene.floats.byteLength);
        instances = device.createBuffer({ size, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
        dirty = [0, scene.count];
      }
      const count = Math.min(scene.count, Math.floor(instances.size / STRIDE));
      if (dirty) {
        const from = dirty[0] * STRIDE;
        const bytes = Math.min(dirty[1], count) * STRIDE - from;
        if (bytes > 0) device.queue.writeBuffer(instances, from, scene.floats.buffer as ArrayBuffer, from, bytes);
      }
      scene.dirty = null;
      device.queue.writeBuffer(uniforms, 0, new Float32Array([camera.x, camera.y, camera.zoom * dpr, 0, canvas.width, canvas.height]));
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view: context.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }],
      });
      if (count) {
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.setVertexBuffer(0, instances);
        pass.draw(4, count);
      }
      pass.end();
      device.queue.submit([encoder.finish()]);
    },
    finish: async () => void (await device.queue.onSubmittedWorkDone()),
  };
}
