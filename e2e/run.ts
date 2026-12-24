/** Drives the built app in a real browser. BROWSER=chrome|msedge|chromium, GPU=webgl2 to force the fallback. */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";
import { createApp } from "../server/app.ts";

const dir = await mkdtemp(join(tmpdir(), "driftboard-e2e-"));
const app = createApp({ dataDir: dir, distDir: join(import.meta.dirname, "../dist") });
await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/`;
const gpu = process.env.GPU ? `?gpu=${process.env.GPU}` : "";
const browser = await chromium.launch({ channel: process.env.BROWSER ?? "chrome", args: ["--enable-unsafe-webgpu"] });
const errors: string[] = [];

async function open(room: string, viewport = { width: 1280, height: 800 }) {
  // A context of its own has no BroadcastChannel to the others, so everything goes through the server.
  const context = await browser.newContext({ viewport, acceptDownloads: true });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.goto(`${base}${gpu}${room && `#${room}`}`);
  await page.waitForFunction(() => /WebG/.test(document.getElementById("status")!.textContent!));
  return page;
}
type State = { kind: string; x: number; y: number; w: number; h: number; fill: string; text: string }[];
const state = (page: Page) => page.evaluate(() => {
  const { doc } = (globalThis as any).driftboard;
  return [...doc.shapes.values()].filter((s: any) => !s.props.deleted).sort((a: any, b: any) => (a.id < b.id ? -1 : 1))
    .map((s: any) => ({ kind: s.kind, x: s.props.x, y: s.props.y, w: s.props.w, h: s.props.h, fill: s.props.fill, text: s.text?.toString() ?? "" }));
}) as Promise<State>;
async function until<T>(read: () => Promise<T>, check: (v: T) => boolean, what: string): Promise<T> {
  let v = await read();
  for (const end = Date.now() + 8000; !check(v); v = await read()) {
    if (Date.now() > end) assert.fail(`${what}; last value ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 40));
  }
  return v;
}
async function drag(page: Page, from: [number, number], to: [number, number]) {
  await page.mouse.move(...from);
  await page.mouse.down();
  await page.mouse.move((from[0] + to[0]) / 2, (from[1] + to[1]) / 2, { steps: 4 });
  await page.mouse.move(...to, { steps: 4 });
  await page.mouse.up();
}
const same = async (a: Page, b: Page, what: string) => {
  await until(async () => [await state(a), await state(b)] as const, ([x, y]) => JSON.stringify(x) === JSON.stringify(y), what);
};
/** The colour actually on screen, read from a screenshot. */
async function pixel(page: Page, x: number, y: number): Promise<number[]> {
  const png = (await page.screenshot({ clip: { x, y, width: 1, height: 1 } })).toString("base64");
  return page.evaluate(async (data) => {
    const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
    const ctx = new OffscreenCanvas(1, 1).getContext("2d")!;
    ctx.drawImage(bitmap, 0, 0);
    return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
  }, png);
}
const near = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]!) <= 3);

