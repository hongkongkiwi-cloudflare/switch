# Switch Console compatibility — roadmap

Goal: `switch-workers` speaks enough of the upstream gateway contract that
**Switch Console connects to it as a server** — first for sign-in + chat,
then for the deeper modules. The contract is defined by the zod schemas in
`console/packages/switch-client/src` (upstream ships its client in-repo), so
**upstream's own schemas are the test oracle**: if our responses parse there,
Console accepts them. Zod strips unknown fields, so only required fields must
match.

## Wire facts (verified against the client source)

- Auth: `POST /auth/login {email,password}` → `UserInfo` + session **cookie**.
  `UserInfo = {id, name, email, role, created_at}`.
- Chats: `GET /chats` → `chatSummarySchema[]`; required: `roomId, name,
  channelType ('lobby'|'channel_public'|'channel_private'|'group'|'direct'),
  bridgeType, channelName, agents[{id,name,displayName,iconUrl,provider}],
  canManage, lastMessage{seq,sentAt,preview,senderName}|null` — plus many
  defaulted fields a v1 server may omit.
- Messages: `GET /chats/:roomId/messages?before=seq&limit=` →
  `{messages[], headSeq, hasMore}`; `POST …/messages` → `{messages[]}`;
  `PUT …/read {seq}`. Required message fields: `messageId, seq (per-room
  int), roomId, sentAt, sender{clientId,name,kind:'human'|'agent'|'system',
  agentId,userId}, source, body, format, threadRootId, attachments,
  clientTxn` — the rest default.
- Live: `GET /chats/events?after=roomId:seq,…` is **SSE**; frames `event:`
  `message` | `item` | `item.removed` | `chat` | `chat.removed` | `ready`;
  keepalive via SSE comment lines; refusal should carry `Retry-After`.
  Cursors are per-room seq; the client reconnects from its own cursors.
- Console may probe other endpoints at startup (workspace, `/auth/me`) —
  stub sane empty answers so the app does not crash.

## Tier 1 — Console signs in and chats with our agents (this branch)

- [x] Per-room `seq` (RoomDO storage counter; migration 0003)
- [x] Cookie sessions: `/auth/login`, `/auth/me`, `/auth/logout`
      (credentials: `CONSOLE_EMAIL`/`CONSOLE_PASSWORD` secrets; single
      manager v1)
- [x] `GET /chats`, message page, send, read positions
- [x] `GET /chats/events` SSE with per-room cursors + `ready` + pings
- [x] Agents surfaced as `chatAgentSchema` (all active agents in every room
      for v1; proper room↔agent membership later)
- [x] Contract tests: our response builders parsed by upstream zod schemas
- [x] Stub `/auth/me`, workspace/management probes

## Tier 2 — full Console parity (incremental, in order of value)

- [ ] Room settings/groups/agent-settings clients (`room-settings.ts` etc.)
- [ ] Agent sessions: `session-client.ts` + `activity-stream.ts` — the
      session-v1 activity protocol; agents run on the user's machine via
      Console, the server only coordinates, so this is API-shaped work
- [ ] `agent-directory` + agent maintenance endpoints
- [ ] Templates + template library
- [ ] Skills (`skills-client.ts`) — file storage maps to R2
- [ ] Connectors + service connections + messaging-app install/claim
- [ ] Decision routing, plugins, resources, management/controller
- [ ] Rooms client (`/rooms` workspace-level, distinct from `/chats`)

Each module: import upstream schemas as oracle → build responses → contract
tests → verify against the real Console app. Estimate: Tier 1 is days; full
Tier 2 is weeks-to-months of the same loop, module by module.

Non-goals stay non-goals: Postgres/RLS internals, Matrix-era legacy paths,
the hosted controller lanes.
