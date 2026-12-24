import type { Doc } from "../core/doc.ts";
import { parseMessage, Peer, type Message, type Presence } from "../core/sync.ts";

const EXPIRE_MS = 12_000;
const HEARTBEAT_MS = 4000;

/**
 * Connects a document to everyone else in the room, over two independent links: a BroadcastChannel to
 * other tabs of this browser (needs no server), and a WebSocket to the relay when there is one.
 * Receiving the same operation from both is harmless.
 */
export class Network {
  readonly others = new Map<string, Presence & { seen: number }>();
  online = true;
  relay: "none" | "connecting" | "connected" = "none";
  onPresence = () => {};
  #me: Presence;
  #channel: BroadcastChannel;
  #tabs: Peer;
  #socket: WebSocket | null = null;
  #server: Peer;
  #relayUrl: string | null;
  #retries = 0;
  #presenceTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(doc: Doc, room: string, me: Presence, relayUrl: string | null) {
    this.#me = me;
    this.#relayUrl = relayUrl;
    this.#channel = new BroadcastChannel(`driftboard:${room}`);
    this.#channel.onmessage = (e) => this.online && this.#receive(this.#tabs, e.data);
    this.#tabs = new Peer(doc, (m) => this.online && this.#channel.postMessage(m));
    this.#server = new Peer(doc, (m) => this.#toServer(m));
    doc.onChange((_, ops, local) => {
      if (!local) return;
      this.#tabs.push(ops);
      this.#server.push(ops);
    });
    this.#connect();
    this.#tabs.hello();
    setInterval(() => this.#heartbeat(), HEARTBEAT_MS);
    addEventListener("pagehide", () => this.#broadcast({ type: "leave", client: me.client }));
    addEventListener("pageshow", (e) => e.persisted && this.#tabs.hello());
  }

  setOnline(online: boolean): void {
    if (!online) this.#broadcast({ type: "leave", client: this.#me.client });
    this.online = online;
    if (online) {
      this.#tabs.hello();
      this.#connect();
      this.#broadcast({ type: "presence", presence: this.#me });
    } else {
      this.#socket?.close();
      this.others.clear();
    }
    this.onPresence();
  }

  setPresence(change: Partial<Presence>): void {
    Object.assign(this.#me, change);
    this.#presenceTimer ??= setTimeout(() => {
      this.#presenceTimer = undefined;
      this.#broadcast({ type: "presence", presence: this.#me });
    }, 40);
  }

  #heartbeat(): void {
    if (!this.online) return;
    this.#broadcast({ type: "presence", presence: this.#me });
    // Repairs anything a lossy moment left behind.
    this.#tabs.hello(false);
    const now = Date.now();
    let changed = false;
    for (const [id, p] of this.others) if (now - p.seen > EXPIRE_MS) changed = this.others.delete(id) || changed;
    if (changed) this.onPresence();
  }

  #broadcast(m: Message): void {
    if (this.online) this.#channel.postMessage(m);
    this.#toServer(m);
  }
  #toServer(m: Message): void {
    if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify(m));
  }

  #receive(peer: Peer, raw: unknown): void {
    const m = parseMessage(raw);
    if (!m) return;
    if (m.type === "presence") {
      if (m.presence.client === this.#me.client) return;
      const isNew = !this.others.has(m.presence.client);
      if (isNew && this.others.size >= 100) return;
      this.others.set(m.presence.client, { ...m.presence, seen: Date.now() });
      if (isNew) this.#broadcast({ type: "presence", presence: this.#me });
      this.onPresence();
    } else if (m.type === "leave") {
      if (this.others.delete(m.client)) this.onPresence();
    } else peer.receive(m);
  }

  #connect(): void {
    if (!this.#relayUrl || !this.online || this.#socket) return;
    this.relay = "connecting";
    const socket = (this.#socket = new WebSocket(this.#relayUrl));
    socket.onopen = () => {
      this.#retries = 0;
      this.relay = "connected";
      this.#server.hello();
      this.#broadcast({ type: "presence", presence: this.#me });
      this.onPresence();
    };
    socket.onmessage = (e) => this.online && this.#receive(this.#server, e.data);
    socket.onclose = () => {
      this.#socket = null;
      this.relay = "connecting";
      this.onPresence();
      if (!this.online) return;
      // Jitter keeps a room full of people from reconnecting in the same instant.
      setTimeout(() => this.#connect(), Math.min(15_000, 500 * 2 ** this.#retries++) * (0.5 + Math.random() / 2));
    };
  }
}
