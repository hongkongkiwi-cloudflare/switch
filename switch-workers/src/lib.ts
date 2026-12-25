// Pure logic extracted for testability: no bindings, no runtime imports.

// ── Mentions ─────────────────────────────────────────────────────────────────

export function extractMentions(body: string): string[] {
  // Not preceded by a word char or another '@', so email addresses never fire.
  return [...new Set([...body.matchAll(/(?<![\w@])@([a-z0-9_-]+)/gi)].map((m) => m[1].toLowerCase()))];
}

// ── Auth ─────────────────────────────────────────────────────────────────────

/** Timing-safe string compare over the Worker runtime's crypto.subtle. */
export async function secretsEqual(a: string, b: string): Promise<boolean> {
  if (!a || !b) return false;
  const encoder = new TextEncoder();
  const bytesA = encoder.encode(a);
  const bytesB = encoder.encode(b);
  if (bytesA.byteLength !== bytesB.byteLength) return false;
  return crypto.subtle.timingSafeEqual(bytesA.buffer as ArrayBuffer, bytesB.buffer as ArrayBuffer);
}

export function bearerToken(request: Request, url?: URL): string {
  const header = request.headers.get("authorization")?.replace(/^Bearer /i, "") ?? "";
  if (header) return header;
  // Browsers cannot set headers on WebSocket handshakes; ?token= covers those.
  return url?.searchParams.get("token") ?? "";
}

// ── Slack ────────────────────────────────────────────────────────────────────

export async function verifySlackSignature(
  secret: string,
  timestamp: string | null,
  signature: string | null,
  body: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  if (!timestamp || !signature) return false;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > 300) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${timestamp}:${body}`));
  const expected = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return signature === `v0=${expected}`;
}

export interface SlackMessage {
  channel: string;
  author: string;
  text: string;
}

export function parseSlackEvent(event: unknown): SlackMessage | null {
  const e = event as { type?: string; channel?: string; user?: string; text?: string; bot_id?: string; subtype?: string };
  if (e?.type !== "message" || !e.channel || !e.text || e.bot_id || e.subtype) return null;
  return { channel: e.channel, author: e.user ? `<@${e.user}>` : "slack", text: e.text };
}

// ── Telegram ─────────────────────────────────────────────────────────────────

export interface TelegramMessage {
  chatId: string;
  author: string;
  text: string;
}

export function parseTelegramUpdate(update: unknown): TelegramMessage | null {
  const u = update as { message?: { chat?: { id?: number | string }; from?: { first_name?: string }; text?: string } };
  const message = u?.message;
  if (!message?.chat?.id || !message.text) return null;
  return { chatId: String(message.chat.id), author: message.from?.first_name || "telegram", text: message.text };
}

// ── LLM providers (non-Workers-AI) ───────────────────────────────────────────

export interface ChatTurn {
  author_type: string;
  author: string;
  body: string;
}

export function buildTranscript(turns: ChatTurn[]): string {
  return turns.map((t) => `${t.author}: ${t.body}`).join("\n");
}

export interface ProviderRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

export function buildOpenAIRequest(opts: {
  baseUrl: string | null;
  apiKey: string;
  model: string;
  system: string;
  transcript: string;
  agentName: string;
}): ProviderRequest {
  const base = (opts.baseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
  return {
    url: `${base}/chat/completions`,
    headers: { authorization: `Bearer ${opts.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: opts.model,
      max_tokens: 500,
      messages: [
        {
          role: "system",
          content:
            `${opts.system}\nYou are "${opts.agentName}", one teammate among several in a shared ` +
            `room. Reply as a single short message. Never mention other agents.`,
        },
        { role: "user", content: `Recent room history:\n${opts.transcript}\n\nReply as ${opts.agentName}.` },
      ],
    }),
  };
}

export function buildAnthropicRequest(opts: {
  apiKey: string;
  model: string;
  system: string;
  transcript: string;
  agentName: string;
}): ProviderRequest {
  return {
    url: "https://api.anthropic.com/v1/messages",
    headers: {
      "x-api-key": opts.apiKey,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: opts.model,
      max_tokens: 500,
      system:
        `${opts.system}\nYou are "${opts.agentName}", one teammate among several in a shared ` +
        `room. Reply as a single short message. Never mention other agents.`,
      messages: [
        { role: "user", content: `Recent room history:\n${opts.transcript}\n\nReply as ${opts.agentName}.` },
      ],
    }),
  };
}

export function extractOpenAIReply(payload: unknown): string {
  const choices = (payload as { choices?: { message?: { content?: string } }[] })?.choices;
  const text = choices?.[0]?.message?.content ?? "";
  return typeof text === "string" ? text.trim() : "";
}

export function extractAnthropicReply(payload: unknown): string {
  const content = (payload as { content?: { type?: string; text?: string }[] })?.content;
  const text = Array.isArray(content)
    ? content
        .filter((block) => block.type === "text")
        .map((block) => block.text ?? "")
        .join("")
    : "";
  return text.trim();
}
