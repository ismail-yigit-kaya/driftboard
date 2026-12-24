# Driftboard

A multiplayer design canvas where nothing is borrowed: the CRDT that merges everyone's edits, the sync protocol and the GPU renderer are all written from scratch in TypeScript. The browser app has no runtime dependencies and is about 20 kB of gzipped JavaScript.

**[Open the live demo](https://ismail-yigit-kaya.github.io/driftboard/?split)**: two people side by side. Take one offline, edit both, and reconnect.

![Two views of one board after merging offline edits](docs/split.png)

- **Works offline.** Edits are saved locally and merge on reconnect, without conflicts or lost work.
- **Fast.** 100,000 shapes pan and zoom at the display's refresh rate on integrated graphics.
- **Time travel.** Scrub or play back a board's whole history, and restore any version.
- **Live.** Cursors, selections, and several people typing in the same text at once.
- **The usual tools.** Shapes, pen, text, multi-select, resize, per-person undo, copy and paste, SVG export, touch.

## Run it

Needs Node.js 24 or newer.

```sh
npm install
npm start
```

Open http://localhost:4600 and share the address: it contains the board's random name. Anyone with the link can edit the board. The live demo is a static page without a server, so there boards sync between tabs of one browser only.

## How it works

```mermaid
flowchart LR
  E[Editor] -->|operation| D[CRDT document]
  D -->|changed shapes| S[Instance buffer] --> G[WebGPU or WebGL2]
  D <-->|operations| I[(IndexedDB)]
  D <-->|BroadcastChannel| T[Other tabs]
  D <-->|WebSocket| R[Relay] <--> P[Other people]
  R <--> F[(Append-only log)]
```

### Merging ([src/core](src/core))

Every edit is an operation stamped with a Lamport clock. A board is the result of its operations, and replicas holding the same ones are identical, whatever order they arrived in.

- **Shape properties are last-writer-wins registers.** If one person moves a shape while another recolours it, both changes stay.
- **Text is a sequence CRDT (RGA).** Each character is anchored to the one its author saw before it, so simultaneous typing interleaves by word rather than by letter. Carets are anchored the same way and do not jump.
- **Sync compares versions.** Replicas exchange how many operations they have from each client and send what is missing. New edits are pushed immediately; loss, duplication and reordering are repaired by the same comparison.
- **Undo is an ordinary edit.** It only takes back values that are still yours, so it never destroys what someone did afterwards.
- **History is free.** Lamport order respects causality, so any prefix of the sorted log is a valid past version.
- **The server does not merge.** It is a replica that stores and forwards, which keeps it small.

### Drawing ([src/render](src/render))

Every rectangle, ellipse, line segment and letter is one 40-byte instance of the same quad. The fragment shader computes the distance to its edge, which gives smooth edges at any zoom without tessellation, and the whole board is **one draw call**. Letters come from a signed distance field atlas that is generated in the browser as characters are used.

Moving a shape rewrites only its own bytes in the buffer. During a drag you see every frame, while others receive 20 updates per second.

### Tests

The most important test simulates 2 to 4 people making random edits over a network that drops, duplicates, delays and reorders messages while they go on and offline. Afterwards every replica, and a replay of the history, must be identical. CI runs 5,000 of these simulations; a failure prints the seed that reproduces it.

Browser tests drive separate browser sessions through the real server, including two people typing in one text, and check the colour of pixels on screen. They have passed with both WebGPU and WebGL2.

## Performance

Measured with `node e2e/bench.ts` in Edge on an Intel i7-12650H laptop using its **integrated** GPU, at 1600×900 on a 144 Hz display:

| Shapes | Renderer | Time between frames, median (p95) | CPU per frame | Draw until GPU is done |
|---|---|---|---|---|
| 10,000 | WebGPU | 7.0 ms (13.7) | 1.0 ms | 5.1 ms |
| 100,000 | WebGPU | 6.9 ms (7.1) | 0.9 ms | 5.0 ms |
| 500,000 | WebGPU | 7.1 ms (14.4) | 0.7 ms | 8.7 ms |
| 100,000 | WebGL2 | 7.0 ms (13.9) | 0.5 ms | 2.8 ms |

With 100,000 shapes, moving one takes less than 0.1 ms. Changing the stacking order rebuilds the list, which takes about 25 ms. Try it: [100,000 shapes](https://ismail-yigit-kaya.github.io/driftboard/?bench=100000).

## Development

```sh
node server/main.ts      # relay on port 4600
npm run dev              # client with hot reload
npm test                 # FUZZ_RUNS and FUZZ_SEED control the simulation
npm run build && npm run e2e   # BROWSER=chrome|msedge, GPU=webgl2
```

## Known limits

- The operation log is never compacted, so a board that is edited for months keeps growing. The server stops accepting changes at 64 MB per board.
- There are no accounts or read-only links: the link is the permission.
- No rotation, grouping or images yet.
- Letter widths come from each device's own font, so text can be slightly wider or narrower on another system.

## License

MIT
