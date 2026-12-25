// Tier 2 route handlers: `/rooms`, `/room-groups`, `/agents`, `/templates`,
// `/skills`, plus the session/activity/management stubs Console probes. Each
// handler answers null when the path is not one of its routes so the next
// router can try.

import {
  buildRoomDetail,
  buildRoomGroup,
  buildRoomRole,
  buildRoomSummary,
  buildRouting,
  type AgentIdRow,
  type RoomRow2,
} from "./rooms2";
import { runAgent } from "./agents";
import type { AgentSpec } from "./agents";
import { buildChatMessage, type MessageRow } from "./console";
import { decideAgent } from "./decision";
import { nextCronRun } from "./cron";

type Handler = (request: Request, env: Env, url: URL, method: string, path: string) => Promise<Response | null>;

import { adminRoutes } from "./admin";
import { notifyChange } from "./changes";
import { resourceRoutes } from "./resources";

export async function handleTier2(request: Request, env: Env, strippedPath: string): Promise<Response | null> {
  const url = new URL(request.url);
  const method = request.method;
  const path = decodeURIComponent(strippedPath).replace(/\/+$/, "") || "/";
  for (const handler of [adminRoutes, resourceRoutes, roomsRoutes, roomGroupsRoutes, agentRoutes, templateRoutes, skillRoutes, runtimeRoutes, stubRoutes]) {
    const response = await (handler as Handler)(request, env, url, method, path);
    if (response) return response;
  }
  return null;
}

// ── Shared row loads ─────────────────────────────────────────────────────────

async function roomRow(env: Env, roomId: string): Promise<RoomRow2 | null> {
  return env.DB.prepare(
    "SELECT id, name, description, instructions, group_id, owner_id, archived, archived_at, " +
      "read_visibility, write_visibility, settings_json, created_at FROM rooms WHERE id = ?1",
  )
    .bind(roomId)
    .first<RoomRow2>();
}

/** The agents of a room: its explicit members, or every active agent when it has none. */
async function roomAgents(env: Env, roomId: string): Promise<AgentIdRow[]> {
  const joined = await env.DB.prepare(
    "SELECT a.id, a.name FROM room_agents ra JOIN agents a ON a.id = ra.agent_id " +
      "WHERE ra.room_id = ?1 AND a.active = 1 ORDER BY a.name",
  )
    .bind(roomId)
    .all<AgentIdRow>();
  if (joined.results.length > 0) return joined.results;
  const { results } = await env.DB.prepare(
    "SELECT id, name FROM agents WHERE active = 1 ORDER BY name",
  ).all<AgentIdRow>();
  return results;
}

async function roomRoles(
  env: Env,
  roomId: string,
): Promise<{ name: string; instructions: string; exclusive: number; held_by: string[] }[]> {
  const { results } = await env.DB.prepare(
    "SELECT name, instructions, exclusive FROM room_roles WHERE room_id = ?1 ORDER BY name",
  )
    .bind(roomId)
    .all<{ name: string; instructions: string; exclusive: number }>();
  return results.map((r) => ({ ...r, held_by: [] }));
}

async function roomDetailResponse(env: Env, roomId: string): Promise<Response | null> {
  const room = await roomRow(env, roomId);
  if (!room) return Response.json({ error: "room not found" }, { status: 404 });
  const agents = await roomAgents(env, roomId);
  return Response.json(buildRoomDetail(room, agents, await roomRoles(env, roomId)));
}

function summarizeRoom(
  room: RoomRow2,
  agentCount: number,
  groupName: string | null,
  lastMessageAt: string | null,
): unknown {
  return buildRoomSummary(room, agentCount, groupName, lastMessageAt);
}

async function saveSettings(env: Env, roomId: string, patch: Record<string, unknown>): Promise<void> {
  const room = await roomRow(env, roomId);
  if (!room) return;
  const next = { ...(JSON.parse(room.settings_json || "{}") as Record<string, unknown>), ...patch };
  await env.DB.prepare("UPDATE rooms SET settings_json = ?1 WHERE id = ?2")
    .bind(JSON.stringify(next), roomId)
    .run();
}

function id(): string {
  return crypto.randomUUID();
}

// ── /rooms ───────────────────────────────────────────────────────────────────

