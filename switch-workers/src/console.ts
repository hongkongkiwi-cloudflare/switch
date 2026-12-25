// Switch Console compatibility — the /chats gateway contract subset.
//
// Responses here are built by `buildChatMessage` / `buildChatSummary` /
// `buildUserInfo`, which the contract tests parse with upstream's own zod
// schemas (switch-client). If those parse, Console accepts the answers.
//
// This module deliberately imports nothing from `cloudflare:workers` so the
// builders stay unit-testable outside workerd.

import { runAgent } from "./agents";
import { bearerToken, secretsEqual } from "./lib";
import { dispatchNewMessage } from "./agents";
import { handleTier2 } from "./tier2";
import { managerName, passwordMatches } from "./admin";
import { notifyChange } from "./changes";
import { newId } from "./admin";

// ── Response builders (the tested surface) ───────────────────────────────────

export interface MessageRow {
  id: number;
  room_id: string;
  seq: number | null;
  author_type: string;
  author: string;
  body: string;
  thread_root_id?: string | null;
  attachments_json?: string | null;
  created_at: string;
}

interface AttachmentMeta {
  id: string;
  name: string;
  mime: string;
  size: number;
}

export function buildChatMessage(row: MessageRow, baseUrl = ""): unknown {
  const kind = row.author_type === "agent" ? "agent" : row.author_type === "system" ? "system" : "human";
  let attachments: unknown[] = [];
  try {
    attachments = (JSON.parse(row.attachments_json ?? "[]") as AttachmentMeta[]).map((a) => ({
      uri: `${baseUrl}/chats/${row.room_id}/attachments/${a.id}`,
      filename: a.name,
      mimetype: a.mime,
      size: a.size,
      msgtype: a.mime.startsWith("image/") ? "m.image" : "m.file",
    }));
  } catch {
    attachments = [];
  }
  return {
    messageId: String(row.id),
    seq: row.seq ?? row.id,
    roomId: row.room_id,
    sentAt: new Date(row.created_at.replace(" ", "T") + "Z").toISOString(),
    sender: {
      clientId: row.author,
      name: row.author,
      kind,
      agentId: kind === "agent" ? `agent:${row.author}` : null,
      userId: kind === "human" ? `user:${row.author}` : null,
    },
    source: "api",
    body: row.body,
    format: null,
    threadRootId: row.thread_root_id ?? null,
    attachments,
    clientTxn: null,
  };
}

export interface AgentLike {
  name: string;
  provider?: string | null;
}

export function buildChatAgents(agents: AgentLike[]): unknown[] {
  return agents.map((agent) => ({
    id: `agent:${agent.name}`,
    name: agent.name,
    displayName: null,
    iconUrl: null,
    provider: agent.provider ?? null,
  }));
}

export interface RoomSummaryRow {
  id: string;
  name: string;
  created_at: string;
}

export function buildChatSummary(
  room: RoomSummaryRow,
  agents: AgentLike[],
  last: { seq: number; sent_at: string; preview: string; sender: string } | null,
  unreadCount: number,
  memberCount = 1,
): unknown {
  return {
    roomId: room.id,
    name: room.name,
    channelType: "channel_public",
    bridgeType: null,
    channelName: null,
    agents: buildChatAgents(agents),
    canManage: true,
    canAddMembers: true,
    ownsAgent: false,
    memberUserIds: ["user:manager"],
    memberCount,
    unreadCount,
    lastMessage: last
      ? {
          seq: last.seq,
          sentAt: new Date(last.sent_at.replace(" ", "T") + "Z").toISOString(),
          preview: last.preview.slice(0, 200),
          senderName: last.sender,
        }
      : null,
  };
}

export function buildUserInfo(email: string): Record<string, unknown> {
  return {
    id: "user:manager",
    name: email.split("@")[0] || "manager",
    email,
    role: "admin",
    created_at: "2026-01-01T00:00:00Z",
  };
}

// ── Sessions ─────────────────────────────────────────────────────────────────

