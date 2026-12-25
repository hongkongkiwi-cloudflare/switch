# Switch Workers — the Workers-native rebuild

Greenfield rebuild of the Switch Rooms concept on a pure Cloudflare stack.
No external database, no VPS, no containers: **Workers + D1 + one Durable
Object per room + Workers AI**. It is deliberately *not* compatible with the
upstream Python server or Switch Console — that compatibility is what the
`deploy/cloudflare` (Containers) option in this repo is for.

## What works

- **Rooms**: create/list rooms; messages persisted in D1; live fan-out over
  WebSocket (Durable Object hibernation API).
- **Agents**: named agents answer `@mentions` with the room's last 20
  messages as context, via four providers:
  - `workers-ai` (default, no key needed; `DEFAULT_MODEL` var, default
    `@cf/meta/llama-3.3-70b-instruct-fp8-fast`)
  - `openai` / `openai-compatible` (per-agent `model` required; uses
    `OPENAI_API_KEY` secret; `OPENAI_BASE_URL` var points the
    compatible flavour at any OpenAI-shaped endpoint — vLLM, Ollama, proxies)
  - `anthropic` (`ANTHROPIC_API_KEY` secret, per-agent `model`)
  - Agent replies never trigger further agent runs (loop guard).
- **Two-way chat bridge**: rooms can link Telegram chats and Slack channels.
  Anything posted from the UI or another chat is mirrored to the rest, and
  every agent reply is mirrored to all linked chats. Requires
  `TELEGRAM_BOT_TOKEN` / `SLACK_BOT_TOKEN` secrets for outbound; without
  them mirroring is silently skipped.
- **Auth**:
  - `ACCESS_TOKEN` (secret): gates room reads, message posts and WebSocket
    handshakes (`Authorization: Bearer …`, or `?token=` for WS). **Unset
    means open** — set it before real use.
  - `ADMIN_TOKEN` (secret): room/agent/link management.
  - `CF_ACCESS_TEAM` + `CF_ACCESS_AUD` (optional): verify the Cloudflare
    Access JWT on every request, layered on top of the tokens above.
- **Minimal chat UI** at `/` (rooms, live messages, send, demo agent).
- **Tests**: `npm test` — 16 unit tests over the pure logic (mentions with
  email-address guard, Slack signature verification incl. freshness, Telegram
  and Slack event parsing, OpenAI/Anthropic request builders and reply
  extraction).

## Deploy

```sh
npm install
npx wrangler d1 create switch-db        # put the id into wrangler.jsonc
npm run db:init                         # apply schema.sql
npx wrangler secret put ACCESS_TOKEN    # openssl rand -hex 24 (team access)
npx wrangler secret put ADMIN_TOKEN     # openssl rand -hex 24 (management)
npx wrangler secret put TELEGRAM_SECRET # openssl rand -hex 16 (optional)
npx wrangler secret put TELEGRAM_BOT_TOKEN  # outbound Telegram (optional)
npx wrangler secret put SLACK_SIGNING_SECRET # optional
npx wrangler secret put SLACK_BOT_TOKEN     # outbound Slack (optional)
npx wrangler secret put OPENAI_API_KEY      # optional providers
npx wrangler secret put ANTHROPIC_API_KEY   # optional
npm test
npm run deploy
```

Schema upgrades for an existing database: apply files in `migrations/`.

-- Migration 0004 adds the Tier 2 tables (room_groups, room_agents, room_roles,
-- templates, skills) and room/agent metadata columns.

Console connects with the same URL it would use for any Switch server (the
`/chats` gateway contract); sign in with the `CONSOLE_EMAIL` /
`CONSOLE_PASSWORD` secrets. Tokens used on a live deployment are generated
locally; rotate via `wrangler secret put` whenever you like.

## API

| Method | Path | Auth | Purpose |
| ------ | ---- | ---- | ------- |
| GET | `/api/rooms` | access | list rooms |
| POST | `/api/rooms` | admin | create room `{name}` |
| GET | `/api/rooms/:name/messages?limit=` | access | recent messages (oldest first) |
| POST | `/api/rooms/:name/messages` | access | post `{author, body}`; `@mention` triggers agents |
| GET | `/api/rooms/:name/ws` | access (`?token=`) | WebSocket; `{type:"message", message}` events |
| GET | `/api/agents` | access | list agents |
| POST | `/api/agents` | admin | create `{name, provider?, model?, instructions?}` |
| POST | `/api/links` | admin | bind `{provider, external_id, room}` |
| POST | `/webhook/telegram/:secret` | secret | Telegram updates |
| POST | `/webhook/slack` | signing | Slack events + `url_verification` |

## Messaging setup

- **Telegram**: create a bot with BotFather, set the webhook to
  `https://<host>/webhook/telegram/<TELEGRAM_SECRET>`, link the chat:
  `POST /api/links {"provider":"telegram","external_id":"<chat_id>","room":"general"}`,
  and set `TELEGRAM_BOT_TOKEN` so replies reach the chat.
- **Slack**: Request URL `/webhook/slack`, subscribe to `message` events,
  link the channel via `/api/links` (`provider: "slack"`), and set
  `SLACK_BOT_TOKEN` (with `chat:write`) for replies and mirroring.

## Architecture notes

- `RoomDO` (one per room, addressed `getByName(roomId)`) is the **single
  writer** for a room's messages and the WebSocket fan-out point; D1 is the
  durable store. Hibernation means idle rooms cost nothing and drop nothing.
- Agent runs happen in the Worker via `ctx.waitUntil`; providers are plain
  `fetch` adapters in `src/lib.ts` (pure, unit-tested).
- Mirroring is best-effort (`ctx.waitUntil`): a dead chat never blocks a room.

## Deliberately out of scope (vs upstream Switch)

Switch Console compatibility, per-agent BYO keys in the database (provider
keys are account-level secrets), connectors, templates, roles/billing.
`deploy/cloudflare/` (Containers + Neon) covers the faithful-stack path when
upstream compatibility matters.