const roomsRoutes: Handler = async (request, env, url, method, path) => {
  if (path === "/rooms/agent-candidates" && method === "GET") {
    const { results } = await env.DB.prepare("SELECT id FROM agents WHERE active = 1").all<{ id: string }>();
    return Response.json({ agent_ids: results.map((r) => r.id) });
  }

  if (path === "/rooms" && method === "GET") {
    const includeArchived = url.searchParams.get("include_archived") === "true";
    const search = (url.searchParams.get("search") ?? "").toLowerCase();
    const { results } = await env.DB.prepare(
      "SELECT * FROM rooms ORDER BY created_at",
    ).all<RoomRow2>();
    const { results: groups } = await env.DB.prepare("SELECT id, name FROM room_groups").all<{ id: string; name: string }>();
    const groupNames = new Map(groups.map((g) => [g.id, g.name]));
    const rows: unknown[] = [];
    for (const room of results) {
      if (room.archived === 1 && !includeArchived) continue;
      if (search && !room.name.toLowerCase().includes(search)) continue;
      const count = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM room_agents WHERE room_id = ?1",
      )
        .bind(room.id)
        .first<{ n: number }>();
      const membership = (count?.n ?? 0) > 0 ? count!.n : (await roomAgents(env, room.id)).length;
      const last = await env.DB.prepare(
        "SELECT MAX(created_at) AS at FROM messages WHERE room_id = ?1",
      )
        .bind(room.id)
        .first<{ at: string | null }>();
      rows.push(
        summarizeRoom(room, membership, groupNames.get(room.group_id ?? "") ?? null, last?.at ?? null),
      );
    }
    return Response.json(rows);
  }

  if (path === "/rooms" && method === "POST") {
    const body = (await request.json()) as {
      name?: string;
      description?: string;
      instructions?: string | null;
      agent_ids?: string[];
      group_id?: string | null;
      read_visibility?: string;
    };
    if (!body.name || !/^[^\s/]{1,64}$/.test(body.name)) {
      return Response.json({ error: "name must be 1-64 chars, no spaces" }, { status: 400 });
    }
    const roomId = id();
    try {
      await env.DB.prepare(
        "INSERT INTO rooms (id, name, description, instructions, group_id, owner_id, read_visibility, write_visibility) " +
          "VALUES (?1, ?2, ?3, ?4, ?5, 'user:manager', ?6, ?6)",
      )
        .bind(
          roomId,
          body.name,
          body.description ?? "",
          body.instructions ?? null,
          body.group_id ?? null,
          body.read_visibility ?? "public",
        )
        .run();
    } catch {
      return Response.json({ error: "room name already exists" }, { status: 409 });
    }
    for (const agentId of body.agent_ids ?? []) {
      await env.DB.prepare("INSERT OR IGNORE INTO room_agents (room_id, agent_id) VALUES (?1, ?2)")
        .bind(roomId, agentId)
        .run();
    }
    void notifyChange(env, "rooms", roomId);
    await env.DB.prepare(
      "INSERT INTO messages (room_id, author_type, author, body) VALUES (?1, 'system', 'switch', ?2)",
    )
      .bind(roomId, `Room "${body.name}" created.`)
      .run();
    return Response.json((await roomDetailJson(env, roomId)) ?? { id: roomId }, { status: 201 });
  }

  const roomMatch =
    /^\/rooms\/([^/]+)((\/agents\/[^/]+)(\/settings)?|(\/sync-name))?$/.exec(path);
  if (roomMatch) {
    const roomId = roomMatch[1];
    const room = await roomRow(env, roomId);
    if (!room) return Response.json({ error: "room not found" }, { status: 404 });
    const agentSegment = roomMatch[3]; // "/agents/<id>" or undefined
    const isSettings = roomMatch[4] === "/settings";
    const isSyncName = roomMatch[5] === "/sync-name";

    if (!agentSegment) {
      if (method === "GET") return Response.json(await roomDetailJson(env, roomId));
      if (isSyncName && method === "POST") {
        return Response.json(await roomDetailJson(env, roomId));
      }
      if (method === "PATCH") {
        const body = (await request.json()) as Record<string, unknown>;
        const sets: string[] = [];
        const binds: unknown[] = [];
        const columns: Record<string, string> = {
          name: "name",
          description: "description",
          instructions: "instructions",
          group_id: "group_id",
          read_visibility: "read_visibility",
          write_visibility: "write_visibility",
        };
        for (const [key, column] of Object.entries(columns)) {
          if (key in body) {
            sets.push(`${column} = ?${binds.length + 1}`);
            binds.push(body[key] ?? null);
          }
        }
        if (sets.length > 0) {
          binds.push(roomId);
          await env.DB.prepare(`UPDATE rooms SET ${sets.join(", ")} WHERE id = ?${binds.length}`)
            .bind(...binds)
            .run();
        }
        return Response.json(await roomDetailJson(env, roomId));
      }
      if (method === "DELETE") {
        await env.DB.batch([
          env.DB.prepare("DELETE FROM messages WHERE room_id = ?1").bind(roomId),
          env.DB.prepare("DELETE FROM room_links WHERE room_id = ?1").bind(roomId),
          env.DB.prepare("DELETE FROM room_agents WHERE room_id = ?1").bind(roomId),
          env.DB.prepare("DELETE FROM room_roles WHERE room_id = ?1").bind(roomId),
          env.DB.prepare("DELETE FROM room_skills WHERE room_id = ?1").bind(roomId),
          env.DB.prepare("DELETE FROM rooms WHERE id = ?1").bind(roomId),
        ]);
        return Response.json({ ok: true });
      }
    }

    // /rooms/:id/agents...
    if (agentSegment && !isSettings && method === "POST") {
      const body = (await request.json()) as { agent_ids?: string[] };
      for (const agentId of body.agent_ids ?? []) {
        await env.DB.prepare("INSERT OR IGNORE INTO room_agents (room_id, agent_id) VALUES (?1, ?2)")
          .bind(roomId, agentId)
          .run();
      }
      return Response.json(await roomDetailJson(env, roomId));
    }
    if (agentSegment && !isSettings && method === "DELETE") {
      const agentId = agentSegment.split("/")[2];
      await env.DB.prepare("DELETE FROM room_agents WHERE room_id = ?1 AND agent_id = ?2")
        .bind(roomId, agentId)
        .run();
      return Response.json(await roomDetailJson(env, roomId));
    }
    if (isSettings && method === "PUT") {
      const agentId = agentSegment!.split("/")[2];
      const body = (await request.json()) as Record<string, unknown>;
      const room2 = room!;
      const current = (JSON.parse(room2.settings_json || "{}") as Record<string, unknown>)
        .agent_room_settings as Record<string, unknown> | undefined;
      const merged = { ...(current ?? {}), [agentId]: body };
      await saveSettings(env, roomId, { agent_room_settings: merged });
      return Response.json(await roomDetailJson(env, roomId));
    }
  }

  // Roles: /rooms/:id/roles and /rooms/:id/roles/:name
  const rolesMatch = /^\/rooms\/([^/]+)\/roles(?:\/([^/]+))?$/.exec(path);
  if (rolesMatch) {
    const roomId = rolesMatch[1];
    const roleName = rolesMatch[2];
    if (!(await roomRow(env, roomId))) return Response.json({ error: "room not found" }, { status: 404 });
    if (!roleName && method === "GET") {
      return Response.json(
        (await roomRoles(env, roomId)).map((r) => buildRoomRole(r, r.held_by)),
      );
    }
    if (!roleName && method === "POST") {
      const body = (await request.json()) as { name: string; instructions: string; exclusive?: boolean };
      await env.DB.prepare(
        "INSERT INTO room_roles (room_id, name, instructions, exclusive) VALUES (?1, ?2, ?3, ?4) " +
          "ON CONFLICT (room_id, name) DO UPDATE SET instructions = excluded.instructions, exclusive = excluded.exclusive",
      )
        .bind(roomId, body.name, body.instructions ?? "", body.exclusive ? 1 : 0)
        .run();
      return Response.json((await roomRoles(env, roomId)).map((r) => buildRoomRole(r, r.held_by)));
    }
    if (roleName && method === "PATCH") {
      const body = (await request.json()) as { instructions?: string; exclusive?: boolean };
      await env.DB.prepare("UPDATE room_roles SET instructions = ?1, exclusive = ?2 WHERE room_id = ?3 AND name = ?4")
        .bind(body.instructions ?? "", body.exclusive ? 1 : 0, roomId, roleName)
        .run();
      return Response.json((await roomRoles(env, roomId)).map((r) => buildRoomRole(r, r.held_by)));
    }
    if (roleName && method === "DELETE") {
      await env.DB.prepare("DELETE FROM room_roles WHERE room_id = ?1 AND name = ?2")
        .bind(roomId, roleName)
        .run();
      return Response.json((await roomRoles(env, roomId)).map((r) => buildRoomRole(r, r.held_by)));
    }
  }

  // Routing: /rooms/:id/routing (GET reads, PUT writes the mode).
  if (/^\/rooms\/[^/]+\/routing$/.test(path) && (method === "GET" || method === "PUT")) {
    const roomId = path.split("/")[2];
    const room = await roomRow(env, roomId);
    if (!room) return Response.json({ error: "room not found" }, { status: 404 });
    if (method === "PUT") {
      const body = (await request.json()) as { mode?: string; agent?: string | null };
      const patch: Record<string, unknown> = {};
      if (body.mode && body.mode !== "default") patch.routing_mode = body.mode;
      if ("agent" in body) patch.routing_agent_id = body.agent;
      await saveSettings(env, roomId, patch);
      const updated = await roomRow(env, roomId);
      if (!updated) return Response.json({ error: "room not found" }, { status: 404 });
      return Response.json(buildRouting(updated, await roomAgents(env, roomId)));
    }
    return Response.json(buildRouting(room, await roomAgents(env, roomId)));
  }

  // Group filing and archive: /rooms/:id/group, /rooms/:id/archive|unarchive
  if (/^\/rooms\/[^/]+\/group$/.test(path) && method === "PUT") {
    const roomId = path.split("/")[2];
    const body = (await request.json()) as { group_id: string | null };
    await env.DB.prepare("UPDATE rooms SET group_id = ?1 WHERE id = ?2").bind(body.group_id, roomId).run();
    return Response.json(await roomDetailJson(env, roomId));
  }
  const archiveMatch = /^\/rooms\/([^/]+)\/(archive|unarchive)$/.exec(path);
  if (archiveMatch && method === "POST") {
    const roomId = archiveMatch[1];
    const archiving = archiveMatch[2] === "archive";
    await env.DB.prepare("UPDATE rooms SET archived = ?1, archived_at = ?2 WHERE id = ?3")
      .bind(archiving ? 1 : 0, archiving ? new Date().toISOString() : null, roomId)
      .run();
    return Response.json(await roomDetailJson(env, roomId));
  }

  return null;
};

async function roomDetailJson(env: Env, roomId: string): Promise<unknown | null> {
  const room = await roomRow(env, roomId);
  if (!room) return null;
  const group = room.group_id
    ? await env.DB.prepare("SELECT name FROM room_groups WHERE id = ?1").bind(room.group_id)
        .first<{ name: string }>()
    : null;
  return buildRoomDetail(room, await roomAgents(env, roomId), await roomRoles(env, roomId), group?.name ?? null);
}

// ── /room-groups ─────────────────────────────────────────────────────────────