export const COOKIE = "sw_session";

async function sessionKey(env: Env): Promise<string> {
  // Any stable secret works to sign session cookies; fall back to ADMIN_TOKEN.
  return env.SESSION_KEY ?? env.ADMIN_TOKEN ?? "";
}

export async function mintCookie(env: Env): Promise<string> {
  const exp = Date.now() + 30 * 24 * 3600 * 1000;
  const key = await sessionKey(env);
  const mac = await hmacHex(key, String(exp));
  return `${exp}.${mac}`;
}

async function cookieValid(env: Env, cookie: string | null): Promise<boolean> {
  if (!cookie) return false;
  const [expStr, mac] = cookie.split(".");
  const exp = Number(expStr);
  if (!expStr || !mac || !Number.isFinite(exp) || exp < Date.now()) return false;
  return secretsEqual(await hmacHex(await sessionKey(env), expStr), mac);
}

async function hmacHex(key: string, message: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(message));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function readCookie(request: Request): string | null {
  const header = request.headers.get("cookie") ?? "";
  const match = header.split(/;\s*/).find((part) => part.startsWith(`${COOKIE}=`));
  return match ? decodeURIComponent(match.slice(COOKIE.length + 1)) : null;
}

/** Console routes accept the session cookie or our ACCESS_TOKEN (for curl/tests). */
export async function consoleAuthorized(request: Request, env: Env, url: URL): Promise<boolean> {
  if (await cookieValid(env, readCookie(request))) return true;
  if (env.ACCESS_TOKEN) return secretsEqual(bearerToken(request, url), env.ACCESS_TOKEN);
  return false;
}

// ── Route handling ───────────────────────────────────────────────────────────

