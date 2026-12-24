import assert from "node:assert/strict";
import { test } from "node:test";
import { Doc } from "../src/core/doc.ts";
import { History } from "../src/core/history.ts";
import { KINDS, type Props } from "../src/core/ops.ts";
import { parseMessage, Peer, type Message } from "../src/core/sync.ts";
import { Editing } from "../src/core/undo.ts";
import { random, snapshot } from "./helpers.ts";

/** Several people editing at once over a network that drops, repeats, delays and reorders messages. */
function simulate(seed: number) {
  const r = random(seed);
  const people = Array.from({ length: 2 + r.int(3) }, (_, i) => {
    const doc = new Doc(`c${i}`);
    return { doc, edit: new Editing(doc), online: true };
  });
  let wire: { to: number; from: number; raw: string }[] = [];
  const loss = r.pick([0, 0.1, 0.4]);
  let reliable = false;
  const peers = people.map((_, from) => people.map(({ doc }, to) => new Peer(from === to ? doc : people[from]!.doc, (m: Message) => {
    if (from === to || (!reliable && (!people[from]!.online || !people[to]!.online || r.next() < loss))) return;
    const copies = !reliable && r.next() < 0.1 ? 2 : 1;
    for (let i = 0; i < copies; i++) wire.push({ to, from, raw: JSON.stringify(m) });
  })));
  const others = (i: number) => peers[i]!.filter((_, j) => j !== i);
  people.forEach(({ doc }, i) => doc.onChange((_, ops, local) => local && others(i).forEach((p) => p.push(ops))));
  const deliver = (index: number) => {
    const { to, from, raw } = wire.splice(index, 1)[0]!;
    const message = parseMessage(raw);
    assert.ok(message, "every message a replica sends is accepted by the validator");
    peers[to]![from]!.receive(message);
  };

  for (let step = 0; step < 120; step++) {
    const i = r.int(people.length);
    const { doc, edit } = people[i]!;
    const ids = [...doc.shapes.keys()];
    const id = ids.length ? r.pick(ids) : "";
    const texts = ids.filter((t) => doc.shapes.get(t)!.text);
    switch (r.int(10)) {
      case 0: edit.create(Array.from({ length: 1 + r.int(3) }, () => [r.pick(KINDS), { x: r.int(100), y: r.int(100) }])); break;
      case 1: if (id) edit.set([[id, { x: r.int(100) }]]); break;
      case 2: if (id) edit.set([[id, { y: r.int(100), fill: r.pick(["", "#ff0000", "#00ff00"]) } satisfies Partial<Props>], [r.pick(ids), { z: r.int(5) }]]); break;
      case 3: if (id) edit.set([[id, { deleted: r.next() < 0.6 }]]); break;
      case 4: case 5: case 6: {
        if (!texts.length) { edit.create([["text", {}]]); break; }
        const t = r.pick(texts);
        const now = Array.from(doc.shapes.get(t)!.text!.toString());
        now.splice(r.int(now.length + 1), r.int(4), ...r.pick(["a", "bc", "ğü", "👩‍🚀", "", "\n"]));
        edit.text(t, now.join(""));
        break;
      }
      case 7: r.next() < 0.7 ? edit.undo() : edit.redo(); break;
      case 9: if (id) edit.create([[doc.shapes.get(id)!.kind, { ...doc.shapes.get(id)!.props }]]); break;
      case 8: people[i]!.online = !people[i]!.online; break;
    }
    while (wire.length && r.next() < 0.6) deliver(r.int(wire.length));
  }

  // The network heals: one round of hellos must be enough to repair everything.
  reliable = true;
  people.forEach((_, i) => others(i).forEach((p) => p.hello()));
  for (let n = 0; wire.length; n++) {
    assert.ok(n < 20_000, "sync settles");
    deliver(r.int(wire.length));
  }
  return people.map((p) => p.doc);
}

test("replicas converge after any mix of edits, loss, duplication, reordering and offline periods", () => {
  const runs = Number(process.env.FUZZ_RUNS ?? 1500);
  const base = Number(process.env.FUZZ_SEED ?? 1);
  let ops = 0;
  for (let seed = base; seed < base + runs; seed++) {
    const docs = simulate(seed);
    const expected = snapshot(docs[0]!);
    for (const doc of docs) assert.deepEqual(snapshot(doc), expected, `diverged with FUZZ_SEED=${seed} FUZZ_RUNS=1`);
    // Replaying history must end in the present, forwards and after jumping back.
    const history = new History(docs[0]!);
    history.seek(history.ops.length);
    history.seek(history.ops.length / 2);
    assert.deepEqual(snapshot(history.seek(history.ops.length)), expected, `history differs with FUZZ_SEED=${seed}`);
    ops += history.ops.length;
  }
  console.log(`${runs} runs, ${ops} operations`);
});
