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
- [x] Workspace admin: `/tenants/current` + counts + switch, members
      (manager + accepted invitations), invitations (create/preview/accept,
      consume on use), API keys (create/reveal/delete), workspace + org
      guardrails, org services, retention policy with a real preview count,
      people (from messages) and erasures (real deletions), budgets, usage
      (honestly empty — Workers AI calls are not metered), `/license` +
      acceptance, feature flags (honestly empty), team survey, `/auth/me`
      PATCH rename + password change (PBKDF2 override honored at login) +
      deletion check (refused, self-hosted), support requests stored for the
      operator, ecosystem graph built from real agents and rooms
- [x] Management: enrollment codes (real codes; remote devices disclosed
      unsupported), operations (create + list, the Worker is the controller,
      an operation against it succeeds with a note), `/management/workspace`
      devices + managed agents + operations
- [x] Agent registration: `/agents/register` + `/agents/register-other`
      (real agent rows + an agent API key), `/agents/avatar-settings`
- [x] Template runs: `/rooms/from-template` (creates agents + room, adopts
      existing names, refuses unsupported providers with problems),
      `/rooms/from-template-document`
- [x] Library: reference types (3 builtins seeded + user CRUD), references,
      documents, packages (with `addReferenceToPackage`/`addDocumentToPackage`
      and counts) — all real D1 state
- [x] Plug-ins: install/replace/remove from a manifest (`{plugins:[...]}`),
      setup fill + needsSetup, secret rotation, versions list/detail/make-live,
      drafts; hosted package upload and action runs are refused with disclosed
      reasons (the Worker cannot unzip packages or run plug-in actions)
- [x] Messaging apps: install records (`{installs:[...]}`), claim endpoint
      refuses without `TELEGRAM_BOT_TOKEN`, installs of platform apps refuse
      (no platform app registered)
- [x] Agent secrets: create/update, grants per agent (revisioned), expiry
      (revokes grants, reports how many), deliveries (empty until a
      controller reports one), requests + decline
- [x] Custom connectors: remote MCP servers — inspect (real `initialize`
      probe), test (real `tools/list`), CRUD, connect (real tool listing),
      icon (honestly null)
- [x] Provider connections: GitHub status (not_connected until configured)
- [x] The change socket (`/gateway/changes/ws`): a Durable Object holds every
      connected Console, says hello with the kinds it covers, pings, and
      pushes `{event:'changed'}` notices fired by the route handlers — lists
      refresh live instead of polling
- [x] `fetchChatMedia` (`GET /chats/:room/media?uri=`) serves attachment
      bytes by the URI a message carries
- [x] Skills: `remove-from-workspace` (real delete with counts),
      `reimport` refused with a disclosed reason (no connector runtime);
      `removal-preview` existed
- [x] `/feature-flags` answers every flag Console reads: the features this
      build serves are on (`agent_chats`, `group_chats`, `agent_management`,
      `agent_secrets`, `decision_routing`, `skills`, `custom_connectors`,
      `service_connections`, `local_apps`, `additional_agent_providers`);
      the Switch Cloud ones stay off — there is no cloud here
- [x] Schedules run in the schedule's timezone (IANA, via Intl; DST
      resolved by double offset check), UTC fallback when absent
- [x] Agent detail lists rooms by explicit membership **plus** rooms with
      no explicit members — the same fallback /chats uses
- [x] `/rooms/template-schema` (JSON Schema for the params editor) and
      `GET /rooms/:id/yaml` (room + agents exported as YAML)
- [x] Browser handoff: `POST /auth/handoff` mints a one-time code (in the
      link's fragment), `/auth/handoff/peek` shows who is on the other end,
      `/auth/handoff/redeem` exchanges it for a real session cookie;
      `/auth/sessions/revoke` and `/auth/me/identities` answer honestly
- [x] Decision endpoints are real: `PUT /decision-settings` stores an
      endpoint (+ key, snake_case wire), `endpoint_allowed` is true on
      self-host, and `/decision-settings/test` with `backend:'endpoint'`
      really POSTs the sample to the endpoint and parses its pick; the
      workers-ai backend and both outcomes speak the client's wire shape
- [x] Service connections: connect by key or pasted credential (stored,
      `external_identity` returned), grants per agent with access levels,
      check/drop, tool-levels (honestly empty — no per-service tool
      catalogue), disconnect
- [x] Hosted plug-in packages: publish a real zip (fflate unzip in the
      Worker), versions with counts and preview URLs, make-live serves the
      files at `/plugins/:slug/ui/` (live) and `/ui/:version/`, hosted
      shape (`hosted`, `liveVersion`, `urls`, `previewUrlTemplate`)
- [x] Room items are real for kept stores: `GET/POST /chats/:room/items`
      and `DELETE .../items/:id` store plug-in items in D1 (migration 0008)
      when the plug-in's manifest keeps them itself
      (`items.store: 'switch'`); external-store writes refuse loudly, and
      `item pass` refuses (the plug-in's app is not reachable). Action
      runs place their template's `items:` the same way
- [x] Collaborations answer honestly: `GET /collaborations` and
      `/collaborations/types` are empty (this build hosts no bridge bot
      processes) and every write refuses with `no_bridges`
- [x] `PUT /organizations/current/workspaces/:id/admins` accepts and
      answers the workspace as it is (one admin: the manager)
- [x] Plug-in action runs are real: `POST /plugins/:slug/actions/:name`
      resolves the action's params (defaults, required, multiple), reads
      the manifest's rooms-YAML template (single-room or rooms list),
      interpolates `{param}` placeholders (whole-field typed values,
      list-expansion for multiple params), makes the rooms (unique names,
      `room_kind` in settings, agents created/attached, kickoff+brief
      posted as the manager and dispatched to agents), and answers
      `{rooms: [chatSummary]}`. Group-form templates and unowned kinds
      refuse loudly; missing required setup answers 409 `needs_setup`
- [x] OIDC sign-in: `/auth/config` advertises the real state; with
      `OIDC_ISSUER`/`OIDC_CLIENT_ID`/`OIDC_CLIENT_SECRET` set, login runs
      discovery → authorize (PKCE S256) → callback → session cookie, with
      `/auth/oidc/exchange` for the desktop's own flow. Any IdP identity
      lands on the manager session (single-manager, disclosed)
- [x] The room's library is real for agents: documents, references and
      package items attached to a room are injected into the system prompt
      of every agent reply (capped at 8 KB)
- [ ] Management with real enrolled machines (nothing to enroll — agents run
      in the Worker)
- [ ] Real connectors/service connections runtime (refused with disclosed
      reasons; the grant bookkeeping exists)

Each module: import upstream schemas as oracle → build responses → contract
tests → verify against the real Console app. Estimate: Tier 1 is days; full
Tier 2 is weeks-to-months of the same loop, module by module.

Non-goals stay non-goals: Postgres/RLS internals, Matrix-era legacy paths,
the hosted controller lanes.