export async function handleConsole(request: Request, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  const url = new URL(request.url);
  // Console may talk to a /gateway-prefixed base; accept both.
  const path = url.pathname.replace(/^\/gateway(?=\/)/, "");
  const method = request.method;

  if (path === "/auth/login" && method === "POST") {
    const { email, password } = (await request.json()) as { email?: string; password?: string };
    const emailOk = env.CONSOLE_EMAIL ? await secretsEqual(email ?? "", env.CONSOLE_EMAIL) : false;
    const passwordOk = await passwordMatches(env, password ?? "");
    if (!emailOk || !passwordOk || !env.CONSOLE_EMAIL) {
      return Response.json({ error: "invalid credentials" }, { status: 401 });
    }
    const cookie = await mintCookie(env);
    const response = Response.json(buildUserInfo(env.CONSOLE_EMAIL));
    response.headers.append(
      "set-cookie",
      `${COOKIE}=${encodeURIComponent(cookie)}; HttpOnly; Secure; Path=/; Max-Age=${30 * 24 * 3600}; SameSite=Lax`,
    );
    return response;
  }

  if (path === "/auth/logout" && method === "POST") {
    const response = Response.json({ end_session_url: null, notice: null });
    response.headers.append("set-cookie", `${COOKIE}=; HttpOnly; Secure; Path=/; Max-Age=0; SameSite=Lax`);
    return response;
  }

  if (path === "/auth/me" && method === "GET") {
    if (!(await consoleAuthorized(request, env, url))) return Response.json({ error: "unauthorized" }, { status: 401 });
    return Response.json({ ...buildUserInfo(env.CONSOLE_EMAIL ?? "manager@example.com"), name: await managerName(env), has_password: true });
  }

  const needsAuth = !path.startsWith("/auth/");
  if (needsAuth && !(await consoleAuthorized(request, env, url))) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  if (path === "/chats/events" && method === "GET") {
    return chatsEventsStream(request, env);
  }

  if (path === "/chats" && method === "GET") {
    return Response.json({ chats: await listChats(env) });
  }

  // fetchChatMedia: serve an attachment's bytes by the URI a message carries.
  const mediaMatch = path.match(/^\/chats\/([^/]+)\/media$/);
  if (mediaMatch && method === "GET") {
    const uri = url.searchParams.get("uri") ?? "";
    const id = uri.split("/").filter(Boolean).pop() ?? "";
    if (!id) return Response.json({ error: "uri required" }, { status: 400 });
    const row = await env.DB.prepare("SELECT name, mime, bytes FROM attachments WHERE id = ?1 AND room_id = ?2")
      .bind(decodeURIComponent(id), mediaMatch[1])
      .first<{ name: string; mime: string; bytes: Uint8Array | number[] | ArrayBuffer }>();
    if (!row) return Response.json({ error: "media not found" }, { status: 404 });
    const bytes = row.bytes instanceof Uint8Array ? row.bytes : Array.isArray(row.bytes) ? Uint8Array.from(row.bytes) : new Uint8Array(row.bytes);
    return new Response(bytes, { headers: { "content-type": row.mime, "content-disposition": `inline; filename="${encodeURIComponent(row.name)}"` } });
  }

  // Room items: what a plug-in's store keeps for the room. Kept stores
  // (manifest `items.store === 'switch'`) are real rows here; an external
  // store's app is unreachable from this Worker, so its writes refuse.
  const itemsMatch = /^\/chats\/([^/]+)\/items$/.exec(path);
  if (itemsMatch && (method === "GET" || method === "POST")) {
    const roomId = decodeURIComponent(itemsMatch[1]);
    const room = await env.DB.prepare("SELECT id FROM rooms WHERE id = ?1").bind(roomId).first<{ id: string }>();
    if (!room) return Response.json({ error: "chat not found" }, { status: 404 });
    if (method === "GET") {
      return Response.json({ items: await roomItemRows(env, roomId) });
    }
    const input = (await request.json().catch(() => ({}))) as {
      plugin?: string;
      type?: string;
      title?: string;
      ref?: string;
      summary?: Record<string, unknown>;
    };
    if (!input.plugin || !input.type || !input.title) {
      return Response.json({ error: "plugin, type and title are required" }, { status: 400 });
    }
    const row = await env.DB.prepare("SELECT name, manifest_json FROM plugins WHERE slug = ?1")
      .bind(input.plugin)
      .first<{ name: string; manifest_json: string }>();
    if (!row) return Response.json({ error: "plug-in not installed" }, { status: 404 });
    let manifest: { items?: { baseUrl?: string; store?: string } } | null = null;
    try {
      manifest = JSON.parse(row.manifest_json);
    } catch {
      manifest = null;
    }
    if (!manifest?.items) {
      return Response.json({ error: "no_store", detail: `${row.name} keeps no items` }, { status: 422 });
    }
    if (manifest.items.store !== "switch") {
      return Response.json(
        { error: "store_unavailable", detail: `${row.name} keeps its items in its own app, which this server does not reach` },
        { status: 422 },
      );
    }
    const itemId = input.ref || newId();
    await env.DB.prepare(
      "INSERT INTO room_items (id, room_id, plugin_slug, type, ref, title, summary_json, revision) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1)",
    )
      .bind(itemId, roomId, input.plugin, input.type, input.ref ?? "", input.title, JSON.stringify(input.summary ?? {}))
      .run();
    void notifyChange(env, "rooms", roomId);
    const items = await roomItemRows(env, roomId);
    const made = items.find((i) => (i as { itemId?: string }).itemId === itemId) ?? items[0];
    return Response.json({ item: made }, { status: 201 });
  }
  const itemMatch = /^\/chats\/([^/]+)\/items\/([^/]+)$/.exec(path);
  if (itemMatch && method === "DELETE") {
    await env.DB.prepare("DELETE FROM room_items WHERE room_id = ?1 AND id = ?2")
      .bind(decodeURIComponent(itemMatch[1]), decodeURIComponent(itemMatch[2]))
      .run();
    void notifyChange(env, "rooms", decodeURIComponent(itemMatch[1]));
    return new Response(null, { status: 204 });
  }
  const itemPassMatch = /^\/chats\/([^/]+)\/items\/([^/]+)\/pass$/.exec(path);
  if (itemPassMatch && method === "POST") {
    return Response.json(
      { error: "no_plugin_app", detail: "the plug-in's app is not reachable from this server, so it cannot check an item pass" },
      { status: 422 },
    );
  }

  if (path === "/chats/agent-candidates" && method === "GET") {
    const { results } = await env.DB.prepare("SELECT id FROM agents WHERE active = 1").all<{ id: string }>();
    return Response.json({ agentIds: results.map((r) => r.id) });
  }

  const roomMatch = /^\/chats\/([^/]+)(\/messages|\/read|\/agents)?$/.exec(path);
  if (roomMatch) {
    const roomId = decodeURIComponent(roomMatch[1]);
    const room = await env.DB.prepare("SELECT id, name, created_at FROM rooms WHERE id = ?1")
      .bind(roomId)
      .first<{ id: string; name: string; created_at: string }>();
    if (!room) return Response.json({ error: "chat not found" }, { status: 404 });
    const suffix = roomMatch[2];

    if (!suffix && method === "GET") {
      return Response.json(await buildSummaryFor(env, room));
    }
    if (suffix === "/messages" && method === "GET") {
      return Response.json(await messagePage(env, room, url));
    }
    if (suffix === "/messages" && method === "POST") {
      const input = (await request.json()) as {
        body?: string;
        clientTxn?: string;
        threadRootId?: string | null;
        uploadIds?: string[];
        mentionAgentIds?: string[];
        mentionAgentId?: string;
      };
      if (!input.body?.trim()) return Response.json({ error: "body is required" }, { status: 400 });
      const attachmentsJson = await attachmentMetadata(env, room.id, input.uploadIds ?? []);
      const { message, mentions } = await roomStub(env, room.id).post(
        "user",
        (env.CONSOLE_EMAIL ?? "manager@example.com").split("@")[0],
        input.body.trim(),
        { threadRootId: input.threadRootId ?? null, attachmentsJson },
      );
      // Explicit @mentions from the composer add to any the body text names.
      const explicit = [...(input.mentionAgentIds ?? [])];
      if (input.mentionAgentId) explicit.push(input.mentionAgentId);
      const agentNames = await agentNamesForIds(env, explicit);
      const allMentions = [...new Set([...mentions, ...agentNames])];
      const author = (env.CONSOLE_EMAIL ?? "manager@example.com").split("@")[0];
      ctx.waitUntil(
        dispatchNewMessage(env, room.id, message, allMentions, "user", `${author}: ${message.body}`),
      );
      const response = Response.json({ messages: [buildChatMessage(message)] }, { status: 201 });
      return response;
    }
    if (suffix === "/read" && method === "PUT") {
      const { seq } = (await request.json()) as { seq?: number };
      if (typeof seq !== "number") return Response.json({ error: "seq required" }, { status: 400 });
      await env.DB.prepare(
        "INSERT INTO room_reads (room_id, read_seq) VALUES (?1, ?2) " +
          "ON CONFLICT (room_id) DO UPDATE SET read_seq = MAX(read_seq, excluded.read_seq)",
      )
        .bind(room.id, seq)
        .run();
      return Response.json({ ok: true });
    }
  }

  // Tier 2: rooms/groups/agent-directory/templates/skills and the session,
  // activity and management stubs. Chats routes above take precedence.
  const tier2 = await handleTier2(request, env, path);
  if (tier2) return tier2;

  // Startup probes Console may make before its features exist here: answer
  // with empty collections so the app renders instead of erroring.
  if (
    method === "GET" &&
    /^\/(workspace|management|templates|skills|connectors|plugins|resources|agent-directory|decision-routing)/.test(path)
  ) {
    return Response.json([]);
  }

  return null; // Not a Console route — let the main router try.
}