const roomGroupsRoutes: Handler = async (request, env, _url, method, path) => {
  if (path === "/room-groups" && method === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT g.*, (SELECT COUNT(*) FROM rooms r WHERE r.group_id = g.id) AS room_count " +
        "FROM room_groups g ORDER BY g.created_at",
    ).all<{ id: string; name: string; description: string | null; color: string | null; parent_group_id: string | null; created_at: string; room_count: number }>();
    return Response.json(results.map((g) => buildRoomGroup(g, g.room_count)));
  }
  if (path === "/room-groups" && method === "POST") {
    const body = (await request.json()) as { name: string; description?: string | null; color?: string | null; parent_group_id?: string | null };
    if (!body.name) return Response.json({ error: "name required" }, { status: 400 });
    const groupId = id();
    await env.DB.prepare(
      "INSERT INTO room_groups (id, name, description, color, parent_group_id) VALUES (?1, ?2, ?3, ?4, ?5)",
    )
      .bind(groupId, body.name, body.description ?? null, body.color ?? null, body.parent_group_id ?? null)
      .run();
    return Response.json(buildRoomGroup({ id: groupId, name: body.name, description: body.description ?? null, color: body.color ?? null, parent_group_id: body.parent_group_id ?? null, created_at: new Date().toISOString().replace("T", " ").slice(0, 19) }, 0), { status: 201 });
  }
  const groupMatch = /^\/room-groups\/([^/]+)(\/rooms)?$/.exec(path);
  if (groupMatch) {
    const groupId = groupMatch[1];
    const group = await env.DB.prepare("SELECT * FROM room_groups WHERE id = ?1").bind(groupId)
      .first<{ id: string; name: string; description: string | null; color: string | null; parent_group_id: string | null; created_at: string }>();
    if (!group) return Response.json({ error: "group not found" }, { status: 404 });
    if (!groupMatch[2] && method === "PATCH") {
      const body = (await request.json()) as Partial<{ name: string; description: string | null; color: string | null; parent_group_id: string | null }>;
      const name = body.name ?? group.name;
      const description = "description" in body ? body.description : group.description;
      const color = "color" in body ? body.color : group.color;
      const parent = "parent_group_id" in body ? body.parent_group_id : group.parent_group_id;
      await env.DB.prepare(
        "UPDATE room_groups SET name = ?1, description = ?2, color = ?3, parent_group_id = ?4 WHERE id = ?5",
      )
        .bind(name, description ?? null, color ?? null, parent ?? null, groupId)
        .run();
      return Response.json(
        buildRoomGroup({ ...group, name, description: description ?? null, color: color ?? null, parent_group_id: parent ?? null }, 0),
      );
    }
    if (!groupMatch[2] && method === "DELETE") {
      await env.DB.batch([
        env.DB.prepare("UPDATE rooms SET group_id = NULL WHERE group_id = ?1").bind(groupId),
        env.DB.prepare("DELETE FROM room_groups WHERE id = ?1").bind(groupId),
      ]);
      return Response.json({ ok: true });
    }
    if (groupMatch[2] && method === "PUT") {
      const body = (await request.json()) as { room_ids: string[] };
      let assigned = 0;
      for (const roomId of body.room_ids ?? []) {
        const result = await env.DB.prepare("UPDATE rooms SET group_id = ?1 WHERE id = ?2")
          .bind(groupId, roomId)
          .run();
        assigned += result.meta.changes ?? 0;
      }
      return Response.json({ assigned });
    }
  }
  return null;
};

// ── /agents (directory) ──────────────────────────────────────────────────────

interface AgentRow2 {
  id: string;
  name: string;
  provider: string;
  model: string | null;
  display_name: string | null;
  icon_url: string | null;
  description: string;
  active: number;
  created_at: string;
}

async function agentRow(env: Env, agentId: string): Promise<AgentRow2 | null> {
  return env.DB.prepare(
    "SELECT id, name, provider, model, display_name, icon_url, description, active, created_at FROM agents WHERE id = ?1 OR name = ?1",
  )
    .bind(agentId)
    .first<AgentRow2>();
}

/** The agent directory list row (`directoryAgentSchema`), all pages in one array. */
export function buildDirectoryAgent(agent: AgentRow2): unknown {
  return {
    id: agent.id,
    name: agent.name,
    display_name: agent.display_name ?? null,
    icon_url: agent.icon_url ?? null,
    description: agent.description ?? "",
    owner_id: "user:manager",
    owner_name: "manager",
    addressing_policy: { rules: [] },
  };
}

/** The agent list page row (`agentListEntrySchema`). */
export function buildAgentEntry(agent: AgentRow2): Record<string, unknown> {
  return {
    suspension: null,
    id: agent.id,
    name: agent.name,
    display_name: agent.display_name ?? null,
    icon_url: agent.icon_url ?? null,
    description: agent.description ?? "",
    connector_type: "workers",
    connection_model: agent.model ?? null,
    tool_count: 0,
    model_count: 1,
    owner_id: "user:manager",
    owner_name: "manager",
    oauth_client_id: null,
    created_at: agent.created_at,
    parent_agent_id: null,
    known_agent_type: null,
    known_agent_options: null,
    can_manage: true,
    can_rename: true,
    can_edit_options: true,
    can_transfer: false,
    can_delete: true,
    transfer_blocked_reason: null,
    status: agent.active === 1 ? "online" : "offline",
    device: null,
  };
}

/** One agent in full (`agentDetailSchema`). */
export function buildAgentDetail(agent: AgentRow2, rooms: { room_id: string; room_name: string; archived: number }[]): unknown {
  return {
    ...buildAgentEntry(agent),
    agent_type: "workers",
    integration_profile: {},
    tools: [],
    models: [{ name: agent.model ?? "workers-ai default", description: "Workers AI" }],
    rooms: rooms.map((r) => ({
      room_id: r.room_id,
      room_name: r.room_name,
      archived: r.archived === 1,
      status: "active",
      room_role: null,
    })),
    sessions: [],
    children: [],
    addressing_policy: { rules: [] },
    can_manage_agents: false,
    mid_turn_delivery: "queue",
    steers_mid_turn: false,
    can_change_manage_agents: false,
    can_grant_services: false,
    can_widen_addressing: false,
  };
}

const agentRoutes: Handler = async (request, env, _url, method, path) => {
  if (path === "/agents/known-types" && method === "GET") return Response.json([]);
  if (path === "/agents/icon-choices" && method === "GET") return Response.json({ choices: [] });

  if (path === "/agents" && method === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT id, name, provider, model, display_name, icon_url, description, active, created_at FROM agents ORDER BY name",
    ).all<AgentRow2>();
    return Response.json(results.map(buildAgentEntry));
  }

  if (path === "/agents" && method === "POST") {
    const body = (await request.json()) as {
      name: string;
      display_name?: string | null;
      description?: string;
      provider?: string;
      model?: string | null;
      instructions?: string | null;
    };
    if (!body.name) return Response.json({ error: "name required" }, { status: 400 });
    const agentId = id();
    try {
      await env.DB.prepare(
        "INSERT INTO agents (id, name, provider, model, instructions, display_name, icon_url, description) " +
          "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
      )
        .bind(
          agentId,
          body.name.toLowerCase(),
          body.provider ?? "workers-ai",
          body.model ?? null,
          body.instructions ?? "You are a helpful teammate in a shared room. Be concise.",
          body.display_name ?? null,
          null,
          body.description ?? "",
        )
        .run();
    } catch {
      return Response.json({ error: "agent name already exists" }, { status: 409 });
    }
    const agent = await agentRow(env, agentId);
    void notifyChange(env, "agents", agentId);
    void notifyChange(env, "managed_agent", agentId);
    return Response.json(buildAgentDetail(agent!, []), { status: 201 });
  }

  const agentMatch = /^\/agents\/([^/]+)(\/[a-z-]+)?$/.exec(path);
  if (agentMatch) {
    const agentId = agentMatch[1];
    const sub = agentMatch[2]; // undefined | "/name" | "/display-name" | ...
    const agent = await agentRow(env, agentId);
    if (!agent) return Response.json({ error: "agent not found" }, { status: 404 });

    if (!sub && method === "GET") {
      const { results } = await env.DB.prepare(
        "SELECT r.id AS room_id, r.name AS room_name, r.archived FROM rooms r " +
          "WHERE r.id IN (SELECT room_id FROM room_agents WHERE agent_id = ?1) " +
          "OR NOT EXISTS (SELECT 1 FROM room_agents ra WHERE ra.room_id = r.id) " +
          "ORDER BY r.created_at",
      )
        .bind(agent.id)
        .all<{ room_id: string; room_name: string; archived: number }>();
      return Response.json(buildAgentDetail(agent, results));
    }
    if (!sub && method === "PATCH") {
      const body = (await request.json()) as Record<string, unknown>;
      const sets: string[] = [];
      const binds: unknown[] = [];
      const columns: Record<string, string> = {
        display_name: "display_name",
        icon_url: "icon_url",
        description: "description",
        provider: "provider",
        model: "model",
        instructions: "instructions",
        active: "active",
      };
      for (const [key, column] of Object.entries(columns)) {
        if (key in body) {
          sets.push(`${column} = ?${binds.length + 1}`);
          binds.push(typeof body[key] === "boolean" ? (body[key] ? 1 : 0) : (body[key] ?? null));
        }
      }
      if (sets.length > 0) {
        binds.push(agent.id);
        await env.DB.prepare(`UPDATE agents SET ${sets.join(", ")} WHERE id = ?${binds.length}`)
          .bind(...binds)
          .run();
      }
      return Response.json(buildAgentDetail((await agentRow(env, agent.id))!, []));
    }
    if (!sub && method === "DELETE") {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM room_agents WHERE agent_id = ?1").bind(agent.id),
        env.DB.prepare("DELETE FROM agent_skills WHERE agent_id = ?1").bind(agent.id),
        env.DB.prepare("DELETE FROM agents WHERE id = ?1").bind(agent.id),
      ]);
      void notifyChange(env, "agents", agent.id);
      void notifyChange(env, "managed_agent", agent.id);
      return Response.json({ ok: true, bridge_cleanup_failures: [] });
    }

    // Sub-resources that only carry settings: accept and answer the agent.
    if (method === "PUT" && ["/name", "/display-name", "/description", "/icon", "/addressing-policy", "/mid-turn-delivery", "/can-manage-agents"].includes(sub)) {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      if (sub === "/name" && typeof body.name === "string") {
        const displayName = (body.display_name as string | null | undefined) ?? agent.display_name;
        await env.DB.prepare("UPDATE agents SET name = ?1, display_name = ?2 WHERE id = ?3")
          .bind(body.name.toLowerCase(), displayName ?? null, agent.id)
          .run();
      } else if (sub === "/display-name" && "display_name" in body) {
        await env.DB.prepare("UPDATE agents SET display_name = ?1 WHERE id = ?2")
          .bind((body.display_name as string | null) ?? null, agent.id)
          .run();
      } else if (sub === "/description" && typeof body.description === "string") {
        await env.DB.prepare("UPDATE agents SET description = ?1 WHERE id = ?2")
          .bind(body.description, agent.id)
          .run();
      } else if (sub === "/icon" && "icon_url" in body) {
        await env.DB.prepare("UPDATE agents SET icon_url = ?1 WHERE id = ?2")
          .bind(body.icon_url ?? null, agent.id)
          .run();
      }
      return Response.json(buildAgentDetail((await agentRow(env, agent.id))!, []));
    }
  }

  return null;
};

