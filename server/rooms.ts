import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { WebSocket } from "ws";
import { OpLog } from "../src/core/oplog.ts";
import { isOp, type Op } from "../src/core/ops.ts";
import { parseMessage, Peer } from "../src/core/sync.ts";

const MAX_ROOM_BYTES = 64 * 1024 * 1024;

/**
 * One board on the server. It stores and forwards operations without interpreting them: merging
 * happens in the clients, so the server is just another replica that is always online.
 */
class Room {
  readonly sockets = new Set<WebSocket>();
  #log = new OpLog();
  #file: string;
  #bytes = 0;
  #writes: Promise<void> = Promise.resolve();

  constructor(file: string) {
    this.#file = file;
  }
  async load(): Promise<this> {
    const data = await readFile(this.#file, "utf8").catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return "";
      throw err;
    });
    this.#bytes = data.length;
    for (const line of data.split("\n")) {
      try {
        const op: unknown = JSON.parse(line);
        if (isOp(op)) this.#log.append(op);
      } catch {
        // A crash can cut the last line short. Clients still have that operation and send it again.
      }
    }
    // Starts a new line in case the last one was cut.
    if (data && !data.endsWith("\n")) this.#write("\n");
    return this;
  }
  #write(data: string): void {
    this.#bytes += data.length;
    this.#writes = this.#writes.then(() => appendFile(this.#file, data)).catch((err) => console.error("could not save:", err));
  }
  settled(): Promise<void> {
    return this.#writes;
  }

  #receive(ops: Op[], from: WebSocket): boolean {
    if (this.#bytes > MAX_ROOM_BYTES) {
      from.close(1008, "this board is full");
      return false;
    }
    const fresh: Op[] = [];
    let gap = false;
    for (const op of ops) {
      if (this.#log.append(op)) fresh.push(op);
      else if (!this.#log.has(op)) gap = true;
    }
    if (fresh.length) {
      this.#write(fresh.map((op) => `${JSON.stringify(op)}\n`).join(""));
      this.#broadcast(JSON.stringify({ type: "ops", ops: fresh }), from);
    }
    return gap;
  }
  #broadcast(data: string, from: WebSocket): void {
    // Someone too slow to keep up is dropped; they catch up when they reconnect.
    for (const s of this.sockets) if (s !== from && s.readyState === s.OPEN) s.bufferedAmount > 16e6 ? s.terminate() : s.send(data);
  }

  join(socket: WebSocket, onEmpty: () => void): void {
    this.sockets.add(socket);
    let client = "";
    const peer = new Peer({
      version: () => this.#log.version(), since: (v) => this.#log.since(v), isBehind: (v) => this.#log.isBehind(v),
      receive: (ops) => this.#receive(ops, socket),
    }, (m) => socket.readyState === socket.OPEN && socket.send(JSON.stringify(m)));
    socket.on("message", (raw, binary) => {
      const m = binary ? null : parseMessage(String(raw));
      if (!m) return socket.close(1007, "malformed message");
      if (m.type === "presence" || m.type === "leave") {
        client = m.type === "presence" ? m.presence.client : "";
        this.#broadcast(JSON.stringify(m), socket);
      } else peer.receive(m);
    });
    socket.on("close", () => {
      this.sockets.delete(socket);
      if (client) this.#broadcast(JSON.stringify({ type: "leave", client }), socket);
      if (!this.sockets.size) onEmpty();
    });
  }
}

export class Rooms {
  #rooms = new Map<string, Promise<Room>>();
  #dir: string;

  constructor(dir: string) {
    this.#dir = dir;
  }
  async join(name: string, socket: WebSocket): Promise<void> {
    let opening = this.#rooms.get(name);
    if (!opening) {
      opening = mkdir(this.#dir, { recursive: true }).then(() => new Room(join(this.#dir, `room-${name}.ndjson`)).load());
      this.#rooms.set(name, opening);
      opening.catch(() => this.#rooms.delete(name));
    }
    const room = await opening;
    room.join(socket, async () => {
      // Unloads only after its writes, so opening it again cannot read a half-written file.
      await room.settled();
      if (!room.sockets.size && this.#rooms.get(name) === opening) this.#rooms.delete(name);
    });
    // It may have left while the file was being read.
    if (socket.readyState !== socket.OPEN) socket.emit("close");
  }
  async close(): Promise<void> {
    for (const room of await Promise.all(this.#rooms.values())) {
      for (const s of room.sockets) s.close(1001);
      await room.settled();
    }
  }
}
