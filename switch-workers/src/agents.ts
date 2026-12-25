// Agent runs: build context from the room, call the agent's provider, post
// the reply, and mirror it to linked chats. Shared by the HTTP API and the
// Console /chats contract.

import {
  buildAnthropicRequest,
  buildOpenAIRequest,
  buildTranscript,
  extractAnthropicReply,
  extractOpenAIReply,
} from "./lib";
import { decideAgent } from "./decision";
import { workspaceDefaultRouting } from "./tier2";

export interface AgentSpec {
  name: string;
  provider: string;
  model: string | null;
  instructions: string;
}

export async function runAgent(env: Env, roomId: string, agent: AgentSpec, sinceMessageId: number): Promise<void> {
  try {
    const reply = await generateReply(env, roomId, agent, sinceMessageId);
    await postToRoom(env, roomId, "agent", agent.name, reply);
    await mirrorToChats(env, roomId, `${agent.name}: ${reply}`, undefined);
  } catch (error) {
    await postToRoom(
      env,
      roomId,
      "system",
      "switch",
      `agent ${agent.name} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Everything that happens after a message lands: mirror it to linked chats,
 * run agents the text names, and — when no one is named and the room's (or
 * the workspace's default) routing mode is auto_route — ask the decision
 * model who answers. Shared by the HTTP API and the Console /chats contract. */
export async function dispatchNewMessage(
  env: Env,
  roomId: string,
  message: { id: number },
  mentions: string[],
  authorType: "user" | "agent" | "system",
  body: string,
  originProvider?: string,
): Promise<void> {
  await mirrorToChats(env, roomId, body, originProvider);
  const { results: agents } = await env.DB.prepare(
    "SELECT name, provider, model, instructions FROM agents WHERE active = 1",
  ).all<{ name: string; provider: string; model: string | null; instructions: string }>();

  const named = agents.filter((a) => mentions.includes(a.name.toLowerCase()));
  if (named.length > 0) {
    // We are already running as background work (ctx.waitUntil), so run the
    // agents here — a nested ctx.waitUntil never registers.
    for (const agent of named) {
      await runAgent(env, roomId, agent, message.id);
    }
    return;
  }
  if (authorType !== "user") return;
  await autoRoute(env, roomId, message.id, body, agents);
}

/** Auto-route: ask the decision model which agent takes an unaddressed
 * message. No fit and no triage agent -> stay quiet, like mentions_only. */
async function autoRoute(
  env: Env,
  roomId: string,
  messageId: number,
  body: string,
  agents: { name: string; provider: string; model: string | null; instructions: string }[],
): Promise<void> {
  const room = await env.DB.prepare("SELECT settings_json FROM rooms WHERE id = ?1")
    .bind(roomId)
    .first<{ settings_json: string }>();
  let mode: string | null = null;
  let fallbackId: string | null = null;
  if (room) {
    try {
      const settings = JSON.parse(room.settings_json || "{}") as Record<string, unknown>;
      mode = (settings.routing_mode as string | undefined) ?? null;
      fallbackId = (settings.fallback_agent_id as string | undefined) ?? null;
    } catch {
      mode = null;
    }
  }
  if (!mode) mode = await workspaceDefaultRouting(env);
  if (mode !== "auto_route") return;

  const candidates = agents.map((a) => ({ id: a.name, name: a.name, description: a.instructions }));
  const decision = await decideAgent(env.AI, env.DEFAULT_MODEL, candidates, body);
  const pick = decision.agentId ? agents.find((a) => a.name === decision.agentId) ?? null : null;
  if (pick) {
    await runAgent(env, roomId, pick, messageId);
    return;
  }
  if (fallbackId) {
    const fallback = agents.find((a) => a.name.toLowerCase() === fallbackId!.toLowerCase());
    if (fallback) {
      await runAgent(env, roomId, fallback, messageId);
      return;
    }
  }
  if (decision.error) {
    // Fail visibly, once per message, without blocking the sender.
    await postToRoom(env, roomId, "system", "switch", `auto-route could not decide: ${decision.error}`);
  }
}

/** The room's library — attached references, documents and package items —
 * as a system-prompt block, capped so a big library cannot swamp a reply. */
async function roomLibrary(env: Env, roomId: string): Promise<string> {
  const CAP = 8_000;
  const { results: links } = await env.DB.prepare(
    "SELECT resource_kind, resource_id FROM resource_rooms WHERE room_id = ?1",
  )
    .bind(roomId)
    .all<{ resource_kind: string; resource_id: string }>();
  let out = "";
  for (const { resource_kind, resource_id } of links) {
    if (out.length >= CAP) break;
    if (resource_kind === "document") {
      const row = await env.DB.prepare(
        "SELECT name, instructions, content FROM documents WHERE id = ?1",
      )
        .bind(resource_id)
        .first<{ name: string; instructions: string; content: string }>();
      if (!row) continue;
      out += `\n## Document: ${row.name}\n${row.instructions ? `(${row.instructions})\n` : ""}${row.content.slice(0, CAP - out.length)}\n`;
    } else if (resource_kind === "reference") {
      const row = await env.DB.prepare(
        "SELECT name, type, instructions, value_json FROM references_tbl WHERE id = ?1",
      )
        .bind(resource_id)
        .first<{ name: string; type: string; instructions: string; value_json: string }>();
      if (!row) continue;
      out += `\n## Reference (${row.type}): ${row.name}\n${row.instructions ? `(${row.instructions})\n` : ""}${row.value_json.slice(0, CAP - out.length)}\n`;
    } else if (resource_kind === "package") {
      const { results: refs } = await env.DB.prepare(
        "SELECT r.name, r.type, r.instructions, r.value_json FROM package_items pi JOIN references_tbl r ON r.id = pi.item_id WHERE pi.package_id = ?1 AND pi.kind = 'reference'",
      )
        .bind(resource_id)
        .all<{ name: string; type: string; instructions: string; value_json: string }>();
      for (const row of refs) {
        if (out.length >= CAP) break;
        out += `\n## Reference (${row.type}): ${row.name}\n${row.instructions ? `(${row.instructions})\n` : ""}${row.value_json.slice(0, CAP - out.length)}\n`;
      }
      const { results: docs } = await env.DB.prepare(
        "SELECT d.name, d.instructions, d.content FROM package_items pi JOIN documents d ON d.id = pi.item_id WHERE pi.package_id = ?1 AND pi.kind = 'document'",
      )
        .bind(resource_id)
        .all<{ name: string; instructions: string; content: string }>();
      for (const row of docs) {
        if (out.length >= CAP) break;
        out += `\n## Document: ${row.name}\n${row.instructions ? `(${row.instructions})\n` : ""}${row.content.slice(0, CAP - out.length)}\n`;
      }
    }
  }
  return out.trim() ? `\n\n--- The room's library (use it; prefer it over your priors):\n${out}` : "";
}