// ── Chat queries ─────────────────────────────────────────────────────────────

async function activeAgents(env: Env): Promise<AgentLike[]> {
  const { results } = await env.DB.prepare(
    "SELECT name, provider FROM agents WHERE active = 1 ORDER BY name",
  ).all<{ name: string; provider: string }>();
  return results;
}

/** Attachment rows for upload ids, as message metadata JSON. */
async function attachmentMetadata(env: Env, roomId: string, uploadIds: string[]): Promise<string> {
  if (uploadIds.length === 0) return "[]";
  const rows: AttachmentMeta[] = [];
  for (const uploadId of uploadIds) {
    const row = await env.DB.prepare("SELECT id, name, mime, size FROM attachments WHERE id = ?1 AND room_id = ?2")
      .bind(uploadId, roomId)
      .first<AttachmentMeta>();
    if (row) rows.push(row);
  }
  return JSON.stringify(rows);
}

async function agentNamesForIds(env: Env, agentIds: string[]): Promise<string[]> {
  if (agentIds.length === 0) return [];
  const names: string[] = [];
  for (const agentId of agentIds) {
    const id = agentId.startsWith("agent:") ? agentId.slice(6) : agentId;
    const row = await env.DB.prepare("SELECT name FROM agents WHERE id = ?1 OR name = ?1")
      .bind(id)
      .first<{ name: string }>();
    if (row) names.push(row.name);
  }
  return names;
}

