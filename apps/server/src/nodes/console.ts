import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { asFsError } from "@ucch/node-link";
import type { NodeRegistry } from "./registry.js";

/**
 * The server console (plan10 C8): a shell on a node, in the browser.
 *
 * The admin route checks admin, the `exec` scope and a fresh step-up, then
 * mints a ticket here: 32 random bytes, good once, for 60 seconds, bound to
 * one node and one admin. The browser opens `/api/admin/nodes/console?ticket=`
 * with it; the socket is a login shell in the node's `/data`, as the
 * container's user. Frames in are JSON (`{t:"input",data}` or
 * `{t:"resize",cols,rows}`); frames out are the terminal's raw output.
 */

export const CONSOLE_PATH = "/api/admin/nodes/console";
const TICKET_TTL_MS = 60_000;

interface Ticket {
  nodeId: string;
  userId: string;
  expiresAt: number;
}

export interface ConsoleOpened {
  nodeId: string;
  userId: string;
  ptyId: string;
}

export class NodeConsoles {
  private readonly tickets = new Map<string, Ticket>();
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  private readonly open = new Set<WebSocket>();

  constructor(
    private readonly options: {
      registry: NodeRegistry;
      now?: () => number;
      /** Each console opened: the audit entry. */
      onOpen?: (opened: ConsoleOpened) => void;
    },
  ) {}

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  mint(nodeId: string, userId: string): { ticket: string; expiresInMs: number } {
    const now = this.now();
    for (const [k, t] of this.tickets) if (t.expiresAt <= now) this.tickets.delete(k);
    const ticket = randomBytes(32).toString("base64url");
    this.tickets.set(ticket, { nodeId, userId, expiresAt: now + TICKET_TTL_MS });
    return { ticket, expiresInMs: TICKET_TTL_MS };
  }

  /** Spends a ticket: the node and admin it was minted for, or null. */
  redeem(ticket: string): Ticket | null {
    const t = this.tickets.get(ticket);
    if (!t) return null;
    this.tickets.delete(ticket);
    return t.expiresAt > this.now() ? t : null;
  }

  handleUpgrade(request: IncomingMessage, socket: NodeJS.Socket & { destroy(): void; write(data: string): boolean }, head: Buffer): boolean {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname !== CONSOLE_PATH) return false;
    const ticket = this.redeem(url.searchParams.get("ticket") ?? "");
    if (!ticket) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return true;
    }
    const cols = Number(url.searchParams.get("cols")) || 100;
    const rows = Number(url.searchParams.get("rows")) || 30;
    this.wss.handleUpgrade(request, socket as never, head, (ws) => this.attach(ws, ticket, cols, rows));
    return true;
  }

  /** Bridges one browser socket and one pty on the node. */
  attach(ws: WebSocket, ticket: Ticket, cols: number, rows: number): void {
    const channel = this.options.registry.channel(ticket.nodeId);
    if (!channel) {
      ws.send("\r\nThis server is offline.\r\n");
      ws.close(1011, "offline");
      return;
    }
    this.open.add(ws);
    const ptyId = randomUUID();
    const call = channel.open(
      "pty.open",
      {
        ptyId,
        argv: ["/bin/sh", "-c", "if command -v bash >/dev/null 2>&1; then exec bash -l; else exec sh -l; fi"],
        cwd: ".",
        env: { TERM: "xterm-256color", COLORTERM: "truecolor" },
        cols: Math.min(1000, Math.max(1, cols)),
        rows: Math.min(1000, Math.max(1, rows)),
        console: true,
      },
      { deadlineMs: 0 },
    );
    call.input.end();
    this.options.onOpen?.({ nodeId: ticket.nodeId, userId: ticket.userId, ptyId });
    void (async () => {
      try {
        for await (const chunk of call.out) if (ws.readyState === ws.OPEN) ws.send(chunk.toString("utf8"));
      } catch {
        /* the result says why */
      }
    })();
    call.result.then(
      () => ws.close(1000, "exited"),
      (error: unknown) => {
        if (ws.readyState === ws.OPEN) ws.send(`\r\nThe console ended: ${(asFsError(error) as Error).message}\r\n`);
        ws.close(1011, "ended");
      },
    );
    ws.on("message", (raw) => {
      let frame: { t?: string; data?: unknown; cols?: unknown; rows?: unknown };
      try {
        frame = JSON.parse(raw.toString()) as typeof frame;
      } catch {
        return;
      }
      if (frame.t === "input" && typeof frame.data === "string") void channel.call("pty.input", { ptyId, data: frame.data }).catch(() => {});
      else if (frame.t === "resize" && typeof frame.cols === "number" && typeof frame.rows === "number") {
        const c = Math.min(1000, Math.max(1, Math.floor(frame.cols)));
        const r = Math.min(1000, Math.max(1, Math.floor(frame.rows)));
        void channel.call("pty.resize", { ptyId, cols: c, rows: r }).catch(() => {});
      }
    });
    ws.on("close", () => {
      this.open.delete(ws);
      void channel.call("pty.close", { ptyId }).catch(() => {});
    });
  }

  close(): void {
    for (const ws of this.open) ws.close(1001, "main shutting down");
    this.wss.close();
  }
}