// ── /templates ───────────────────────────────────────────────────────────────

interface TemplateRow {
  id: string;
  name: string;
  description: string;
  kind: string;
  use_case: string | null;
  content: string;
  owner_id: string | null;
  read_visibility: string;
  write_visibility: string;
  version: number;
  run_count: number;
  last_run_at: string | null;
  created_at: string;
  updated_at: string;
}

function templateSummary(t: TemplateRow): Record<string, unknown> {
  return {
    id: t.id,
    owner_id: t.owner_id,
    owner_name: t.owner_id ? "manager" : null,
    owner_in_workspace: true,
    official: false,
    name: t.name,
    description: t.description,
    kind: t.kind,
    use_case: t.use_case,
    agent_count: null,
    room_count: null,
    read_visibility: t.read_visibility,
    write_visibility: t.write_visibility,
    can_edit: true,
    can_manage: true,
    run_blocked_reason: null,
    run_count: t.run_count,
    last_run_at: t.last_run_at,
    version: t.version,
    size_bytes: t.content.length,
    created_at: t.created_at,
    updated_at: t.updated_at,
  };
}

function templateDetail(t: TemplateRow): unknown {
  return { ...templateSummary(t), content: t.content };
}

const templateRoutes: Handler = async (request, env, url, method, path) => {
  if (path === "/templates/validate" && method === "POST") {
    return Response.json({ ok: true, blocked: false, errors: [], warnings: [] });
  }
  if (path === "/templates" && method === "GET") {
    const q = (url.searchParams.get("q") ?? "").toLowerCase();
    const kind = url.searchParams.get("kind");
    const { results } = await env.DB.prepare("SELECT * FROM templates ORDER BY updated_at DESC").all<TemplateRow>();
    return Response.json(
      results
        .filter((t) => (!q || t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q)))
        .filter((t) => (!kind || t.kind === kind))
        .map(templateSummary),
    );
  }
  if (path === "/templates" && method === "POST") {
    const body = (await request.json()) as {
      name: string;
      description: string;
      kind: string;
      content: string;
      use_case: string | null;
      read_visibility?: string;
      write_visibility?: string;
    };
    if (!body.name) return Response.json({ error: "name required" }, { status: 400 });
    const templateId = id();
    await env.DB.prepare(
      "INSERT INTO templates (id, name, description, kind, use_case, content, owner_id, read_visibility, write_visibility) " +
        "VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'user:manager', ?7, ?8)",
    )
      .bind(
        templateId,
        body.name,
        body.description ?? "",
        body.kind ?? "workspace",
        body.use_case ?? null,
        body.content ?? "",
        body.read_visibility ?? "private",
        body.write_visibility ?? "private",
      )
      .run();
    const row = await env.DB.prepare("SELECT * FROM templates WHERE id = ?1").bind(templateId).first<TemplateRow>();
    return Response.json(templateDetail(row!), { status: 201 });
  }
  if (path === "/templates/run" && method === "POST") {
    // Runs are applied documents; without an applier, answer the accepted id echo.
    return Response.json({ ok: true, run_id: id(), created_room_ids: [], created_agent_ids: [] });
  }
  const templateMatch = /^\/templates\/([^/]+)$/.exec(path);
  if (templateMatch) {
    const templateId = templateMatch[1];
    const row = await env.DB.prepare("SELECT * FROM templates WHERE id = ?1").bind(templateId).first<TemplateRow>();
    if (!row) return Response.json({ error: "template not found" }, { status: 404 });
    if (method === "GET") return Response.json(templateDetail(row));
    if (method === "PATCH") {
      const body = (await request.json()) as Partial<TemplateRow> & { use_case?: string | null };
      const name = body.name ?? row.name;
      const description = body.description ?? row.description;
      const kind = body.kind ?? row.kind;
      const useCase = "use_case" in body ? body.use_case : row.use_case;
      const content = body.content ?? row.content;
      await env.DB.prepare(
        "UPDATE templates SET name = ?1, description = ?2, kind = ?3, use_case = ?4, content = ?5, version = version + 1, " +
          "read_visibility = ?6, write_visibility = ?7, updated_at = datetime('now') WHERE id = ?8",
      )
        .bind(
          name,
          description,
          kind,
          useCase,
          content,
          body.read_visibility ?? row.read_visibility,
          body.write_visibility ?? row.write_visibility,
          templateId,
        )
        .run();
      const updated = await env.DB.prepare("SELECT * FROM templates WHERE id = ?1").bind(templateId).first<TemplateRow>();
      return Response.json(templateDetail(updated!));
    }
    if (method === "DELETE") {
      await env.DB.prepare("DELETE FROM templates WHERE id = ?1").bind(templateId).run();
      return Response.json({ deleted_id: templateId });
    }
  }
  return null;
};

// ── /skills ──────────────────────────────────────────────────────────────────

interface SkillRow {
  id: string;
  slug: string;
  title: string;
  description: string;
  content: string;
  files_json: string;
  owner_id: string;
  read_visibility: string;
  created_at: string;
  updated_at: string;
}

function skillSummary(s: SkillRow, attached: number, fileCount: number): Record<string, unknown> {
  return {
    id: s.id,
    slug: s.slug,
    title: s.title,
    description: s.description,
    owner_id: s.owner_id,
    owner_name: "manager",
    owner_in_workspace: true,
    read_visibility: s.read_visibility,
    can_edit: true,
    has_scripts: false,
    attached_agents_count: attached,
    others_agents_count: null,
    others_people_count: null,
    rooms_count: null,
    kept: null,
    file_count: fileCount,
    source_kind: null,
    imported_at: null,
    delivery_warning: null,
    created_at: s.created_at,
    updated_at: s.updated_at,
  };
}

function skillDetail(s: SkillRow, attached: { id: string; name: string }[], rooms: { id: string; name: string }[]): unknown {
  return {
    ...skillSummary(s, attached.length, Object.keys(JSON.parse(s.files_json || "{}") as Record<string, string>).length),
    content: s.content,
    files: JSON.parse(s.files_json || "{}") as Record<string, string>,
    attached_agents: attached.map((a) => ({ id: a.id, name: a.name, display_name: null })),
    rooms: rooms.map((r) => ({ id: r.id, name: r.name, bridge: null })),
  };
}

async function skillAttached(env: Env, skillId: string): Promise<{ id: string; name: string }[]> {
  const { results } = await env.DB.prepare(
    "SELECT a.id, a.name FROM agent_skills s JOIN agents a ON a.id = s.agent_id WHERE s.skill_id = ?1 ORDER BY a.name",
  )
    .bind(skillId)
    .all<{ id: string; name: string }>();
  return results;
}

async function skillRooms(env: Env, skillId: string): Promise<{ id: string; name: string }[]> {
  const { results } = await env.DB.prepare(
    "SELECT r.id, r.name FROM room_skills s JOIN rooms r ON r.id = s.room_id WHERE s.skill_id = ?1",
  )
    .bind(skillId)
    .all<{ id: string; name: string }>();
  return results;
}

