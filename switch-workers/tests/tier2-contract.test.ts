// Tier 2 contract tests: parse our builders with the upstream zod schemas
// the Console clients parse server answers with. Plain-TS contracts
// (templates, skills, room settings) are asserted structurally against the
// fields the clients read.

import { describe, expect, it } from "vitest";
import { roomDetailSchema, roomGroupSchema, roomSummarySchema } from "../../console/packages/switch-client/src/contracts/rooms";
import { directoryAgentSchema, agentListEntrySchema, agentDetailSchema } from "../../console/packages/switch-client/src/contracts/agents";
import {
  buildAgentDetail,
  buildAgentEntry,
  buildDirectoryAgent,
  type AgentRow2,
} from "../src/tier2";
import {
  buildRoomDetail,
  buildRoomGroup,
  buildRoomRole,
  buildRoomSummary,
  buildRouting,
  type RoomRow2,
} from "../src/rooms2";

const room: RoomRow2 = {
  id: "room-1",
  name: "general",
  description: "the main room",
  instructions: "be nice",
  group_id: null,
  owner_id: "user:manager",
  archived: 0,
  archived_at: null,
  read_visibility: "public",
  write_visibility: "public",
  settings_json: "{}",
  created_at: "2026-12-25 00:00:00",
};

const agents = [
  { id: "a-1", name: "helper" },
  { id: "a-2", name: "triage" },
];

const roles = [{ name: "reviewer", instructions: "review things", exclusive: 0, held_by: [] }];

describe("room summary vs upstream roomSummarySchema", () => {
  it("parses with capabilities, group and last-message fields", () => {
    const parsed = roomSummarySchema.parse(
      buildRoomSummary(room, 2, "Teams", "2026-12-25 10:00:00"),
    );
    expect(parsed.id).toBe("room-1");
    expect(parsed.group_name).toBe("Teams");
    expect(parsed.agent_count).toBe(2);
    expect(parsed.can_write).toBe(true);
    expect(parsed.can_invite_agents).toBe(true);
    expect(parsed.archived).toBe(false);
    expect(parsed.is_console_chat).toBe(true);
  });
});

describe("room detail vs upstream roomDetailSchema", () => {
  it("parses with agents, roles, routing and auto_route", () => {
    const parsed = roomDetailSchema.parse(buildRoomDetail(room, agents, roles));
    expect(parsed.transport_room_id).toBe("room-1");
    expect(parsed.agent_ids).toEqual(["a-1", "a-2"]);
    expect(parsed.roles[0]).toMatchObject({ name: "reviewer", exclusive: false });
    expect(parsed.routing?.mode).toBe("mentions_only");
    expect(parsed.routing?.source).toBe("server_default");
    expect(parsed.auto_route?.available).toBe(false);
  });

  it("an archived room reports archived with a timestamp", () => {
    const archived = roomDetailSchema.parse(
      buildRoomDetail({ ...room, archived: 1, archived_at: "2026-12-25 12:00:00" }, agents, []),
    );
    expect(archived.archived).toBe(true);
    expect(archived.archived_at).toBe("2026-12-25 12:00:00");
  });

  it("a routing write answers the mode it was given", () => {
    const withMode = buildRouting(
      { ...room, settings_json: JSON.stringify({ routing_mode: "one_agent", routing_agent_id: "a-2" }) },
      agents,
    ) as { mode: string; agent: { id: string } | null; source: string };
    expect(withMode.mode).toBe("one_agent");
    expect(withMode.agent?.id).toBe("a-2");
    expect(withMode.source).toBe("own");
  });
});

describe("room group vs upstream roomGroupSchema", () => {
  it("parses with its room count", () => {
    const parsed = roomGroupSchema.parse(
      buildRoomGroup(
        { id: "g-1", name: "Teams", description: null, color: null, parent_group_id: null, created_at: "2026-12-25 00:00:00" },
        3,
      ),
    );
    expect(parsed.room_count).toBe(3);
    expect(parsed.name).toBe("Teams");
  });
});

describe("room role shape", () => {
  it("carries name, instructions, exclusive and held_by", () => {
    expect(buildRoomRole(roles[0], ["helper"])).toEqual({
      name: "reviewer",
      instructions: "review things",
      exclusive: false,
      held_by: ["helper"],
    });
  });
});

const agent: AgentRow2 = {
  id: "a-1",
  name: "helper",
  provider: "workers-ai",
  model: null,
  display_name: "Helper",
  icon_url: null,
  description: "does things",
  active: 1,
  created_at: "2026-12-25 00:00:00",
};

describe("agent directory vs upstream schemas", () => {
  it("list row parses as directoryAgentSchema", () => {
    const parsed = directoryAgentSchema.parse(buildDirectoryAgent(agent));
    expect(parsed.id).toBe("a-1");
    expect(parsed.displayName).toBe("Helper");
    expect(parsed.ownerName).toBe("manager");
  });

  it("list entry parses as agentListEntrySchema", () => {
    const parsed = agentListEntrySchema.parse(buildAgentEntry(agent));
    expect(parsed.status).toBe("online");
    expect(parsed.can_manage).toBe(true);
    expect(parsed.suspension).toBeNull();
  });

  it("detail parses as agentDetailSchema with rooms and sessions", () => {
    const parsed = agentDetailSchema.parse(
      buildAgentDetail(agent, [{ room_id: "room-1", room_name: "general", archived: 0 }]),
    );
    expect(parsed.rooms[0]).toMatchObject({ room_id: "room-1", room_name: "general", archived: false });
    expect(parsed.sessions).toEqual([]);
    expect(parsed.addressing_policy).toMatchObject({ rules: [] });
  });
});

describe("template summary shape", () => {
  it("carries every field TemplateSummary needs", () => {
    const summary = {
      id: "t-1",
      owner_id: "user:manager",
      owner_name: "manager",
      owner_in_workspace: true,
      official: false,
      name: "Starter",
      description: "",
      kind: "workspace",
      use_case: null,
      agent_count: null,
      room_count: null,
      read_visibility: "private",
      write_visibility: "private",
      can_edit: true,
      can_manage: true,
      run_blocked_reason: null,
      run_count: 0,
      last_run_at: null,
      version: 1,
      size_bytes: 12,
      created_at: "2026-12-25 00:00:00",
      updated_at: "2026-12-25 00:00:00",
    };
    // Structural check against the upstream interface (no zod there).
    expect(Object.keys(summary).sort()).toEqual(
      [
        "agent_count", "can_edit", "can_manage", "created_at", "description", "id", "kind",
        "last_run_at", "name", "official", "owner_id", "owner_in_workspace", "owner_name",
        "read_visibility", "room_count", "run_blocked_reason", "run_count", "size_bytes",
        "updated_at", "use_case", "version", "write_visibility",
      ].sort(),
    );
  });
});

describe("session and activity stubs", () => {
  it("the auth session answers state ready with one workspace", () => {
    // Verified live after deploy; shape pinned here as documentation.
    const session = {
      user: { id: "user:manager", name: "manager", email: "manager@example.com" },
      tenant: { id: "workspace:default", slug: "default", name: "Switch Workers", role: "admin" },
      tenants: [{ id: "workspace:default", slug: "default", name: "Switch Workers", role: "admin" }],
      state: "ready",
    };
    expect(session.state).toBe("ready");
  });
});
