# Switch Workers — the Workers-native rebuild

Greenfield rebuild of the Switch Rooms concept on a pure Cloudflare stack.
No external database, no VPS, no containers: **Workers + D1 + one Durable
Object per room + Workers AI**. It is deliberately *not* compatible with the
upstream Python server or Switch Console — that compatibility is what the
`deploy/cloudflare` (Containers) option in this repo is for.

## What works today

- **Rooms**: create/list rooms; messages persisted in D1; live fan-out over
  WebSocket (Durable Object hibernation API).
- **Agents**: register named agents with instructions; a message mentioning
  `@name` makes every matching active agent answer using Workers AI, with the
  room's last 20 messages as context. Agent replies never trigger further
  agent runs (loop guard).
- **Ingress**: Telegram webhook (secret path) and Slack events (signature
  verified) map chats/channels to rooms via `room_links`.
- **Minimal chat UI** at `/` (room list, live messages, send, demo agent
  creation) — vanilla HTML, no build step.

## Deploy

```sh
npm install
npx wrangler d1 create switch-db        # put the id into wrangler.jsonc
npm run db:init                         # apply schema.sql
npx wrangler secret put ADMIN_TOKEN     # openssl rand -hex 24
npx wrangler secret put TELEGRAM_SECRET # openssl rand -hex 16 (optional)
npx wrangler secret put SLACK_SIGNING_SECRET  # optional
npm run deploy
```

Live deployment: `https://switch-workers.andy-c48.workers.dev` (account Andy
Personal). The `ADMIN_TOKEN` gates room/agent/link management; room reads,
message posts and the UI are currently open — put Cloudflare Access on the
hostname before real use.

## API

| Method | Path | Auth | Purpose |
| ------ | ---- | ---- | ------- |
| GET | `/api/rooms` | — | list rooms |
| POST | `/api/rooms` | admin | create room `{name}` |
| GET | `/api/rooms/:name/messages?limit=` | — | recent messages (oldest first) |
| POST | `/api/rooms/:name/messages` | — | post `{author, body}`; `@mention` triggers agents |
| GET | `/api/rooms/:name/ws` | — | WebSocket; receives `{type:"message", message}` |
| GET | `/api/agents` | — | list agents |
| POST | `/api/agents` | admin | create `{name, model?, instructions?}` |
| POST | `/api/links` | admin | bind `{provider, external_id, room}` |
| POST | `/webhook/telegram/:secret` | secret | Telegram updates |
| POST | `/webhook/slack` | signing | Slack events + `url_verification` |

## Messaging setup

- **Telegram**: create a bot with BotFather, then set the webhook to
  `https://<host>/webhook/telegram/<TELEGRAM_SECRET>`, and link the chat:
  `POST /api/links {"provider":"telegram","external_id":"<chat_id>","room":"general"}`.
- **Slack**: point the app's Request URL at `/webhook/slack`, subscribe to
  `message` events, link the channel id via `/api/links` with
  `provider: "slack"`.

## Architecture notes

- `RoomDO` (one per room, addressed `getByName(roomId)`) is the **single
  writer** for a room's messages and the WebSocket fan-out point; D1 is the
  durable store. Hibernation means idle rooms cost nothing and drop nothing.
- Agent replies run in the Worker via `ctx.waitUntil`, calling Workers AI
  (`DEFAULT_MODEL`, overridable per agent row).
- Inbound chat messages appear in rooms; agent replies are room-only in v1 —
  they do not yet post back to Telegram/Slack.

## Deliberately out of scope (vs upstream Switch)

Switch Console compatibility, providers beyond Workers AI, connectors,
templates, roles/billing. `deploy/cloudflare/` (Containers + Neon) covers the
faithful-stack path when upstream compatibility matters.
