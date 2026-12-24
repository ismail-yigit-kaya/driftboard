import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { extname, join, sep } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { Rooms } from "./rooms.ts";

const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png" };

/** The relay, plus the built client if there is one. */
export function createApp(options: { dataDir: string; distDir?: string }): { server: Server; close: () => Promise<void> } {
  // Read once at startup: requests can only ever name a file from this list.
  const files = new Map<string, Buffer>();
  const dist = options.distDir;
  if (dist && existsSync(dist))
    for (const f of readdirSync(dist, { recursive: true, withFileTypes: true }))
      if (f.isFile()) {
        const path = join(f.parentPath, f.name);
        files.set(path.slice(dist.length).split(sep).join("/"), readFileSync(path));
      }

  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const name = path === "/" ? "/index.html" : path;
    const file = files.get(name);
    if (!file) return void res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
    res.writeHead(200, {
      "content-type": TYPES[extname(name)] ?? "application/octet-stream",
      "cache-control": name.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
    }).end(file);
  });

  const rooms = new Rooms(options.dataDir);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  const alive = new WeakSet<WebSocket>();
  server.on("upgrade", (req, socket, head) => {
    const room = /^\/sync\/([a-z0-9]{1,64})$/.exec(req.url ?? "")?.[1];
    if (!room) return void socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
    wss.handleUpgrade(req, socket, head, (ws) => {
      alive.add(ws);
      ws.on("pong", () => alive.add(ws));
      ws.on("error", () => ws.terminate());
      // Messages sent before the board is loaded wait in the socket.
      ws.pause();
      rooms.join(room, ws).then(() => ws.resume(), (err) => {
        console.error(err);
        ws.close(1011);
      });
    });
  });
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!alive.delete(ws)) ws.terminate();
      else ws.ping();
    }
  }, 30_000);

  return {
    server,
    async close() {
      clearInterval(heartbeat);
      await rooms.close();
      for (const ws of wss.clients) ws.terminate();
      await new Promise((r) => server.close(r));
    },
  };
}
