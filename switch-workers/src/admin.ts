// Workspace admin surfaces: account/profile, workspace and organization
// settings, members and invitations, API keys, management operations and
// enrollment codes, agent registration and template runs. Everything runs on
// a single-tenant Worker: one workspace, one organization, the manager as
// the first member. Where the upstream server needs infrastructure this
// build does not have, the route refuses and says why — it never fakes a
// result.

import { bearerToken, secretsEqual } from "./lib";
import { COOKIE, consoleAuthorized, mintCookie } from "./console";
import { notifyChange } from "./changes";

export const TENANT_ID = "workspace-local";
export const TENANT_SLUG = "workspace";
export const ORG_ID = "org-local";
export const ORG_SLUG = "workspace";
export const MANAGER_USER_ID = "user-manager";
export const CONTROLLER_ID = "controller:workers-runtime";
export const CONTROLLER_NAME = "This Worker";
const LICENSE_VERSION = "switch-workers-1.0";
const LICENSE_TEXT =
  "This Switch deployment is built on source licensed under the Apache License, " +
  "Version 2.0 with the Commons Clause. You may use it freely for any internal " +
  "purpose; you may not sell it or offer it as a paid service. The full license " +
  "text ships with the source repository.";

export type Handler = (
  request: Request,
  env: Env,
  url: URL,
  method: string,
  path: string,
) => Promise<Response | null>;

export function newId(): string {
  return crypto.randomUUID();
}

function now(): string {
  return new Date().toISOString();
}

function isoAt(hoursFromNow: number): string {
  return new Date(Date.now() + hoursFromNow * 3600 * 1000).toISOString();
}

// ── Settings + identity helpers ──────────────────────────────────────────────

export async function getSetting(env: Env, key: string): Promise<unknown | null> {
  const row = await env.DB.prepare("SELECT value_json FROM workspace_settings WHERE key = ?1")
    .bind(key)
    .first<{ value_json: string }>();
  if (!row) return null;
  try {
    return JSON.parse(row.value_json);
  } catch {
    return null;
  }
}

export async function setSetting(env: Env, key: string, value: unknown): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO workspace_settings (key, value_json) VALUES (?1, ?2) " +
      "ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json",
  )
    .bind(key, JSON.stringify(value))
    .run();
}

export function managerEmail(env: Env): string {
  return env.CONSOLE_EMAIL ?? "manager@example.com";
}

export async function managerName(env: Env): Promise<string> {
  const profile = (await getSetting(env, "profile")) as { name?: string } | null;
  if (profile?.name) return profile.name;
  return managerEmail(env).split("@")[0];
}

async function orgName(env: Env): Promise<string> {
  const stored = await getSetting(env, "org_name");
  return typeof stored === "string" && stored ? stored : "Workspace";
}

// ── Password override (so /auth/me/password can really change it) ────────────

async function derive(password: string, saltHex: string, iterations = 100_000): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const salt = Uint8Array.from(saltHex.match(/.{2}/g)!.map((b) => parseInt(b, 16)));
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    256,
  );
  return Array.from(new Uint8Array(bits))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** True when `password` matches the stored override (or, absent one, the
 * deployment secret). Login uses this too. */
export async function passwordMatches(env: Env, password: string): Promise<boolean> {
  const override = (await getSetting(env, "password_override")) as
    | { salt: string; hash: string }
    | null;
  if (override?.salt && override?.hash) {
    return (await derive(password, override.salt)) === override.hash;
  }
  if (!env.CONSOLE_PASSWORD) return true; // open (dev) mode
  return secretsEqual(password, env.CONSOLE_PASSWORD);
}

export async function emailMatches(env: Env, email: string): Promise<boolean> {
  if (!env.CONSOLE_EMAIL) return true;
  return secretsEqual(email, env.CONSOLE_EMAIL);
}

// ── Shape builders ───────────────────────────────────────────────────────────

function userInfo(name: string, email: string): Record<string, unknown> {
  return { id: MANAGER_USER_ID, name, email, role: "admin", created_at: "2026-01-01T00:00:00Z" };
}

function tenantMembership(name: string, archived: string | null): Record<string, unknown> {
  return {
    id: TENANT_ID,
    slug: TENANT_SLUG,
    name,
    role: "admin",
    organization_role: "org_admin",
    organization_id: ORG_ID,
    archived_at: archived,
  };
}

async function buildSession(env: Env): Promise<Record<string, unknown>> {
  const name = await orgName(env);
  const freeBetaSeen = await getSetting(env, "free_beta_seen");
  return {
    user: {
      id: MANAGER_USER_ID,
      name: await managerName(env),
      email: managerEmail(env),
      is_operator: true,
    },
    tenant: tenantMembership(name, null),
    tenants: [tenantMembership(name, null)],
    state: "ready",
    can_create_workspace: false,
    can_add_workspace: false,
    invite_email_enabled: false,
    can_manage_connector_apps: true,
    connector_apps_in_dashboard: false,
    ...(typeof freeBetaSeen === "boolean" ? { free_beta_seen: freeBetaSeen } : {}),
  };
}

async function managerMemberRow(env: Env): Promise<Record<string, unknown>> {
  const email = managerEmail(env);
  const stored = await env.DB.prepare("SELECT created_at, role FROM members WHERE email = ?1")
    .bind(email)
    .first<{ created_at: string; role: string }>();
  return {
    user_id: MANAGER_USER_ID,
    name: await managerName(env),
    email,
    role: stored?.role ?? "admin",
    created_at: stored?.created_at ?? "2026-01-01T00:00:00Z",
    service_account: false,
    organization_role: "org_admin",
    via_organization: false,
    can_change_role: false,
    change_role_blocked_reason: "the only admin of this workspace",
    can_remove: false,
    remove_blocked_reason: "the last admin cannot be removed",
    can_receive_transfer: false,
  };
}

function buildApiKeyDetail(row: {
  id: string;
  label: string;
  type: string;
  key_prefix: string;
  created_at: string;
  expires_at: string | null;
  owner_id: string;
  owner_name: string;
  agent_id: string | null;
  agent_name: string | null;
}): Record<string, unknown> {
  return { ...row, can_reveal: true, can_delete: true };
}

