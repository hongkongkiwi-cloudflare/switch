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

- [x] Room settings/groups/agent-settings clients (`room-settings.ts` etc.):
      `/rooms` list/create/get/patch/delete, agents attach/detach + per-agent
      room settings, roles CRUD, routing read/write, group filing, archive/
      unarchive, `/room-groups` CRUD + `PUT /room-groups/:id/rooms`
- [x] Agent sessions surface: `GET /chats/:room/activity` → empty
      `{items, approvals}`, `POST /chats/:room/controls` → `commandId`,
      `POST /chats/:room/warm`, `GET /chats/activity/events` SSE (`ready` +
      a disclosed unsupported note), `/agent-sessions/.../answer`. Real
      activity needs sessions on a user's machine — our agents run in the
      Worker, so the honest answer is an empty stream, not a fake one.
- [x] `agent-directory`: `/agents` list (allPages-compatible), create,
      get/patch/delete, rename/display-name/description/icon PUTs,
      `/agents/known-types`, `/agents/icon-choices`
- [x] Templates: list/get/create/patch/delete in D1, `/templates/validate`,
      run accepted
- [x] Skills: list/get/create/patch/delete, share/unshare/duplicate,
      attach to agents and rooms (`/agents/:id/skills`, `/rooms/:id/skills`),
      `/skills/limits`, sharing-setting, import (accepted), removal notices
- [x] Stubs with real shapes: `/auth/config`, `/auth/session`,
      `/decision-settings`, `/management/providers|controllers`,
      `/chats/agent-candidates`, `/rooms/agent-candidates`, plugins,
      references/documents/packages, service-connections, messaging-apps,
      connector-apps (disclosed unsupported), agent-secrets
- [ ] Connectors with real external services (needs connector runtime —
      out of scope for a Workers-only server)
- [ ] Decision routing with a real decision service
- [ ] Management with real agent controllers (machines)

Each module: import upstream schemas as oracle → build responses → contract
tests → verify against the real Console app. Estimate: Tier 1 is days; full
Tier 2 is weeks-to-months of the same loop, module by module.

Non-goals stay non-goals: Postgres/RLS internals, Matrix-era legacy paths,
the hosted controller lanes.
