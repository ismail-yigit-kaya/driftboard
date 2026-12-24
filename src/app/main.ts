import { Doc } from "../core/doc.ts";
import { History, restore } from "../core/history.ts";
import type { Presence } from "../core/sync.ts";
import { Editing } from "../core/undo.ts";
import { GlyphAtlas } from "../render/glyphs.ts";
import { createRenderer, type Renderer } from "../render/renderer.ts";
import { Scene } from "../render/scene.ts";
import { Editor, type Style, type Tool } from "./editor.ts";
import { toSvg } from "./export.ts";
import { Network } from "./network.ts";
import { stress, welcome } from "./samples.ts";
import { openStore } from "./store.ts";

const $ = <T extends HTMLElement = HTMLButtonElement>(id: string) => document.getElementById(id) as unknown as T;
const query = new URLSearchParams(location.search);
const randomId = (length: number) => Array.from(crypto.getRandomValues(new Uint8Array(length)), (b) => (b % 36).toString(36)).join("");

const existing = /^#([a-z0-9]{1,64})$/.exec(location.hash)?.[1];
// Random room names double as the invitation: only people with the link can find a board.
const room = existing ?? randomId(16);
if (!existing) history.replaceState(null, "", `${location.pathname}${location.search}#${room}`);
addEventListener("hashchange", () => location.reload());

if (query.has("split")) showSplit();
else start().catch((err: Error) => {
  $("app").hidden = false;
  toast(err.message, 60_000);
  console.error(err);
});

function showSplit(): void {
  const split = document.createElement("div");
  split.className = "split";
  for (const [i, name] of ["Ada", "Grace"].entries()) {
    const frame = document.createElement("iframe");
    frame.title = `${name}'s view`;
    // Exactly one of the two fills a new board; the other receives it.
    frame.src = `?embed=${name}${!existing && i === 0 ? "&new" : ""}#${room}`;
    split.append(frame);
  }
  document.body.replaceChildren(split);
}

