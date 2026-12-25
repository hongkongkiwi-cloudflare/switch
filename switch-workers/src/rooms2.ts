// Tier 2: rooms, room settings and room groups — the `/rooms` and
// `/room-groups` gateway surface Switch Console's Rooms and Settings pages
// call. Shapes follow `console/packages/switch-client/src/contracts/rooms.ts`
// and `room-settings.ts`; contract tests parse our builders with the
// upstream zod schemas.

export interface RoomRow2 {
  id: string;
  name: string;
  description: string;
  instructions: string | null;
  group_id: string | null;
  owner_id: string | null;
  archived: number;
  archived_at: string | null;
  read_visibility: string;
  write_visibility: string;
  settings_json: string;
  created_at: string;
}

export interface AgentIdRow {
  id: string;
  name: string;
}

/** The workspace's room groups, plus how many rooms sit in each. */
export function buildRoomGroup(
  row: {
    id: string;
    name: string;
    description: string | null;
    color: string | null;
    parent_group_id: string | null;
    created_at: string;
  },
  roomCount: number,
): unknown {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? null,
    color: row.color ?? null,
    parent_group_id: row.parent_group_id ?? null,
    room_count: roomCount,
    created_at: row.created_at,
  };
}

function settings(room: RoomRow2): Record<string, unknown> {
  try {
    return JSON.parse(room.settings_json || "{}") as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** The viewer capabilities. Single-manager v1: the manager may do all of it. */
function capabilities() {
  return {
    can_write: true,
    can_manage: true,
    can_archive: true,
    can_manage_admins: true,
    can_attach: true,
    can_invite_agents: true,
    can_add_people: true,
    can_remove_members: true,
    can_unlink: true,
    can_transfer: false,
  };
}

function routing(room: RoomRow2, agents: AgentIdRow[]): unknown {
  const s = settings(room);
  const mode = (s.routing_mode as string | undefined) ?? "mentions_only";
  const agentId = (s.routing_agent_id as string | undefined) ?? null;
  const agent = agents.find((a) => a.id === agentId) ?? null;
  return {
    mode,
    agent: agent ? { id: agent.id, name: agent.name } : null,
    source: s.routing_mode ? "own" : "server_default",
    fallback_agent: null,
  };
}

/** The workspace's room list row (`roomSummarySchema`). */
export function buildRoomSummary(
  room: RoomRow2,
  agentCount: number,
  groupName: string | null,
  lastMessageAt: string | null,
): Record<string, unknown> {
  return {
    id: room.id,
    name: room.name,
    description: room.description ?? "",
    channel_type: null,
    admin_mode: false,
    agent_count: agentCount,
    connected_user_count: 1,
    connected_user_names: ["manager"],
    bridge_id: null,
    bridge_display_name: null,
    bridge_type: null,
    group_id: room.group_id ?? null,
    group_name: groupName ?? null,
    owner_id: room.owner_id ?? null,
    owner_name: room.owner_id ? "manager" : null,
    read_visibility: room.read_visibility,
    write_visibility: room.write_visibility,
    created_at: room.created_at,
    last_message_at: lastMessageAt,
    archived: room.archived === 1,
    viewer_is_member: true,
    viewer_is_room_admin: true,
    is_console_chat: true,
    ...capabilities(),
  };
}

/** A room in full (`roomDetailSchema`). */
export function buildRoomDetail(
  room: RoomRow2,
  agents: AgentIdRow[],
  roles: { name: string; instructions: string; exclusive: number; held_by: string[] }[],
  groupName: string | null = null,
): unknown {
  return {
    ...buildRoomSummary(room, agents.length, groupName, null),
    external_channel_url: null,
    linked_channel_name: null,
    transport_room_id: room.id,
    external_channel_id: null,
    instructions: room.instructions ?? null,
    observe_config: null,
    agent_ids: agents.map((a) => a.id),
    agent_statuses: Object.fromEntries(agents.map((a) => [a.id, "online"])),
    agent_room_settings: (settings(room).agent_room_settings as unknown) ?? {},
    agent_settings_editable: agents.map((a) => a.id),
    agent_settings_fields: {},
    roles: roles.map((r) => ({
      name: r.name,
      instructions: r.instructions,
      exclusive: r.exclusive === 1,
      held_by: r.held_by,
    })),
    join_event_listeners: [],
    archived_at: room.archived_at ?? null,
    channel_on_delete: null,
    auto_route: {
      available: false,
      reason: "Switch Workers runs its agents in the Worker; there is no decision service.",
      fallback_agent: null,
    },
    routing: routing(room, agents),
    room_admins: [],
    room_admin_candidates: [{ user_id: "user:manager", name: "manager" }],
  };
}

/** A room role as the roles routes answer (`RoleJson[]`). */
export function buildRoomRole(
  role: { name: string; instructions: string; exclusive: number },
  heldBy: string[],
): unknown {
  return {
    name: role.name,
    instructions: role.instructions,
    exclusive: role.exclusive === 1,
    held_by: heldBy,
  };
}

/** A room's routing as `/rooms/{id}/routing` answers it. */
export function buildRouting(room: RoomRow2, agents: AgentIdRow[]): unknown {
  return routing(room, agents);
}