try {
  const a = await open("shared"), b = await open("shared");
  console.log("renderer:", (await a.textContent("#status"))!.split(" · ").at(-1));

  await a.keyboard.press("r");
  await drag(a, [400, 300], [600, 450]);
  const [rect] = await until(() => state(b), (s) => s.length === 1 && s[0]!.w > 190, "b sees the rectangle");
  assert.deepEqual([rect!.kind, Math.round(rect!.w), Math.round(rect!.h)], ["rect", 200, 150]);
  await same(a, b, "same document");
  assert.ok(near(await pixel(a, 500, 380), [0xff, 0xd1, 0x66]), "the GPU drew the fill");
  assert.ok(!near(await pixel(a, 700, 380), [0xff, 0xd1, 0x66]), "and only where the shape is");
  console.log("ok  drawing reaches the other person and the screen");

  await b.click("#online");
  await a.mouse.move(500, 380);
  await drag(a, [500, 380], [560, 400]);
  await a.click('#fill [data-color="#8ecae6"]');
  // b has its own camera, so it finds the shape through the document.
  await b.keyboard.press("Control+a");
  await b.locator("#board").focus();
  await b.keyboard.press("Control+a");
  await b.keyboard.press("Control+d");
  await b.waitForTimeout(150);
  assert.notEqual(JSON.stringify(await state(a)), JSON.stringify(await state(b)), "they differ while offline");
  await b.click("#online");
  await until(() => state(a), (s) => s.length === 2 && s.some((x) => x.fill === "#8ecae6"), "offline work merges");
  await same(a, b, "same after reconnect");
  console.log("ok  offline edits merge on reconnect");

  await a.keyboard.press("t");
  await a.mouse.click(400, 560);
  await a.keyboard.type("hello world");
  await until(() => state(b), (s) => s.some((x) => x.text === "hello world"), "text arrives");
  await b.evaluate(() => {
    const { doc, editor } = (globalThis as any).driftboard;
    editor.startText([...doc.shapes.values()].find((s: any) => s.kind === "text").id);
  });
  for (let i = 0; i < 6; i++) await a.keyboard.press("ArrowLeft");
  await Promise.all([a.keyboard.type(" big", { delay: 25 }), b.keyboard.type(" again", { delay: 25 })]);
  await until(() => state(a), (s) => s.some((x) => x.text === "hello big world again"), "both people's typing is kept in place");
  await same(a, b, "same text");
  await a.keyboard.press("Escape");
  await b.keyboard.press("Escape");
  console.log("ok  two people type in one text at once");

  const before = await state(a);
  await a.locator("#board").focus();
  await a.keyboard.press("Control+a");
  await a.keyboard.press("Delete");
  await until(() => state(b), (s) => s.length === 0, "delete arrives");
  await a.keyboard.press("Control+z");
  await until(() => state(b), (s) => JSON.stringify(s) === JSON.stringify(before), "undo brings everything back");
  console.log("ok  undo");

  await a.click("#history-open");
  await a.evaluate(() => { const t = document.getElementById("time") as HTMLInputElement; t.value = "1"; t.dispatchEvent(new Event("input")); });
  await a.click("#restore");
  await until(() => state(b), (s) => s.length === 1, "restored version reaches b");
  await a.locator("#board").focus();
  await a.keyboard.press("Control+z");
  await until(() => state(b), (s) => s.length === 3, "a restore can be undone");
  console.log("ok  time travel and restore");

  await a.reload();
  await until(() => state(a).catch(() => []), (s) => s.length === 3, "saved locally and on the server");
  const [download] = await Promise.all([a.waitForEvent("download"), a.click("#export")]);
  assert.equal(download.suggestedFilename(), "driftboard.svg");
  console.log("ok  reload and export");

  const c = await open("");
  await until(() => state(c), (s) => s.length > 10, "a new board has the welcome drawing");
  const fresh = await (await browser.newContext()).newPage();
  await fresh.goto(`${base}?split${gpu.replace("?", "&")}`);
  await fresh.waitForTimeout(1500);
  const views = await Promise.all(fresh.frames().slice(1).map((f) => state(f as unknown as Page)));
  assert.ok(views[0]!.length > 10 && JSON.stringify(views[0]) === JSON.stringify(views[1]), "a new split view shows one welcome drawing in both halves");
  await fresh.close();
  console.log("ok  split view");
  if (process.env.SHOTS) {
    await c.waitForTimeout(400);
    await c.screenshot({ path: join(process.env.SHOTS, "board.png") });
    const split = await (await browser.newContext({ viewport: { width: 1440, height: 760 } })).newPage();
    await split.goto(`${base}?split${gpu.replace("?", "&")}#${new URL(c.url()).hash.slice(1)}`);
    await split.waitForTimeout(1500);
    const [left, right] = split.frames().slice(1);
    await right!.click("#online");
    const at = async (f: typeof left, text: string) => f!.evaluate((t) => {
      const { doc, editor } = (globalThis as any).driftboard;
      const s = [...doc.shapes.values()].find((s: any) => s.text?.toString().startsWith(t));
      return editor.toScreen(s.props.x - 12, s.props.y + 60) as [number, number];
    }, text);
    const p = await at(left, "You draw");
    await drag(split, p, [p[0] + 30, p[1] + 150]);
    await right!.evaluate(() => { const { editor } = (globalThis as any).driftboard; editor.setTool("ellipse"); });
    await drag(split, [1100, 180], [1220, 260]);
    await split.screenshot({ path: join(process.env.SHOTS, "split-offline.png") });
    await right!.click("#online");
    await split.waitForTimeout(400);
    await split.mouse.move(1000, 300, { steps: 3 });
    await split.waitForTimeout(200);
    await split.screenshot({ path: join(process.env.SHOTS, "split-merged.png") });
    const phone = await open(new URL(c.url()).hash.slice(1), { width: 390, height: 780 });
    await phone.waitForTimeout(600);
    await phone.screenshot({ path: join(process.env.SHOTS, "phone.png") });
  }
  assert.deepEqual(errors, [], "no errors in the console");
  console.log("ok  no console errors");
} catch (err) {
  if (errors.length) console.error("browser errors:", errors);
  throw err;
} finally {
  await browser.close();
  await app.close();
  await rm(dir, { recursive: true, force: true });
}
