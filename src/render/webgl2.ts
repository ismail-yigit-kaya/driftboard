import { ATLAS, CELL_UV, SPREAD } from "./glyphs.ts";
import type { Renderer } from "./renderer.ts";
import { STRIDE } from "./scene.ts";

// The same instances and distance functions as webgpu.ts, for browsers without WebGPU.
const VERTEX = `#version 300 es
layout(location=0) in vec4 box; layout(location=1) in vec3 params; layout(location=2) in vec2 uv;
layout(location=3) in vec4 fill; layout(location=4) in vec4 stroke;
uniform vec2 camera; uniform vec2 size; uniform float zoom;
out vec2 vP; out vec2 vUv;
flat out vec2 vHalf; flat out vec3 vParams; flat out vec4 vFill; flat out vec4 vStroke;
void main() {
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0 - 1.0;
  float reach = params.y * 0.5 + 1.0 / zoom;
  vec2 halfSize = box.zw * 0.5, center = box.xy + halfSize, axis = vec2(1.0, 0.0);
  if (params.z == 2.0) {
    vec2 d = box.zw - box.xy;
    float len = length(d);
    if (len > 0.0) axis = d / len;
    halfSize = vec2(len * 0.5, 0.0);
    center = (box.xy + box.zw) * 0.5;
  }
  vP = params.z == 3.0 ? corner * halfSize : corner * (halfSize + reach);
  vec2 world = center + axis * vP.x + vec2(-axis.y, axis.x) * vP.y;
  vec2 ndc = (world - camera) * zoom / size * 2.0 - 1.0;
  gl_Position = vec4(ndc.x, -ndc.y, 0.0, 1.0);
  vUv = uv + (corner * 0.5 + 0.5) * ${CELL_UV};
  vHalf = halfSize; vParams = params; vFill = fill; vStroke = stroke;
}`;
const FRAGMENT = `#version 300 es
precision highp float;
uniform float zoom; uniform sampler2D atlas;
in vec2 vP; in vec2 vUv;
flat in vec2 vHalf; flat in vec3 vParams; flat in vec4 vFill; flat in vec4 vStroke;
out vec4 color;
float coverage(float d) { return clamp(0.5 - d * zoom, 0.0, 1.0); }
void main() {
  float d;
  if (vParams.z >= 2.0) {
    if (vParams.z == 3.0) d = (0.5 - textureLod(atlas, vUv, 0.0).r) * ${2 * SPREAD}.0 * vParams.x;
    else d = length(vec2(max(abs(vP.x) - vHalf.x, 0.0), vP.y)) - vParams.y * 0.5;
    color = vec4(vFill.rgb, 1.0) * vFill.a * coverage(d);
    return;
  }
  if (vParams.z == 1.0) {
    vec2 r = max(vHalf, vec2(0.001));
    float k1 = length(vP / r), k2 = length(vP / (r * r));
    d = k2 < 1e-9 ? -min(r.x, r.y) : k1 * (k1 - 1.0) / k2;
  } else {
    float radius = min(vParams.x, min(vHalf.x, vHalf.y));
    vec2 q = abs(vP) - vHalf + radius;
    d = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - radius;
  }
  float strokeAlpha = vParams.y > 0.0 ? vStroke.a * coverage(abs(d) - vParams.y * 0.5) : 0.0;
  color = vec4(vFill.rgb, 1.0) * vFill.a * coverage(d) * (1.0 - strokeAlpha) + vec4(vStroke.rgb, 1.0) * strokeAlpha;
}`;

export function createWebGL2(canvas: HTMLCanvasElement, onLost: () => void): Renderer {
  const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false });
  if (!gl) throw new Error("This browser supports neither WebGPU nor WebGL2.");
  canvas.addEventListener("webglcontextlost", onLost, { once: true });

  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    const log = gl.getShaderInfoLog(shader);
    if (log) console.warn("WebGL2 shader:", log);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`WebGL2 program: ${gl.getProgramInfoLog(program)}`);
  gl.useProgram(program);
  const at = (name: string) => gl.getUniformLocation(program, name);
  const [camera, size, zoom] = [at("camera"), at("size"), at("zoom")];

  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  ([[4, gl.FLOAT, 0], [3, gl.FLOAT, 16], [2, gl.UNSIGNED_SHORT, 28], [4, gl.UNSIGNED_BYTE, 32], [4, gl.UNSIGNED_BYTE, 36]] as const).forEach(([n, type, offset], i) => {
    gl.enableVertexAttribArray(i);
    gl.vertexAttribPointer(i, n, type, type !== gl.FLOAT, STRIDE, offset);
    gl.vertexAttribDivisor(i, 1);
  });
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R8, ATLAS, ATLAS);
  for (const [key, value] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]] as const)
    gl.texParameteri(gl.TEXTURE_2D, key, value);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  let capacity = 0;

  return {
    name: "WebGL2",
    draw(scene, atlas, view, dpr) {
      if (atlas.dirty) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, ATLAS, ATLAS, gl.RED, gl.UNSIGNED_BYTE, atlas.pixels);
        atlas.dirty = false;
      }
      if (capacity < scene.floats.byteLength) {
        capacity = scene.floats.byteLength;
        gl.bufferData(gl.ARRAY_BUFFER, capacity, gl.DYNAMIC_DRAW);
        scene.dirty = [0, scene.count];
      }
      if (scene.dirty) {
        const [from, to] = scene.dirty;
        if (to > from) gl.bufferSubData(gl.ARRAY_BUFFER, from * STRIDE, scene.floats, (from * STRIDE) / 4, ((to - from) * STRIDE) / 4);
        scene.dirty = null;
      }
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform2f(camera, view.x, view.y);
      gl.uniform2f(size, canvas.width, canvas.height);
      gl.uniform1f(zoom, view.zoom * dpr);
      if (scene.count) gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, scene.count);
    },
    // Reading a pixel back is the only way to make WebGL wait for the GPU.
    finish: async () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4)),
  };
}
