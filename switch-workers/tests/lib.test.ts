import { describe, expect, it } from "vitest";
import {
  buildAnthropicRequest,
  buildOpenAIRequest,
  buildTranscript,
  extractAnthropicReply,
  extractMentions,
  extractOpenAIReply,
  parseSlackEvent,
  parseTelegramUpdate,
  verifySlackSignature,
} from "../src/lib";

describe("extractMentions", () => {
  it("finds mentions case-insensitively and deduplicates", () => {
    expect(extractMentions("@Helper please look, then @HELPER again")).toEqual(["helper"]);
  });
  it("finds multiple distinct agents", () => {
    expect(extractMentions("@triage hand off to @fixer")).toEqual(["triage", "fixer"]);
  });
  it("ignores email addresses", () => {
    // '@' in an email is preceded by a word char, so the lookbehind skips it.
    expect(extractMentions("mail me at bob@example.com or @bob")).toEqual(["bob"]);
  });
  it("returns empty for no mentions", () => {
    expect(extractMentions("nothing to see")).toEqual([]);
  });
});

describe("secretsEqual / slack signature", () => {
  const secret = "signingsecret";
  const nowMs = 1_700_000_000_000;
  const ts = String(Math.floor(nowMs / 1000));

  async function sign(timestamp: string, body: string): Promise<string> {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${timestamp}:${body}`));
    return "v0=" + [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  it("accepts a correct fresh signature", async () => {
    const body = "payload";
    const sig = await sign(ts, body);
    expect(await verifySlackSignature(secret, ts, sig, body, nowMs)).toBe(true);
  });

  it("rejects a wrong body, wrong secret, stale timestamp, or missing parts", async () => {
    const sig = await sign(ts, "payload");
    expect(await verifySlackSignature(secret, ts, sig, "tampered", nowMs)).toBe(false);
    expect(await verifySlackSignature("other", ts, sig, "payload", nowMs)).toBe(false);
    expect(await verifySlackSignature(secret, String(Number(ts) - 4000), sig, "payload", nowMs)).toBe(false);
    expect(await verifySlackSignature(secret, null, sig, "payload", nowMs)).toBe(false);
    expect(await verifySlackSignature(secret, ts, null, "payload", nowMs)).toBe(false);
  });
});

describe("parseTelegramUpdate", () => {
  it("extracts chat id, author and text", () => {
    expect(
      parseTelegramUpdate({ message: { chat: { id: 42 }, from: { first_name: "Andy" }, text: "hi @helper" } }),
    ).toEqual({ chatId: "42", author: "Andy", text: "hi @helper" });
  });
  it("returns null for edits, non-text and malformed payloads", () => {
    expect(parseTelegramUpdate({ edited_message: { chat: { id: 1 }, text: "x" } })).toBeNull();
    expect(parseTelegramUpdate({ message: { chat: { id: 1 } } })).toBeNull();
    expect(parseTelegramUpdate({})).toBeNull();
    expect(parseTelegramUpdate(null)).toBeNull();
  });
});

describe("parseSlackEvent", () => {
  it("extracts channel, user and text", () => {
    expect(parseSlackEvent({ type: "message", channel: "C1", user: "U1", text: "hello" })).toEqual({
      channel: "C1",
      author: "<@U1>",
      text: "hello",
    });
  });
  it("skips bot messages, subtypes and non-messages", () => {
    expect(parseSlackEvent({ type: "message", channel: "C1", bot_id: "B1", text: "x" })).toBeNull();
    expect(parseSlackEvent({ type: "message", channel: "C1", subtype: "message_changed", text: "x" })).toBeNull();
    expect(parseSlackEvent({ type: "reaction", channel: "C1" })).toBeNull();
  });
});

describe("provider request builders", () => {
  const input = {
    apiKey: "sk-test",
    model: "gpt-test",
    system: "Be brief.",
    transcript: "andy: hi\nhelper: hello",
    agentName: "helper",
  };

  it("openai: hits the base url with bearer auth and chat format", () => {
    const req = buildOpenAIRequest({ ...input, baseUrl: "http://127.0.0.1:8080/v1/" });
    expect(req.url).toBe("http://127.0.0.1:8080/v1/chat/completions");
    expect(req.headers.authorization).toBe("Bearer sk-test");
    const parsed = JSON.parse(req.body);
    expect(parsed.model).toBe("gpt-test");
    expect(parsed.messages[0].role).toBe("system");
    expect(parsed.messages[0].content).toContain('You are "helper"');
  });

  it("openai: defaults to api.openai.com when no base url", () => {
    const req = buildOpenAIRequest({ ...input, baseUrl: null });
    expect(req.url).toBe("https://api.openai.com/v1/chat/completions");
  });

  it("anthropic: uses x-api-key and the messages format", () => {
    const req = buildAnthropicRequest({ ...input, apiKey: "sk-ant", model: "claude-x" });
    expect(req.url).toBe("https://api.anthropic.com/v1/messages");
    expect(req.headers["x-api-key"]).toBe("sk-ant");
    expect(req.headers["anthropic-version"]).toBe("2023-06-01");
    const parsed = JSON.parse(req.body);
    expect(parsed.system).toContain('You are "helper"');
    expect(parsed.messages).toHaveLength(1);
  });
});

describe("reply extraction", () => {
  it("openai: first choice message content", () => {
    expect(extractOpenAIReply({ choices: [{ message: { content: " 391 " } }] })).toBe("391");
    expect(extractOpenAIReply({})).toBe("");
    expect(extractOpenAIReply(null)).toBe("");
  });
  it("anthropic: concatenated text blocks", () => {
    expect(
      extractAnthropicReply({ content: [{ type: "text", text: "39" }, { type: "text", text: "1" }] }),
    ).toBe("391");
    expect(extractAnthropicReply({ content: [{ type: "tool_use" }] })).toBe("");
  });
});

describe("buildTranscript", () => {
  it("joins author and body per line", () => {
    expect(buildTranscript([
      { author_type: "user", author: "andy", body: "hi" },
      { author_type: "agent", author: "helper", body: "hello" },
    ])).toBe("andy: hi\nhelper: hello");
  });
});
