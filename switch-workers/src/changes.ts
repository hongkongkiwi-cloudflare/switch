// The change socket Console watches (`/gateway/changes/ws`): one Durable
// Object holding every connected list, told about changes by the route
// handlers through `notifyChange`. Protocol the Console client speaks
// (`user-changes.ts`): the server says hello with the kinds it covers and a
// ping interval, sends `{event:'ping'}` frames the client answers with pong,
// and `{event:'changed', data:{changes:[{kind,id}]}}` notices that make the
// lists re-read. Sockets are in-memory: if this isolate goes away the client
// re-connects with back-off, and polls until hello arrives, so nothing goes
// stale either way.

export interface EnvWithChanges {
  CHANGES: { idFromName(name: string): DurableObjectId; get(id: DurableObjectId): DurableObjectStub };
}

/** Kinds this server pushes. The client only reads what hello says. */
export const CHANGE_KINDS = [
  "agents",
  "rooms",
  "skills",
  "templates",
  "plugins",
  "managed_agent",
  "machine",
  "messaging",
  "agent_secrets",
  "library",
  "workspace",
];

/** Tell every connected Console that `kind` (one row `id`, or all of it) changed. */
export async function notifyChange(
  env: EnvWithChanges,
  kind: string,
  id: string | null = null,
): Promise<void> {
  try {
    const stub = env.CHANGES.get(env.CHANGES.idFromName("changes"));
    // Fire and forget: a change notice must never fail the request that
    // caused it. One second is plenty for a same-datacenter DO hop.
    await stub.fetch("https://changes.internal/notify", {
      method: "POST",
      body: JSON.stringify({ kind, id }),
      signal: AbortSignal.timeout(1_000),
    });
  } catch {
    // Nobody is connected, or the DO is restarting: polling covers it.
  }
}

export class ChangesDO {
  private sockets: Set<WebSocket> = new Set();
  private pinger: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly ctx: { acceptWebSocket(ws: WebSocket): void },
    private readonly _env: Env,
  ) {}

  private startPinger(): void {
    if (this.pinger) return;
    this.pinger = setInterval(() => {
      for (const ws of this.sockets) {
        try {
          ws.send(JSON.stringify({ event: "ping" }));
        } catch {
          this.sockets.delete(ws);
        }
      }
      if (this.sockets.size === 0 && this.pinger) {
        clearInterval(this.pinger);
        this.pinger = null;
      }
    }, 20_000);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/notify") {
      const { kind, id } = (await request.json()) as { kind: string; id: string | null };
      const frame = JSON.stringify({
        event: "changed",
        data: { changes: [{ kind, id }] },
      });
      for (const ws of this.sockets) {
        try {
          ws.send(frame);
        } catch {
          this.sockets.delete(ws);
        }
      }
      return new Response("ok");
    }

    // WebSocket upgrade. Auth already happened in the main router.
    if (request.headers.get("upgrade") === "websocket") {
      const pair = new WebSocketPair();
      this.sockets.add(pair[1]);
      this.ctx.acceptWebSocket(pair[1]);
      pair[1].send(
        JSON.stringify({
          event: "hello",
          data: { kinds: CHANGE_KINDS, ping_interval_s: 20 },
        }),
      );
      this.startPinger();
      pair[1].addEventListener("close", () => this.sockets.delete(pair[1]));
      pair[1].addEventListener("error", () => this.sockets.delete(pair[1]));
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    return new Response("not found", { status: 404 });
  }
}