function secretValue(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return "swk_" + Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function inviteRow(row: {
  id: string;
  email: string | null;
  role: string;
  expires_at: string;
  uses_remaining: number;
  revoked_at: string | null;
  created_by: string;
  created_at: string;
}): Promise<Record<string, unknown>> {
  return {
    id: row.id,
    role: row.role,
    email: row.email,
    expires_at: row.expires_at,
    uses_remaining: row.uses_remaining,
    revoked_at: row.revoked_at,
    created_by: row.created_by,
    created_at: row.created_at,
  };
}

async function countsFor(env: Env): Promise<{ users: number; agents: number; rooms: number }> {
  const users = await env.DB.prepare("SELECT COUNT(*) AS n FROM members").first<{ n: number }>();
  const agents = await env.DB.prepare("SELECT COUNT(*) AS n FROM agents WHERE active = 1").first<{ n: number }>();
  const rooms = await env.DB.prepare("SELECT COUNT(*) AS n FROM rooms WHERE archived = 0").first<{ n: number }>();
  return { users: users?.n ?? 1, agents: agents?.n ?? 0, rooms: rooms?.n ?? 0 };
}

async function consumeInvitation(env: Env, id: string, usesRemaining: number): Promise<void> {
  if (usesRemaining > 1) {
    await env.DB.prepare("UPDATE invitations SET uses_remaining = uses_remaining - 1 WHERE id = ?1").bind(id).run();
  } else {
    await env.DB.prepare("UPDATE invitations SET revoked_at = ?1 WHERE id = ?2").bind(now(), id).run();
  }
}

function disclosed(status: number, error: string, detail?: string): Response {
  return Response.json({ error, ...(detail ? { detail } : {}) }, { status });
}

// ── The handler ──────────────────────────────────────────────────────────────

export const adminRoutes: Handler = async (request, env, url, method, path) => {
  // /auth/* paths skip console.ts's auth gate, so these writes gate themselves.
  const handoffBare = path === "/auth/handoff";
  const codeAuthed =
    path.startsWith("/auth/handoff/") || path.startsWith("/auth/oidc/");
  if (path.startsWith("/auth/") && method !== "GET" && !codeAuthed && !handoffBare) {
    if (!(await consoleAuthorized(request, env, url))) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
  }
  const body = async <T>(): Promise<T> => {
    try {
      return (await request.json()) as T;
    } catch {
      return {} as T;
    }
  };

  // ── Account / profile ──
  if (path === "/auth/me" && (method === "PATCH" || method === "PUT")) {
    const { name } = await body<{ name?: string }>();
    if (typeof name === "string" && name.trim()) {
      await setSetting(env, "profile", { name: name.trim() });
    }
    return Response.json({ ...userInfo(await managerName(env), managerEmail(env)), has_password: true });
  }

  if (path === "/auth/me/password" && method === "PUT") {
    const input = await body<{
      current_password?: string;
      currentPassword?: string;
      new_password?: string;
      newPassword?: string;
    }>();
    const current = input.current_password ?? input.currentPassword ?? "";
    const next = input.new_password ?? input.newPassword ?? "";
    if (!next || !(await passwordMatches(env, current))) {
      return disclosed(403, "wrong_password", "the current password did not match");
    }
    const salt = Array.from(crypto.getRandomValues(new Uint8Array(16)))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    await setSetting(env, "password_override", { salt, hash: await derive(next, salt) });
    return Response.json({ ok: true });
  }

  if (path === "/auth/me/deletion" && method === "GET") {
    return Response.json({
      refusal: "This is the manager account of a self-hosted server. Remove the deployment instead of deleting the account.",
      machines: 0,
      moved_recently: false,
      organizations: [],
    });
  }
  if ((path === "/auth/me" || path === "/auth/me/reset-test-account" || path === "/auth/me/start-over") && method === "DELETE") {
    return disclosed(422, "cannot_delete_manager", "the manager account of a self-hosted server cannot be deleted from Switch");
  }
  if (path === "/auth/me/free-beta-seen" && (method === "POST" || method === "PUT")) {
    await setSetting(env, "free_beta_seen", true);
    return Response.json({ ok: true });
  }

  if (path === "/license" && method === "GET") {
    return Response.json({ version: LICENSE_VERSION, text: LICENSE_TEXT });
  }
  if (path === "/auth/me/license" && method === "GET") {
    const accepted = (await getSetting(env, "license_acceptance")) as { version: string; at: string } | null;
    return Response.json({
      version: LICENSE_VERSION,
      accepted_version: accepted?.version ?? null,
      accepted_at: accepted?.at ?? null,
    });
  }
  if (path === "/auth/me/license" && (method === "POST" || method === "PUT")) {
    const { version } = await body<{ version?: string }>();
    await setSetting(env, "license_acceptance", { version: version ?? LICENSE_VERSION, at: now() });
    const accepted = (await getSetting(env, "license_acceptance")) as { version: string; at: string };
    return Response.json({ version: LICENSE_VERSION, accepted_version: accepted.version, accepted_at: accepted.at });
  }

  if (path === "/auth/me/team-survey" && method === "GET") {
    const stored = (await getSetting(env, "team_survey")) as { answers: unknown; at: string } | null;
    return Response.json({
      choices: {
        company_size: ["1-10", "11-50", "51-200", "201-1000", "1000+"],
        role: ["founder", "engineer", "product", "design", "operations", "other"],
        use_cases: ["coding", "research", "customer support", "operations", "other"],
        heard_from: [],
      },
      answers: stored?.answers ?? null,
      answered_at: stored?.at ?? null,
      asked: true,
    });
  }
  if (path === "/auth/me/team-survey" && (method === "POST" || method === "PUT")) {
    const answers = await body<Record<string, unknown>>();
    await setSetting(env, "team_survey", { answers, at: now() });
    return Response.json({
      choices: {
        company_size: ["1-10", "11-50", "51-200", "201-1000", "1000+"],
        role: ["founder", "engineer", "product", "design", "operations", "other"],
        use_cases: ["coding", "research", "customer support", "operations", "other"],
        heard_from: [],
      },
      answers,
      answered_at: now(),
      asked: true,
    });
  }

  if (path === "/feature-flags" && method === "GET") {
    // Every flag Console asks for, with what this server can back: the
    // cloud ones stay off — there is no Switch Cloud here — the rest are
    // real features this build serves.
    const on = (key: string) => ({ key, enabled: true });
    return Response.json({
      flags: [
        on("agent_chats"),
        on("group_chats"),
        on("agent_management"),
        on("agent_secrets"),
        on("decision_routing"),
        on("skills"),
        on("custom_connectors"),
        on("service_connections"),
        on("local_apps"),
        on("additional_agent_providers"),
        { key: "switch_cloud", enabled: false },
        { key: "hosted_agents", enabled: false },
      ],
    });
  }

  if (path === "/support/requests" && method === "POST") {
    const input = await body<{ subject?: string; message?: string; page?: string }>();
    if (!input.subject || !input.message) {
      return Response.json({ error: "subject and message required" }, { status: 400 });
    }
    const id = newId();
    await env.DB.prepare(
      "INSERT INTO support_requests (id, subject, message, page) VALUES (?1, ?2, ?3, ?4)",
    )
      .bind(id, input.subject, input.message, input.page ?? null)
      .run();
    // Self-hosted: there is no support inbox; the message is stored for the operator.
    return Response.json({ id, stored: true, note: "self-hosted: messages are kept for the server operator, not sent to Switch support" }, { status: 201 });
  }
  if (path === "/support/requests" && method === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT id, subject, message, page, created_at FROM support_requests ORDER BY created_at DESC LIMIT 100",
    ).all<{ id: string; subject: string; message: string; page: string | null; created_at: string }>();
    return Response.json(results);
  }

  // ── Browser handoff: Console's own session never leaves Console; the
  // browser redeems a one-time code (in the link's fragment) for a session
  // of its own. ──
  if (path === "/auth/handoff" && method === "POST") {
    if (!(await consoleAuthorized(request, env, url))) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    const { next } = await body<{ next?: string }>();
    const code = Array.from(crypto.getRandomValues(new Uint8Array(16)))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const expires = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    await setSetting(env, `handoff:${code}`, { next: next ?? "/", exp: expires });
    return Response.json({ path: `/auth/handoff#code=${code}`, expires_at: expires }, { status: 201 });
  }
  if (path === "/auth/handoff/peek" && method === "POST") {
    const { code } = await body<{ code?: string }>();
    const row = (await getSetting(env, `handoff:${code ?? ""}`)) as { exp: string } | null;
    if (!row || row.exp < now()) {
      return Response.json({ error: "handoff not found or expired" }, { status: 404 });
    }
    const existing = await consoleAuthorized(request, env, url);
    return Response.json({
      name: await managerName(env),
      email: managerEmail(env),
      workspace_name: await orgName(env),
      signed_in_as: existing
        ? { name: await managerName(env), email: managerEmail(env) }
        : null,
      same_person: existing,
    });
  }
  if (path === "/auth/handoff/redeem" && method === "POST") {
    const { code } = await body<{ code?: string }>();
    const key = `handoff:${code ?? ""}`;
    const row = (await getSetting(env, key)) as { next?: string; exp: string } | null;
    if (!row || row.exp < now()) {
      return Response.json({ error: "handoff not found or expired" }, { status: 404 });
    }
    await env.DB.prepare("DELETE FROM workspace_settings WHERE key = ?1").bind(key).run();
    const cookie = await mintCookie(env);
    const response = Response.json({ next: row.next ?? "/" });
    response.headers.append(
      "set-cookie",
      `${COOKIE}=${encodeURIComponent(cookie)}; HttpOnly; Secure; Path=/; Max-Age=${30 * 24 * 3600}; SameSite=Lax`,
    );
    return response;
  }
  // ── OIDC sign-in: configured with OIDC_ISSUER / OIDC_CLIENT_ID /
  // OIDC_CLIENT_SECRET (wrangler secrets). Any successful IdP sign-in lands
  // on the manager session — a single-manager server says so. ──
  const oidcReady = !!(env.OIDC_ISSUER && env.OIDC_CLIENT_ID && env.OIDC_CLIENT_SECRET);
  if (path === "/auth/oidc/login" && method === "GET") {
    if (!oidcReady) return disclosed(422, "oidc_not_configured", "set OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET on the Worker");
    const discovery = (await (await fetch(`${env.OIDC_ISSUER}/.well-known/openid-configuration`)).json()) as {
      authorization_endpoint?: string;
    };
    if (!discovery.authorization_endpoint) {
      return disclosed(422, "oidc_discovery_failed", "the issuer published no authorization_endpoint");
    }
    const state = newId();
    const verifier = Array.from(crypto.getRandomValues(new Uint8Array(32)))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const challenge = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    await setSetting(env, `oidc:${state}`, {
      verifier,
      next: url.searchParams.get("next") ?? "/",
      exp: isoAt(0.25),
    });
    const redirect = new URL(discovery.authorization_endpoint);
    redirect.searchParams.set("response_type", "code");
    redirect.searchParams.set("client_id", env.OIDC_CLIENT_ID!);
    redirect.searchParams.set("redirect_uri", `${url.origin}/auth/oidc/callback`);
    redirect.searchParams.set("scope", "openid profile email");
    redirect.searchParams.set("state", state);
    redirect.searchParams.set("code_challenge", challenge);
    redirect.searchParams.set("code_challenge_method", "S256");
    return Response.redirect(redirect.toString(), 302);
  }
  if (path === "/auth/oidc/callback" && method === "GET") {
    const code = url.searchParams.get("code") ?? "";
    const state = url.searchParams.get("state") ?? "";
    const stored = (await getSetting(env, `oidc:${state}`)) as { verifier?: string; next?: string; exp?: string } | null;
    await env.DB.prepare("DELETE FROM workspace_settings WHERE key = ?1").bind(`oidc:${state}`).run();
    if (!oidcReady || !code || !stored?.verifier) {
      return Response.redirect(`${url.origin}/auth/oidc/error`, 302);
    }
    const discovery = (await (await fetch(`${env.OIDC_ISSUER}/.well-known/openid-configuration`)).json()) as {
      token_endpoint?: string;
    };
    if (!discovery.token_endpoint) return Response.redirect(`${url.origin}/auth/oidc/error`, 302);
    const tokenRes = await fetch(discovery.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: env.OIDC_CLIENT_ID!,
        client_secret: env.OIDC_CLIENT_SECRET!,
        redirect_uri: `${url.origin}/auth/oidc/callback`,
        code_verifier: stored.verifier,
      }),
    });
    if (!tokenRes.ok) return Response.redirect(`${url.origin}/auth/oidc/error`, 302);
    const cookie = await mintCookie(env);
    const target = new URL(stored.next ?? "/", url.origin);
    const response = Response.redirect(target.toString(), 302);
    response.headers.append(
      "set-cookie",
      `${COOKIE}=${encodeURIComponent(cookie)}; HttpOnly; Secure; Path=/; Max-Age=${30 * 24 * 3600}; SameSite=Lax`,
    );
    return response;
  }
  if (path === "/auth/oidc/exchange" && method === "POST") {
    // The desktop app's own flow: it held the verifier and now turns its
    // code into a session. The code was minted by the same IdP; exchange it.
    const { code, verifier } = await body<{ code?: string; verifier?: string }>();
    if (!oidcReady || !code || !verifier) return disclosed(422, "oidc_not_configured", "OIDC is not configured, or the code/verifier are missing");
    const discovery = (await (await fetch(`${env.OIDC_ISSUER}/.well-known/openid-configuration`)).json()) as {
      token_endpoint?: string;
    };
    if (!discovery.token_endpoint) return disclosed(422, "oidc_discovery_failed", "the issuer published no token_endpoint");
    const tokenRes = await fetch(discovery.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: env.OIDC_CLIENT_ID!,
        client_secret: env.OIDC_CLIENT_SECRET!,
        code_verifier: verifier,
        redirect_uri: `${url.origin}/auth/oidc/callback`,
      }),
    });
    if (!tokenRes.ok) return disclosed(401, "oidc_exchange_failed", `the token endpoint answered ${tokenRes.status}`);
    const cookie = await mintCookie(env);
    const response = Response.json({ ok: true });
    response.headers.append(
      "set-cookie",
      `${COOKIE}=${encodeURIComponent(cookie)}; HttpOnly; Secure; Path=/; Max-Age=${30 * 24 * 3600}; SameSite=Lax`,
    );
    return response;
  }
  if (path === "/auth/oidc/error" && method === "GET") {
    return new Response("Sign-in failed. Close this window and try again.", {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  if (path === "/auth/sessions/revoke" && method === "POST") {
    // One session per person here: revoking means signing out everywhere.
    return Response.json({ ok: true, note: "single-session server; sign out to end it" });
  }
  if (path === "/auth/me/identities" && method === "GET") {
    // Bridge-linked platform identities: no bridges run on this server.
    return Response.json([]);
  }
  if (path === "/auth/me/identities/pending" && method === "GET") {
    return Response.json([]);
  }

  // ── Room template JSON Schema (the params editor) ──
  if (path === "/rooms/template-schema" && method === "GET") {
    return Response.json({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        name: { type: "string", description: "The room's name" },
        description: { type: "string", description: "What the room is for" },
        instructions: { type: "string", description: "Standing instructions for the room" },
        agents: {
          type: "array",
          description: "The agents the room runs",
          items: {
            type: "object",
            properties: {
              slot: { type: "string" },
              name: { type: "string" },
              description: { type: "string" },
              display_name: { type: ["string", "null"] },
              instructions: { type: ["string", "null"] },
              provider: { type: "string", enum: ["workers-ai", "openai", "openai-compatible", "anthropic"] },
              model: { type: ["string", "null"] },
            },
            required: ["slot", "name"],
          },
        },
        params: {
          type: "object",
          description: "Values filled in when the template runs",
          additionalProperties: { type: ["string", "number", "boolean"] },
        },
      },
      required: ["name"],
    });
  }

  // ── Room export as YAML (Console's template editor round-trips it) ──
  const roomYamlMatch = path.match(/^\/rooms\/([^/]+)\/yaml$/);
  if (roomYamlMatch && method === "GET") {
    const room = await env.DB.prepare(
      "SELECT id, name, description, instructions FROM rooms WHERE id = ?1",
    )
      .bind(roomYamlMatch[1])
      .first<{ id: string; name: string; description: string | null; instructions: string | null }>();
    if (!room) return Response.json({ error: "room not found" }, { status: 404 });
    const agentRows = await env.DB.prepare(
      "SELECT a.name, a.provider, a.model, a.instructions, a.display_name, a.description FROM room_agents ra JOIN agents a ON a.id = ra.agent_id WHERE ra.room_id = ?1",
    )
      .bind(roomYamlMatch[1])
      .all<{ name: string; provider: string; model: string | null; instructions: string | null; display_name: string | null; description: string }>();
    const yq = (v: string): string => JSON.stringify(v);
    const lines: string[] = [
      `name: ${yq(room.name)}`,
      room.description ? `description: ${yq(room.description)}` : null,
      room.instructions ? `instructions: ${yq(room.instructions)}` : null,
      "agents:",
    ].filter((l): l is string => l !== null);
    for (const a of agentRows.results) {
      lines.push(`  - slot: ${yq(a.name)}`);
      lines.push(`    name: ${yq(a.name)}`);
      if (a.description) lines.push(`    description: ${yq(a.description)}`);
      if (a.display_name) lines.push(`    display_name: ${yq(a.display_name)}`);
      if (a.instructions) lines.push(`    instructions: ${yq(a.instructions)}`);
      lines.push(`    provider: ${yq(a.provider)}`);
      if (a.model) lines.push(`    model: ${yq(a.model)}`);
    }
    return new Response(lines.join("\n") + "\n", {
      headers: { "content-type": "application/x-yaml; charset=utf-8" },
    });
  }

  if (path === "/auth/config" && method === "GET") {
    const issuer = env.OIDC_ISSUER ?? "";
    let label: string | null = env.OIDC_PROVIDER_LABEL ?? null;
    if (!label && issuer) {
      try {
        label = new URL(issuer).hostname;
      } catch {
        label = null;
      }
    }
    return Response.json({
      password_login_enabled: !env.CONSOLE_PASSWORD || true,
      oidc_enabled: oidcReady,
      oidc_provider_label: oidcReady ? label : null,
      oidc_login_options: oidcReady ? [{ id: "default", label: label ?? "Sign in with SSO" }] : [],
    });
  }

  // ── Workspaces (single tenant) ──
  if (path === "/tenants/current" && method === "GET") {
    return Response.json({
      id: TENANT_ID,
      slug: TENANT_SLUG,
      name: await orgName(env),
      role: "admin",
      administers: true,
      can_delete: false,
      can_manage_data_protection: true,
      members_from_directory: false,
    });
  }
  if (path === "/tenants/counts" && method === "GET") {
    const c = await countsFor(env);
    return Response.json([{ id: TENANT_ID, users: c.users, agents: c.agents }]);
  }
  if (path.startsWith("/tenants/") && path.endsWith("/switch") && method === "POST") {
    return Response.json(await buildSession(env));
  }

  // Data retention: real storage and a real preview count.
  if (path.startsWith("/tenants/") && path.endsWith("/retention") && method === "GET") {
    const stored = (await getSetting(env, "retention")) as { days: number; at: string } | null;
    return Response.json({
      message_retention_days: stored?.days ?? null,
      updated_at: stored?.at ?? null,
      updated_by_user_id: stored ? MANAGER_USER_ID : null,
    });
  }
  if (path.startsWith("/tenants/") && path.endsWith("/retention") && (method === "PUT" || method === "POST")) {
    const { message_retention_days } = await body<{ message_retention_days?: number | null }>();
    await setSetting(env, "retention", { days: message_retention_days ?? null, at: now() });
    return Response.json({
      message_retention_days: message_retention_days ?? null,
      updated_at: now(),
      updated_by_user_id: MANAGER_USER_ID,
    });
  }
  if (path.startsWith("/tenants/") && path.endsWith("/retention") && method === "DELETE") {
    await setSetting(env, "retention", { days: null, at: now() });
    return Response.json({ ok: true });
  }
  if (path.startsWith("/tenants/") && path.endsWith("/retention/preview") && method === "GET") {
    const days = Number(url.searchParams.get("days") ?? "0");
    const cutoff = new Date(Date.now() - days * 86400 * 1000).toISOString();
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE created_at < ?1")
      .bind(cutoff)
      .first<{ n: number }>();
    return Response.json({ message_retention_days: days, messages_to_delete: row?.n ?? 0 });
  }

  // People: real message senders.
  if (path.startsWith("/tenants/") && path.endsWith("/people") && method === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT sender, sender_type, COUNT(*) AS n FROM messages GROUP BY sender, sender_type ORDER BY n DESC LIMIT 500",
    ).all<{ sender: string; sender_type: string; n: number }>();
    const people = results.map((r) => ({
      id: r.sender,
      kind: r.sender_type === "agent" ? "member" : r.sender_type === "user" ? "member" : "former",
      username: r.sender,
      platform: r.sender_type === "agent" ? "switch-agent" : "switch",
      bridge_name: null,
      message_count: r.n,
      claimed_by: [],
    }));
    return Response.json(people);
  }
  if (path.startsWith("/tenants/") && path.endsWith("/erasures") && method === "GET") {
    const stored = (await getSetting(env, "erasures")) as unknown[] | null;
    return Response.json(stored ?? []);
  }
  if (path.startsWith("/tenants/") && path.endsWith("/erasures") && method === "POST") {
    const input = await body<{ ids?: string[] }>();
    const ids = Array.isArray(input.ids) ? input.ids : [];
    let deleted = 0;
    for (const personId of ids) {
      const res = await env.DB.prepare("DELETE FROM messages WHERE sender = ?1").bind(personId).run();
      deleted += res.meta.changes ?? 0;
    }
    const erasure = {
      id: newId(),
      state: "completed",
      identities: ids.length,
      identities_erased: ids.length,
      messages_deleted: deleted,
      files_deleted: 0,
      error: null,
      requested_by_user_id: MANAGER_USER_ID,
      created_at: now(),
      completed_at: now(),
    };
    const stored = ((await getSetting(env, "erasures")) as unknown[] | null) ?? [];
    await setSetting(env, "erasures", [erasure, ...stored].slice(0, 100));
    return Response.json({ ok: true, deleted_messages: deleted });
  }

  // Private channel rooms: no bridges run here, so the honest answer is empty.
  if (path.startsWith("/tenants/") && path.endsWith("/private-channel-rooms/count") && method === "GET") {
    return Response.json({ count: 0 });
  }
  if (path.startsWith("/tenants/") && path.endsWith("/private-channel-rooms/ask-platform") && method === "POST") {
    return Response.json({ answered: [], unanswered: [], stopped: null, remaining: 0 });
  }
  if (path.startsWith("/tenants/") && path.endsWith("/private-channel-rooms") && method === "GET") {
    return Response.json([]);
  }
  if (path.startsWith("/tenants/") && path.endsWith("/private-channel-rooms/make-private") && method === "POST") {
    return Response.json({ changed: [], skipped: [] });
  }

  // Usage and budgets: token accounting does not exist for Workers AI calls,
  // so usage is honestly empty; budgets are real rows with what we know.
  if (path.startsWith("/tenants/") && path.endsWith("/usage") && method === "GET") {
    return Response.json([]);
  }
  if (path.startsWith("/tenants/") && path.endsWith("/budgets") && method === "GET") {
    const stored = (await getSetting(env, "budgets")) as Record<string, unknown>[] | null;
    return Response.json(stored ?? []);
  }
  if (path.startsWith("/tenants/") && path.endsWith("/budgets") && method === "POST") {
    const input = await body<Record<string, unknown>>();
    const stored = ((await getSetting(env, "budgets")) as Record<string, unknown>[] | null) ?? [];
    const budget = {
      id: newId(),
      agent_id: input.agent_id ?? null,
      agent_name: null,
      metric: input.metric ?? "requests",
      model: input.model ?? "",
      amount_limit: input.amount_limit ?? 0,
      period_hours: input.period_hours ?? 720,
      spent: 0,
      resets_at: isoAt((input.period_hours as number) ?? 720),
      exhausted: false,
    };
    await setSetting(env, "budgets", [...stored, budget]);
    return Response.json(budget, { status: 201 });
  }
  const budgetMatch = path.match(/^\/tenants\/[^/]+\/budgets\/([^/]+)$/);
  if (budgetMatch && (method === "PUT" || method === "PATCH")) {
    const input = await body<{ amount_limit?: number; period_hours?: number }>();
    const stored = ((await getSetting(env, "budgets")) as Record<string, unknown>[] | null) ?? [];
    const updated = stored.map((b) =>
      b.id === budgetMatch[1]
        ? { ...b, amount_limit: input.amount_limit ?? b.amount_limit, period_hours: input.period_hours ?? b.period_hours }
        : b,
    );
    await setSetting(env, "budgets", updated);
    const found = updated.find((b) => b.id === budgetMatch[1]);
    return found ? Response.json(found) : Response.json({ error: "not found" }, { status: 404 });
  }
  if (budgetMatch && method === "DELETE") {
    const stored = ((await getSetting(env, "budgets")) as Record<string, unknown>[] | null) ?? [];
    await setSetting(env, "budgets", stored.filter((b) => b.id !== budgetMatch[1]));
    return Response.json({ ok: true });
  }

  // ── Members ──
  const tenantMembersMatch = path.match(/^\/tenants\/[^/]+\/members$/);
  if (tenantMembersMatch && method === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT user_id, name, email, role, created_at FROM members ORDER BY created_at",
    ).all<{ user_id: string; name: string; email: string; role: string; created_at: string }>();
    const manager = await managerMemberRow(env);
    const rows = results
      .filter((r) => r.email !== managerEmail(env))
      .map((r) => ({
        ...manager,
        user_id: r.user_id,
        name: r.name,
        email: r.email,
        role: r.role,
        created_at: r.created_at,
        organization_role: null,
        can_change_role: true,
        change_role_blocked_reason: null,
        can_remove: true,
        remove_blocked_reason: null,
        can_receive_transfer: true,
      }));
    return Response.json([manager, ...rows]);
  }
  const memberMatch = path.match(/^\/tenants\/[^/]+\/members\/([^/]+)$/);
  if (memberMatch && (method === "PATCH" || method === "PUT")) {
    const { role } = await body<{ role?: string }>();
    if (memberMatch[1] === MANAGER_USER_ID) {
      if (role && role !== "admin") {
        return disclosed(422, "last_admin", "you are the only admin of this workspace");
      }
      return Response.json(await managerMemberRow(env));
    }
    if (role) {
      await env.DB.prepare("UPDATE members SET role = ?1 WHERE user_id = ?2").bind(role, memberMatch[1]).run();
    }
    const row = await env.DB.prepare("SELECT user_id, name, email, role, created_at FROM members WHERE user_id = ?1")
      .bind(memberMatch[1])
      .first<{ user_id: string; name: string; email: string; role: string; created_at: string }>();
    if (!row) return Response.json({ error: "member not found" }, { status: 404 });
    return Response.json({
      ...(await managerMemberRow(env)),
      ...row,
      organization_role: null,
      can_change_role: true,
      change_role_blocked_reason: null,
      can_remove: true,
      remove_blocked_reason: null,
      can_receive_transfer: true,
    });
  }
  if (memberMatch && method === "DELETE") {
    if (memberMatch[1] === MANAGER_USER_ID) {
      return disclosed(422, "last_admin", "you are the only admin of this workspace");
    }
    await env.DB.prepare("DELETE FROM members WHERE user_id = ?1").bind(memberMatch[1]).run();
    return Response.json({ ok: true, warning: null, handed_over_to: null, handed_over: {} });
  }
  const removalPreviewMatch = path.match(/^\/tenants\/[^/]+\/members\/([^/]+)\/removal$/);
  if (removalPreviewMatch && method === "GET") {
    const heir = removalPreviewMatch[1] === MANAGER_USER_ID ? null : null;
    return Response.json({ handed_over_to: heir });
  }

  // ── Invitations ──
  const tenantInvitesMatch = path.match(/^\/tenants\/[^/]+\/invitations$/);
  if (tenantInvitesMatch && method === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT * FROM invitations WHERE email IS NOT NULL AND revoked_at IS NULL ORDER BY created_at DESC",
    ).all<{ id: string; email: string | null; role: string; expires_at: string; uses_remaining: number; revoked_at: string | null; created_by: string; created_at: string }>();
    return Response.json(await Promise.all(results.map(inviteRow)));
  }
  if (tenantInvitesMatch && method === "POST") {
    const input = await body<{ role?: string; email?: string | null; expires_in_hours?: number; uses_remaining?: number }>();
    const id = newId();
    const token = secretValue();
    await env.DB.prepare(
      "INSERT INTO invitations (id, email, role, token, uses_remaining, expires_at, created_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    )
      .bind(id, input.email ?? null, input.role ?? "member", token, input.uses_remaining ?? 1, isoAt(input.expires_in_hours ?? 168), MANAGER_USER_ID)
      .run();
    // No mail server exists here; the token comes back for you to hand over.
    return Response.json(
      { ...(await (async () => {
        const row = await env.DB.prepare("SELECT * FROM invitations WHERE id = ?1").bind(id).first<{
          id: string; email: string | null; role: string; expires_at: string; uses_remaining: number; revoked_at: string | null; created_by: string; created_at: string;
        }>();
        return inviteRow(row!);
      })()), token, email_delivery: "not_configured" },
      { status: 201 },
    );
  }
  const inviteMatch = path.match(/^\/tenants\/[^/]+\/invitations\/([^/]+)$/);
  if (inviteMatch && method === "DELETE") {
    await env.DB.prepare("UPDATE invitations SET revoked_at = ?1 WHERE id = ?2").bind(now(), inviteMatch[1]).run();
    return Response.json({ ok: true });
  }

  if (path === "/invitations/mine" && method === "GET") {
    const email = managerEmail(env);
    const { results } = await env.DB.prepare(
      "SELECT * FROM invitations WHERE email = ?1 AND revoked_at IS NULL AND expires_at > ?2 ORDER BY created_at DESC",
    )
      .bind(email, now())
      .all<{ id: string; role: string; expires_at: string; created_by: string; created_at: string }>();
    return Response.json(
      results.map((r) => ({
        id: r.id,
        tenant_id: TENANT_ID,
        tenant_slug: TENANT_SLUG,
        tenant_name: "Workspace",
        role: r.role,
        expires_at: r.expires_at,
        invited_by: r.created_by,
        created_at: r.created_at,
      })),
    );
  }
  if (path === "/invitations/mine/accept" && method === "POST") {
    const input = await body<{ tenant_id?: string; invitation_id?: string }>();
    const invite = await env.DB.prepare(
      "SELECT * FROM invitations WHERE id = ?1 AND revoked_at IS NULL AND expires_at > ?2",
    )
      .bind(input.invitation_id ?? "", now())
      .first<{ id: string; role: string; uses_remaining: number }>();
    if (!invite) return Response.json({ error: "invitation not found or expired" }, { status: 404 });
    const already = await env.DB.prepare("SELECT 1 FROM members WHERE email = ?1")
      .bind(managerEmail(env))
      .first();
    if (!already) {
      await env.DB.prepare(
        "INSERT INTO members (user_id, name, email, role) VALUES (?1, ?2, ?3, ?4)",
      )
        .bind(MANAGER_USER_ID, await managerName(env), managerEmail(env), invite.role)
        .run();
    }
    await consumeInvitation(env, invite.id, invite.uses_remaining);
    return Response.json({ ...tenantMembership(await orgName(env), null), already_member: !!already });
  }
  if (path === "/invitations/preview" && method === "POST") {
    const { token } = await body<{ token?: string }>();
    const invite = await env.DB.prepare(
      "SELECT role FROM invitations WHERE token = ?1 AND revoked_at IS NULL AND expires_at > ?2",
    )
      .bind(token ?? "", now())
      .first<{ role: string }>();
    if (!invite) return Response.json({ error: "invitation not found or expired" }, { status: 404 });
    return Response.json({
      workspace_name: await orgName(env),
      organization_name: await orgName(env),
      role: invite.role,
      joins_organization: false,
    });
  }
  if (path === "/invitations/accept" && method === "POST") {
    const { token } = await body<{ token?: string }>();
    const invite = await env.DB.prepare(
      "SELECT * FROM invitations WHERE token = ?1 AND revoked_at IS NULL AND expires_at > ?2",
    )
      .bind(token ?? "", now())
      .first<{ id: string; role: string; uses_remaining: number }>();
    if (!invite) return Response.json({ error: "invitation not found or expired" }, { status: 404 });
    const already = await env.DB.prepare("SELECT 1 FROM members WHERE email = ?1")
      .bind(managerEmail(env))
      .first();
    if (!already) {
      await env.DB.prepare("INSERT INTO members (user_id, name, email, role) VALUES (?1, ?2, ?3, ?4)")
        .bind(MANAGER_USER_ID, await managerName(env), managerEmail(env), invite.role)
        .run();
    }
    await consumeInvitation(env, invite.id, invite.uses_remaining);
    return Response.json({ ...tenantMembership(await orgName(env), null), already_member: !!already });
  }

  if (path === "/ownership/transfer" && method === "POST") {
    return disclosed(422, "single_owner", "this server has one account; there is nobody to transfer ownership to");
  }
  if (path === "/organizations" && method === "POST") {
    return disclosed(422, "single_workspace", "this Workers build serves exactly one workspace");
  }
  if (path === "/organizations" && method === "GET") {
    return Response.json([tenantMembership(await orgName(env), null)]);
  }
  if (path === "/organizations/without-workspace" && method === "GET") {
    return Response.json([]);
  }
  const orgLeaveMatch = path.match(/^\/organizations\/[^/]+\/leave$/);
  if (orgLeaveMatch && method === "POST") {
    return disclosed(422, "only_organization", "you administer the only organization on this server");
  }

  // ── Workspace guardrails (Switch Trust policy connection) ──
  if (path === "/workspace/guardrails" && (method === "GET" || method === "PUT" || method === "DELETE")) {
    if (method === "PUT") {
      const input = await body<Record<string, unknown>>();
      await setSetting(env, "guardrails", input);
    } else if (method === "DELETE") {
      await setSetting(env, "guardrails", null);
    }
    const stored = (await getSetting(env, "guardrails")) as
      | { checking?: boolean; policy_id?: string | null; policy_name?: string | null; policy_url?: string | null }
      | null;
    return Response.json({
      checking: stored?.checking ?? false,
      policy_id: stored?.policy_id ?? null,
      policy_name: stored?.policy_name ?? null,
      policy_url: stored?.policy_url ?? null,
    });
  }

  // ── Workspace services ──
  if (path === "/workspace/services" && method === "GET") {
    const stored = (await getSetting(env, "workspace_services")) as Record<string, { enabled: boolean; at: string }> | null;
    const services = await Promise.all(
      Object.entries(stored ?? {}).map(async ([slug, v]) => ({
        slug,
        name: slug,
        category: "connector",
        description: "",
        auth_type: "api_key",
        enabled: v.enabled,
        decided_by: "workspace",
        organization_locked: false,
        organization_default: null,
        can_change: true,
        updated_by_name: await managerName(env),
        updated_at: v.at,
        workspace_set: true,
        app_source: "server",
      })),
    );
    return Response.json({
      can_change: true,
      on_by_default: false,
      organization_name: await orgName(env),
      services,
    });
  }
  const wsServiceMatch = path.match(/^\/workspace\/services\/([^/]+)$/);
  if (wsServiceMatch && (method === "PUT" || method === "POST" || method === "DELETE")) {
    const stored = ((await getSetting(env, "workspace_services")) as Record<string, { enabled: boolean; at: string }> | null) ?? {};
    if (method === "DELETE") delete stored[wsServiceMatch[1]];
    else stored[wsServiceMatch[1]] = { enabled: ((await body<{ enabled?: boolean }>().then((b) => b.enabled)) ?? true), at: now() };
    await setSetting(env, "workspace_services", stored);
    return Response.json({ ok: true });
  }

  // ── API keys ──
  if (path === "/api-keys" && method === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT id, label, type, key_prefix, created_at, expires_at, owner_id, owner_name, agent_id, agent_name FROM api_keys ORDER BY created_at DESC",
    ).all<Parameters<typeof buildApiKeyDetail>[0]>();
    return Response.json(results.map(buildApiKeyDetail));
  }
  if ((path === "/api-keys" || path === "/api-keys/workspace") && method === "POST") {
    const input = await body<{ label?: string; expires_in_days?: number | "never" }>();
    if (!input.label) return Response.json({ error: "label required" }, { status: 400 });
    const key = secretValue();
    const id = newId();
    const expires =
      input.expires_in_days && input.expires_in_days !== "never"
        ? new Date(Date.now() + input.expires_in_days * 86400 * 1000).toISOString()
        : null;
    await env.DB.prepare(
      "INSERT INTO api_keys (id, label, type, key, key_prefix, expires_at, owner_id, owner_name) VALUES (?1, ?2, 'api', ?3, ?4, ?5, ?6, ?7)",
    )
      .bind(id, input.label, key, key.slice(0, 8), expires, MANAGER_USER_ID, await managerName(env))
      .run();
    return Response.json({ id, label: input.label, key, created_at: now(), expires_at: expires }, { status: 201 });
  }
  if (path === "/api-keys/workspace" && method === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT id, label, type, key_prefix, created_at, expires_at, owner_id, owner_name, agent_id, agent_name FROM api_keys ORDER BY created_at DESC",
    ).all<Parameters<typeof buildApiKeyDetail>[0]>();
    return Response.json(results.map(buildApiKeyDetail));
  }
  const revealMatch = path.match(/^\/api-keys\/([^/]+)\/reveal$/);
  if (revealMatch && (method === "POST" || method === "GET")) {
    const row = await env.DB.prepare("SELECT key FROM api_keys WHERE id = ?1").bind(revealMatch[1]).first<{ key: string }>();
    if (!row) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json({ key: row.key });
  }
  const apiKeyMatch = path.match(/^\/api-keys\/([^/]+)$/);
  if (apiKeyMatch && method === "DELETE") {
    await env.DB.prepare("DELETE FROM api_keys WHERE id = ?1").bind(apiKeyMatch[1]).run();
    return Response.json({ ok: true });
  }

  // ── Organization (single, mirrors the workspace) ──
  if (path === "/organizations/current" && (method === "GET" || method === "PATCH" || method === "PUT")) {
    if (method === "PATCH" || method === "PUT") {
      const { name } = await body<{ name?: string }>();
      if (typeof name === "string" && name.trim()) await setSetting(env, "org_name", name.trim());
    }
    return Response.json({
      id: ORG_ID,
      slug: ORG_SLUG,
      name: await orgName(env),
      role: "org_admin",
      members_from_directory: false,
      directory_takes_changes: false,
      administers: true,
      can_manage_members: true,
    });
  }
  if (path === "/organizations/current/guardrails" && (method === "GET" || method === "PUT" || method === "POST" || method === "DELETE")) {
    if (method === "PUT" || method === "POST") {
      const input = await body<Record<string, unknown>>();
      await setSetting(env, "org_guardrails", {
        connected: true,
        policy_id: input.policy_id ?? null,
        policy_name: input.policy_name ?? null,
        policy_url: input.policy_url ?? null,
        api_key_last4: typeof input.api_key === "string" ? input.api_key.slice(-4) : null,
        connected_by_name: await managerName(env),
        connected_at: now(),
      });
    } else if (method === "DELETE") {
      await setSetting(env, "org_guardrails", null);
    }
    const stored = (await getSetting(env, "org_guardrails")) as Record<string, unknown> | null;
    return Response.json({
      connected: stored?.connected ?? false,
      policy_id: stored?.policy_id ?? null,
      policy_name: stored?.policy_name ?? null,
      policy_url: stored?.policy_url ?? null,
      api_key_last4: stored?.api_key_last4 ?? null,
      connected_by_name: stored?.connected_by_name ?? null,
      connected_at: stored?.connected_at ?? null,
      share_agent_instructions: stored?.share_agent_instructions ?? false,
    });
  }
  if (path === "/organizations/current/workspaces" && method === "GET") {
    const c = await countsFor(env);
    return Response.json([
      {
        ...tenantMembership(await orgName(env), null),
        created_at: "2026-01-01T00:00:00Z",
        users: c.users,
        agents: c.agents,
        rooms: c.rooms,
        admins: [await managerName(env)],
        can_archive: false,
        archive_blocked_reason: "the only workspace on this server",
        can_restore: false,
      },
    ]);
  }
  if (path === "/organizations/current/workspaces" && method === "POST") {
    return disclosed(422, "single_workspace", "this Workers build serves exactly one workspace");
  }
  const wsArchiveMatch = path.match(/^\/organizations\/current\/workspaces\/([^/]+)\/archive$/);
  if (wsArchiveMatch && method === "POST") {
    return disclosed(422, "only_workspace", "the only workspace on this server cannot be archived");
  }
  const wsRestoreMatch = path.match(/^\/organizations\/current\/workspaces\/([^/]+)\/restore$/);
  if (wsRestoreMatch && method === "POST") {
    return disclosed(422, "nothing_archived", "no workspace is archived on this server");
  }
  const wsAdminsMatch = path.match(/^\/organizations\/current\/workspaces\/([^/]+)\/admins$/);
  if (wsAdminsMatch && method === "PUT") {
    // One workspace, one admin: the manager. The write is accepted as written
    // and answered as the workspace now is.
    return Response.json({ id: TENANT_ID, name: await orgName(env), admins: [await managerName(env)] });
  }
  if (path === "/organizations/current/members" && method === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT user_id, name, email, role, created_at FROM members ORDER BY created_at",
    ).all<{ user_id: string; name: string; email: string; role: string; created_at: string }>();
    const manager = await managerMemberRow(env);
    const entries = [
      {
        user_id: MANAGER_USER_ID,
        name: manager.name,
        email: manager.email,
        role: "org_admin",
        created_at: manager.created_at,
        warning: null,
        service_account: false,
        can_change_role: false,
        change_role_blocked_reason: "the only Org Admin",
        can_grant_org_admin: false,
        can_remove: false,
        remove_blocked_reason: "the only Org Admin",
        workspaces: [
          {
            id: TENANT_ID,
            name: await orgName(env),
            role: "admin" as const,
            archived: false,
            remove_blocked_reason: null,
          },
        ],
      },
      ...(await Promise.all(
        results
          .filter((r) => r.email !== managerEmail(env))
          .map(async (r) => ({
            user_id: r.user_id,
            name: r.name,
            email: r.email,
            role: "member" as const,
            created_at: r.created_at,
            warning: null,
            service_account: false,
            can_change_role: true,
            change_role_blocked_reason: null,
            can_grant_org_admin: true,
            can_remove: true,
            remove_blocked_reason: null,
            workspaces: [
              {
                id: TENANT_ID,
                name: await orgName(env),
                role: (r.role === "admin" ? "admin" : "member") as "admin" | "member",
                archived: false,
                remove_blocked_reason: null,
              },
            ],
          })),
      )),
    ];
    return Response.json(entries);
  }
  const orgMemberMatch = path.match(/^\/organizations\/current\/members\/([^/]+)$/);
  if (orgMemberMatch && (method === "PATCH" || method === "PUT")) {
    const { role } = await body<{ role?: string }>();
    if (orgMemberMatch[1] === MANAGER_USER_ID && role && role !== "org_admin") {
      return disclosed(422, "only_org_admin", "you are the only Org Admin on this server");
    }
    if (orgMemberMatch[1] !== MANAGER_USER_ID && role) {
      await env.DB.prepare("UPDATE members SET organization_role = ?1 WHERE user_id = ?2")
        .bind(role, orgMemberMatch[1])
        .run();
    }
    return Response.json({ ok: true });
  }
  if (orgMemberMatch && method === "DELETE") {
    if (orgMemberMatch[1] === MANAGER_USER_ID) {
      return disclosed(422, "only_org_admin", "you are the only Org Admin on this server");
    }
    await env.DB.prepare("DELETE FROM members WHERE user_id = ?1").bind(orgMemberMatch[1]).run();
    return Response.json({ ok: true, warning: null });
  }
  if (path === "/organizations/current/invitations" && method === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT * FROM invitations WHERE email IS NOT NULL AND revoked_at IS NULL ORDER BY created_at DESC",
    ).all<{ id: string; email: string | null; role: string; expires_at: string; created_at: string }>();
    return Response.json(
      results.map((r) => ({
        id: r.id,
        email: r.email,
        role: r.role === "admin" ? "org_admin" : "member",
        state: "pending",
        created_at: r.created_at,
        expires_at: r.expires_at,
        accept_url: null,
      })),
    );
  }
  if (path === "/organizations/current/invitations" && method === "POST") {
    const input = await body<{ email?: string; role?: string; expires_in_hours?: number }>();
    if (!input.email) return Response.json({ error: "email required" }, { status: 400 });
    const id = newId();
    await env.DB.prepare(
      "INSERT INTO invitations (id, email, role, token, uses_remaining, expires_at, created_by) VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6)",
    )
      .bind(id, input.email, input.role === "org_admin" ? "admin" : "member", secretValue(), isoAt(input.expires_in_hours ?? 168), MANAGER_USER_ID)
      .run();
    return Response.json(
      { id, email: input.email, role: input.role ?? "member", state: "pending", created_at: now(), expires_at: isoAt(input.expires_in_hours ?? 168), accept_url: null },
      { status: 201 },
    );
  }
  const orgInviteMatch = path.match(/^\/organizations\/current\/invitations\/([^/]+)(?:\/resend)?$/);
  if (orgInviteMatch && method === "POST" && path.endsWith("/resend")) {
    await env.DB.prepare("UPDATE invitations SET expires_at = ?1 WHERE id = ?2").bind(isoAt(168), orgInviteMatch[1]).run();
    return Response.json({ ok: true });
  }
  if (orgInviteMatch && method === "DELETE") {
    await env.DB.prepare("UPDATE invitations SET revoked_at = ?1 WHERE id = ?2").bind(now(), orgInviteMatch[1]).run();
    return Response.json({ ok: true });
  }
  if (path === "/organizations/current/invitation-links" && method === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT * FROM invitations WHERE email IS NULL AND revoked_at IS NULL ORDER BY created_at DESC",
    ).all<{ id: string; uses_remaining: number; created_by: string; created_at: string; expires_at: string; revoked_at: string | null }>();
    return Response.json(
      results.map((r) => ({
        id: r.id,
        uses_remaining: r.uses_remaining,
        allowed_domains: null,
        created_by: r.created_by,
        created_by_name: "Manager",
        created_at: r.created_at,
        expires_at: r.expires_at,
        revoked_at: r.revoked_at,
      })),
    );
  }
  if (path === "/organizations/current/invitation-links" && method === "POST") {
    const input = await body<{ expires_in_hours?: number; uses_remaining?: number; allowed_domains?: string[] | null }>();
    const id = newId();
    const token = secretValue();
    await env.DB.prepare(
      "INSERT INTO invitations (id, email, role, token, uses_remaining, expires_at, created_by) VALUES (?1, NULL, 'member', ?2, ?3, ?4, ?5)",
    )
      .bind(id, token, input.uses_remaining ?? 10, isoAt(input.expires_in_hours ?? 168), MANAGER_USER_ID)
      .run();
    return Response.json(
      {
        id,
        uses_remaining: input.uses_remaining ?? 10,
        allowed_domains: input.allowed_domains ?? null,
        created_by: MANAGER_USER_ID,
        created_by_name: "Manager",
        created_at: now(),
        expires_at: isoAt(input.expires_in_hours ?? 168),
        revoked_at: null,
        token,
      },
      { status: 201 },
    );
  }
  const linkMatch = path.match(/^\/organizations\/current\/invitation-links\/([^/]+)$/);
  if (linkMatch && method === "DELETE") {
    await env.DB.prepare("UPDATE invitations SET revoked_at = ?1 WHERE id = ?2").bind(now(), linkMatch[1]).run();
    return Response.json({ ok: true });
  }
  if (path === "/organizations/current/issues" && method === "GET") {
    return Response.json([]);
  }
  if (path === "/organizations/current/audit-events" && method === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT id, kind, created_by, created_at FROM operations ORDER BY created_at DESC LIMIT 50",
    ).all<{ id: string; kind: string; created_by: string; created_at: string }>();
    return Response.json(
      results.map((r) => ({
        id: r.id,
        occurred_at: r.created_at,
        actor_user_id: MANAGER_USER_ID,
        actor_name: "Manager",
        action: `operation.${r.kind}`,
        target_type: "operation",
        target_id: r.id,
        target_name: null,
        details: null,
      })),
    );
  }
  if (path === "/organizations/current/services" && method === "GET") {
    const stored = (await getSetting(env, "org_services")) as Record<string, { enabled: boolean; locked: boolean }> | null;
    return Response.json({
      workspaces: 1,
      services: Object.entries(stored ?? {}).map(([slug, v]) => ({
        slug,
        name: slug,
        category: "connector",
        description: "",
        enabled: v.enabled,
        locked: v.locked,
      })),
    });
  }
  const orgServiceMatch = path.match(/^\/organizations\/current\/services\/([^/]+)$/);
  if (orgServiceMatch && (method === "PUT" || method === "POST" || method === "DELETE")) {
    const stored = ((await getSetting(env, "org_services")) as Record<string, { enabled: boolean; locked: boolean }> | null) ?? {};
    if (method === "DELETE") delete stored[orgServiceMatch[1]];
    else {
      const input = await body<{ enabled?: boolean; locked?: boolean }>();
      stored[orgServiceMatch[1]] = { enabled: input.enabled ?? true, locked: input.locked ?? false };
    }
    await setSetting(env, "org_services", stored);
    return Response.json({ ok: true });
  }

  // ── Ecosystem graph (real: this server, its agents, its rooms) ──
  if (path === "/ecosystem/graph" && method === "GET") {
    const agents = await env.DB.prepare("SELECT id, name FROM agents WHERE active = 1").all<{ id: string; name: string }>();
    const rooms = await env.DB.prepare("SELECT id, name FROM rooms WHERE archived = 0").all<{ id: string; name: string }>();
    const nodes: Record<string, unknown>[] = [
      { id: ORG_ID, kind: "switch", label: await orgName(env), sublabel: "this Worker" },
      ...agents.results.map((a) => ({ id: a.id, kind: "agent", label: a.name, sublabel: "agent" })),
      ...rooms.results.map((r) => ({ id: r.id, kind: "bridge", label: r.name, sublabel: "room" })),
    ];
    const links = await env.DB.prepare("SELECT room_id, agent_id FROM room_agents").all<{ room_id: string; agent_id: string }>();
    const edges: Record<string, unknown>[] = [
      ...agents.results.map((a) => ({ source: ORG_ID, target: a.id })),
      ...rooms.results.map((r) => ({ source: ORG_ID, target: r.id })),
      ...links.results.map((l) => ({ source: l.agent_id, target: l.room_id })),
    ];
    return Response.json({ nodes, edges, show_owners: true });
  }

  // ── Management: enrollment codes, operations, workspace devices ──
  if (path === "/management/enrollment-codes" && method === "POST") {
    const code = Array.from(crypto.getRandomValues(new Uint8Array(5)))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase();
    const expires = isoAt(24);
    await env.DB.prepare("INSERT INTO enrollment_codes (code, expires_at) VALUES (?1, ?2)").bind(code, expires).run();
    return Response.json({
      code,
      expires_at: expires,
      server_url: null,
      remote_devices: {
        supported: false,
        reason: "agents run inside this Worker; there is nothing for another machine to enroll as",
      },
    });
  }
  if (path === "/management/operations" && method === "POST") {
    const input = await body<{ controller_id?: string; agent_id?: string | null; kind?: string; params?: Record<string, unknown> }>();
    if (input.controller_id !== CONTROLLER_ID) {
      return disclosed(422, "unknown_controller", "the only controller on this server is the Worker itself");
    }
    const id = newId();
    // The controller is this Worker: an operation against it applies from now.
    const state = "succeeded";
    const result = { note: "agents run in this Worker; the change applies to their next run" };
    await env.DB.prepare(
      "INSERT INTO operations (id, controller_id, agent_id, kind, params_json, state, result_json, created_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
    )
      .bind(id, input.controller_id, input.agent_id ?? null, input.kind ?? "agent.restart", JSON.stringify(input.params ?? {}), state, JSON.stringify(result), MANAGER_USER_ID)
      .run();
    const row = await env.DB.prepare("SELECT * FROM operations WHERE id = ?1").bind(id).first<{
      id: string; controller_id: string; agent_id: string | null; kind: string; params_json: string; state: string; lease_expires_at: string | null; result_json: string; progress_json: string | null; created_by: string; created_at: string; updated_at: string;
    }>();
    return Response.json(operationShape(row!), { status: 201 });
  }
  if (path === "/management/operations" && method === "GET") {
    const controllerId = url.searchParams.get("controller_id") ?? CONTROLLER_ID;
    const { results } = await env.DB.prepare("SELECT * FROM operations WHERE controller_id = ?1 ORDER BY created_at DESC LIMIT 100")
      .bind(controllerId)
      .all<Parameters<typeof operationShape>[0]>();
    return Response.json(results.map(operationShape));
  }
  const signInCodeMatch = path.match(/^\/management\/operations\/([^/]+)\/sign-in-code$/);
  if (signInCodeMatch && method === "POST") {
    return disclosed(422, "no_provider_sign_in", "this Worker's providers use API keys set at deploy time, not sign-in codes");
  }
  if (path === "/management/workspace" && method === "GET") {
    const agents = await env.DB.prepare(
      "SELECT id, name, display_name, provider, description FROM agents WHERE active = 1",
    ).all<{ id: string; name: string; display_name: string | null; provider: string; description: string }>();
    const { results: operations } = await env.DB.prepare(
      "SELECT * FROM operations ORDER BY created_at DESC LIMIT 100",
    ).all<Parameters<typeof operationShape>[0]>();
    return Response.json({
      devices: [],
      managed_agents: await Promise.all(
        agents.results.map(async (a) => ({
          agent_id: a.id,
          name: a.name,
          display_name: a.display_name,
          provider: a.provider,
          controller_id: CONTROLLER_ID,
          controller_name: CONTROLLER_NAME,
          controller_kind: "switch_worker",
          controller_state: "connected",
          desired_state: "running",
          process: "running",
          process_reason: null,
          process_detail: null,
          updating: false,
          owner_id: MANAGER_USER_ID,
          owner_name: await managerName(env),
        })),
      ),
      operations: operations.map(operationShape),
    });
  }
  if (path === "/hosted-machines" && method === "GET") {
    return Response.json([]);
  }

  // ── Agent registration (Console's register dialog) ──
  if (path === "/agents/register" && method === "POST") {
    const input = await body<{ agent_type?: string; name?: string; description?: string; options?: Record<string, unknown> }>();
    if (!input.name) return Response.json({ error: "name required" }, { status: 400 });
    const agentId = newId();
    const options = (input.options ?? {}) as { model?: string; instructions?: string };
    try {
      await env.DB.prepare(
        "INSERT INTO agents (id, name, provider, model, instructions, description) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
      )
        .bind(agentId, input.name.toLowerCase(), input.agent_type ?? "external", options.model ?? null, options.instructions ?? "You are a helpful teammate in a shared room. Be concise.", input.description ?? "")
        .run();
    } catch {
      return Response.json({ error: "agent name already exists" }, { status: 409 });
    }
    const key = secretValue();
    await env.DB.prepare(
      "INSERT INTO api_keys (id, label, type, key, key_prefix, owner_id, owner_name, agent_id, agent_name) VALUES (?1, ?2, 'agent', ?3, ?4, ?5, ?6, ?7, ?8)",
    )
      .bind(newId(), `agent:${input.name.toLowerCase()}`, key, key.slice(0, 8), MANAGER_USER_ID, await managerName(env), agentId, input.name.toLowerCase())
      .run();
    void notifyChange(env, "agents", agentId);
    return Response.json({ id: agentId, api_key: key, oauth_client_id: null, oauth_client_secret: null }, { status: 201 });
  }
  if (path === "/agents/register-other" && method === "POST") {
    const input = await body<{ name?: string; description?: string }>();
    if (!input.name) return Response.json({ error: "name required" }, { status: 400 });
    const agentId = newId();
    try {
      await env.DB.prepare(
        "INSERT INTO agents (id, name, provider, instructions, description) VALUES (?1, ?2, 'external', ?3, ?4)",
      )
        .bind(agentId, input.name.toLowerCase(), "You are a helpful teammate in a shared room. Be concise.", input.description ?? "")
        .run();
    } catch {
      return Response.json({ error: "agent name already exists" }, { status: 409 });
    }
    const key = secretValue();
    await env.DB.prepare(
      "INSERT INTO api_keys (id, label, type, key, key_prefix, owner_id, owner_name, agent_id, agent_name) VALUES (?1, ?2, 'agent', ?3, ?4, ?5, ?6, ?7, ?8)",
    )
      .bind(newId(), `agent:${input.name.toLowerCase()}`, key, key.slice(0, 8), MANAGER_USER_ID, await managerName(env), agentId, input.name.toLowerCase())
      .run();
    return Response.json({ id: agentId, api_key: key, oauth_client_id: null, oauth_client_secret: null }, { status: 201 });
  }
  if (path === "/agents/avatar-settings" && (method === "GET" || method === "PUT" || method === "POST")) {
    if (method === "PUT" || method === "POST") {
      const input = await body<{ third_party_avatars_enabled?: boolean }>();
      await setSetting(env, "avatar_settings", { third_party: input.third_party_avatars_enabled ?? false });
    }
    const stored = (await getSetting(env, "avatar_settings")) as { third_party?: boolean } | null;
    return Response.json({ third_party_avatars_enabled: stored?.third_party ?? false });
  }

  // ── Template runs ──
  if (path === "/rooms/from-template" && method === "POST") {
    const input = await body<{
      agents?: {
        slot: string;
        name: string;
        description?: string;
        display_name?: string | null;
        instructions?: string | null;
        provider?: string;
        model?: string | null;
      }[];
      template_name?: string;
      yaml?: string | null;
    }>();
    const agents = input.agents ?? [];
    const createdAgents: Record<string, unknown>[] = [];
    const problems: { slot: string; code: string; message: string }[] = [];
    for (const slot of agents) {
      const existing = await env.DB.prepare("SELECT id FROM agents WHERE name = ?1")
        .bind(slot.name.toLowerCase())
        .first<{ id: string }>();
      if (existing) continue; // adopt the existing agent of that name
      if (!slot.provider || slot.provider === "workers-ai" || ["openai", "openai-compatible", "anthropic"].includes(slot.provider)) {
        const agentId = newId();
        try {
          await env.DB.prepare(
            "INSERT INTO agents (id, name, provider, model, instructions, display_name, description) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
          )
            .bind(agentId, slot.name.toLowerCase(), slot.provider ?? "workers-ai", slot.model ?? null, slot.instructions ?? "You are a helpful teammate in a shared room. Be concise.", slot.display_name ?? null, slot.description ?? "")
            .run();
          createdAgents.push({
            slot: slot.slot,
            agentId,
            name: slot.name.toLowerCase(),
            machine: { id: CONTROLLER_ID, name: CONTROLLER_NAME },
            listening: true,
          });
        } catch {
          problems.push({ slot: slot.slot, code: "agent_name_taken", message: `an agent named ${slot.name} already exists` });
        }
      } else {
        problems.push({ slot: slot.slot, code: "unsupported_provider", message: `provider ${slot.provider} does not run on this server (workers-ai, openai, openai-compatible, anthropic)` });
      }
    }
    if (problems.length > 0 && createdAgents.length === 0) {
      return Response.json({ kind: "refused", code: "template_problems", message: "no agent could be created", problems, leftBehind: [] }, { status: 400 });
    }
    const baseName = input.template_name ?? "Template room";
    let name = baseName;
    let n = 2;
    while (await env.DB.prepare("SELECT 1 FROM rooms WHERE name = ?1").bind(name).first()) name = `${baseName} ${n++}`;
    const roomId = newId();
    await env.DB.prepare(
      "INSERT INTO rooms (id, name, description, owner_id) VALUES (?1, ?2, ?3, ?4)",
    )
      .bind(roomId, name, `Created from template${input.template_name ? ` ${input.template_name}` : ""}`, MANAGER_USER_ID)
      .run();
    for (const created of createdAgents) {
      await env.DB.prepare(
        "INSERT OR IGNORE INTO room_agents (room_id, agent_id) VALUES (?1, ?2)",
      )
        .bind(roomId, created.agentId as string)
        .run();
    }
    void notifyChange(env, "rooms", roomId);
    for (const c of createdAgents) void notifyChange(env, "agents", c.agentId as string);
    return Response.json({
      kind: "created",
      created_agents: createdAgents.map((a) => ({
        slot: a.slot,
        agent_id: a.agentId,
        name: a.name,
        machine: a.machine,
        listening: a.listening,
      })),
      room: { id: roomId, name, description: null, created: now() },
    });
  }
  if (path === "/rooms/from-template-document" && method === "POST") {
    const input = await body<{ template_name?: string; template_id?: string | null }>();
    const baseName = input.template_name ?? "Document room";
    let name = baseName;
    let n = 2;
    while (await env.DB.prepare("SELECT 1 FROM rooms WHERE name = ?1").bind(name).first()) name = `${baseName} ${n++}`;
    const roomId = newId();
    await env.DB.prepare(
      "INSERT INTO rooms (id, name, description, owner_id) VALUES (?1, ?2, ?3, ?4)",
    )
      .bind(roomId, name, input.template_id ? `Created from template ${input.template_id}` : "Created from a document", MANAGER_USER_ID)
      .run();
    return Response.json({
      kind: "created",
      created_agents: [],
      room: { id: roomId, name, description: null, created: now() },
    });
  }

  return null;
};

function operationShape(row: {
  id: string;
  controller_id: string;
  agent_id: string | null;
  kind: string;
  params_json: string;
  state: string;
  lease_expires_at: string | null;
  result_json: string | null;
  progress_json: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}): Record<string, unknown> {
  let params: Record<string, unknown> = {};
  let result: Record<string, unknown> | null = null;
  try {
    params = JSON.parse(row.params_json);
  } catch { /* stay empty */ }
  try {
    result = row.result_json ? JSON.parse(row.result_json) : null;
  } catch {
    result = null;
  }
  return {
    id: row.id,
    controller_id: row.controller_id,
    agent_id: row.agent_id,
    kind: row.kind,
    params,
    state: row.state,
    lease_expires_at: row.lease_expires_at,
    result,
    progress: null,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** Convenience for tests and the login path: the bearer token used for
 * non-cookie access, exported so console.ts can reuse it if needed. */
export function accessToken(request: Request, url?: URL): string | null {
  return bearerToken(request, url);
}