async function listChats(env: Env): Promise<unknown[]> {
  const { results: rooms } = await env.DB.prepare(
    "SELECT id, name, created_at FROM rooms ORDER BY created_at",
  ).all<{ id: string; name: string; created_at: string }>();
  const chats: unknown[] = [];
  for (const room of rooms) {
    chats.push(await buildSummaryFor(env, room));
  }
  return chats;
}

export async function buildSummaryFor(
  env: Env,
  room: { id: string; name: string; created_at: string },
): Promise<unknown> {
  const last = await env.DB.prepare(
    "SELECT seq, created_at AS sent_at, body, author FROM messages " +
      "WHERE room_id = ?1 AND author_type != 'system' ORDER BY seq DESC LIMIT 1",
  )
    .bind(room.id)
    .first<{ seq: number; sent_at: string; body: string; author: string }>();
  const read = await env.DB.prepare("SELECT read_seq FROM room_reads WHERE room_id = ?1")
    .bind(room.id)
    .first<{ read_seq: number }>();
  const unread = await env.DB.prepare(
    "SELECT COUNT(*) AS c FROM messages WHERE room_id = ?1 AND seq > ?2 AND author_type = 'agent'",
  )
    .bind(room.id, read?.read_seq ?? 0)
    .first<{ c: number }>();
  return buildChatSummary(
    room,
    await activeAgents(env),
    last
      ? { seq: last.seq, sent_at: last.sent_at, preview: last.body, sender: last.author }
      : null,
    unread?.c ?? 0,
  );
}

async function messagePage(env: Env, room: { id: string }, url: URL): Promise<unknown> {
  const before = url.searchParams.get("before");
  const limit = Math.min(Number(url.searchParams.get("limit") ?? 50), 200);
  const head = await env.DB.prepare("SELECT MAX(seq) AS s FROM messages WHERE room_id = ?1")
    .bind(room.id)
    .first<{ s: number | null }>();
  const params: (string | number)[] = [room.id];
  let where = "room_id = ?1";
  if (before) {
    params.push(Number(before));
    where += ` AND seq < ?${params.length}`;
  }
  params.push(limit + 1);
  const { results } = await env.DB.prepare(
    `SELECT id, room_id, seq, author_type, author, body, thread_root_id, attachments_json, created_at FROM messages ` +
      `WHERE ${where} ORDER BY seq DESC LIMIT ?${params.length}`,
  )
    .bind(...params)
    .all<MessageRow>();
  const hasMore = results.length > limit;
  const page = hasMore ? results.slice(0, limit) : results;
  return {
    messages: page.reverse().map((r) => buildChatMessage(r)),
    headSeq: head?.s ?? 0,
    hasMore,
  };
}