async function start(): Promise<void> {
  const app = $("app");
  const host = $<HTMLElement>("board");
  const bench = Number(query.get("bench")) || 0;
  const embed = query.get("embed");
  if (embed) document.body.classList.add("embed");
  app.hidden = false;

  // A fresh id for every page load: two tabs must never number their operations as the same client.
  const doc = new Doc(randomId(12));
  const edit = new Editing(doc);
  const atlas = new GlyphAtlas();
  const scene = new Scene(atlas);
  const colors = ["#c2255c", "#6741d9", "#1971c2", "#2b8a3e", "#d9480f", "#7048e8"];
  const animals = ["Otter", "Heron", "Lynx", "Puffin", "Badger", "Marten", "Ibex", "Stoat"];
  const pick = <T>(list: T[]) => list[Math.floor(Math.random() * list.length)]!;
  const me: Presence = {
    client: doc.client, name: embed?.slice(0, 40) || `Guest ${pick(animals)}`, cursor: null, selection: [],
    color: embed ? (embed === "Ada" ? "#c2255c" : "#1971c2") : pick(colors),
  };
  let network: Network | null = null;
  const editor = new Editor({ doc, edit, scene, atlas, host, textarea: $<HTMLTextAreaElement>("text"), presence: (p) => network?.setPresence(p) });

  // For the browser tests, and for anyone curious in the console.
  Object.assign(globalThis, { driftboard: { doc, editor } });

  // ---- Drawing: at most once per frame, and only when something changed ----

  const overlay = document.createElement("canvas");
  const ctx = overlay.getContext("2d")!;
  let canvas: HTMLCanvasElement;
  let renderer: Renderer;
  let frame = 0;
  const changed = new Set<string>();
  let everything = true;
  let stateFrame = 0;
  const sliders: [string, keyof Style][] = [["stroke-width", "strokeWidth"], ["radius", "radius"], ["font-size", "fontSize"]];
  const makeCanvas = () => {
    canvas?.remove();
    canvas = document.createElement("canvas");
    host.prepend(canvas);
    resize();
    return canvas;
  };
  function resize(): void {
    for (const c of [canvas, overlay]) {
      c.width = Math.max(1, Math.round(host.clientWidth * devicePixelRatio));
      c.height = Math.max(1, Math.round(host.clientHeight * devicePixelRatio));
    }
    invalidate();
  }
  function invalidate(): void {
    frame ||= requestAnimationFrame(paint);
  }
  function paint(): void {
    frame = 0;
    if (!renderer) return;
    if (everything) scene.sync(editor.past ?? doc);
    else if (changed.size) scene.sync(doc, changed);
    everything = false;
    changed.clear();
    const { camera } = editor;
    // Dots thin out as the board is zoomed away.
    let gap = 24 * camera.zoom;
    while (gap < 14) gap *= 4;
    host.style.backgroundSize = `${gap}px ${gap}px`;
    host.style.backgroundPosition = `${-camera.x * camera.zoom - gap / 2}px ${-camera.y * camera.zoom - gap / 2}px`;
    renderer.draw(scene, atlas, camera, devicePixelRatio);
    ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    editor.paintOverlay(ctx);
  }
  async function createGpu(): Promise<void> {
    renderer = await createRenderer(makeCanvas, () => {
      console.warn("The GPU was reset; setting up again.");
      void createGpu();
    }, query.get("gpu"));
    atlas.dirty = true;
    everything = true;
    invalidate();
    showState();
  }
  host.append(overlay);
  await createGpu();
  editor.invalidate = invalidate;
  new ResizeObserver(resize).observe(host);

  // ---- Document, storage and network ----

  doc.onChange((ids) => {
    if (!editor.past) for (const id of ids) changed.add(id);
    invalidate();
  });
  if (bench) {
    stress(doc, bench);
    scene.sync(doc);
    editor.zoomToFit();
    return void runBenchmark();
  }
  try {
    const store = await openStore(room);
    doc.receive(await store.load());
    doc.onChange((_, ops) => store.save(ops));
  } catch (err) {
    console.error(err);
    toast("This browser does not allow local storage, so the board is not saved here.", 6000);
  }
  if ((!existing || query.has("new")) && !doc.log.size) welcome(edit);
  scene.sync(doc);
  editor.zoomToFit();
  // The static build has no relay: tabs of one browser still sync with each other.
  const relayUrl = import.meta.env.MODE === "pages" ? null : `${location.origin.replace(/^http/, "ws")}/sync/${room}`;
  network = new Network(doc, room, me, relayUrl);
  let fitted = scene.count > 0;
  doc.onChange((_ids, _ops, local) => {
    if (fitted) return;
    fitted = true;
    // Joining a board for the first time: show it as soon as it arrives.
    // The short wait lets the rest of it in.
    if (!local) setTimeout(() => editor.zoomToFit(), 150);
  });

  // ---- Interface ----

  const palettes: Record<"fill" | "stroke", string[]> = {
    fill: ["", "#ffffff", "#ffd166", "#ffadad", "#b7e4c7", "#8ecae6", "#cdb4db"],
    stroke: ["", "#22313a", "#d9480f", "#c2255c", "#2b8a3e", "#1971c2", "#6741d9"],
  };
  for (const key of ["fill", "stroke"] as const) {
    for (const color of palettes[key]) {
      const b = document.createElement("button");
      b.className = "swatch";
      b.dataset.color = color;
      b.style.setProperty("--c", color);
      b.ariaLabel = `${key} ${color || "none"}`;
      b.onclick = () => editor.setStyle({ [key]: color });
      $(key).append(b);
    }
  }
  for (const [id, key] of sliders) {
    const input = $<HTMLInputElement>(id);
    let open = false;
    input.oninput = () => {
      const value = Number(input.value);
      if (!input.checkValidity() || !input.value) return;
      if (!open) { edit.begin(); open = true; }
      editor.setStyle({ [key]: value });
    };
    input.onchange = () => { open = false; edit.end(); };
  }
  for (const b of document.querySelectorAll<HTMLButtonElement>("[data-tool]")) b.onclick = () => editor.setTool(b.dataset.tool as Tool);
  $("front").onclick = () => editor.arrange(true);
  $("back").onclick = () => editor.arrange(false);
  $("delete").onclick = () => editor.remove();
  $("undo").onclick = () => editor.undo();
  $("redo").onclick = () => editor.redo();
  $("zoom-in").onclick = () => editor.zoomCentre(1.25);
  $("zoom-out").onclick = () => editor.zoomCentre(0.8);
  $("zoom-fit").onclick = () => editor.zoomToFit();
  $("online").onclick = () => network!.setOnline(!network!.online);
  $("split").onclick = () => { location.href = `?split#${room}`; };
  $("share").onclick = () => navigator.clipboard.writeText(`${location.origin}${location.pathname}#${room}`).then(
    () => toast(relayUrl ? "Link copied. Anyone who has it can edit this board." : "Link copied. This demo has no server, so it syncs between tabs of this browser."),
    () => toast("Could not reach the clipboard. Copy the address bar instead."));
  $("export").onclick = () => {
    const url = URL.createObjectURL(new Blob([toSvg(doc, scene.order, atlas)], { type: "image/svg+xml" }));
    Object.assign(document.createElement("a"), { href: url, download: "driftboard.svg" }).click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  function showState(): void {
    stateFrame ||= requestAnimationFrame(() => {
      stateFrame = 0;
      for (const b of document.querySelectorAll<HTMLButtonElement>("[data-tool]")) b.ariaPressed = String(b.dataset.tool === editor.tool);
      const one = editor.selection.size ? editor.drawn([...editor.selection][0]!) : null;
      const style: Style = one?.props ?? editor.style;
      for (const key of ["fill", "stroke"] as const)
        for (const b of $(key).querySelectorAll<HTMLButtonElement>("button")) b.ariaPressed = String(b.dataset.color === style[key]);
      for (const [id, key] of sliders) {
        const input = $<HTMLInputElement>(id);
        if (document.activeElement !== input || id !== "font-size") input.value = String(Math.round(style[key] as number));
      }
      const kind = one?.kind ?? editor.tool;
      $("radius-row").hidden = kind !== "rect";
      $("size-row").hidden = kind !== "text";
      $("actions").hidden = !editor.selection.size;
      $("style").hidden = !!editor.past || (!one && (editor.tool === "select" || editor.tool === "hand"));
      $("tools").hidden = !!editor.past;
      $("undo").disabled = !edit.canUndo || !!editor.past;
      $("redo").disabled = !edit.canRedo || !!editor.past;
      $("zoom-fit").textContent = `${Math.round(editor.camera.zoom * 100)}%`;
      $("status").textContent = `${scene.order.length.toLocaleString("en")} shapes · ${doc.log.size.toLocaleString("en")} changes · ${renderer?.name ?? ""}`;
    });
  }
  editor.onState = showState;

  function showPeople(): void {
    editor.others = [...network!.others.values()];
    $("people").replaceChildren(...[me, ...editor.others].slice(0, 6).map((p) => {
      const i = document.createElement("i");
      i.textContent = p.name.replace(/^Guest /, "").slice(0, 1);
      i.title = p === me ? `${p.name} (you)` : p.name;
      i.style.background = p.color;
      return i;
    }));
    $("online").ariaPressed = String(network!.online);
    $("online").textContent = !network!.online ? "Offline" : network!.relay === "connecting" ? "Connecting" : "Online";
    invalidate();
  }
  network.onPresence = showPeople;
  showPeople();
  showState();

  // ---- Time travel ----

  let travel: History | null = null;
  let playing = 0;
  const time = $<HTMLInputElement>("time");
  function show(position: number): void {
    editor.past = travel!.seek(position);
    everything = true;
    time.value = String(travel!.position);
    const op = travel!.ops[travel!.position - 1];
    $("when").textContent = op ? new Date(op.t).toLocaleString("en", { dateStyle: "medium", timeStyle: "medium" }) : "Empty board";
    invalidate();
    showState();
  }
  function pause(): void {
    cancelAnimationFrame(playing);
    playing = 0;
    $("play").textContent = "Play";
  }
  function closeHistory(): void {
    pause();
    travel = null;
    editor.past = null;
    everything = true;
    $("history").hidden = true;
    invalidate();
    showState();
  }
  $("history-open").onclick = () => {
    if (travel) return closeHistory();
    editor.setTool("select");
    editor.select([]);
    travel = new History(doc);
    time.max = String(travel.ops.length);
    $("history").hidden = false;
    show(travel.ops.length);
  };
  $("history-close").onclick = closeHistory;
  time.oninput = () => { pause(); show(Number(time.value)); };
  $("play").onclick = () => {
    if (playing) return pause();
    const total = travel!.ops.length;
    const from = travel!.position >= total ? 0 : travel!.position;
    const speed = total / Math.min(12_000, Math.max(3000, total * 60));
    const begun = performance.now();
    $("play").textContent = "Pause";
    const tick = () => {
      const position = Math.floor(from + (performance.now() - begun) * speed);
      show(position);
      if (position >= total) pause();
      else playing = requestAnimationFrame(tick);
    };
    playing = requestAnimationFrame(tick);
  };
  $("restore").onclick = () => {
    const { set, text } = restore(doc, editor.past!);
    closeHistory();
    edit.begin();
    if (set.length) edit.set(set);
    for (const [id, value] of text) edit.text(id, value);
    edit.end();
    toast(set.length || text.length ? "Version restored. Undo brings the newer one back." : "That is already the current version.");
  };

  // ---- Measurement: ?bench=100000 ----

  async function runBenchmark(): Promise<void> {
    const cpu: number[] = [], gpu: number[] = [], intervals: number[] = [];
    const base = { ...editor.camera };
    const nextFrame = () => new Promise<number>((r) => requestAnimationFrame(r));
    const [w, h] = [host.clientWidth, host.clientHeight];
    await nextFrame();
    let last = await nextFrame();
    for (let i = 0; i < 240; i++) {
      // Zooms from the whole board into its middle while panning.
      const zoom = base.zoom * 2 ** (3 * (0.5 - 0.5 * Math.cos((i / 240) * 2 * Math.PI)));
      const cx = base.x + w / 2 / base.zoom + Math.sin(i / 20) * 200, cy = base.y + h / 2 / base.zoom;
      editor.camera = { zoom, x: cx - w / 2 / zoom, y: cy - h / 2 / zoom };
      const begun = performance.now();
      paint();
      cpu.push(performance.now() - begun);
      const now = await nextFrame();
      intervals.push(now - last);
      last = now;
    }
    for (let i = 0; i < 60; i++) {
      const begun = performance.now();
      paint();
      await renderer.finish();
      gpu.push(performance.now() - begun);
    }
    const id = scene.order[Math.floor(scene.order.length / 2)]!;
    const time = (fn: () => void) => { const t = performance.now(); fn(); return performance.now() - t; };
    const at = (list: number[], p: number) => +list.sort((a, b) => a - b)[Math.floor(list.length * p)]!.toFixed(2);
    const result = {
      shapes: scene.order.length, renderer: renderer.name, canvas: `${canvas.width}x${canvas.height}`,
      frameIntervalMedian: at(intervals, 0.5), frameIntervalP95: at(intervals, 0.95),
      cpuPerFrameMedian: at(cpu, 0.5), drawToGpuFinishedMedian: at(gpu, 0.5),
      moveOneShape: at(Array.from({ length: 50 }, (_, i) => time(() => { doc.set([[id, { x: i }]]); scene.sync(doc, [id]); })), 0.5),
      rebuildScene: at(Array.from({ length: 5 }, () => time(() => scene.sync(doc))), 0.5),
      replayHistory: at([time(() => new History(doc).seek(Infinity))], 0),
    };
    Object.assign(globalThis, { benchResult: result });
    const pre = document.createElement("pre");
    pre.className = "bar";
    pre.style.cssText = "top:70px;left:70px;margin:0;padding:16px";
    pre.textContent = `Times in milliseconds\n${JSON.stringify(result, null, 2)}`;
    app.append(pre);
  }
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;
function toast(message: string, ms = 3500): void {
  $("toast").textContent = message;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("toast").hidden = true), ms);
}
