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

async function generateReply(env: Env, roomId: string, agent: AgentSpec, sinceMessageId: number): Promise<string> {
  const { results } = await env.DB.prepare(
    "SELECT author_type, author, body FROM messages WHERE room_id = ?1 AND id <= ?2 " +
      "ORDER BY id DESC LIMIT 20",
  )
    .bind(roomId, sinceMessageId)
    .all<{ author_type: string; author: string; body: string }>();
  const transcript = buildTranscript(results.reverse());

  const provider = agent.provider || "workers-ai";
  if (provider === "anthropic") {
    if (!env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY not set");
    if (!agent.model) throw new Error("anthropic agent needs a model");
    const request = buildAnthropicRequest({
      apiKey: env.ANTHROPIC_API_KEY,
      model: agent.model,
      system: agent.instructions,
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
      system: agent.instructions,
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
          `${agent.instructions}\nYou are "${agent.name}", one teammate among several in a shared ` +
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
