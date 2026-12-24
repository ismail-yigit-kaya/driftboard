import assert from "node:assert/strict";
import { appendFile, mkdtemp, readdir, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import WebSocket from "ws";
import { createApp } from "../server/app.ts";
import { Doc } from "../src/core/doc.ts";
import { parseMessage, Peer } from "../src/core/sync.ts";
import { snapshot } from "./helpers.ts";

let dir = "";
let app: ReturnType<typeof createApp>;
let port = 0;
async function boot() {
  app = createApp({ dataDir: dir });
  await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
  port = (app.server.address() as AddressInfo).port;
}
before(async () => { dir = await mkdtemp(join(tmpdir(), "driftboard-")); await boot(); });
after(async () => { await app.close(); await rm(dir, { recursive: true }); });

async function connect(doc: Doc, room: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/sync/${room}`);
  const peer = new Peer(doc, (m) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m)));
  const off = doc.onChange((_, ops, local) => local && peer.push(ops));
  ws.on("message", (raw) => peer.receive(parseMessage(String(raw))!));
  await new Promise((r) => ws.once("open", r));
  peer.hello();
  return { ws, close: () => new Promise((r) => { off(); ws.once("close", r); ws.close(); }) };
}
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out: ${what}`);
}
const equal = (a: Doc, b: Doc) => JSON.stringify(snapshot(a)) === JSON.stringify(snapshot(b));

test("people in a room see each other's edits, other rooms see nothing", async () => {
  const [a, b, c] = [new Doc("a"), new Doc("b"), new Doc("c")];
  const links = await Promise.all([connect(a, "one"), connect(b, "one"), connect(c, "two")]);
  const [id] = a.create([["text", { x: 1 }]]);
  await until(() => b.shapes.size === 1, "b receives");
  a.replaceText(id!, "from a ");
  b.replaceText(id!, "from b ");
  await until(() => equal(a, b) && b.shapes.get(id!)!.text!.toString().length === 14, "text merges");
  assert.equal(c.shapes.size, 0);
  await Promise.all(links.map((l) => l.close()));
});

test("work done offline is merged on reconnect", async () => {
  const [a, b] = [new Doc("a"), new Doc("b")];
  const first = await connect(a, "offline");
  a.create([["rect", {}]]);
  await first.close();
  for (let i = 0; i < 50; i++) a.create([["rect", { x: i }]]);
  const linkB = await connect(b, "offline");
  b.create([["ellipse", {}]]);
  const linkA = await connect(a, "offline");
  await until(() => a.shapes.size === 52 && equal(a, b), "both have everything");
  await linkA.close(); await linkB.close();
});

test("boards survive a server restart, even with a half-written last line", async () => {
  const a = new Doc("a");
  const link = await connect(a, "durable");
  a.create([["rect", { x: 7 }]]);
  const watcher = new Doc("w");
  const w = await connect(watcher, "durable");
  await until(() => watcher.shapes.size === 1, "stored");
  await link.close(); await w.close();
  await app.close();
  await appendFile(join(dir, "room-durable.ndjson"), '{"c":"a","s":2,"l"');
  await boot();
  const late = new Doc("late");
  const again = await connect(late, "durable");
  await until(() => late.shapes.size === 1, "loaded from disk");
  late.create([["rect", { x: 8 }]]);
  const check = new Doc("check");
  const third = await connect(check, "durable");
  await until(() => check.shapes.size === 2, "new work is stored after the damaged line");
  await again.close(); await third.close();
});

test("malformed messages end the connection and are not stored", async () => {
  const { ws } = await connect(new Doc("x"), "strict");
  const code = new Promise((r) => ws.once("close", r));
  ws.send('{"type":"ops","ops":[{"k":"boom"}]}');
  assert.equal(await code, 1007);
  assert.ok(!(await readdir(dir)).includes("room-strict.ndjson"));
});

test("only valid room names can be opened", async () => {
  for (const path of ["/sync/..%2f..%2fetc", "/sync/", "/other"]) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    await assert.rejects(new Promise((r, j) => { ws.once("open", r); ws.once("error", j); }), /404/);
  }
});
