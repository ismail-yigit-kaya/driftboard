import assert from "node:assert/strict";
import { test } from "node:test";
import { Doc } from "../src/core/doc.ts";
import { History, restore } from "../src/core/history.ts";
import { isOp } from "../src/core/ops.ts";
import { chunk, parseMessage } from "../src/core/sync.ts";
import { Editing } from "../src/core/undo.ts";
import { snapshot } from "./helpers.ts";

const sync = (a: Doc, b: Doc) => { a.receive(b.since(a.version())); b.receive(a.since(b.version())); };
function pair() {
  const a = new Doc("a"), b = new Doc("b");
  const [id] = a.create([["rect", { x: 1, y: 1 }]]);
  const [text] = a.create([["text", {}]]);
  a.replaceText(text!, "hello world");
  sync(a, b);
  return { a, b, id: id!, text: text! };
}
const textOf = (d: Doc, id: string) => d.shapes.get(id)!.text!.toString();

test("different properties changed at the same time are both kept", () => {
  const { a, b, id } = pair();
  a.set([[id, { x: 50 }]]);
  b.set([[id, { fill: "#ff0000" }]]);
  sync(a, b);
  assert.deepEqual(snapshot(a), snapshot(b));
  assert.deepEqual([a.shapes.get(id)!.props.x, a.shapes.get(id)!.props.fill], [50, "#ff0000"]);
});

test("concurrent typing keeps each person's words whole", () => {
  const { a, b, text } = pair();
  a.replaceText(text, "hello brave world");
  b.replaceText(text, "hello world, again");
  sync(a, b);
  assert.equal(textOf(a, text), "hello brave world, again");
  a.editText(text, 5, 0, "AAA");
  b.editText(text, 5, 0, "BBB");
  sync(a, b);
  assert.equal(textOf(a, text), textOf(b, text));
  assert.match(textOf(a, text), /^hello(AAABBB|BBBAAA) brave/);
});

test("typing survives someone deleting the text around it", () => {
  const { a, b, text } = pair();
  a.replaceText(text, "");
  b.replaceText(text, "hello big world");
  sync(a, b);
  assert.equal(textOf(a, text), "big ");
  assert.equal(textOf(b, text), "big ");
});

test("a caret stays next to its character when others type before it", () => {
  const { a, b, text } = pair();
  const caret = a.shapes.get(text)!.text!.refAt(4);
  b.editText(text, 0, 0, ">> ");
  sync(a, b);
  assert.equal(a.shapes.get(text)!.text!.positionAfter(caret), 8);
});

test("operations wait for the ones they depend on", () => {
  const { a } = pair();
  const late = new Doc("z");
  const ops = a.since({});
  assert.equal(late.receive([...ops].reverse().slice(0, -1)), true);
  assert.equal(late.shapes.size, 0);
  assert.equal(late.receive(ops), false);
  assert.deepEqual(snapshot(late), snapshot(a));
});

test("undo takes back a whole drag, but not what someone else did since", () => {
  const { a, b, id } = pair();
  const edit = new Editing(a);
  edit.begin();
  for (const x of [10, 20, 30]) edit.set([[id, { x, y: x }]]);
  edit.end();
  sync(a, b);
  b.set([[id, { y: 99 }]]);
  sync(a, b);
  edit.undo();
  const { x, y } = a.shapes.get(id)!.props;
  assert.deepEqual([x, y], [1, 99]);
  edit.redo();
  assert.equal(a.shapes.get(id)!.props.x, 30);
});

test("undo and redo cover creation, deletion and text", () => {
  const { a, text } = pair();
  const edit = new Editing(a);
  const [made] = edit.create([["rect", {}]]);
  edit.text(text, "changed");
  edit.set([[made!, { deleted: true }]]);
  edit.undo();
  assert.equal(a.shapes.get(made!)!.props.deleted, false);
  edit.undo();
  assert.equal(textOf(a, text), "hello world");
  edit.undo();
  assert.equal(a.shapes.get(made!)!.props.deleted, true);
  edit.redo(); edit.redo();
  assert.deepEqual([a.shapes.get(made!)!.props.deleted, textOf(a, text)], [false, "changed"]);
});

test("an old version can be restored without erasing history", () => {
  const { a, id, text } = pair();
  const then = snapshot(a);
  const position = a.log.size;
  a.set([[id, { x: 500, deleted: true }]]);
  a.replaceText(text, "other");
  const [extra] = a.create([["ellipse", {}]]);
  const before = a.log.size;
  const { set, text: texts } = restore(a, new History(a).seek(position));
  a.set(set);
  for (const [t, value] of texts) a.replaceText(t, value);
  assert.deepEqual(snapshot(a).filter((s) => s.id !== extra), then);
  assert.equal(a.shapes.get(extra!)!.props.deleted, true);
  assert.ok(a.log.size > before);
});

test("malformed or hostile input is rejected", () => {
  const good = { c: "a", s: 1, l: 1, t: 1, k: "set", v: [["a-1-0", { x: 1 }]] };
  assert.ok(isOp(good));
  for (const bad of [
    null, {}, { ...good, c: "A B" }, { ...good, s: 0 }, { ...good, l: 2 ** 60 }, { ...good, l: 1.5 }, { ...good, k: "eval" }, { ...good, v: [] },
    { ...good, v: [["a-1-0", { x: "1" }]] }, { ...good, v: [["a-1-0", { x: 1e300 }]] }, { ...good, v: [["a-1-0", { fill: "url(javascript:1)" }]] },
    { ...good, v: [["a-1-0", { constructor: 1 }]] }, { ...good, v: [["a-1-0", JSON.parse('{"__proto__":1}')]] },
    { ...good, k: "new", v: [["iframe", {}]] }, { ...good, k: "ins", id: "a-1-0", a: [1], x: "x" },
  ]) assert.equal(isOp(bad), false, JSON.stringify(bad));
  for (const raw of ["{", "null", "[]", '{"type":"ops","ops":[1]}', '{"type":"hello","version":{"a":-1}}', '{"type":"presence","presence":{"client":"a","name":"n","color":"red"}}'])
    assert.equal(parseMessage(raw), null, raw);
});

test("very large edits are split into operations others accept", () => {
  const a = new Doc("a"), b = new Doc("b");
  const ids = a.create(Array.from({ length: 12_000 }, () => ["rect", {}]));
  a.set(ids.map((id) => [id, { x: 5 }]));
  const [text] = a.create([["text", {}]]);
  const long = "ab👍c\n".repeat(5000);
  a.replaceText(text!, long);
  assert.ok(a.since({}).every(isOp));
  b.receive(a.since({}));
  assert.equal(textOf(b, text!), long);
  assert.deepEqual(snapshot(b), snapshot(a));
  assert.throws(() => a.set([[ids[0]!, { x: NaN }]]), /invalid/);
});

test("large documents are sent in bounded pieces", () => {
  const a = new Doc("a");
  for (let i = 0; i < 5; i++) a.create(Array.from({ length: 3000 }, () => ["rect", {}]));
  const parts = [...chunk(a.since({}))];
  assert.equal(parts.length, 5);
  assert.equal(parts.flat().length, 5);
});
