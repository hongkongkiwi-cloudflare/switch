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

type Handler = (request: Request, env: Env, url: URL, method: string, path: string) => Promise<Response | null>;

export async function handleTier2(request: Request, env: Env, strippedPath: string): Promise<Response | null> {
  const url = new URL(request.url);
  const method = request.method;
  const path = decodeURIComponent(strippedPath).replace(/\/+$/, "") || "/";
  for (const handler of [roomsRoutes, roomGroupsRoutes, agentRoutes, templateRoutes, skillRoutes, stubRoutes]) {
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
          body.instructions ?? null,
          body.display_name ?? null,
          null,
          body.description ?? "",
        )
        .run();
    } catch {
      return Response.json({ error: "agent name already exists" }, { status: 409 });
    }
    const agent = await agentRow(env, agentId);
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
        "SELECT r.id AS room_id, r.name AS room_name, r.archived FROM room_agents ra JOIN rooms r ON r.id = ra.room_id WHERE ra.agent_id = ?1",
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
  const skillMatch = /^\/skills\/([^/]+)(\/[a-z-]+)?$/.exec(path);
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
