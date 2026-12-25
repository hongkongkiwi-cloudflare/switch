// Contract tests: parse OUR response builders with UPSTREAM's own zod
// schemas. If these parse, Switch Console will accept the answers — that is
// the whole compatibility claim, checked directly.

import { describe, expect, it } from "vitest";
// Upstream client contracts, straight from the forked repo.
import {
  chatMessageSchema,
  chatSummarySchema,
} from "../../console/packages/switch-client/src/contracts/chats";
import {
  buildChatAgents,
  buildChatMessage,
  buildChatSummary,
  buildUserInfo,
  type MessageRow,
} from "../src/console";

const row: MessageRow = {
  id: 7,
  room_id: "6ac0b222-bbae-45d3-ae09-ceaa0625a75a",
  seq: 5,
  author_type: "agent",
  author: "helper",
  body: "391",
  created_at: "2026-12-25 15:42:56",
};

describe("buildChatMessage vs upstream chatMessageSchema", () => {
  it("a message parses and keeps the required wire fields", () => {
    const parsed = chatMessageSchema.parse(buildChatMessage(row));
    expect(parsed.messageId).toBe("7");
    expect(parsed.seq).toBe(5);
    expect(parsed.sender.kind).toBe("agent");
    expect(parsed.sender.agentId).toBe("agent:helper");
    expect(parsed.body).toBe("391");
  });

  it("human and system senders map to their kinds", () => {
    expect(chatMessageSchema.parse(buildChatMessage({ ...row, author_type: "user" })).sender.kind).toBe("human");
    expect(chatMessageSchema.parse(buildChatMessage({ ...row, author_type: "system" })).sender.kind).toBe("system");
  });

  it("a null seq falls back to the row id", () => {
    expect(chatMessageSchema.parse(buildChatMessage({ ...row, seq: null })).seq).toBe(7);
  });
});

describe("buildChatSummary vs upstream chatSummarySchema", () => {
  it("a chat parses with agents, channel type and last message", () => {
    const summary = buildChatSummary(
      { id: "room-1", name: "general", created_at: "2026-12-25 00:00:00" },
      [{ name: "helper", provider: "workers-ai" }, { name: "triage", provider: "openai" }],
      { seq: 5, sent_at: "2026-12-25 15:42:56", preview: "391", sender: "helper" },
      2,
    );
    const parsed = chatSummarySchema.parse(summary);
    expect(parsed.roomId).toBe("room-1");
    expect(parsed.channelType).toBe("channel_public");
    expect(parsed.agents.map((a) => a.name)).toEqual(["helper", "triage"]);
    expect(parsed.lastMessage?.seq).toBe(5);
    expect(parsed.unreadCount).toBe(2);
    expect(parsed.canManage).toBe(true);
  });

  it("an empty room has a null lastMessage and parses", () => {
    const summary = buildChatSummary(
      { id: "room-2", name: "empty", created_at: "2026-12-25 00:00:00" },
      [],
      null,
      0,
    );
    expect(chatSummarySchema.parse(summary).lastMessage).toBeNull();
  });
});

describe("agent directory entries", () => {
  it("carry the upstream chatAgent shape", () => {
    const [agent] = buildChatAgents([{ name: "helper", provider: "workers-ai" }]) as {
      id: string;
      name: string;
      displayName: string | null;
      iconUrl: string | null;
      provider: string | null;
    }[];
    expect(agent).toEqual({
      id: "agent:helper",
      name: "helper",
      displayName: null,
      iconUrl: null,
      provider: "workers-ai",
    });
  });
});

describe("login payload vs upstream UserInfo", () => {
  it("matches the account-client login contract", () => {
    const info = buildUserInfo("manager@example.com") as {
      id: string;
      name: string;
      email: string;
      role: string;
      created_at: string;
    };
    expect(info).toMatchObject({ id: expect.any(String), email: "manager@example.com" });
    // AccountClient.login parses this with a plain type; the shape must exist.
    expect(Object.keys(info).sort()).toEqual(["created_at", "email", "id", "name", "role"]);
  });
});
