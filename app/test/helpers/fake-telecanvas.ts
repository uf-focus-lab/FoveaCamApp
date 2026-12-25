// A TeleCanvas 0.2.0 server or page, as its peer contract describes it.

import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import type { WebSocketServer as Server, WebSocket as Socket } from "ws";
import { ConnectorEndpoint } from "@lib/connector/endpoint";
import { ConnectorError } from "@lib/connector/types";
import type { CanvasViewer } from "@lib/telecanvas-peer";
import { viewer } from "@src/components/telecanvas/preview/states";

const { WebSocketServer } = createRequire(import.meta.url)("ws") as { WebSocketServer: typeof Server };
const COMMANDS = ["describe", "show", "clear", "identify", "calibration"].map(name => ({ name, unavailable: null }));

export class FakeTeleCanvas {
  viewers: CanvasViewer[] = [viewer()];
  revision = 0;
  /** Every drawing that reached the canvas, by `show` or PUT. */
  readonly drawn: string[] = [];
  readonly calls: string[] = [];
  readonly puts: string[] = [];
  /** Hold every confirmation until `confirm()`. */
  holding = false;
  private waiting: (() => void)[] = [];
  private pending: { revision: number; reject(error: Error): void } | null = null;
  private readonly sockets = new Set<Socket>();
  private readonly watchers = new Set<() => void>();
  private readonly server;

  /** `legacy`: 0.1.0, which only takes PUT. */
  constructor(private readonly legacy = false, private readonly watchable = false) {
    this.server = createServer((request, response) => {
      if (request.method === "GET" && request.url === "/display" && !legacy) return void response.end(JSON.stringify(this.describe()));
      if (request.method !== "PUT") return void response.writeHead(404).end();
      let body = "";
      request.on("data", chunk => { body += chunk; }).on("end", () => { this.puts.push(body); this.draw(body); response.end(); });
    });
    const wss = new WebSocketServer({ noServer: true });
    this.server.on("upgrade", (request, socket, head) => {
      if (legacy || request.url !== "/connect") return void socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
      wss.handleUpgrade(request, socket, head, ws => this.serve(ws));
    });
  }

  async listen(port = 0): Promise<number> {
    await new Promise<void>(resolve => this.server.listen(port, "127.0.0.1", resolve));
    return (this.server.address() as AddressInfo).port;
  }

  stop(): Promise<void> {
    this.hangUp();
    return new Promise(resolve => { this.server.closeAllConnections(); this.server.close(() => resolve()); });
  }

  /** Tells the watchers; call it after changing `viewers`. */
  changed(): void { for (const tell of this.watchers) tell(); }

  hangUp(): void { for (const ws of this.sockets) ws.terminate(); }

  describe() {
    const visible = this.viewers.filter(v => v.visible);
    return { revision: this.revision, viewers: this.viewers, primary: (visible.find(v => v.calibrated) ?? visible[0])?.id ?? null };
  }

  /** The session on one socket, whichever side opened it. */
  serve(ws: Pick<Socket, "on" | "send" | "terminate">): void {
    this.sockets.add(ws as Socket);
    const send = (message: unknown) => ws.send(JSON.stringify(message));
    let showing = false;
    const endpoint = new ConnectorEndpoint(send, async ({ command, args }, { ack, progress, signal }) => {
      this.calls.push(command);
      if (command === "describe") { ack(); return this.describe(); }
      if (command === "watch" && this.watchable) {
        ack();
        const tell = () => progress(this.describe());
        this.watchers.add(tell);
        tell();
        return new Promise(resolve => signal.addEventListener("abort", () => { this.watchers.delete(tell); resolve(this.describe()); }));
      }
      if (command === "calibration") {
        const { viewer: id, pxPerMm } = args as { viewer: string; pxPerMm: number };
        this.viewers = this.viewers.map(v => v.id === id ? viewer({ ...v, calibrated: true, method: "client", pxPerMm }) : v);
        ack();
        this.changed();
        return { viewer: this.viewers.find(v => v.id === id) };
      }
      if (command !== "show") throw new ConnectorError("unknown_command", command);
      if (showing) throw new ConnectorError("busy", "show is running");
      if (!this.viewers.length) throw new ConnectorError("no_viewer", "No viewer is connected.");
      if (!this.viewers.some(v => v.visible)) throw new ConnectorError("not_presented", "Every viewer is hidden.");
      showing = true;
      ack();
      try { return await this.present((args as { svg: string }).svg); } finally { showing = false; }
    });
    ws.on("message", (data) => {
      const message = JSON.parse(String(data));
      if (!["hello", "commands"].includes(message.type) && message.id !== null) endpoint.receive(message);
    });
    ws.on("close", () => this.sockets.delete(ws as Socket));
    send({ type: "hello", name: "telecanvas", kind: "display" });
    send({ type: "commands", peer: "telecanvas", list: this.watchable ? [...COMMANDS, { name: "watch", unavailable: null }] : COMMANDS });
  }

  /** What a page that takes over the canvas does to a drawing still waiting. */
  draw(svg: string): number {
    this.drawn.push(svg);
    this.pending?.reject(new ConnectorError("superseded", "A newer drawing replaced it."));
    this.pending = null;
    this.revision++;
    this.changed();
    return this.revision;
  }

  private present(svg: string) {
    const revision = this.draw(svg);
    return new Promise((resolve, reject) => {
      this.pending = { revision, reject };
      const done = () => { this.pending = null; resolve({ revision, presented: this.viewers.map(v => v.id), ms: 12 }); };
      if (this.holding) this.waiting.push(done); else done();
    });
  }

  confirm(): void { this.waiting.splice(0).forEach(done => done()); }
}
