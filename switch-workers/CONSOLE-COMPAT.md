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
- [x] Agent directory: `/agents` list (allPages-compatible), create,
      get/patch/delete, rename, display-name/description/icon PUTs,
      `/agents/known-types`, `/agents/icon-choices`
- [x] Templates: list/get/create/patch/delete in D1, `/templates/validate`,
      run accepted
- [x] Skills: list/get/create/patch/delete, share/unshare/duplicate,
      attach to agents and rooms, `/skills/limits`, sharing-setting, import
      (accepted), removal notices
- [x] Session surface, honestly empty: `GET /chats/:room/activity` →
      `{items: [], approvals: []}` (our agents run in the Worker, not on a
      user's machine), controls → `commandId`, warm ok, activity SSE sends
      `ready` plus a disclosed unsupported note
- [x] Runtime features: threads (`threadRootId` on send, the thread
      messages page), attachments (multipart upload to D1, served back,
      metadata on the message), schedules (cron or one-off, run by the
      Worker's own cron trigger — evaluated in UTC, disclosed), auto-route
      (Workers AI decision backend, room-level and workspace default, triage
      fallback), decision settings (`/decision-settings`,
      `/decision-settings/default-routing`, a real `/decision-settings/test`
      that runs a decision), management (the Worker reports itself as the
      one controller; agents as managed agents)
- [x] Stubs with real shapes: `/auth/config`, `/auth/session`,
      `/management/providers`, plugins, references/documents/packages,
      service-connections, messaging-apps, agent-secrets; `/chats` answers
      `{chats: [...]}` and `/auth/me` carries `has_password` (found by the
      client-level integration test)
- [x] Client-level integration test: upstream's own switch-client classes
      (Account/Chats/Rooms/RoomGroups/Directory/Settings/Templates/Skills)
      driven against the live server with a cookie jar —
      `SWITCH_E2E_BASE=… npx vitest run tests/client-integration.test.ts`
- [x] Connectors + service connections: honest, disclosed stubs — a
      Workers-only server has no connector runtime
- [ ] Decision routing with an external endpoint (refused with a disclosed
      422; the server's own Workers AI backend is implemented)
- [ ] Management with real enrolled machines (nothing to enroll — agents run
      in the Worker)

Each module: import upstream schemas as oracle → build responses → contract
tests → verify against the real Console app. Estimate: Tier 1 is days; full
Tier 2 is weeks-to-months of the same loop, module by module.

Non-goals stay non-goals: Postgres/RLS internals, Matrix-era legacy paths,
the hosted controller lanes.
