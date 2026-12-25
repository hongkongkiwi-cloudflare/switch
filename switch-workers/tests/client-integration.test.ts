// Client-level integration test: drives UPSTREAM's own Switch Console client
// classes against the live switch-workers deployment, with a cookie jar —
// the same code paths the real Console app runs. Skipped unless
// SWITCH_E2E_BASE (+ SWITCH_E2E_EMAIL / SWITCH_E2E_PASSWORD) are set:
//   SWITCH_E2E_BASE=https://… npx vitest run tests/client-integration.test.ts

import { beforeAll, describe, expect, it } from "vitest";
import { AccountClient } from "../../console/packages/switch-client/src/client/account-client";
import { ChatsClient } from "../../console/packages/switch-client/src/client/chats-client";
import { RoomsClient } from "../../console/packages/switch-client/src/client/rooms-client";
import { RoomGroupsClient } from "../../console/packages/switch-client/src/client/room-groups-client";
import { AgentDirectory } from "../../console/packages/switch-client/src/client/agent-directory";
import { createRoomSettingsClient } from "../../console/packages/switch-client/src/client/room-settings-client";
import { TemplateLibraryClient } from "../../console/packages/switch-client/src/client/template-library-client";
import { SkillsClient } from "../../console/packages/switch-client/src/client/skills-client";
import type { ChatsRequest } from "../../console/packages/switch-client/src/client/chats-client";

const BASE = process.env.SWITCH_E2E_BASE;
const EMAIL = process.env.SWITCH_E2E_EMAIL ?? "";
const PASSWORD = process.env.SWITCH_E2E_PASSWORD ?? "";

let cookies = new Map<string, string>();

function cookieHeader(): string {
  return [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

/** The `call` a Console app provides: absolute path + method/body, cookie jar kept here. */
function makeCall(): (path: string, request?: ChatsRequest) => Promise<Response> {
  return async (path, request = {}) => {
    const response = await fetch(`${BASE}${path}`, {
      method: request.method ?? "GET",
      headers: {
        ...(request.body !== undefined ? { "content-type": "application/json" } : {}),
        cookie: cookieHeader(),
      },
      body: request.body !== undefined ? JSON.stringify(request.body) : undefined,
    });
    for (const setCookie of response.headers.getSetCookie()) {
      const [pair] = setCookie.split(";");
      const eq = pair.indexOf("=");
      if (eq > 0) {
        const name = pair.slice(0, eq);
        const value = pair.slice(eq + 1);
        if (value && value !== "") cookies.set(name, value);
        else cookies.delete(name);
      }
    }
    if (!response.ok) throw new Error(`${request.method ?? "GET"} ${path} -> ${response.status}: ${(await response.text()).slice(0, 200)}`);
    return response;
  };
}

describe.skipIf(!BASE)("upstream switch-client against the live server", () => {
  const call = makeCall();
  let chats: ChatsClient;
  let rooms: RoomsClient;
  let groups: RoomGroupsClient;
  let directory: AgentDirectoryClient;
  let settings: ReturnType<typeof createRoomSettingsClient>;
  let templates: TemplateLibraryClient;
  let skills: SkillsClient;

  beforeAll(async () => {
    const account = new AccountClient({ call });
    await account.login(EMAIL, PASSWORD);
    chats = new ChatsClient({ call, warn: () => {}, roomKind: null } as never);
    rooms = new RoomsClient({ call });
    groups = new RoomGroupsClient({ call });
    directory = new AgentDirectory({ call, warn: () => {} });
    settings = createRoomSettingsClient({ call });
    templates = new TemplateLibraryClient({ call });
    skills = new SkillsClient({ call });
  });

  it("signs in and reads the session", async () => {
    const me = await new AccountClient({ call }).me();
    expect(me.email).toBe(EMAIL);
  });

  it("lists chats through ChatsClient", async () => {
    const list = await chats.listChats();
    expect(list.length).toBeGreaterThan(0);
    expect(list[0].agents.every((a) => typeof a.name === "string")).toBe(true);
  });

  it("sends a message and reads it back through ChatsClient", async () => {
    const list = await chats.listChats();
    const roomId = list[0].roomId;
    const sent = await chats.sendChatMessage(roomId, {
      requestId: `e2e-${Date.now()}`,
      body: "integration check via upstream client",
      threadRootId: null,
      uploadIds: [],
    });
    expect(sent[0].body).toBe("integration check via upstream client");
    const page = await chats.fetchChatMessages(roomId, { beforeSeq: null, limit: 10 });
    expect(page.messages.some((m) => m.messageId === sent[0].messageId)).toBe(true);
    await chats.markChatRead(roomId, page.headSeq);
  });

  it("walks rooms through RoomsClient and the settings client", async () => {
    const list = await rooms.list({ includeArchived: false });
    expect(list.length).toBeGreaterThan(0);
    const detail = await rooms.get(list[0].id);
    expect(detail.transport_room_id).toBe(list[0].id);
    // A settings mutation round-trips: rename description then read it back.
    await settings.updateRoom(list[0].id, { description: `e2e ${Date.now()}` });
    const reread = await settings.getRoom(list[0].id);
    expect(reread.id).toBe(list[0].id);
  });

  it("creates a group, files a room in it, and deletes it", async () => {
    const group = await groups.create({ name: `e2e-group-${Date.now()}` });
    const assigned = await groups.assignRooms(group.id, [(await rooms.list({ includeArchived: false }))[0].id]);
    expect(assigned).toBe(1);
    const listed = await groups.list();
    expect(listed.find((g) => g.id === group.id)?.room_count).toBe(1);
    await groups.delete(group.id);
  });

  it("lists the agent directory", async () => {
    const agents = await directory.listAgents();
    expect(agents.length).toBeGreaterThan(0);
    const entries = await directory.listEntries();
    expect(entries[0].can_manage).toBe(true);
  });

  it("creates, reads and deletes a template", async () => {
    const t = await templates.create({
      name: `e2e-template-${Date.now()}`,
      description: "created by the client integration test",
      kind: "workspace",
      content: "agents: helper",
      use_case: null,
    });
    expect((await templates.get(t.id)).content).toBe("agents: helper");
    const deleted = await templates.delete(t.id);
    expect(deleted.deleted_id).toBe(t.id);
  });

  it("creates, shares, attaches to an agent, and deletes a skill", async () => {
    const s = await skills.create({
      title: `e2e-skill-${Date.now()}`,
      description: "created by the client integration test",
      content: "Do the e2e dance.",
      files: {},
    });
    await skills.share(s.id);
    const detail = await skills.get(s.id);
    expect(detail.read_visibility).toBe("public");
    const agents = await directory.listAgents();
    if (agents.length > 0) {
      await skills.attachToAgent(agents[0].id, s.id);
      const attached = await skills.agentSkills(agents[0].id);
      expect(attached.some((x) => x.id === s.id)).toBe(true);
      await skills.detachFromAgent(agents[0].id, s.id);
    }
    await skills.delete(s.id);
  });
});