const skillRoutes: Handler = async (request, env, url, method, path) => {
  if (path === "/skills/limits" && method === "GET") {
    return Response.json({ max_skills_per_agent: 50, max_file_bytes: 512 * 1024, max_files: 20 });
  }
  if (path === "/skills/sharing-setting" && method === "GET") {
    return Response.json({ enabled: true, impact: null });
  }
  if (path === "/skills/sharing-setting" && method === "PUT") {
    return Response.json({ enabled: true, impact: null });
  }
  if (path === "/skills/removal-notices" && method === "GET") return Response.json([]);
  if (path === "/skills/import" && method === "POST") {
    return Response.json({ ok: true, skill_id: null, errors: [], warnings: [] });
  }

  const attachMatch = /^\/(agents|rooms)\/([^/]+)\/(skills|room-skills)(?:\/([^/]+))?$/.exec(path);
  if (attachMatch) {
    const kind = attachMatch[1];
    const holderId = attachMatch[2];
    const skillId = attachMatch[4];
    const table = kind === "agents" ? "agent_skills" : "room_skills";
    const column = kind === "agents" ? "agent_id" : "room_id";
    if (!skillId && method === "GET") {
      const { results } = await env.DB.prepare(
        `SELECT s.* FROM skills s JOIN ${table} h ON h.skill_id = s.id WHERE h.${column} = ?1 ORDER BY s.title`,
      )
        .bind(holderId)
        .all<SkillRow>();
      const rows: unknown[] = [];
      for (const s of results) {
        rows.push(skillSummary(s, (await skillAttached(env, s.id)).length, Object.keys(JSON.parse(s.files_json || "{}") as Record<string, string>).length));
      }
      return Response.json(rows);
    }
    if (skillId && method === "POST") {
      await env.DB.prepare(`INSERT OR IGNORE INTO ${table} (${column}, skill_id) VALUES (?1, ?2)`)
        .bind(holderId, skillId)
        .run();
      return Response.json({ ok: true });
    }
    if (skillId && method === "DELETE") {
      await env.DB.prepare(`DELETE FROM ${table} WHERE ${column} = ?1 AND skill_id = ?2`)
        .bind(holderId, skillId)
        .run();
      return Response.json({ ok: true });
    }
  }

  if (path === "/skills" && method === "GET") {
    const { results } = await env.DB.prepare("SELECT * FROM skills ORDER BY updated_at DESC").all<SkillRow>();
    const rows: unknown[] = [];
    for (const s of results) rows.push(skillSummary(s, (await skillAttached(env, s.id)).length, Object.keys(JSON.parse(s.files_json || "{}") as Record<string, string>).length));
    return Response.json(rows);
  }
  if (path === "/skills" && method === "POST") {
    const body = (await request.json()) as {
      slug?: string;
      title: string;
      description?: string;
      content?: string;
      files?: Record<string, string>;
    };
    if (!body.title) return Response.json({ error: "title required" }, { status: 400 });
    const skillId = id();
    const slug = body.slug ?? (body.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || skillId);
    try {
      await env.DB.prepare(
        "INSERT INTO skills (id, slug, title, description, content, files_json, owner_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'user:manager')",
      )
        .bind(skillId, slug, body.title, body.description ?? "", body.content ?? "", JSON.stringify(body.files ?? {}))
        .run();
    } catch {
      return Response.json({ error: "slug already exists" }, { status: 409 });
    }
    const row = await env.DB.prepare("SELECT * FROM skills WHERE id = ?1").bind(skillId).first<SkillRow>();
    return Response.json(skillDetail(row!, [], []), { status: 201 });
  }
  const skillMatch = /^\/skills\/([^/]+)(\/([a-z-]+))?$/.exec(path);
  if (skillMatch && skillMatch[3] === "reimport" && method === "POST") {
    // Skills arrive here through the Console, not through a connector, so
    // there is nothing upstream to re-pull from.
    return Response.json(
      { error: "no_connector_runtime", detail: "this server has no connector runtime; create the skill again from its source" },
      { status: 422 },
    );
  }
  if (skillMatch && skillMatch[3] === "remove-from-workspace" && method === "POST") {
    const row = await env.DB.prepare("SELECT id, title FROM skills WHERE id = ?1 OR slug = ?1").bind(skillMatch[1]).first<{ id: string; title: string }>();
    if (!row) return Response.json({ error: "not found" }, { status: 404 });
    const agents = await env.DB.prepare("SELECT COUNT(*) AS n FROM agent_skills WHERE skill_id = ?1").bind(skillMatch[1]).first<{ n: number }>();
    const people = await env.DB.prepare("SELECT COUNT(*) AS n FROM room_skills WHERE skill_id = ?1").bind(skillMatch[1]).first<{ n: number }>();
    await env.DB.prepare("DELETE FROM agent_skills WHERE skill_id = ?1").bind(skillMatch[1]).run();
    await env.DB.prepare("DELETE FROM room_skills WHERE skill_id = ?1").bind(skillMatch[1]).run();
    await env.DB.prepare("DELETE FROM skills WHERE id = ?1").bind(skillMatch[1]).run();
    void notifyChange(env, "skills", skillMatch[1]);
    return Response.json({ agents_count: agents?.n ?? 0, people_count: people?.n ?? 0, source_deleted: true });
  }
  if (skillMatch) {
    const skillId = skillMatch[1];
    const sub = skillMatch[2];
    const row = await env.DB.prepare("SELECT * FROM skills WHERE id = ?1 OR slug = ?1").bind(skillId).first<SkillRow>();
    if (!row) return Response.json({ error: "skill not found" }, { status: 404 });
    if (!sub && method === "GET") {
      return Response.json(skillDetail(row, await skillAttached(env, row.id), await skillRooms(env, row.id)));
    }
    if (!sub && method === "PATCH") {
      const body = (await request.json()) as Partial<{ title: string; description: string; content: string; files: Record<string, string> }>;
      await env.DB.prepare(
        "UPDATE skills SET title = ?1, description = ?2, content = ?3, files_json = ?4, updated_at = datetime('now') WHERE id = ?5",
      )
        .bind(
          body.title ?? row.title,
          body.description ?? row.description,
          body.content ?? row.content,
          JSON.stringify(body.files ?? JSON.parse(row.files_json || "{}")),
          row.id,
        )
        .run();
      const updated = await env.DB.prepare("SELECT * FROM skills WHERE id = ?1").bind(row.id).first<SkillRow>();
      return Response.json(skillDetail(updated!, await skillAttached(env, row.id), await skillRooms(env, row.id)));
    }
    if (!sub && method === "DELETE") {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM agent_skills WHERE skill_id = ?1").bind(row.id),
        env.DB.prepare("DELETE FROM room_skills WHERE skill_id = ?1").bind(row.id),
        env.DB.prepare("DELETE FROM skills WHERE id = ?1").bind(row.id),
      ]);
      return Response.json({ ok: true, removal: {} });
    }
    if (sub && method === "POST" && ["/share", "/unshare", "/duplicate"].includes(sub)) {
      if (sub === "/share") {
        await env.DB.prepare("UPDATE skills SET read_visibility = 'public' WHERE id = ?1").bind(row.id).run();
      } else if (sub === "/unshare") {
        await env.DB.prepare("UPDATE skills SET read_visibility = 'private' WHERE id = ?1").bind(row.id).run();
      } else {
        const newId = id();
        await env.DB.prepare(
          "INSERT INTO skills (id, slug, title, description, content, files_json, owner_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'user:manager')",
        )
          .bind(newId, `${row.slug}-copy`, `${row.title} (copy)`, row.description, row.content, row.files_json)
          .run();
        const copy = await env.DB.prepare("SELECT * FROM skills WHERE id = ?1").bind(newId).first<SkillRow>();
        return Response.json(skillDetail(copy!, [], []), { status: 201 });
      }
      const updated = await env.DB.prepare("SELECT * FROM skills WHERE id = ?1").bind(row.id).first<SkillRow>();
      return Response.json(skillDetail(updated!, await skillAttached(env, row.id), await skillRooms(env, row.id)));
    }
    if (sub === "/removal-preview" && method === "GET") {
      return Response.json({ agents: [], rooms: [] });
    }
    if (sub === "/room-candidates" && method === "GET") {
      const { results } = await env.DB.prepare("SELECT id FROM rooms WHERE archived = 0").all<{ id: string }>();
      return Response.json({ room_ids: results.map((r) => r.id) });
    }
  }
  return null;
};

