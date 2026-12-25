// RoomDO — one Durable Object per room.
//
// Single writer for the room's messages (all inserts go through here), and
// the fan-out point for WebSocket clients using the hibernation API, so the
// object can sleep between messages without dropping connections.

import { DurableObject } from "cloudflare:workers";
import { extractMentions } from "./lib";

interface ChatMessage {
  id: number;
  room_id: string;
  seq: number | null;
  author_type: string;
  author: string;
  body: string;
  thread_root_id: string | null;
  attachments_json: string;
  created_at: string;
}

export interface PostedMessage {
  message: ChatMessage;
  mentions: string[];
}

export class RoomDO extends DurableObject<Env> {
  /** Append a message to the room (D1 is the durable store), fan out to live
   * WebSocket clients, and return any @agent mentions for the caller to act
   * on. All writes for a room go through this single-writer RPC. */
  async post(
    authorType: ChatMessage["author_type"],
    author: string,
    body: string,
    extra: { threadRootId?: string | null; attachmentsJson?: string } = {},
  ): Promise<PostedMessage> {
    const roomId = this.ctx.id.name;
    if (!roomId) throw new Error("RoomDO must be addressed by name (the room id)");
    const seq = await this.nextSeq();
    const result = await this.env.DB.prepare(
      "INSERT INTO messages (room_id, seq, author_type, author, body, thread_root_id, attachments_json) " +
        "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) " +
        "RETURNING id, room_id, seq, author_type, author, body, thread_root_id, attachments_json, created_at",
    )
      .bind(roomId, seq, authorType, author, body, extra.threadRootId ?? null, extra.attachmentsJson ?? "[]")
      .first<ChatMessage>();
    if (!result) throw new Error("message insert returned no row");

    const mentions = extractMentions(body);
    this.broadcast({ type: "message", message: result });
    return { message: result, mentions };
  }

  /** Per-room monotonic sequence. Persisted in DO storage before use so a
   * crash can never reuse one (gaps are fine; Console only needs monotonic). */
  private async nextSeq(): Promise<number> {
    const roomId = this.ctx.id.name;
    if (!roomId) throw new Error("RoomDO must be addressed by name (the room id)");
    const current = await this.ctx.storage.get<number>("seq");
    if (current !== undefined) {
      await this.ctx.storage.put("seq", current + 1);
      return current + 1;
    }
    const row = await this.env.DB.prepare("SELECT MAX(seq) AS s FROM messages WHERE room_id = ?1")
      .bind(roomId)
      .first<{ s: number | null }>();
    const next = (row?.s ?? 0) + 1;
    await this.ctx.storage.put("seq", next);
    return next;
  }

  /** WebSocket upgrade. Clients then receive { type: "message", message } events. */
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return Response.json({ error: "websocket upgrade required" }, { status: 426 });
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  // ── Hibernation-aware WebSocket handlers ────────────────────────────────────

  override async webSocketMessage(_ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    // Client-sent frames are pings for now; posting goes through the HTTP API
    // so every message keeps the single-writer path and mention handling.
    const text = typeof raw === "string" ? raw : "";
    if (text.length <= 128) _ws.send(JSON.stringify({ type: "pong" }));
  }

  override async webSocketClose(): Promise<void> {
    // Hibernation API removes the socket automatically; nothing to clean up.
  }

  private broadcast(event: unknown): void {
    const payload = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {
        // A closing socket must not break the fan-out for everyone else.
      }
    }
  }
}