// ── Mentions (Console sends can summon agents too) ───────────────────────────


// ── Room access for handlers above ───────────────────────────────────────────

function roomStub(env: Env, roomId: string): DurableObjectStub<import("./room").RoomDO> {
  return env.ROOMS.getByName(roomId);
}

type ItemRow = {
  id: string;
  room_id: string;
  plugin_slug: string;
  plugin_name: string | null;
  manifest_json: string | null;
  type: string;
  ref: string;
  title: string;
  summary_json: string;
  revision: number;
  updated_at: string;
};

function itemShape(row: ItemRow): unknown {
  let manifest: { items?: { baseUrl?: string; store?: string } } | null = null;
  try {
    manifest = row.manifest_json ? (JSON.parse(row.manifest_json) as { items?: { baseUrl?: string; store?: string } }) : null;
  } catch {
    manifest = null;
  }
  let summary: Record<string, unknown> = {};
  try {
    summary = row.summary_json ? (JSON.parse(row.summary_json) as Record<string, unknown>) : {};
  } catch {
    summary = {};
  }
  return {
    itemId: row.id,
    roomId: row.room_id,
    plugin: {
      slug: row.plugin_slug,
      name: row.plugin_name ?? row.plugin_slug,
      baseUrl: manifest?.items?.baseUrl ?? null,
      kept: manifest?.items?.store === "switch",
    },
    type: row.type,
    ref: row.ref,
    title: row.title,
    summary,
    revision: row.revision,
    updatedAt: row.updated_at.includes("T") ? row.updated_at : `${row.updated_at.replace(" ", "T")}Z`,
  };
}

async function roomItemRows(env: Env, roomId: string): Promise<unknown[]> {
  const { results } = await env.DB.prepare(
    "SELECT i.*, p.name AS plugin_name, p.manifest_json FROM room_items i " +
      "LEFT JOIN plugins p ON p.slug = i.plugin_slug WHERE i.room_id = ?1 ORDER BY i.created_at, i.id",
  )
    .bind(roomId)
    .all<ItemRow>();
  return results.map(itemShape);
}


// ── The SSE cursor stream ────────────────────────────────────────────────────

const POLL_MS = 1_500;
const PING_MS = 15_000;

export async function chatsEventsStream(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const after = new Map<string, number>();
  const raw = url.searchParams.get("after");
  if (raw) {
    for (const part of raw.split(",")) {
      const [roomId, seqStr] = part.split(":");
      const seq = Number(seqStr);
      if (roomId && Number.isFinite(seq)) after.set(roomId, seq);
    }
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      request.signal.addEventListener("abort", () => {
        closed = true;
      });
      const send = (event: string, data: unknown) => {
        if (!closed) controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };
      const ping = () => {
        if (!closed) controller.enqueue(encoder.encode(`: ping\n\n`));
      };

      try {
        const cursors = after;
        let lastPing = Date.now();
        send("ready", {});

        while (!closed && !request.signal.aborted) {
          const { results: rooms } = await env.DB.prepare(
            "SELECT id, name, created_at FROM rooms ORDER BY created_at",
          ).all<{ id: string; name: string; created_at: string }>();
          for (const room of rooms) {
            if (!cursors.has(room.id)) {
              cursors.set(room.id, 0);
              send("chat", await buildSummaryFor(env, room));
            }
            const cursor = cursors.get(room.id) ?? 0;
            const { results } = await env.DB.prepare(
              "SELECT id, room_id, seq, author_type, author, body, created_at FROM messages " +
                "WHERE room_id = ?1 AND seq > ?2 ORDER BY seq LIMIT 100",
            )
              .bind(room.id, cursor)
              .all<MessageRow>();
            for (const row of results) {
              send("message", buildChatMessage(row));
              cursors.set(room.id, row.seq ?? row.id);
            }
          }
          if (Date.now() - lastPing > PING_MS) {
            ping();
            lastPing = Date.now();
          }
          await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        }
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