// ── Runtime: schedules, threads, attachments, auto-route, decision, management ─
// Everything here is backed by real state: cron schedules run from the
// Worker's cron trigger, threads and attachments are stored in D1, auto-route
// decisions use Workers AI, and the Management page shows the Worker itself
// as the machine the agents run on.

export interface ScheduleRow {
  id: string;
  room_id: string;
  agent_ids_json: string;
  text: string;
  cron: string | null;
  run_at: string | null;
  timezone: string;
  paused: number;
  next_run_at: string | null;
  last_run_at: string | null;
  created_at: string;
}

export function scheduleJson(s: ScheduleRow): unknown {
  return {
    id: s.id,
    author_id: "user:manager",
    author_agent_id: null,
    agent_ids: JSON.parse(s.agent_ids_json || "[]") as string[],
    text: s.text,
    cron: s.cron ?? null,
    run_at: s.run_at ?? null,
    timezone: s.timezone,
    paused: s.paused === 1,
    next_run_at: s.next_run_at ?? null,
    last_run_at: s.last_run_at ?? null,
  };
}

async function scheduleRow(env: Env, roomId: string, scheduleId: string): Promise<ScheduleRow | null> {
  return env.DB.prepare("SELECT * FROM room_schedules WHERE id = ?1 AND room_id = ?2")
    .bind(scheduleId, roomId)
    .first<ScheduleRow>();
}

async function getSetting(env: Env, key: string): Promise<Record<string, unknown> | null> {
  const row = await env.DB.prepare("SELECT value_json FROM workspace_settings WHERE key = ?1")
    .bind(key)
    .first<{ value_json: string }>();
  if (!row) return null;
  try {
    return JSON.parse(row.value_json) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function putSetting(env: Env, key: string, value: unknown): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO workspace_settings (key, value_json) VALUES (?1, ?2) " +
      "ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json",
  )
    .bind(key, JSON.stringify(value))
    .run();
}

/** The routing mode that applies to a room without its own: its workspace default, else mentions_only. */
export async function workspaceDefaultRouting(env: Env): Promise<string> {
  const setting = await getSetting(env, "default-routing");
  return (setting?.mode as string | undefined) ?? "mentions_only";
}