async function generateReply(env: Env, roomId: string, agent: AgentSpec, sinceMessageId: number): Promise<string> {
  const { results } = await env.DB.prepare(
    "SELECT author_type, author, body FROM messages WHERE room_id = ?1 AND id <= ?2 " +
      "ORDER BY id DESC LIMIT 20",
  )
    .bind(roomId, sinceMessageId)
    .all<{ author_type: string; author: string; body: string }>();
  const transcript = buildTranscript(results.reverse());
  const library = await roomLibrary(env, roomId);
  const system = `${agent.instructions ?? ""}${library}`;

  const provider = agent.provider || "workers-ai";
  if (provider === "anthropic") {
    if (!env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY not set");
    if (!agent.model) throw new Error("anthropic agent needs a model");
    const request = buildAnthropicRequest({
      apiKey: env.ANTHROPIC_API_KEY,
      model: agent.model,
      system,
      transcript,
      agentName: agent.name,
    });
    const response = await fetch(request.url, { method: "POST", headers: request.headers, body: request.body });
    const reply = extractAnthropicReply(await response.json());
    if (!reply) throw new Error("anthropic returned no content");
    return reply;
  }

  if (provider === "openai" || provider === "openai-compatible") {
    if (!env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY not set");
    if (!agent.model) throw new Error("openai agent needs a model");
    const request = buildOpenAIRequest({
      baseUrl: env.OPENAI_BASE_URL ?? null,
      apiKey: env.OPENAI_API_KEY,
      model: agent.model,
      system,
      transcript,
      agentName: agent.name,
    });
    const response = await fetch(request.url, { method: "POST", headers: request.headers, body: request.body });
    const reply = extractOpenAIReply(await response.json());
    if (!reply) throw new Error("openai returned no content");
    return reply;
  }

  // workers-ai (default)
  const result = await env.AI.run(env.DEFAULT_MODEL, {
    messages: [
      {
        role: "system",
        content:
          `${system}\nYou are "${agent.name}", one teammate among several in a shared ` +
          `room. Reply as a single short message. Never mention other agents.`,
      },
      { role: "user", content: `Recent room history:\n${transcript}\n\nReply as ${agent.name}.` },
    ],
  });
  const reply = typeof result === "object" && result && "response" in result ? String(result.response).trim() : "";
  if (!reply) throw new Error("workers-ai returned no content");
  return reply;
}

export function postToRoom(
  env: Env,
  roomId: string,
  authorType: "user" | "agent" | "system",
  author: string,
  body: string,
): Promise<unknown> {
  return env.ROOMS.getByName(roomId).post(authorType, author, body);
}

/** Send a message to every chat linked to the room except `originProvider`.
 * Best-effort: a dead chat must never break the room. */
export async function mirrorToChats(
  env: Env,
  roomId: string,
  text: string,
  originProvider?: string,
): Promise<void> {
  if (!env.TELEGRAM_BOT_TOKEN && !env.SLACK_BOT_TOKEN) return;
  const { results } = await env.DB.prepare(
    "SELECT provider, external_id FROM room_links WHERE room_id = ?1",
  )
    .bind(roomId)
    .all<{ provider: string; external_id: string }>();
  for (const link of results) {
    if (link.provider === originProvider) continue;
    try {
      if (link.provider === "telegram" && env.TELEGRAM_BOT_TOKEN) {
        await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: link.external_id, text }),
        });
      } else if (link.provider === "slack" && env.SLACK_BOT_TOKEN) {
        await fetch("https://slack.com/api/chat.postMessage", {
          method: "POST",
          headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify({ channel: link.external_id, text }),
        });
      }
    } catch {
      // Skip; mirroring is a fan-out convenience, not a delivery guarantee.
    }
  }
}
