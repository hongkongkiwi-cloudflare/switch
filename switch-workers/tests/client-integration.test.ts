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
import { createTemplatesClient } from "../../console/packages/switch-client/src/client/templates-client";
import { SkillsClient } from "../../console/packages/switch-client/src/client/skills-client";
import { WorkspaceClient } from "../../console/packages/switch-client/src/client/workspace-client";
import { ManagementClient } from "../../console/packages/switch-client/src/client/management-client";
import { ResourcesClient } from "../../console/packages/switch-client/src/client/resources-client";
import { PluginsClient } from "../../console/packages/switch-client/src/client/plugins-client";
import { MessagingClient } from "../../console/packages/switch-client/src/client/messaging-client";
import { ConnectorsClient } from "../../console/packages/switch-client/src/client/connectors-client";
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
      body:
        request.body !== undefined
          ? JSON.stringify(request.body)
          : (request as { formData?: FormData }).formData ?? undefined,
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

  it("workspace admin: tenant, members, api keys, guardrails, counts", async () => {
    const ws = new WorkspaceClient({ call });
    const tenant = await ws.currentTenant();
    expect(tenant.id).toBe("workspace-local");
    expect(tenant.administers).toBe(true);
    const counts = await new AccountClient({ call }).workspaceCounts();
    expect(counts[0].users).toBeGreaterThan(0);
    const members = await ws.members(tenant.id);
    expect(members.some((m) => m.role === "admin" && m.can_change_role === false)).toBe(true);
    const key = await ws.createApiKey("e2e-key", "never");
    expect(key.key.startsWith("swk_")).toBe(true);
    expect(await ws.revealApiKey(key.id)).toBe(key.key);
    await ws.deleteApiKey(key.id);
    const guardrails = await ws.workspaceGuardrails();
    expect(typeof guardrails.checking).toBe("boolean");
    const org = await ws.currentOrganization();
    expect(org.administers).toBe(true);
  });

  it("invitations: create, preview, accept as the manager, consumed", async () => {
    const ws = new WorkspaceClient({ call });
    const account = new AccountClient({ call });
    const tenant = await ws.currentTenant();
    const invite = await ws.createInvitation(tenant.id, { role: "member", email: EMAIL, expires_in_hours: 24, uses_remaining: 1 });
    expect(invite.token).toBeTruthy();
    const preview = await account.previewInvitation(invite.token);
    expect(preview.workspace_name).toBeTruthy();
    const mine = await account.myInvitations();
    const addressed = mine.find((i) => i.id === invite.id);
    expect(addressed).toBeTruthy();
    const accepted = await account.acceptMyInvitation(addressed!);
    expect(accepted.id).toBe("workspace-local");
    const remaining = await ws.invitations(tenant.id);
    expect(remaining.every((i) => i.id !== invite.id)).toBe(true);
  });

  it("management: enrollment code, operations, workspace devices", async () => {
    const mgmt = new ManagementClient({ call });
    const code = await mgmt.createEnrollmentCode();
    expect(code.remote_devices?.supported).toBe(false);
    const op = await mgmt.createOperation({ controller_id: "controller:workers-runtime", agent_id: null, kind: "agent.restart", params: {} });
    expect(op.state).toBe("succeeded");
    const ops = await mgmt.operations("controller:workers-runtime");
    expect(ops.some((o) => o.id === op.id)).toBe(true);
    const workspace = await mgmt.workspaceDevices();
    expect(workspace.managed_agents.length).toBeGreaterThan(0);
  });

  it("registers an agent and reads avatar settings", async () => {
    const avatars = await directory.avatarSettings();
    expect(typeof avatars.third_party_avatars_enabled).toBe("boolean");
    await call("/agents/e2e-registered-agent", { method: "DELETE" }).catch(() => {});
    const registered = await directory.registerKnown("claude_code", "e2e-registered-agent", "from the integration test", {});
    expect(registered.api_key.startsWith("swk_")).toBe(true);
    expect(registered.oauth_client_id).toBeNull();
    await directory.delete(registered.id);
  });

  it("runs a template into a real room, then cleans up", async () => {
    await call("/agents/e2e-templ-agent", { method: "DELETE" }).catch(() => {});
    const runner = createTemplatesClient({ call });
    const result = await runner.runTemplateWithAgents({
      agents: [{
        slot: "main",
        name: "e2e-templ-agent",
        description: "from the integration test",
        displayName: "E2E Templ",
        instructions: null,
        provider: "workers-ai",
        machine: "controller:workers-runtime",
        model: null,
        advancedConfig: null,
        isolation: null,
        autoMode: false,
        autoApprove: [],
        directory: null,
        addressing: null,
        connections: [],
      }],
      yamlText: null,
      inputs: {},
      templateName: "E2E template room",
    });
    expect(result.kind).toBe("created");
    if (result.kind === "created") {
      expect(result.createdAgents[0]?.machine.id).toBe("controller:workers-runtime");
      if (result.room) await call(`/rooms/${result.room.id}`, { method: "DELETE" });
      if (result.createdAgents[0]) await call(`/agents/${result.createdAgents[0].agentId}`, { method: "DELETE" });
    }
  });

  it("account extras: license, acceptance, feature flags, team survey, rename", async () => {
    const account = new AccountClient({ call });
    const license = await account.license();
    expect(license.version).toBe("switch-workers-1.0");
    const accepted = await account.acceptLicense(license.version);
    expect(accepted.accepted_version).toBe(license.version);
    const flags = await account.featureFlags();
    expect(Array.isArray(flags)).toBe(true);
    const survey = await account.answerTeamSurvey({ company_size: "1-10", role: "engineer", use_cases: ["coding"], heard_from: null });
    expect(survey.answers?.company_size).toBe("1-10");
    const me = await account.me();
    await account.changeMyName("E2E Manager");
    const renamed = await account.me();
    expect(renamed.name).toBe("E2E Manager");
    await account.changeMyName(me.name);
  });

  it("resources: reference types, references, documents, packages", async () => {
    const res = new ResourcesClient({ call });
    const types = await res.referenceTypes();
    expect(types.some((t) => t.is_builtin)).toBe(true);
    const ref = await res.createReference({ read_visibility: "public", write_visibility: "public", type: "fact", name: "e2e-ref", description: "", instructions: "", value: { statement: "hi" } });
    expect(ref.name).toBe("e2e-ref");
    const gotRef = await res.getReference(ref.id);
    expect(gotRef.value.statement).toBe("hi");
    const doc = await res.createDocument({ read_visibility: "public", write_visibility: "public", name: "e2e-doc", description: "", instructions: "", content: "hello" });
    expect((await res.getDocument(doc.id)).content).toBe("hello");
    const pkg = await res.createPackage({ read_visibility: "public", write_visibility: "public", name: "e2e-pkg", description: "", instructions: "" });
    expect((await res.getPackage(pkg.id)).name).toBe("e2e-pkg");
    await res.addDocumentToPackage(pkg.id, doc.id);
    expect((await res.getPackage(pkg.id)).documents_count).toBe(1);
    expect((await res.deleteDocument(doc.id)).deleted_id).toBe(doc.id);
    expect((await res.deleteReference(ref.id)).deleted_id).toBe(ref.id);
    expect((await res.deletePackage(pkg.id)).deleted_id).toBe(pkg.id);
  });

  it("plug-ins: install from a manifest, list, setup, remove", async () => {
    const plugins = new PluginsClient({ call });
    const installed = await plugins.install({
      pluginId: "e2e-plugin-1",
      slug: "e2e-plugin",
      name: "E2E Plugin",
      description: "from the integration test",
      store: null,
      urls: ["https://example.com/ui"],
      roomKinds: [],
      actions: [],
      agents: [],
      settings: { token: "fill me" },
      declared: false,
      hosted: false,
      liveVersion: null,
      previewUrlTemplate: null,
      about: { howItWorks: [], color: null, cover: null },
      setup: [],
      needsSetup: 0,
      madeBy: null,
      canManage: false,
      createdAt: new Date().toISOString(),
    } as never);
    expect(installed.plugin.slug).toBe("e2e-plugin");
    expect(installed.secret).toBeNull();
    const list = await plugins.plugins();
    expect(list.some((p) => p.slug === "e2e-plugin")).toBe(true);
    await plugins.fillSetup("e2e-plugin", { token: "filled" });
    const one = await plugins.plugin("e2e-plugin");
    expect(one.needsSetup).toBe(0);
    await plugins.remove("e2e-plugin");
    expect((await plugins.plugins()).some((p) => p.slug === "e2e-plugin")).toBe(false);
  });

  it("messaging installs answer honestly empty", async () => {
    const messaging = new MessagingClient({ call });
    const installs = await messaging.installedApps();
    expect(Array.isArray(installs)).toBe(true);
  });

  it("agent secrets: create, grant, expiry, delete", async () => {
    const conn = new ConnectorsClient({ call });
    const agents = await directory.listAgents();
    expect(agents.length).toBeGreaterThan(0);
    const secret = await conn.createAgentSecret({ name: "E2E_SECRET", value: "hunter2", note: "test", expiresAt: null, delivery: "env" });
    expect(secret.name).toBe("E2E_SECRET");
    await conn.putAgentSecretGrant(secret.id, agents[0].id, { delivery: "env" });
    const secrets = await conn.agentSecrets();
    expect(secrets.find((s) => s.id === secret.id)?.grants.length).toBe(1);
    const change = await conn.setAgentSecretExpiry(secret.id, "2027-01-01T00:00:00Z");
    expect(change.revoked_grants).toBe(1);
    await conn.deleteAgentSecret(secret.id);
  });

  it("provider connections answer not_connected", async () => {
    const conn = new ConnectorsClient({ call });
    const gh = await conn.gitHubConnection();
    expect(gh.status).toBe("not_connected");
  });

  it("decision settings: camelCase shapes, endpoint mode, honest failed test", async () => {
    const ws = new WorkspaceClient({ call });
    const saved = await ws.updateDecisionSettings({ backend: "endpoint", endpoint: "https://example.com/decide", apiKey: "k", threshold: null });
    expect(saved.kind).toBe("saved");
    if (saved.kind === "saved") {
      expect(saved.settings.backend).toBe("endpoint");
      expect(saved.settings.hasKey).toBe(true);
      expect(saved.settings.endpointAllowed).toBe(true);
    }
    const outcome = await ws.testDecisionSettings({ backend: "endpoint", endpoint: "https://example.com/decide", apiKey: "k", threshold: null });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).not.toBeNull();
    expect(typeof outcome.latencyMs).toBe("number");
    const back = await ws.updateDecisionSettings({ backend: "server_default" });
    expect(back.kind).toBe("saved");
  });

  it("service connections: connect by key, grant, check, disconnect", async () => {
    const conn = new ConnectorsClient({ call });
    const agents = await directory.listAgents();
    const connected = await conn.connectServiceWithKey("e2e-service", { api_key: "sk-e2e-1234" });
    expect(connected.external_identity).toContain("1234");
    await conn.setServiceGrant(agents[0].id, "e2e-service", { access: "read", resources: {} });
    const check = await conn.checkServiceGrant(agents[0].id, "e2e-service");
    expect(check.grant?.service).toBe("e2e-service");
    const connections = await conn.serviceConnections();
    const mine = connections.find((c) => c.slug === "e2e-service");
    expect(mine?.status).toBe("active");
    await conn.disconnectService("e2e-service");
    expect((await conn.serviceConnections()).some((c) => c.slug === "e2e-service")).toBe(false);
  });

  it("hosted plug-in: publish a real zip, make live, serve its files", async () => {
    const { zipSync, strToU8 } = await import("fflate");
    const plugins = new PluginsClient({ call });
    await call("/plugins/e2e-hosted", { method: "DELETE" }).catch(() => {});
    const manifest = {
      slug: "e2e-hosted",
      name: "E2E Hosted",
      description: "from the integration test",
      screens: { hosted: true },
      rooms: { kinds: [], actions: [] },
      agents: [],
      settings: {},
      setup: [{ key: "token", type: "text", label: "Token", description: "", required: true }],
    };
    const zip = zipSync({
      "plugin.json": strToU8(JSON.stringify(manifest)),
      "ui/index.html": strToU8("<html><body>HOSTED_E2E_OK</body></html>"),
      "ui/app.js": strToU8("console.log(1);"),
    });
    const version = await plugins.publishPackage(new File([zip as BlobPart], "package.zip"), "e2e");
    expect(version.slug).toBe("e2e-hosted");
    expect(version.files).toBe(2);
    expect(version.previewUrl).toContain("/plugins/e2e-hosted/ui/1/");
    const installed = await plugins.makeLive("e2e-hosted", 1);
    expect(installed.plugin.hosted).toBe(true);
    expect(installed.plugin.liveVersion).toBe(1);
    expect(installed.plugin.urls[0]).toContain("/plugins/e2e-hosted/ui");
    const page = await fetch(`${BASE}/plugins/e2e-hosted/ui/1/index.html`, { headers: { cookie: cookieHeader() } });
    expect(await page.text()).toContain("HOSTED_E2E_OK");
    const live = await fetch(`${BASE}/plugins/e2e-hosted/ui/index.html`, { headers: { cookie: cookieHeader() } });
    expect(live.status).toBe(200);
    await plugins.remove("e2e-hosted");
  });

  it("plug-in action run: makes the room, posts the brief, wires the agent", async () => {
    const plugins = new PluginsClient({ call });
    const chats = new ChatsClient({ call });
    await call("/plugins/e2e-actions", { method: "DELETE" }).catch(() => {});
    // Clear residue from an earlier failed run so names come out unsuffixed.
    const listed = (await (await call("/chats", {})).json()) as { chats?: { roomId: string; name: string }[] };
    for (const chat of listed.chats ?? []) {
      if (chat.name === "Platform standup" || chat.name === "Platform standup 2") {
        await chats.deleteChat(chat.roomId);
      }
    }
    await call("/agents/e2e-standup-bot", { method: "DELETE" }).catch(() => {});
    const manifest = {
      slug: "e2e-actions",
      name: "E2E Actions",
      description: "actions under test",
      screens: { urls: ["https://e2e.example/app"] },
      rooms: {
        kinds: ["e2e-kind"],
        actions: [
          {
            name: "standup",
            title: "Standup room",
            agentsMayRun: true,
            params: [
              { name: "team", type: "string", required: true },
              { name: "helpers", type: "string", multiple: true, default: [] },
            ],
            template: {
              room: {
                name: "{team} standup",
                description: "Daily standup for {team} with {helpers}",
                kind: "e2e-kind",
                agents: ["e2e-standup-bot"],
                brief: "Welcome to {team} standup.",
              },
              kickoff: "Kickoff for {team}",
            },
          },
        ],
      },
      agents: [],
      settings: {},
      setup: [],
    };
    const installed = await plugins.install(manifest as never);
    expect(installed.plugin.actions).toHaveLength(1);
    expect(installed.plugin.actions[0]).toMatchObject({ name: "standup", agentsMayRun: true });
    expect(installed.plugin.actions[0].params[0]).toMatchObject({ name: "team", type: "string", required: true });
    expect(installed.plugin.roomKinds).toContain("e2e-kind");
    const run = await plugins.runAction("e2e-actions", "standup", { team: "Platform", helpers: ["alice", "bob"] });
    expect(run.rooms).toHaveLength(1);
    expect(run.rooms[0].name).toBe("Platform standup");
    const roomId = run.rooms[0].roomId;
    const page = await chats.fetchChatMessages(roomId, { beforeSeq: null, limit: 50 });
    const bodies = page.messages.map((m) => m.body).join("\n");
    expect(bodies).toContain("Kickoff for Platform");
    expect(bodies).toContain("Welcome to Platform standup.");
    const directory = new AgentDirectory({ call });
    expect((await directory.listAgents()).some((a) => a.name === "e2e-standup-bot")).toBe(true);
    await plugins.remove("e2e-actions");
    await chats.deleteChat(roomId);
    await call("/agents/e2e-standup-bot", { method: "DELETE" }).catch(() => {});
  });

  it("room items: a kept store creates, lists and drops items; action runs place them", async () => {
    const chats = new ChatsClient({ call });
    const plugins = new PluginsClient({ call });
    await call("/plugins/e2e-items", { method: "DELETE" }).catch(() => {});
    const chatsList = (await (await call("/chats", {})).json()) as { chats?: { roomId: string; name: string }[] };
    for (const chat of chatsList.chats ?? []) {
      if (chat.name === "e2e-items-room") await chats.deleteChat(chat.roomId);
    }
    await plugins.install({
      slug: "e2e-items",
      name: "E2E Items",
      description: "kept store",
      items: { store: "switch", types: [{ name: "note", instructions: "a note", accesses: ["read"] }] },
      rooms: { kinds: [], actions: [] },
      agents: [],
      settings: {},
      setup: [],
    } as never);
    const rooms = new RoomsClient({ call });
    const room = await rooms.create({ name: "e2e-items-room" });
    const roomIdNew = (room as unknown as { id?: string; roomId?: string }).id ?? (room as unknown as { roomId?: string }).roomId!;
    const made = await chats.createItem(roomIdNew, {
      plugin: "e2e-items",
      type: "note",
      title: "First note",
      summary: { text: "hello" },
    });
    expect(made.plugin).toMatchObject({ slug: "e2e-items", kept: true, baseUrl: null });
    expect(made.revision).toBe(1);
    const listed = await chats.listItems(roomIdNew);
    expect(listed.map((i) => i.title)).toContain("First note");
    await chats.removeItem(roomIdNew, made.itemId);
    expect((await chats.listItems(roomIdNew)).map((i) => i.title)).not.toContain("First note");
    await plugins.remove("e2e-items");
    await chats.deleteChat(roomIdNew);
  });

  it("collaborations answer honestly empty and refuse writes; org workspace admins accept", async () => {
    const messaging = new MessagingClient({ call });
    expect(await messaging.bridges()).toEqual([]);
    expect(await messaging.bridgeTypes()).toEqual([]);
    const refused = await fetch(`${BASE}/collaborations/setup/slack/check`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookieHeader() },
      body: "{}",
    });
    expect(refused.status).toBe(422);
    const ws = new WorkspaceClient({ call });
    const marked = await ws.setOrganizationWorkspaceAdmins("e2e-ws", ["user:manager"]);
    expect(marked.admins).toHaveLength(1);
  });
});