const runtimeRoutes: Handler = async (request, env, url, method, path) => {
  // Room schedules: /rooms/:id/schedules[/:id[/paused]]
  const scheduleMatch = /^\/rooms\/([^/]+)\/schedules(?:\/([^/]+)(\/paused)?)?$/.exec(path);
  if (scheduleMatch) {
    const roomId = scheduleMatch[1];
    const scheduleId = scheduleMatch[2];
    const isPaused = scheduleMatch[3] === "/paused";
    if (!(await roomRow(env, roomId))) return Response.json({ error: "room not found" }, { status: 404 });
    if (!scheduleId && method === "GET") {
      const { results } = await env.DB.prepare("SELECT * FROM room_schedules WHERE room_id = ?1 ORDER BY created_at")
        .bind(roomId)
        .all<ScheduleRow>();
      return Response.json(results.map(scheduleJson));
    }
    if (!scheduleId && method === "POST") {
      const body = (await request.json()) as {
        agent_ids?: string[];
        text?: string;
        cron?: string | null;
        run_at?: string | null;
        timezone?: string;
      };
      if (!body.text?.trim()) return Response.json({ error: "text required" }, { status: 400 });
      let nextRun: string | null = null;
      if (body.cron) {
        try {
          nextRun = nextCronRun(body.cron, new Date(), body.timezone ?? null);
        } catch (error) {
          return Response.json(
            { error: `bad cron: ${error instanceof Error ? error.message : String(error)}` },
            { status: 400 },
          );
        }
      } else if (body.run_at) {
        nextRun = body.run_at;
      } else {
        return Response.json({ error: "cron or run_at required" }, { status: 400 });
      }
      const scheduleIdNew = id();
      await env.DB.prepare(
        "INSERT INTO room_schedules (id, room_id, agent_ids_json, text, cron, run_at, timezone, next_run_at) " +
          "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
      )
        .bind(
          scheduleIdNew,
          roomId,
          JSON.stringify(body.agent_ids ?? []),
          body.text.trim(),
          body.cron ?? null,
          body.run_at ?? null,
          body.timezone ?? "UTC",
          nextRun,
        )
        .run();
      const row = await scheduleRow(env, roomId, scheduleIdNew);
      return Response.json(scheduleJson(row!), { status: 201 });
    }
    const row = await scheduleRow(env, roomId, scheduleId);
    if (!row) return Response.json({ error: "schedule not found" }, { status: 404 });
    if (isPaused && method === "PUT") {
      const body = (await request.json()) as { paused: boolean };
      await env.DB.prepare("UPDATE room_schedules SET paused = ?1 WHERE id = ?2")
        .bind(body.paused ? 1 : 0, row.id)
        .run();
      return Response.json(scheduleJson((await scheduleRow(env, roomId, row.id))!));
    }
    if (!isPaused && method === "PUT") {
      const body = (await request.json()) as {
        agent_ids?: string[];
        text?: string;
        cron?: string | null;
        run_at?: string | null;
        timezone?: string;
      };
      let nextRun: string | null = null;
      if (body.cron) {
        try {
          nextRun = nextCronRun(body.cron, new Date(), body.timezone ?? null);
        } catch (error) {
          return Response.json(
            { error: `bad cron: ${error instanceof Error ? error.message : String(error)}` },
            { status: 400 },
          );
        }
      } else if (body.run_at) {
        nextRun = body.run_at;
      }
      await env.DB.prepare(
        "UPDATE room_schedules SET agent_ids_json = ?1, text = ?2, cron = ?3, run_at = ?4, timezone = ?5, next_run_at = ?6 WHERE id = ?7",
      )
        .bind(
          JSON.stringify(body.agent_ids ?? []),
          body.text?.trim() ?? row.text,
          body.cron ?? null,
          body.run_at ?? null,
          body.timezone ?? row.timezone,
          nextRun,
          row.id,
        )
        .run();
      return Response.json(scheduleJson((await scheduleRow(env, roomId, row.id))!));
    }
    if (!isPaused && method === "DELETE") {
      await env.DB.prepare("DELETE FROM room_schedules WHERE id = ?1").bind(row.id).run();
      return Response.json({ ok: true });
    }
  }

  // Auto-route triage agent: /rooms/:id/auto-route
  if (/^\/rooms\/[^/]+\/auto-route$/.test(path) && method === "PUT") {
    const roomId = path.split("/")[2];
    const body = (await request.json()) as { fallback_agent?: string | null };
    await saveSettings(env, roomId, { fallback_agent_id: body.fallback_agent ?? null });
    const room = await roomRow(env, roomId);
    if (!room) return Response.json({ error: "room not found" }, { status: 404 });
    const fallbackId = body.fallback_agent ?? null;
    const fallback = fallbackId
      ? await env.DB.prepare("SELECT id, name FROM agents WHERE id = ?1 OR name = ?1").bind(fallbackId).first<AgentIdRow>()
      : null;
    return Response.json({
      available: true,
      reason: null,
      fallback_agent: fallback?.id ?? null,
      fallback_agent_name: fallback?.name ?? null,
    });
  }

  // Decision settings — the server's own backend is Workers AI; a
  // self-hosted workspace may bring its own decision endpoint. Shapes are
  // the client's DecisionSettings / DecisionTestOutcome (camelCase).
  if (path === "/decision-settings" && method === "GET") {
    const stored = (await getSetting(env, "decision")) as
      | { backend?: string; endpoint?: string; has_key?: boolean; api_key?: string; threshold?: number | null }
      | null;
    const endpointMode = stored?.backend === "endpoint" && !!stored.endpoint;
    return Response.json({
      backend: endpointMode ? "endpoint" : "server_default",
      endpoint: endpointMode ? stored!.endpoint : null,
      has_key: endpointMode ? !!(stored!.api_key ?? stored!.has_key) : false,
      threshold: stored?.threshold ?? null,
      endpoint_allowed: true, // self-hosted: the workspace may bring an endpoint
      server_default: { label: "Workers AI", model: env.DEFAULT_MODEL ?? null },
    });
  }
  if (path === "/decision-settings" && (method === "PUT" || method === "POST")) {
    const body = (await request.json()) as {
      backend?: string;
      endpoint?: string;
      apiKey?: string;
      api_key?: string;
      clearApiKey?: boolean;
      clear_api_key?: boolean;
      threshold?: number | null;
    };
    if (body.backend === "endpoint") {
      if (!body.endpoint) {
        return Response.json({ code: "endpoint_required", detail: "an endpoint address is required" }, { status: 422 });
      }
      const stored = (await getSetting(env, "decision")) as { api_key?: string } | null;
      const apiKey = body.clear_api_key || body.clearApiKey ? undefined : (body.api_key ?? body.apiKey ?? stored?.api_key);
      await putSetting(env, "decision", {
        backend: "endpoint",
        endpoint: body.endpoint,
        api_key: apiKey ?? null,
        threshold: body.threshold ?? null,
      });
    } else {
      await putSetting(env, "decision", { backend: "server_default", threshold: body.threshold ?? null });
    }
    const stored = (await getSetting(env, "decision")) as
      | { backend?: string; endpoint?: string; api_key?: string; threshold?: number | null }
      | null;
    const endpointMode = stored?.backend === "endpoint" && !!stored.endpoint;
    return Response.json({
      backend: endpointMode ? "endpoint" : "server_default",
      endpoint: endpointMode ? stored!.endpoint : null,
      has_key: endpointMode ? !!stored!.api_key : false,
      threshold: stored?.threshold ?? null,
      endpoint_allowed: true,
      server_default: { label: "Workers AI", model: env.DEFAULT_MODEL ?? null },
    });
  }
  if (path === "/decision-settings/default-routing" && (method === "GET" || method === "PUT")) {
    if (method === "PUT") {
      const body = (await request.json()) as { mode?: string | null };
      const allowed = ["auto_route", "follow_ups", "mentions_only", null];
      if (!allowed.includes(body.mode ?? null)) {
        return Response.json({ detail: { code: "bad_mode", message: `mode must be one of ${allowed.join(", ")}` } }, { status: 422 });
      }
      await putSetting(env, "default-routing", { mode: body.mode ?? null });
    }
    const setting = await getSetting(env, "default-routing");
    return Response.json({ mode: (setting?.mode as string | undefined) ?? null, server_default: "mentions_only" });
  }
  if (path === "/decision-settings/test" && method === "POST") {
    const started = Date.now();
    const { results } = await env.DB.prepare(
      "SELECT id, name, description FROM agents WHERE active = 1 ORDER BY name",
    ).all<{ id: string; name: string; description: string }>();
    const sample =
      (await env.DB.prepare(
        "SELECT body FROM messages WHERE author_type = 'user' ORDER BY id DESC LIMIT 1",
      ).first<{ body: string }>())?.body ?? "Who can summarise the latest discussion?";
    const input = (await request.json().catch(() => ({}))) as {
      backend?: string;
      endpoint?: string;
      apiKey?: string;
      threshold?: number | null;
    };

    const fail = (code: string, message: string) =>
      Response.json({
        ok: false,
        agent: null,
        model_choice: null,
        confidence: null,
        latency_ms: Date.now() - started,
        backend: input.backend === "endpoint" ? "endpoint" : "workers-ai",
        error: { code, message },
      });

    if (input.backend === "endpoint") {
      const endpoint = input.endpoint;
      if (!endpoint) return fail("endpoint_required", "no endpoint was given");
      let payload: unknown;
      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(input.apiKey ? { authorization: `Bearer ${input.apiKey}` } : {}),
          },
          body: JSON.stringify({
            message: sample,
            agents: results,
            threshold: input.threshold ?? null,
          }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) return fail("endpoint_status", `the endpoint answered ${res.status}`);
        payload = await res.json();
      } catch (error) {
        return fail("endpoint_unreachable", error instanceof Error ? error.message : "the endpoint could not be reached");
      }
      const answer = (payload ?? {}) as { agent?: string; agentId?: string; agent_id?: string };
      const picked = answer.agent ?? answer.agentId ?? answer.agent_id ?? null;
      const known = picked ? (results.find((r) => r.id === picked || r.name === picked)?.name ?? null) : null;
      if (picked && !known) return fail("unknown_agent", `the endpoint named ${picked}, who is not an agent here`);
      return Response.json({
        ok: true,
        agent: known,
        model_choice: "endpoint",
        confidence: null,
        latency_ms: Date.now() - started,
        backend: "endpoint",
        error: null,
      });
    }

    const decision = await decideAgent(env.AI, env.DEFAULT_MODEL, results, sample);
    return Response.json({
      ok: decision.error === null,
      agent: decision.agentId
        ? (results.find((r) => r.id === decision.agentId)?.name ?? null)
        : null,
      model_choice: decision.agentId ? "auto_route" : null,
      confidence: null,
      latency_ms: Date.now() - started,
      backend: "workers-ai",
      error: decision.error ? { code: "decision_failed", message: decision.error } : null,
    });
  }

  // Threads: /chats/:room/threads/:rootId/messages
  const threadMatch = /^\/chats\/([^/]+)\/threads\/([^/]+)\/messages$/.exec(path);
  if (threadMatch && method === "GET") {
    const roomId = threadMatch[1];
    const rootId = threadMatch[2];
    const limit = Math.min(Number(url.searchParams.get("limit") ?? 50), 200);
    const before = url.searchParams.get("beforeSeq");
    const params: (string | number)[] = [roomId, rootId];
    let where = "room_id = ?1 AND (thread_root_id = ?2 OR id = ?2)";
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
    const head = await env.DB.prepare("SELECT MAX(seq) AS s FROM messages WHERE room_id = ?1")
      .bind(roomId)
      .first<{ s: number | null }>();
    return Response.json({
      messages: page.reverse().map((r) => buildChatMessage(r)),
      headSeq: head?.s ?? 0,
      hasMore,
    });
  }

  // Attachments: POST /chats/:room/attachments (multipart), GET /chats/:room/attachments/:id
  const attachmentMatch = /^\/chats\/([^/]+)\/attachments(?:\/([^/]+))?$/.exec(path);
  if (attachmentMatch && method === "POST") {
    const roomId = attachmentMatch[1];
    const form = await request.formData();
    const file = form.get("file");
    const uploadId = (form.get("uploadId") as string | null) ?? crypto.randomUUID();
    if (!(file instanceof File)) return Response.json({ error: "file required" }, { status: 400 });
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length > 20 * 1024 * 1024) {
      return Response.json({ error: "attachment over 20 MiB is not stored on this server" }, { status: 413 });
    }
    await env.DB.prepare(
      "INSERT INTO attachments (id, room_id, name, mime, size, bytes) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    )
      .bind(uploadId, roomId, file.name, file.type || "application/octet-stream", bytes.length, bytes)
      .run();
    return Response.json({
      uploadId,
      uri: `${url.origin}/chats/${roomId}/attachments/${uploadId}`,
      filename: file.name,
      mimetype: file.type || "application/octet-stream",
      size: bytes.length,
    });
  }
  if (attachmentMatch && attachmentMatch[2] && method === "GET") {
    const row = await env.DB.prepare("SELECT name, mime, bytes FROM attachments WHERE id = ?1 AND room_id = ?2")
      .bind(attachmentMatch[2], attachmentMatch[1])
      .first<{ name: string; mime: string; bytes: Uint8Array | number[] | ArrayBuffer }>();
    if (!row) return Response.json({ error: "attachment not found" }, { status: 404 });
    const bytes =
      row.bytes instanceof Uint8Array
        ? row.bytes
        : Array.isArray(row.bytes)
          ? Uint8Array.from(row.bytes)
          : new Uint8Array(row.bytes);
    return new Response(bytes, {
      headers: {
        "content-type": row.mime,
        "content-disposition": `inline; filename="${encodeURIComponent(row.name)}"`,
      },
    });
  }

  // Management: the Worker itself is the machine the agents run on.
  if (path === "/management/controllers" && method === "GET") {
    return Response.json([workerController(env)]);
  }
  if (/^\/management\/controllers\/[^/]+$/.test(path) && method === "GET") {
    return Response.json(workerController(env));
  }
  if (path === "/management/agents" && method === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT id, name, provider, model, display_name, icon_url, description, active, instructions, created_at FROM agents ORDER BY name",
    ).all<ManagedAgentRow>();
    return Response.json(results.map((a) => managedAgentJson(a)));
  }
  const managedMatch = /^\/management\/agents\/([^/]+)$/.exec(path);
  if (managedMatch && method === "GET") {
    const agent = await env.DB.prepare(
      "SELECT id, name, provider, model, display_name, icon_url, description, active, instructions, created_at FROM agents WHERE id = ?1 OR name = ?1",
    )
      .bind(managedMatch[1])
      .first<ManagedAgentRow>();
    if (!agent) return Response.json({ error: "agent not found" }, { status: 404 });
    return Response.json(managedAgentJson(agent));
  }
  if (path === "/management/workspace" && method === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT id, name, provider, model, display_name, icon_url, description, active, instructions, created_at FROM agents ORDER BY name",
    ).all<ManagedAgentRow>();
    return Response.json({
      devices: [],
      managed_agents: results.map((a) => managedAgentJson(a)),
      operations: [],
    });
  }

  return null;
};

