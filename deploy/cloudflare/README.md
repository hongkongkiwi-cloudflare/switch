# Switch on Cloudflare

Run the self-hosted Switch server (the stack behind Switch Rooms) as a
**Cloudflare Container**, with Postgres on **Neon** and skill files on **R2**.
One Worker is the front door for the dashboard, Switch Console, messaging
webhooks and WebSocket traffic.

This is *not* a Workers-isolate port: switch-core stays the upstream Python
image (`ghcr.io/sandbox-quantum/switch-core`, pinned, includes the dashboard on
the same port via `GATEWAY_UI_DIR`), so upstream releases stay easy to track.

## Why the data lives outside the container

Cloudflare Container disk is **ephemeral and resets on every stop**, so the
compose stack's Postgres container cannot come along:

| What            | Here                                   |
| --------------- | -------------------------------------- |
| Database        | Neon (Postgres 16 wire protocol, TLS)  |
| Skill files     | R2 via switch-core's S3 storage option |
| Uploads spool   | `/tmp` in the container (ephemeral, fine) |
| Everything else | Postgres (as upstream)                 |

## Prerequisites

- Cloudflare account on the **Workers Paid plan** (Containers requirement).
- Node.js 20+ and Docker running locally (`wrangler` builds the container image).
- `npx wrangler login`.

## 1. Create the Neon database

1. Create a Neon project (Postgres 16). Note the host: `ep-….neon.tech`.
2. Create the `switch` database and the restricted runtime role (this is what
   the compose `init-db` service does locally; Neon's project user is the owner):

   ```sql
   CREATE DATABASE switch;
   -- Connect to the `switch` database, then:
   CREATE ROLE switch_app LOGIN PASSWORD '<openssl rand -hex 24>'
     NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
   ```

   switch-core runs Alembic against the owner connection at boot and grants the
   runtime role itself, exactly as in the compose stack.
3. Use only hex/alphanumeric passwords: switch-core builds asyncpg URLs without
   escaping, so `@`/`:`/`/` in a password would corrupt the URL.

## 2. Create the R2 bucket (recommended)

Skill files otherwise land inline in Postgres. Create an R2 bucket and an API
token with Object Read & Write scoped to it. You will set
`SKILL_S3_ENDPOINT_URL=https://<account_id>.r2.cloudflarestorage.com`,
`SKILL_S3_ADDRESSING_STYLE=path`, `AWS_REGION=auto` and the token's key/secret.

## 3. Configure

`cd deploy/cloudflare`, then:

```sh
npm install
npx wrangler secret put DB_HOST            # ep-….neon.tech
npx wrangler secret put DB_NAME            # switch
npx wrangler secret put DB_USER            # switch_app
npx wrangler secret put DB_PASSWORD
npx wrangler secret put DB_OWNER_USER      # your Neon project user (the owner)
npx wrangler secret put DB_OWNER_PASSWORD
npx wrangler secret put SECRET_KEYS        # openssl rand -hex 32
npx wrangler secret put CONTROLLER_TOKEN_SECRET   # openssl rand -hex 32
npx wrangler secret put AGENT_REGISTRATION_TOKEN
npx wrangler secret put GATEWAY_ADMIN_EMAIL
npx wrangler secret put GATEWAY_ADMIN_PASSWORD
npx wrangler secret put FRONTEND_BASE_URL  # https://switch-rooms.<you>.workers.dev
npx wrangler secret put GATEWAY_PUBLIC_URL
npx wrangler secret put MESSAGING_PUBLIC_URL
# Optional, recommended (R2 skill storage):
npx wrangler secret put SKILL_STORAGE      # s3
npx wrangler secret put SKILL_S3_BUCKET
npx wrangler secret put SKILL_S3_PREFIX    # e.g. prod
npx wrangler secret put SKILL_S3_ENDPOINT_URL
npx wrangler secret put SKILL_S3_ADDRESSING_STYLE  # path
npx wrangler secret put AWS_ACCESS_KEY_ID
npx wrangler secret put AWS_SECRET_ACCESS_KEY
npx wrangler secret put AWS_REGION         # auto
# Optional messaging apps (Slack/Discord/Telegram/Teams): see .env.example.
```

Then set `ID_SERVER_NAME` in [wrangler.jsonc](wrangler.jsonc) to the real
public hostname once you know it, and set the same URL for
`FRONTEND_BASE_URL` / `GATEWAY_PUBLIC_URL` / `MESSAGING_PUBLIC_URL`.

## 4. Deploy

```sh
npm run deploy
```

## 5. Connect

- **Switch Console** → Add a server → *Connect to an existing server* → your
  workers.dev URL.
- **Slack/Telegram/…** → point their webhooks at `MESSAGING_PUBLIC_URL`.

## Optional: Cloudflare Access in front

Set `CF_ACCESS_TEAM` (`<team>` of `team.cloudflareaccess.com`) and
`CF_ACCESS_AUD` (the app's AUD tag) as Worker secrets, and the Worker verifies
the `Cf-Access-Jwt-Assertion` JWT on every request. Enabling Access on the
hostname also gates Console and agent traffic unless those clients send Access
service-token headers — without that, rely on Switch's own auth instead.

## Cost and behaviour knobs

- The cron in [wrangler.jsonc](wrangler.jsonc) pings `/health` every 4 minutes
  so the container stays warm (sleepAfter is 10 minutes of inactivity). Delete
  the `crons` entry to let it sleep when idle; first request then pays a
  cold start (~seconds) and Neon reconnects.
- `instance_type` is `standard-2` (1 vCPU / 6 GiB). Raise it for heavy agent
  load; Container usage bills per instance-type second on Workers Paid.
- The image is pinned with `ARG CORE_VERSION` in
  [container/Dockerfile](container/Dockerfile). Bump it when upstream releases
  a new `switch-vX.Y.Z` tag.

## Known limits

- Single container instance (`max_instances: 1`) — no horizontal HA.
- Console's *local-server mode* is unaffected; the compose contract file in
  `deploy/local` still speaks `stack-compose` — nothing upstream changed.
- Outbound TCP to Neon (5432) works from Containers directly; Hyperdrive is
  not used because the Worker itself never touches Postgres.
- Hyperdrive/D1/Workers-isolates migration (a real rewrite) is tracked
  separately and intentionally out of scope here.