export interface ManagedAgentRow {
  id: string;
  name: string;
  provider: string;
  model: string | null;
  display_name: string | null;
  icon_url: string | null;
  description: string;
  active: number;
  instructions: string | null;
  created_at: string;
}

export function workerController(env: Env): unknown {
  return {
    id: "controller:workers-runtime",
    name: "Switch Workers runtime",
    description: "This Cloudflare Worker is where the agents run; there is no separate machine.",
    kind: "daemon",
    platform: null,
    version: null,
    state: "online",
    last_seen_at: new Date().toISOString(),
    connection: {
      connected_at: new Date().toISOString(),
      disconnected_at: null,
      disconnect_reason: null,
    },
    status: null,
    release: null,
    assignment_revision: 1,
    created_at: "2026-01-01T00:00:00Z",
    revoked_at: null,
    can_edit: false,
    can_remove: false,
    browser_sign_in: false,
  };
}

export function managedAgentJson(a: ManagedAgentRow): unknown {
  const created = a.created_at.includes("T") ? a.created_at : a.created_at.replace(" ", "T") + "Z";
  return {
    agent_id: a.id,
    name: a.name,
    display_name: a.display_name ?? null,
    icon_url: a.icon_url ?? null,
    description: a.description ?? "",
    controller_id: "controller:workers-runtime",
    controller_name: "Switch Workers runtime",
    controller_kind: "daemon",
    controller_state: "online",
    desired_state: a.active === 1 ? "running" : "stopped",
    revision: 1,
    definition: {
      provider: "workers-ai",
      model: a.model ?? null,
      instructions: a.instructions ?? "",
      auto_mode: false,
      auto_approve: false,
      directory: null,
      isolation: "shared",
      advanced_config: {},
    },
    status: {
      agent_id: a.id,
      applied_revision: 1,
      process: a.active === 1 ? "running" : "stopped",
      attached: a.active === 1,
      sessions: { active: 0, ids: [] },
      restarts_10m: 0,
      oom_kills: 0,
      since: created,
    },
    created_at: created,
    updated_at: created,
    can_edit: true,
    can_delete: true,
  };
}

/** Run every due schedule: post its text and run its agents. Called from the cron trigger. */
export async function runDueSchedules(env: Env, ctx: ExecutionContext): Promise<void> {
  const now = new Date();
  const nowIso = now.toISOString();
  const { results } = await env.DB.prepare(
    "SELECT * FROM room_schedules WHERE paused = 0",
  ).all<ScheduleRow>();
  for (const s of results) {
    const due =
      (s.run_at !== null && Date.parse(s.run_at.replace(" ", "T") + (s.run_at.endsWith("Z") || s.run_at.includes("T") ? "" : "Z")) <= now.getTime()) ||
      (s.next_run_at !== null && Date.parse(s.next_run_at) <= now.getTime());
    if (!due) continue;
    const agentIds = JSON.parse(s.agent_ids_json || "[]") as string[];
    const { message } = await env.ROOMS.getByName(s.room_id).post("system", "schedule", s.text);
    for (const agentId of agentIds) {
      const agent = await env.DB.prepare(
        "SELECT id, name, provider, model, instructions FROM agents WHERE id = ?1 AND active = 1",
      )
        .bind(agentId)
        .first<{ id: string; name: string; provider: string; model: string | null; instructions: string | null }>();
      if (!agent) continue;
      ctx.waitUntil(
        runAgent(env, s.room_id, { name: agent.name, provider: agent.provider, model: agent.model, instructions: agent.instructions ?? "" } satisfies AgentSpec, message.id),
      );
    }
    let nextRun: string | null = null;
    if (s.cron) {
      try {
        nextRun = nextCronRun(s.cron, now, s.timezone);
      } catch {
        nextRun = null;
      }
    }
    // A one-off (run_at, no cron) is done once it fires.
    await env.DB.prepare(
      "UPDATE room_schedules SET last_run_at = ?1, next_run_at = ?2, run_at = CASE WHEN cron IS NULL THEN NULL ELSE run_at END WHERE id = ?3",
    )
      .bind(nowIso, nextRun, s.id)
      .run();
  }
}

// ── Session, activity and management stubs ───────────────────────────────────
// Our agents run inside the Worker, not on a user's machine, so there are no
// live coding sessions, activity items, approvals or controllers. These
// handlers answer the exact shapes so Console renders empty instead of
// crashing, and say so in `unsupported` where the client shows a banner.

const stubRoutes: Handler = async (_request, _env, _url, method, path) => {
  if (path === "/auth/config" && method === "GET") {
    return Response.json({
      password_login_enabled: true,
      oidc_enabled: false,
      oidc_provider_label: null,
      oidc_login_options: [],
    });
  }
  if (path === "/auth/session" && method === "GET") {
    return Response.json({
      user: { id: "user:manager", name: "manager", email: "manager@example.com" },
      tenant: { id: "workspace:default", slug: "default", name: "Switch Workers", role: "admin" },
      tenants: [{ id: "workspace:default", slug: "default", name: "Switch Workers", role: "admin" }],
      state: "ready",
    });
  }
  if (path === "/decision-settings" && method === "GET") {
    return Response.json({
      backend: "server_default",
      endpoint: null,
      hasKey: false,
      threshold: null,
      endpointAllowed: false,
      serverDefault: { label: null, model: null },
    });
  }
  if (path === "/decision-settings" && (method === "PUT" || method === "POST")) {
    return Response.json({
      backend: "server_default",
      endpoint: null,
      hasKey: false,
      threshold: null,
      endpointAllowed: false,
      serverDefault: { label: null, model: null },
    });
  }
  if (path === "/management/providers" && method === "GET") {
    return Response.json({ providers: [] });
  }
  if (path === "/management/controllers" && method === "GET") return Response.json([]);
  if (path === "/management/enrollment-codes" && method === "POST") {
    return Response.json({ code: "", expires_at: null, unsupported: "agents run in the Worker, not on enrolled machines" });
  }
  if (/^\/management\/(controllers|agents)\/[^/]+$/.test(path)) {
    return Response.json({ error: { code: "not_found", message: "no controllers on a Workers-only server", retryable: false } }, { status: 404 });
  }
  if (path === "/chats/activity/events" && method === "GET") {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode("event: ready\ndata: {}\n\n"));
        controller.enqueue(encoder.encode(": activity unsupported — agents run in the Worker\n\n"));
        controller.close();
      },
    });
    return new Response(stream, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
    });
  }
  if (/^\/chats\/[^/]+\/activity$/.test(path) && method === "GET") {
    return Response.json({ items: [], approvals: [] });
  }
  if (/^\/chats\/[^/]+\/controls$/.test(path) && method === "POST") {
    return Response.json({ commandId: crypto.randomUUID() });
  }
  if (/^\/chats\/[^/]+\/warm$/.test(path) && method === "POST") {
    return Response.json({ ok: true });
  }
  if (/^\/agent-sessions\/.+\/answer$/.test(path) && method === "POST") {
    return Response.json({ requestId: path.split("/")[4], state: "answered", answers: null, answeredAt: new Date().toISOString() });
  }
  if (path === "/plugins" && method === "GET") return Response.json([]);
  if (/^\/(references|documents|packages)$/.test(path) && method === "GET") return Response.json([]);
  if (/^\/references\/reference-types$/.test(path) && method === "GET") return Response.json([]);
  if (/^\/service-connections\/[^/]+$/.test(path) && method === "GET") {
    return Response.json({ service: path.split("/")[2], connected: false, accounts: [] });
  }
  if (path === "/workspace/services" && method === "GET") return Response.json([]);
  if (/^\/workspace\/services\/[^/]+$/.test(path) && method === "GET") {
    return Response.json({ service: path.split("/")[3], status: "unsupported", unsupported: "no external services on a Workers-only server" });
  }
  if (path === "/messaging-apps" && method === "GET") return Response.json([]);
  if (/^\/connector-apps\/[^/]+\/import$/.test(path) && method === "POST") {
    return Response.json({ ok: false, unsupported: "connector import needs the upstream connector runtime" }, { status: 400 });
  }
  if (path === "/agent-secrets" && method === "GET") return Response.json([]);
  if (path === "/tenants/current/switch" && method === "POST") {
    return Response.json({ ok: true });
  }
  return null;
};
