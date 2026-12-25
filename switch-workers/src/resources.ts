// Library and connector surfaces: reference types, references, documents and
// packages (the workspace's knowledge), plug-ins installed from manifests,
// messaging-app install records, provider connections, agent secrets and
// custom connectors (remote MCP servers). Storage is D1; where a feature
// needs a runtime this Worker cannot host, the route refuses and says why.

import { managerEmail, managerName, MANAGER_USER_ID, newId, getSetting, type Handler } from "./admin";
import { notifyChange } from "./changes";
import { dispatchNewMessage } from "./agents";
import { buildSummaryFor } from "./console";
import { unzipSync, strFromU8 } from "fflate";

function now(): string {
  return new Date().toISOString();
}

function disclosed(status: number, error: string, detail?: string): Response {
  return Response.json({ error, ...(detail ? { detail } : {}) }, { status });
}

async function ownerIdentity(env: Env): Promise<{ owner_id: string; owner_name: string }> {
  return { owner_id: MANAGER_USER_ID, owner_name: await managerName(env) };
}

// ── Reference types ──────────────────────────────────────────────────────────

interface RefTypeRow {
  type: string;
  display_name: string;
  instructions: string;
  value_schema_json: string;
  value_hint: string;
  is_builtin: number;
  read_visibility: string;
  write_visibility: string;
  owner_id: string | null;
  owner_name: string | null;
  created_at: string;
}

const BUILTIN_TYPES: { type: string; display_name: string; instructions: string; value_hint: string }[] = [
  {
    type: "fact",
    display_name: "Fact",
    instructions: "A piece of established knowledge the room can rely on. Quote its source when you use it.",
    value_hint: 'e.g. {"statement": "...", "source": "..."}',
  },
  {
    type: "preference",
    display_name: "Preference",
    instructions: "How the people in this room like things done. Follow it over your defaults.",
    value_hint: 'e.g. {"style": "...", "applies_to": "..."}',
  },
  {
    type: "procedure",
    display_name: "Procedure",
    instructions: "A fixed sequence of steps. Follow it in order; stop and ask if a step cannot be completed.",
    value_hint: 'e.g. {"steps": ["..."], "trigger": "..."}',
  },
];

async function ensureBuiltinTypes(env: Env): Promise<void> {
  for (const t of BUILTIN_TYPES) {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO reference_types (type, display_name, instructions, value_hint, is_builtin) VALUES (?1, ?2, ?3, ?4, 1)",
    )
      .bind(t.type, t.display_name, t.instructions, t.value_hint)
      .run();
  }
}

function referenceTypeInfo(row: {
  type: string;
  display_name: string;
  instructions: string;
  value_schema_json: string;
  value_hint: string;
  is_builtin: number;
  owner_id: string | null;
  owner_name: string | null;
}): Record<string, unknown> {
  let schema: Record<string, unknown> = {};
  try {
    schema = JSON.parse(row.value_schema_json);
  } catch {
    schema = {};
  }
  return {
    type: row.type,
    display_name: row.display_name,
    instructions: row.instructions,
    value_schema: schema,
    value_hint: row.value_hint,
    is_builtin: !!row.is_builtin,
    owner_id: row.owner_id,
    owner_name: row.owner_name,
  };
}

async function attachedRoomsCount(env: Env, kind: string, id: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM resource_rooms WHERE resource_kind = ?1 AND resource_id = ?2")
    .bind(kind, id)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

async function packageNamesFor(env: Env, kind: string, itemId: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "SELECT p.name FROM package_items pi JOIN packages p ON p.id = pi.package_id WHERE pi.kind = ?1 AND pi.item_id = ?2",
  )
    .bind(kind, itemId)
    .all<{ name: string }>();
  return results.map((r) => r.name);
}

function referenceDetail(
  env: Env,
  row: {
    id: string;
    owner_id: string;
    owner_name: string | null;
    read_visibility: string;
    write_visibility: string;
    type: string;
    name: string;
    description: string;
    instructions: string;
    value_json: string;
    created_at: string;
    type_display_name?: string | null;
  },
  rooms: number,
  packages: string[],
): Record<string, unknown> {
  let value: Record<string, unknown> = {};
  try {
    value = JSON.parse(row.value_json);
  } catch {
    value = {};
  }
  return {
    id: row.id,
    owner_id: row.owner_id,
    owner_name: row.owner_name,
    owner_in_workspace: true,
    read_visibility: row.read_visibility,
    write_visibility: row.write_visibility,
    type: row.type,
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    value,
    attached_rooms_count: rooms,
    hidden_rooms_count: 0,
    packages,
    created_at: row.created_at,
    type_display_name: row.type_display_name ?? row.type,
    can_edit: true,
    can_manage: true,
    can_read: true,
  };
}

function documentDetail(
  row: {
    id: string;
    owner_id: string | null;
    owner_name: string | null;
    read_visibility: string;
    write_visibility: string;
    name: string;
    description: string;
    instructions: string;
    content: string;
    scope: string;
    room_id: string | null;
    created_by_agent_id: string | null;
    created_by_agent_name: string | null;
    created_at: string;
  },
  rooms: number,
  packages: string[],
  withContent: boolean,
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    id: row.id,
    owner_id: row.owner_id,
    owner_name: row.owner_name,
    owner_in_workspace: true,
    read_visibility: row.read_visibility,
    write_visibility: row.write_visibility,
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    attached_rooms_count: rooms,
    hidden_rooms_count: 0,
    packages,
    scope: row.scope,
    room_id: row.room_id,
    created_by_agent_id: row.created_by_agent_id,
    created_by_agent_name: row.created_by_agent_name,
    created_at: row.created_at,
    can_edit: true,
    can_manage: true,
    can_transfer: row.scope === "global",
    can_read: true,
  };
  if (withContent) base.content = row.content;
  return base;
}

export const resourceRoutes: Handler = async (request, env, url, method, path) => {
  const body = async <T>(): Promise<T> => {
    try {
      return (await request.json()) as T;
    } catch {
      return {} as T;
    }
  };
  const owner = await ownerIdentity(env);

  // ── Reference types ──
  if (path === "/references/reference-types" && method === "GET") {
    await ensureBuiltinTypes(env);
    const { results } = await env.DB.prepare("SELECT * FROM reference_types ORDER BY is_builtin DESC, type").all<
      Parameters<typeof referenceTypeInfo>[0]
    >();
    return Response.json(results.map(referenceTypeInfo));
  }
  if (path === "/references/reference-types/owned" && method === "GET") {
    const { results } = await env.DB.prepare("SELECT * FROM reference_types WHERE is_builtin = 0 ORDER BY type").all<
      Parameters<typeof referenceTypeInfo>[0]
    >();
    return Response.json(results.map(referenceTypeInfo));
  }
  if (path === "/references/reference-types" && method === "POST") {
    const input = await body<{
      type?: string;
      display_name?: string;
      instructions?: string;
      value_hint?: string;
      read_visibility?: string;
      write_visibility?: string;
    }>();
    if (!input.type || !input.display_name) return Response.json({ error: "type and display_name required" }, { status: 400 });
    try {
      await env.DB.prepare(
        "INSERT INTO reference_types (type, display_name, instructions, value_hint, read_visibility, write_visibility, owner_id, owner_name) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
      )
        .bind(
          input.type,
          input.display_name,
          input.instructions ?? "",
          input.value_hint ?? "",
          input.read_visibility ?? "public",
          input.write_visibility ?? "public",
          owner.owner_id,
          owner.owner_name,
        )
        .run();
    } catch {
      return Response.json({ error: "type already exists" }, { status: 409 });
    }
    const row = await env.DB.prepare("SELECT * FROM reference_types WHERE type = ?1").bind(input.type).first<
      Parameters<typeof referenceTypeInfo>[0]
    >();
    return Response.json(referenceTypeInfo(row!), { status: 201 });
  }
  const refTypeMatch = path.match(/^\/references\/reference-types\/([^/]+)$/);
  if (refTypeMatch && method === "GET") {
    await ensureBuiltinTypes(env);
    const row = await env.DB.prepare("SELECT * FROM reference_types WHERE type = ?1").bind(refTypeMatch[1]).first<RefTypeRow>();
    if (!row) return Response.json({ error: "not found" }, { status: 404 });
    const info = referenceTypeInfo({
      type: row.type,
      display_name: row.display_name,
      instructions: row.instructions,
      value_schema_json: row.value_schema_json,
      value_hint: row.value_hint,
      is_builtin: row.is_builtin,
      owner_id: row.owner_id,
      owner_name: row.owner_name,
    });
    return Response.json({
      ...info,
      owner_id: row.owner_id ?? MANAGER_USER_ID,
      owner_name: row.owner_name,
      read_visibility: row.read_visibility,
      write_visibility: row.write_visibility,
      shadowed_by_builtin: false,
      created_at: row.created_at,
      can_edit: !row.is_builtin,
      can_manage: !row.is_builtin,
    });
  }
  if (refTypeMatch && (method === "PATCH" || method === "PUT")) {
    const input = await body<Record<string, string>>();
    const existing = await env.DB.prepare("SELECT is_builtin FROM reference_types WHERE type = ?1")
      .bind(refTypeMatch[1])
      .first<{ is_builtin: number }>();
    if (!existing) return Response.json({ error: "not found" }, { status: 404 });
    if (existing.is_builtin) return disclosed(422, "builtin_type", "built-in reference types cannot be changed");
    await env.DB.prepare(
      "UPDATE reference_types SET display_name = COALESCE(?1, display_name), instructions = COALESCE(?2, instructions), " +
        "value_hint = COALESCE(?3, value_hint), read_visibility = COALESCE(?4, read_visibility), write_visibility = COALESCE(?5, write_visibility) WHERE type = ?6",
    )
      .bind(
        input.display_name ?? null,
        input.instructions ?? null,
        input.value_hint ?? null,
        input.read_visibility ?? null,
        input.write_visibility ?? null,
        refTypeMatch[1],
      )
      .run();
    const row = await env.DB.prepare("SELECT * FROM reference_types WHERE type = ?1").bind(refTypeMatch[1]).first<
      Parameters<typeof referenceTypeInfo>[0]
    >();
    return Response.json(referenceTypeInfo(row!));
  }
  if (refTypeMatch && method === "DELETE") {
    const existing = await env.DB.prepare("SELECT is_builtin FROM reference_types WHERE type = ?1")
      .bind(refTypeMatch[1])
      .first<{ is_builtin: number }>();
    if (!existing) return Response.json({ error: "not found" }, { status: 404 });
    if (existing.is_builtin) return disclosed(422, "builtin_type", "built-in reference types cannot be deleted");
    await env.DB.prepare("DELETE FROM reference_types WHERE type = ?1").bind(refTypeMatch[1]).run();
    return Response.json({ deleted_type: refTypeMatch[1] });
  }

  // ── References ──
  if (path === "/references" && method === "GET") {
    const typeFilter = url.searchParams.get("type");
    const rows = typeFilter
      ? await env.DB.prepare("SELECT * FROM references_tbl WHERE type = ?1 ORDER BY created_at DESC").bind(typeFilter).all<RefRow>()
      : await env.DB.prepare("SELECT * FROM references_tbl ORDER BY created_at DESC").all<RefRow>();
    const withMeta = await Promise.all(
      rows.results.map(async (row) => {
        const typeRow = await env.DB.prepare("SELECT display_name FROM reference_types WHERE type = ?1")
          .bind(row.type)
          .first<{ display_name: string }>();
        return referenceDetail(
          env,
          { ...row, type_display_name: typeRow?.display_name ?? row.type },
          await attachedRoomsCount(env, "reference", row.id),
          await packageNamesFor(env, "reference", row.id),
        );
      }),
    );
    return Response.json(withMeta);
  }
  if (path === "/references" && method === "POST") {
    const input = await body<RefInput>();
    if (!input.name || !input.type) return Response.json({ error: "type and name required" }, { status: 400 });
    const id = newId();
    await env.DB.prepare(
      "INSERT INTO references_tbl (id, owner_id, owner_name, read_visibility, write_visibility, type, name, description, instructions, value_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
    )
      .bind(
        id,
        owner.owner_id,
        owner.owner_name,
        input.read_visibility ?? "public",
        input.write_visibility ?? "public",
        input.type,
        input.name,
        input.description ?? "",
        input.instructions ?? "",
        JSON.stringify(input.value ?? {}),
      )
      .run();
    const row = await env.DB.prepare("SELECT * FROM references_tbl WHERE id = ?1").bind(id).first<RefRow>();
    void notifyChange(env, "library", id);
    return Response.json(referenceDetail(env, { ...row!, type_display_name: null }, 0, []), { status: 201 });
  }
  const refMatch = path.match(/^\/references\/([^/]+)$/);
  if (refMatch && method === "GET") {
    const row = await env.DB.prepare("SELECT * FROM references_tbl WHERE id = ?1").bind(refMatch[1]).first<RefRow>();
    if (!row) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json(
      referenceDetail(
        env,
        { ...row, type_display_name: null },
        await attachedRoomsCount(env, "reference", row.id),
        await packageNamesFor(env, "reference", row.id),
      ),
    );
  }
  if (refMatch && (method === "PATCH" || method === "PUT")) {
    const input = await body<Partial<RefInput>>();
    await env.DB.prepare(
      "UPDATE references_tbl SET read_visibility = COALESCE(?1, read_visibility), write_visibility = COALESCE(?2, write_visibility), " +
        "name = COALESCE(?3, name), description = COALESCE(?4, description), instructions = COALESCE(?5, instructions), " +
        "value_json = COALESCE(?6, value_json) WHERE id = ?7",
    )
      .bind(
        input.read_visibility ?? null,
        input.write_visibility ?? null,
        input.name ?? null,
        input.description ?? null,
        input.instructions ?? null,
        input.value !== undefined ? JSON.stringify(input.value) : null,
        refMatch[1],
      )
      .run();
    const row = await env.DB.prepare("SELECT * FROM references_tbl WHERE id = ?1").bind(refMatch[1]).first<RefRow>();
    if (!row) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json(referenceDetail(env, { ...row, type_display_name: null }, await attachedRoomsCount(env, "reference", row.id), await packageNamesFor(env, "reference", row.id)));
  }
  if (refMatch && method === "DELETE") {
    await env.DB.prepare("DELETE FROM resource_rooms WHERE resource_kind = 'reference' AND resource_id = ?1").bind(refMatch[1]).run();
    await env.DB.prepare("DELETE FROM package_items WHERE kind = 'reference' AND item_id = ?1").bind(refMatch[1]).run();
    const res = await env.DB.prepare("DELETE FROM references_tbl WHERE id = ?1").bind(refMatch[1]).run();
    if (!res.meta.changes) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json({ deleted_id: refMatch[1], detached_room_ids: [] });
  }

  // ── Documents ──
  if (path === "/documents" && method === "GET") {
    const { results } = await env.DB.prepare("SELECT * FROM documents ORDER BY created_at DESC").all<DocRow>();
    return Response.json(
      await Promise.all(
        results.map(async (row) =>
          documentDetail(row, await attachedRoomsCount(env, "document", row.id), await packageNamesFor(env, "document", row.id), false),
        ),
      ),
    );
  }
  if (path === "/documents" && method === "POST") {
    const input = await body<DocInput>();
    if (!input.name) return Response.json({ error: "name required" }, { status: 400 });
    const id = newId();
    await env.DB.prepare(
      "INSERT INTO documents (id, owner_id, owner_name, read_visibility, write_visibility, name, description, instructions, content) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
    )
      .bind(
        id,
        owner.owner_id,
        owner.owner_name,
        input.read_visibility ?? "public",
        input.write_visibility ?? "public",
        input.name,
        input.description ?? "",
        input.instructions ?? "",
        input.content ?? "",
      )
      .run();
    const row = await env.DB.prepare("SELECT * FROM documents WHERE id = ?1").bind(id).first<DocRow>();
    void notifyChange(env, "library", id);
    return Response.json(documentDetail(row!, 0, [], true), { status: 201 });
  }
  const docMatch = path.match(/^\/documents\/([^/]+)$/);
  if (docMatch && method === "GET") {
    const row = await env.DB.prepare("SELECT * FROM documents WHERE id = ?1").bind(docMatch[1]).first<DocRow>();
    if (!row) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json(
      documentDetail(row, await attachedRoomsCount(env, "document", row.id), await packageNamesFor(env, "document", row.id), true),
    );
  }
  if (docMatch && (method === "PATCH" || method === "PUT")) {
    const input = await body<Partial<DocInput>>();
    await env.DB.prepare(
      "UPDATE documents SET read_visibility = COALESCE(?1, read_visibility), write_visibility = COALESCE(?2, write_visibility), " +
        "name = COALESCE(?3, name), description = COALESCE(?4, description), instructions = COALESCE(?5, instructions), " +
        "content = COALESCE(?6, content) WHERE id = ?7",
    )
      .bind(
        input.read_visibility ?? null,
        input.write_visibility ?? null,
        input.name ?? null,
        input.description ?? null,
        input.instructions ?? null,
        input.content ?? null,
        docMatch[1],
      )
      .run();
    const row = await env.DB.prepare("SELECT * FROM documents WHERE id = ?1").bind(docMatch[1]).first<DocRow>();
    if (!row) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json(
      documentDetail(row, await attachedRoomsCount(env, "document", row.id), await packageNamesFor(env, "document", row.id), true),
    );
  }
  if (docMatch && method === "DELETE") {
    await env.DB.prepare("DELETE FROM resource_rooms WHERE resource_kind = 'document' AND resource_id = ?1").bind(docMatch[1]).run();
    await env.DB.prepare("DELETE FROM package_items WHERE kind = 'document' AND item_id = ?1").bind(docMatch[1]).run();
    const res = await env.DB.prepare("DELETE FROM documents WHERE id = ?1").bind(docMatch[1]).run();
    if (!res.meta.changes) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json({ deleted_id: docMatch[1], detached_room_ids: [] });
  }

  // ── Packages ──
  if (path === "/packages" && method === "GET") {
    const { results } = await env.DB.prepare("SELECT * FROM packages ORDER BY created_at DESC").all<PkgRow>();
    return Response.json(
      await Promise.all(
        results.map(async (row) => ({
          id: row.id,
          owner_id: row.owner_id,
          owner_name: row.owner_name,
          owner_in_workspace: true,
          read_visibility: row.read_visibility,
          write_visibility: row.write_visibility,
          name: row.name,
          description: row.description,
          instructions: row.instructions,
          references_count: await itemCount(env, "reference", row.id),
          documents_count: await itemCount(env, "document", row.id),
          attached_rooms_count: await attachedRoomsCount(env, "package", row.id),
          hidden_rooms_count: 0,
          created_at: row.created_at,
          can_read: true,
          can_edit: true,
          can_manage: true,
        })),
      ),
    );
  }
  if (path === "/packages" && method === "POST") {
    const input = await body<PkgInput>();
    if (!input.name) return Response.json({ error: "name required" }, { status: 400 });
    const id = newId();
    await env.DB.prepare(
      "INSERT INTO packages (id, owner_id, owner_name, read_visibility, write_visibility, name, description, instructions) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
    )
      .bind(id, owner.owner_id, owner.owner_name, input.read_visibility ?? "public", input.write_visibility ?? "public", input.name, input.description ?? "", input.instructions ?? "")
      .run();
    const row = await env.DB.prepare("SELECT * FROM packages WHERE id = ?1").bind(id).first<PkgRow>();
    return Response.json(
      {
        id: row!.id,
        owner_id: row!.owner_id,
        owner_name: row!.owner_name,
        owner_in_workspace: true,
        read_visibility: row!.read_visibility,
        write_visibility: row!.write_visibility,
        name: row!.name,
        description: row!.description,
        instructions: row!.instructions,
        references_count: 0,
        documents_count: 0,
        attached_rooms_count: 0,
        hidden_rooms_count: 0,
        created_at: row!.created_at,
        can_read: true,
        can_edit: true,
        can_manage: true,
      },
      { status: 201 },
    );
    void notifyChange(env, "library", id);
  }
  const pkgItemMatch = path.match(/^\/packages\/([^/]+)\/(references|documents)\/([^/]+)$/);
  if (pkgItemMatch && (method === "POST" || method === "PUT")) {
    const kind = pkgItemMatch[2] === "references" ? "reference" : "document";
    await env.DB.prepare(
      "INSERT OR IGNORE INTO package_items (package_id, kind, item_id) VALUES (?1, ?2, ?3)",
    )
      .bind(pkgItemMatch[1], kind, pkgItemMatch[3])
      .run();
    return new Response(null, { status: 204 });
  }
  if (pkgItemMatch && method === "DELETE") {
    const kind = pkgItemMatch[2] === "references" ? "reference" : "document";
    await env.DB.prepare("DELETE FROM package_items WHERE package_id = ?1 AND kind = ?2 AND item_id = ?3")
      .bind(pkgItemMatch[1], kind, pkgItemMatch[3])
      .run();
    return new Response(null, { status: 204 });
  }

  const pkgMatch = path.match(/^\/packages\/([^/]+)$/);
  if (pkgMatch && (method === "GET" || method === "PATCH" || method === "PUT")) {
    if (method !== "GET") {
      const input = await body<Partial<PkgInput>>();
      await env.DB.prepare(
        "UPDATE packages SET read_visibility = COALESCE(?1, read_visibility), write_visibility = COALESCE(?2, write_visibility), " +
          "name = COALESCE(?3, name), description = COALESCE(?4, description), instructions = COALESCE(?5, instructions) WHERE id = ?6",
      )
        .bind(
          input.read_visibility ?? null,
          input.write_visibility ?? null,
          input.name ?? null,
          input.description ?? null,
          input.instructions ?? null,
          pkgMatch[1],
        )
        .run();
    }
    const row = await env.DB.prepare("SELECT * FROM packages WHERE id = ?1").bind(pkgMatch[1]).first<PkgRow>();
    if (!row) return Response.json({ error: "not found" }, { status: 404 });
    const refs = await env.DB.prepare(
      "SELECT r.* FROM package_items pi JOIN references_tbl r ON r.id = pi.item_id WHERE pi.package_id = ?1 AND pi.kind = 'reference'",
    )
      .bind(pkgMatch[1])
      .all<RefRow>();
    const docs = await env.DB.prepare(
      "SELECT d.* FROM package_items pi JOIN documents d ON d.id = pi.item_id WHERE pi.package_id = ?1 AND pi.kind = 'document'",
    )
      .bind(pkgMatch[1])
      .all<DocRow>();
    return Response.json({
      id: row.id,
      owner_id: row.owner_id,
      owner_name: row.owner_name,
      owner_in_workspace: true,
      read_visibility: row.read_visibility,
      write_visibility: row.write_visibility,
      name: row.name,
      description: row.description,
      instructions: row.instructions,
      references_count: refs.results.length,
      documents_count: docs.results.length,
      attached_rooms_count: await attachedRoomsCount(env, "package", row.id),
      hidden_rooms_count: 0,
      created_at: row.created_at,
      can_read: true,
      can_edit: true,
      can_manage: true,
      references: refs.results.map((r) => ({ ...referenceDetail(env, { ...r, type_display_name: null }, 0, []), instructions: null, value: null, can_read: false })),
      documents: docs.results.map((d) => ({ ...documentDetail(d, 0, [], false), instructions: null })),
    });
  }
  if (pkgMatch && method === "DELETE") {
    await env.DB.prepare("DELETE FROM resource_rooms WHERE resource_kind = 'package' AND resource_id = ?1").bind(pkgMatch[1]).run();
    await env.DB.prepare("DELETE FROM package_items WHERE package_id = ?1").bind(pkgMatch[1]).run();
    const res = await env.DB.prepare("DELETE FROM packages WHERE id = ?1").bind(pkgMatch[1]).run();
    if (!res.meta.changes) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json({ deleted_id: pkgMatch[1], detached_room_ids: [] });
  }

  // ── Plug-ins ──
  if (path === "/plugins" && method === "GET") {
    const { results } = await env.DB.prepare("SELECT * FROM plugins ORDER BY created_at").all<PluginRow>();
    return Response.json({
      plugins: await Promise.all(results.map((r) => pluginShape(env, r, url.origin))),
    });
  }
  if (path === "/plugins" && method === "POST") {
    const manifest = await body<Manifest>();
    if (!manifest.slug) return Response.json({ error: "slug required" }, { status: 400 });
    const secret = manifest.items ? secretFor() : null;
    await env.DB.prepare(
      "INSERT INTO plugins (slug, name, description, manifest_json, secret, made_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6) " +
        "ON CONFLICT (slug) DO UPDATE SET manifest_json = excluded.manifest_json, name = excluded.name, description = excluded.description, secret = COALESCE(excluded.secret, plugins.secret)",
    )
      .bind(manifest.slug, manifest.name ?? manifest.slug, manifest.description ?? null, JSON.stringify(manifest), secret, JSON.stringify({ id: MANAGER_USER_ID, name: await managerName(env) }))
      .run();
    const row = await env.DB.prepare("SELECT * FROM plugins WHERE slug = ?1").bind(manifest.slug).first<PluginRow>();
    void notifyChange(env, "plugins", manifest.slug);
    return Response.json({ plugin: await pluginShape(env, row!, url.origin), secret }, { status: 201 });
  }
  const pluginMatch = path.match(/^\/plugins\/([^/]+)$/);
  if (pluginMatch && method === "GET") {
    const row = await env.DB.prepare("SELECT * FROM plugins WHERE slug = ?1").bind(pluginMatch[1]).first<PluginRow>();
    if (!row) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json(await pluginShape(env, row, url.origin));
  }
  if (pluginMatch && method === "PUT") {
    const manifest = await body<Manifest>();
    const secret = manifest.items ? secretFor() : null;
    await env.DB.prepare(
      "UPDATE plugins SET name = ?1, description = ?2, manifest_json = ?3" + (secret ? ", secret = ?5" : "") + " WHERE slug = ?4",
    )
      .bind(manifest.name ?? pluginMatch[1], manifest.description ?? null, JSON.stringify(manifest), pluginMatch[1], secret ?? null)
      .run();
    const row = await env.DB.prepare("SELECT * FROM plugins WHERE slug = ?1").bind(pluginMatch[1]).first<PluginRow>();
    if (!row) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json({ plugin: await pluginShape(env, row, url.origin), secret });
  }
  if (pluginMatch && method === "PATCH") {
    const input = await body<{ name?: string; description?: string | null; color?: string | null }>();
    await env.DB.prepare(
      "UPDATE plugins SET name = COALESCE(?1, name), description = ?2, color = ?3 WHERE slug = ?4",
    )
      .bind(input.name ?? null, input.description ?? null, input.color ?? null, pluginMatch[1])
      .run();
    return new Response(null, { status: 204 });
  }
  if (pluginMatch && method === "DELETE") {
    await env.DB.prepare("DELETE FROM plugins WHERE slug = ?1").bind(pluginMatch[1]).run();
    await env.DB.prepare("DELETE FROM plugin_versions WHERE slug = ?1").bind(pluginMatch[1]).run();
    await env.DB.prepare("DELETE FROM plugin_files WHERE slug = ?1").bind(pluginMatch[1]).run();
    void notifyChange(env, "plugins", pluginMatch[1]);
    return new Response(null, { status: 204 });
  }
  const pluginManifestMatch = path.match(/^\/plugins\/([^/]+)\/manifest$/);
  if (pluginManifestMatch && method === "GET") {
    const row = await env.DB.prepare("SELECT manifest_json FROM plugins WHERE slug = ?1").bind(pluginManifestMatch[1]).first<{ manifest_json: string }>();
    if (!row) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json(JSON.parse(row.manifest_json));
  }
  const pluginSetupMatch = path.match(/^\/plugins\/([^/]+)\/setup$/);
  if (pluginSetupMatch && method === "PUT") {
    const input = await body<{ values?: Record<string, string> }>();
    const row = await env.DB.prepare("SELECT manifest_json FROM plugins WHERE slug = ?1").bind(pluginSetupMatch[1]).first<{ manifest_json: string }>();
    if (!row) return Response.json({ error: "not found" }, { status: 404 });
    const manifest = JSON.parse(row.manifest_json) as Manifest;
    await env.DB.prepare("UPDATE plugins SET setup_json = ?1 WHERE slug = ?2").bind(JSON.stringify(input.values ?? {}), pluginSetupMatch[1]).run();
    return new Response(null, { status: 204 });
  }
  const pluginSecretMatch = path.match(/^\/plugins\/([^/]+)\/secret$/);
  if (pluginSecretMatch && method === "POST") {
    const row = await env.DB.prepare("SELECT * FROM plugins WHERE slug = ?1").bind(pluginSecretMatch[1]).first<PluginRow>();
    if (!row) return Response.json({ error: "not found" }, { status: 404 });
    const manifest = JSON.parse(row.manifest_json) as Manifest;
    if (!manifest.items) return disclosed(422, "no_store", "this plug-in keeps no items, so it has no store secret");
    const secret = secretFor();
    await env.DB.prepare("UPDATE plugins SET secret = ?1 WHERE slug = ?2").bind(secret, pluginSecretMatch[1]).run();
    return Response.json({ plugin: await pluginShape(env, { ...row, secret }, url.origin), secret });
  }
  const pluginActionMatch = path.match(/^\/plugins\/([^/]+)\/actions\/([^/]+)$/);
  if (pluginActionMatch && method === "POST") {
    const slug = pluginActionMatch[1];
    const actionName = decodeURIComponent(pluginActionMatch[2]);
    const row = await env.DB.prepare("SELECT manifest_json, setup_json FROM plugins WHERE slug = ?1")
      .bind(slug)
      .first<{ manifest_json: string; setup_json: string | null }>();
    if (!row) return Response.json({ error: "not found" }, { status: 404 });
    let manifest: Manifest;
    try {
      manifest = JSON.parse(row.manifest_json) as Manifest;
    } catch {
      return disclosed(422, "bad_manifest", "the installed manifest is not readable JSON");
    }
    const action = (manifest.rooms?.actions ?? []).find((a): a is ActionSpec => !!a && typeof a === "object" && (a as ActionSpec).name === actionName);
    if (!action) return disclosed(404, "no_such_action", `${slug} has no action named ${actionName}`);
    // Required setup the workspace has not filled in refuses the run (as upstream).
    const setupValues = row.setup_json ? (JSON.parse(row.setup_json) as Record<string, string>) : {};
    const missingSetup = (manifest.setup ?? []).filter((entry) => entry.required !== false && !setupValues[entry.key]);
    if (missingSetup.length > 0) {
      return Response.json(
        {
          error: "needs_setup",
          detail: `${manifest.name ?? slug} needs setup before it can start new rooms: ${missingSetup.map((e2) => e2.label).join(", ")}`,
        },
        { status: 409 },
      );
    }
    const doc = action.template;
    if (!doc || doc.group || (!doc.room && !(Array.isArray(doc.rooms) && doc.rooms.length > 0))) {
      return disclosed(422, "bad_action", "the action's template makes no rooms this server can build");
    }
    const input = await body<{ params?: Record<string, unknown> }>();
    const paramsIn = input.params ?? {};
    const values: Record<string, unknown> = {};
    for (const param of action.params ?? []) {
      const given = paramsIn[param.name];
      const hasDefault = param.default !== undefined && param.default !== null;
      const resolved =
        given !== undefined && given !== null && !(Array.isArray(given) && given.length === 0) ? given : param.default;
      if ((param.required ?? !hasDefault) && (resolved === undefined || resolved === null || (Array.isArray(resolved) && resolved.length === 0))) {
        return disclosed(422, "param_required", `the action's ${param.name} is required`);
      }
      if (resolved !== undefined) values[param.name] = resolved;
    }
    // `{name}` placeholders: a whole-string one reads the typed value, a list
    // entry that is one expands a multiple param's values, one inside a
    // longer string reads its text (lists join with ", ").
    const declared = new Set(Object.keys(values));
    const interp = (node: unknown): unknown => {
      if (typeof node === "string") {
        const whole = /^\{(\w+)\}$/.exec(node);
        if (whole && declared.has(whole[1])) return values[whole[1]];
        return node.replace(/\{(\w+)\}/g, (match, name: string) =>
          declared.has(name)
            ? Array.isArray(values[name])
              ? (values[name] as unknown[]).map(String).join(", ")
              : String(values[name])
            : match,
        );
      }
      if (Array.isArray(node)) {
        const out: unknown[] = [];
        for (const entry of node) {
          const m = typeof entry === "string" ? /^\{(\w+)\}$/.exec(entry) : null;
          if (m && declared.has(m[1]) && Array.isArray(values[m[1]])) {
            out.push(...(values[m[1]] as unknown[]).map((v) => interp(v)));
          } else out.push(interp(entry));
        }
        return out;
      }
      if (node && typeof node === "object") {
        return Object.fromEntries(
          Object.entries(node as Record<string, unknown>).map(([k, v]) => [k, interp(v)]),
        );
      }
      return node;
    };
    const specs = (doc.rooms ?? [doc.room!]).map((r) => interp(r) as RoomSpecT);
    // Everything is checked before anything is made: a failure leaves nothing behind.
    for (const spec of specs) {
      if (spec.kind && !(manifest.rooms?.kinds ?? []).includes(spec.kind)) {
        return disclosed(422, "kind_not_owned", `${slug} does not own the room kind ${spec.kind}`);
      }
      for (const item of spec.items ?? []) {
        if (!item.plugin || !item.type || !item.title) {
          return disclosed(422, "bad_item", "an item needs a plugin, a type and a title");
        }
        const itemPlugin = await env.DB.prepare("SELECT 1 FROM plugins WHERE slug = ?1").bind(item.plugin).first();
        if (!itemPlugin) return disclosed(422, "unknown_item_plugin", `the action places items of ${item.plugin}, which is not installed`);
      }
    }
    const made: { id: string; name: string; created_at: string }[] = [];
    const manager = await managerName(env);
    for (const spec of specs) {
      const baseName = (typeof spec.name === "string" && spec.name.trim() ? spec.name : String(spec.name ?? manifest.name ?? slug)).trim();
      let name = baseName;
      let n = 2;
      while (await env.DB.prepare("SELECT 1 FROM rooms WHERE name = ?1").bind(name).first()) name = `${baseName} ${n++}`;
      const roomId = newId();
      await env.DB.prepare(
        "INSERT INTO rooms (id, name, description, owner_id, settings_json) VALUES (?1, ?2, ?3, ?4, ?5)",
      )
        .bind(roomId, name, typeof spec.description === "string" ? spec.description : "", MANAGER_USER_ID, spec.kind ? JSON.stringify({ room_kind: spec.kind }) : "{}")
        .run();
      for (const entry of Array.isArray(spec.agents) ? spec.agents : []) {
        if (typeof entry !== "string") continue;
        const lower = entry.toLowerCase();
        let agent = await env.DB.prepare("SELECT id FROM agents WHERE name = ?1").bind(lower).first<{ id: string }>();
        if (!agent) {
          const agentId = newId();
          await env.DB.prepare(
            "INSERT INTO agents (id, name, provider, model, instructions, description) VALUES (?1, ?2, 'workers-ai', NULL, ?3, ?4)",
          )
            .bind(agentId, lower, "You are a helpful teammate in a shared room. Be concise.", `Created by the ${slug} plug-in`)
            .run();
          agent = { id: agentId };
          void notifyChange(env, "agents", agentId);
          void notifyChange(env, "managed_agent", agentId);
        }
        await env.DB.prepare("INSERT OR IGNORE INTO room_agents (room_id, agent_id) VALUES (?1, ?2)").bind(roomId, agent.id).run();
      }
      for (const item of spec.items ?? []) {
        await env.DB.prepare(
          "INSERT INTO room_items (id, room_id, plugin_slug, type, ref, title, summary_json, revision) VALUES (?1, ?2, ?3, ?4, '', ?5, '{}', 1)",
        )
          .bind(newId(), roomId, item.plugin!, item.type!, item.title!)
          .run();
      }
      const kickoff = typeof doc.kickoff === "string" ? (interp(doc.kickoff) as string) : null;
      const brief = [kickoff, spec.brief].filter((t): t is string => typeof t === "string" && !!t.trim()).join("\n\n");
      if (brief) {
        const { message, mentions } = await env.ROOMS.getByName(roomId).post("user", manager.split(" ")[0] || "manager", brief, {});
        await dispatchNewMessage(env, roomId, message, mentions, "user", brief);
      }
      void notifyChange(env, "rooms", roomId);
      made.push({ id: roomId, name, created_at: now() });
    }
    return Response.json({ rooms: await Promise.all(made.map((r) => buildSummaryFor(env, r))) }, { status: 201 });
  }
  // Collaboration bridges (Slack/Zulip/Teams bots) run as separate processes
  // beside the server; this Workers build hosts none, so the workspace's
  // bridge list and platform catalogue are honestly empty and writes refuse.
  if (path === "/collaborations" && method === "GET") return Response.json([]);
  if (path === "/collaborations/types" && method === "GET") return Response.json([]);
  if (path === "/collaborations" || path.startsWith("/collaborations/")) {
    return disclosed(422, "no_bridges", "collaboration bridges run as separate bot processes beside the server; this Workers build hosts none");
  }

  const pluginCoverMatch = path.match(/^\/plugins\/([^/]+)\/cover$/);
  if (pluginCoverMatch && (method === "PUT" || method === "DELETE")) {
    if (method === "PUT") {
      try {
        await request.formData();
      } catch {
        return Response.json({ error: "multipart form with an image required" }, { status: 400 });
      }
    }
    return new Response(null, { status: 204 });
  }
  if (path === "/plugins/packages" && method === "POST") {
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return Response.json({ error: "multipart form with a package zip required" }, { status: 400 });
    }
    const file = form.get("package");
    const note = (form.get("note") as string | null) ?? "";
    if (!(file instanceof File)) return Response.json({ error: "package zip required" }, { status: 400 });
    let entries: Record<string, Uint8Array>;
    try {
      entries = unzipSync(new Uint8Array(await file.arrayBuffer()));
    } catch {
      return disclosed(422, "bad_package", "the upload is not a readable zip");
    }
    const manifestPath = Object.keys(entries).find((k) => k === "plugin.json" || k.endsWith("/plugin.json"));
    if (!manifestPath) return disclosed(422, "no_manifest", "the zip has no plugin.json at its top");
    let manifest: { slug?: string; name?: string; description?: string; screens?: { hosted?: boolean } };
    try {
      manifest = JSON.parse(strFromU8(entries[manifestPath]));
    } catch {
      return disclosed(422, "bad_manifest", "plugin.json is not readable JSON");
    }
    if (!manifest.slug) return disclosed(422, "no_slug", "plugin.json names no slug");
    const prefix = manifestPath.slice(0, -"plugin.json".length);
    const existing = await env.DB.prepare("SELECT MAX(version) AS v FROM plugin_versions WHERE slug = ?1")
      .bind(manifest.slug)
      .first<{ v: number | null }>();
    const version = (existing?.v ?? 0) + 1;
    let files = 0;
    let bytes = 0;
    for (const [pathInZip, data] of Object.entries(entries)) {
      const rel = pathInZip.startsWith(prefix) ? pathInZip.slice(prefix.length) : pathInZip;
      if (rel === "plugin.json" || rel === "plugin.json/") continue;
      if (rel.endsWith("/")) continue;
      files += 1;
      bytes += data.length;
      await env.DB.prepare(
        "INSERT INTO plugin_files (slug, version, path, mime, bytes) VALUES (?1, ?2, ?3, ?4, ?5)",
      )
        .bind(manifest.slug, version, rel, mimeFor(rel), data)
        .run();
    }
    await env.DB.prepare(
      "INSERT INTO plugin_versions (slug, version, note, files, bytes, manifest_json, published_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) " +
        "ON CONFLICT (slug, version) DO UPDATE SET note = excluded.note, files = excluded.files, bytes = excluded.bytes, manifest_json = excluded.manifest_json",
    )
      .bind(manifest.slug, version, note, files, bytes, JSON.stringify(manifest), JSON.stringify({ kind: "user", id: MANAGER_USER_ID, name: await managerName(env) }))
      .run();
    void notifyChange(env, "plugins", manifest.slug);
    const row = await env.DB.prepare("SELECT * FROM plugin_versions WHERE slug = ?1 AND version = ?2")
      .bind(manifest.slug, version)
      .first<VersionRow>();
    return Response.json(versionShape(manifest.slug, row!, url.origin), { status: 201 });
  }

  // Serve hosted screens: the live version, or any version by number.
  const uiVersionMatch = path.match(/^\/plugins\/([^/]+)\/ui\/(\d+)\/(.*)$/);
  if (uiVersionMatch && method === "GET") {
    // Stored paths keep the package's layout; the URL space is that layout
    // with `ui/` stripped, so try both.
    const candidates = [uiVersionMatch[3], `ui/${uiVersionMatch[3]}`];
    for (const candidate of candidates) {
      const file = await env.DB.prepare("SELECT mime, bytes FROM plugin_files WHERE slug = ?1 AND version = ?2 AND path = ?3")
        .bind(uiVersionMatch[1], Number(uiVersionMatch[2]), candidate)
        .first<{ mime: string; bytes: Uint8Array | number[] | ArrayBuffer }>();
      if (file) {
        const bytes = file.bytes instanceof Uint8Array ? file.bytes : Array.isArray(file.bytes) ? Uint8Array.from(file.bytes) : new Uint8Array(file.bytes);
        return new Response(bytes, { headers: { "content-type": file.mime } });
      }
    }
    return new Response("not found", { status: 404 });
  }
  const uiMatch = path.match(/^\/plugins\/([^/]+)\/ui(?:\/(.*))?$/);
  if (uiMatch && method === "GET") {
    const installed = await env.DB.prepare("SELECT live_version FROM plugins WHERE slug = ?1")
      .bind(uiMatch[1])
      .first<{ live_version: number | null }>();
    const version = installed?.live_version;
    if (!version) return new Response("no live version", { status: 404 });
    const rel = uiMatch[2] ?? "index.html";
    for (const candidate of [rel, `ui/${rel}`]) {
      const file = await env.DB.prepare("SELECT mime, bytes FROM plugin_files WHERE slug = ?1 AND version = ?2 AND path = ?3")
        .bind(uiMatch[1], version, candidate)
        .first<{ mime: string; bytes: Uint8Array | number[] | ArrayBuffer }>();
      if (file) {
        const bytes = file.bytes instanceof Uint8Array ? file.bytes : Array.isArray(file.bytes) ? Uint8Array.from(file.bytes) : new Uint8Array(file.bytes);
        return new Response(bytes, { headers: { "content-type": file.mime } });
      }
    }
    return new Response("not found", { status: 404 });
  }
  if (path === "/plugins/drafts" && method === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT v.* FROM plugin_versions v LEFT JOIN plugins p ON p.slug = v.slug WHERE p.slug IS NULL ORDER BY v.slug, v.version DESC",
    ).all<VersionRow>();
    const bySlug = new Map<string, VersionRow[]>();
    for (const r of results) {
      const list = bySlug.get(r.slug) ?? [];
      list.push(r);
      bySlug.set(r.slug, list);
    }
    const drafts = await Promise.all(
      Array.from(bySlug.entries()).map(async ([slug, versions]) => {
        const latest = versions[0];
        const manifest = JSON.parse(latest.manifest_json) as Manifest;
        return {
          slug,
          name: manifest.name ?? slug,
          description: manifest.description ?? null,
          about: { howItWorks: [], color: null, cover: null },
          setup: [],
          needsSetup: 0,
          madeBy: null,
          versions: versions.length,
          latest: versionShape(slug, latest, url.origin),
        };
      }),
    );
    return Response.json({ drafts });
  }
  const versionListMatch = path.match(/^\/plugins\/([^/]+)\/versions$/);
  if (versionListMatch && method === "GET") {
    const { results } = await env.DB.prepare("SELECT * FROM plugin_versions WHERE slug = ?1 ORDER BY version DESC")
      .bind(versionListMatch[1])
      .all<VersionRow>();
    const installed = await env.DB.prepare("SELECT live_version FROM plugins WHERE slug = ?1").bind(versionListMatch[1]).first<{ live_version: number | null }>();
    return Response.json({
      versions: results.map((r) => versionShape(versionListMatch[1], r, url.origin)),
      live: installed?.live_version ?? null,
    });
  }
  const versionMatch = path.match(/^\/plugins\/([^/]+)\/versions\/(\d+)$/);
  if (versionMatch && method === "GET") {
    const row = await env.DB.prepare("SELECT * FROM plugin_versions WHERE slug = ?1 AND version = ?2")
      .bind(versionMatch[1], Number(versionMatch[2]))
      .first<VersionRow>();
    if (!row) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json(versionShape(versionMatch[1], row, url.origin));
  }
  const makeLiveMatch = path.match(/^\/plugins\/([^/]+)\/versions\/(\d+)\/live$/);
  if (makeLiveMatch && method === "POST") {
    const row = await env.DB.prepare("SELECT * FROM plugin_versions WHERE slug = ?1 AND version = ?2")
      .bind(makeLiveMatch[1], Number(makeLiveMatch[2]))
      .first<VersionRow>();
    if (!row) return Response.json({ error: "not found" }, { status: 404 });
    await env.DB.prepare("UPDATE plugin_versions SET live = CASE WHEN slug = ?1 AND version = ?2 THEN 1 ELSE 0 END WHERE slug = ?1").bind(makeLiveMatch[1], Number(makeLiveMatch[2])).run();
    const manifest = JSON.parse(row.manifest_json) as Manifest;
    const secret = manifest.items ? secretFor() : null;
    await env.DB.prepare(
      "INSERT INTO plugins (slug, name, description, manifest_json, secret, live_version, made_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) " +
        "ON CONFLICT (slug) DO UPDATE SET manifest_json = excluded.manifest_json, name = excluded.name, description = excluded.description, live_version = excluded.live_version",
    )
      .bind(makeLiveMatch[1], manifest.name ?? makeLiveMatch[1], manifest.description ?? null, JSON.stringify(manifest), secret, Number(makeLiveMatch[2]), JSON.stringify({ kind: "user", id: MANAGER_USER_ID, name: await managerName(env) }))
      .run();
    const installed = await env.DB.prepare("SELECT * FROM plugins WHERE slug = ?1").bind(makeLiveMatch[1]).first<PluginRow>();
    return Response.json({ plugin: await pluginShape(env, installed!, url.origin), secret });
  }

  // ── Messaging apps ──
  if (path === "/messaging-apps" && method === "GET") {
    // No platform app is registered with this deployment, and chats cannot
    // be claimed without a bot token: the ordinary self-hosted answer.
    return Response.json(Object.assign([], { claimable: [] }));
  }
  if (path === "/messaging-apps/installs" && method === "GET") {
    const { results } = await env.DB.prepare("SELECT * FROM messaging_installs ORDER BY installed_at DESC").all<InstallRow>();
    return Response.json({
      installs: results.map((r) => ({
        id: r.id,
        platform: r.platform,
        external_workspace_id: r.external_workspace_id,
        name: r.name ?? null,
        status: r.status,
        scopes: r.scopes,
        bridge_id: r.bridge_id,
        installed_at: r.installed_at,
        ended_at: r.ended_at,
        can_disconnect: r.status === "active",
      })),
    });
  }
  const appInstallMatch = path.match(/^\/messaging-apps\/([^/]+)\/install$/);
  if (appInstallMatch && method === "POST") {
    return disclosed(422, "no_platform_app", `this deployment has no ${appInstallMatch[1]} app of its own; register one or connect by bot token at the server`);
  }
  const appClaimMatch = path.match(/^\/messaging-apps\/([^/]+)\/claim$/);
  if (appClaimMatch && method === "POST") {
    if (appClaimMatch[1] !== "telegram") return disclosed(422, "not_claimable", `chats on ${appClaimMatch[1]} cannot be claimed`);
    if (!env.TELEGRAM_BOT_TOKEN) return disclosed(422, "no_bot_token", "set TELEGRAM_BOT_TOKEN on the Worker to claim Telegram chats");
    const code = Array.from(crypto.getRandomValues(new Uint8Array(6))).map((b) => b.toString(16).padStart(2, "0")).join("");
    return Response.json({ url: `https://t.me/#connect-${code}`, code, bot_handle: "this deployment's bot" });
  }
  const installMatch = path.match(/^\/messaging-apps\/installs\/([^/]+)$/);
  if (installMatch && method === "DELETE") {
    await env.DB.prepare("UPDATE messaging_installs SET status = 'disconnected', ended_at = ?1 WHERE id = ?2").bind(now(), installMatch[1]).run();
    void notifyChange(env, "messaging", installMatch[1]);
    return new Response(null, { status: 204 });
  }

  // ── Provider connections ──
  if (path === "/provider-connections/github" && method === "GET") {
    const connected = !!(await getSetting(env, "github_connection"));
    if (!connected) return Response.json({ status: "not_connected", install_url: null, app: null });
    return Response.json({
      status: "not_connected",
      install_url: null,
      app: null,
    });
  }
  if (path === "/provider-connections" && method === "GET") {
    return Response.json([]);
  }

  // ── Agent secrets ──
  if (path === "/agent-secrets" && method === "GET") {
    const { results } = await env.DB.prepare("SELECT * FROM agent_secrets ORDER BY created_at DESC").all<SecretRow>();
    return Response.json({
      secrets: await Promise.all(
        results.map(async (r) => ({
          id: r.id,
          name: r.name,
          note: r.note,
          expires_at: r.expires_at,
          created_at: r.created_at,
          updated_at: r.updated_at,
          grants: await grantsFor(env, r.id),
        })),
      ),
    });
  }
  if (path === "/agent-secrets" && method === "POST") {
    const input = await body<{ name?: string; value?: string; note?: string; expiresAt?: string | null; delivery?: string }>();
    if (!input.name || input.value === undefined) return Response.json({ error: "name and value required" }, { status: 400 });
    const existing = await env.DB.prepare("SELECT id FROM agent_secrets WHERE name = ?1").bind(input.name).first<{ id: string }>();
    let id = existing?.id ?? newId();
    if (existing) {
      await env.DB.prepare("UPDATE agent_secrets SET value = ?1, note = COALESCE(?2, note), updated_at = ?3 WHERE id = ?4")
        .bind(input.value, input.note ?? null, now(), id)
        .run();
    } else {
      await env.DB.prepare(
        "INSERT INTO agent_secrets (id, name, value, note, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)",
      )
        .bind(id, input.name, input.value, input.note ?? "", input.expiresAt ?? null)
        .run();
    }
    const row = await env.DB.prepare("SELECT * FROM agent_secrets WHERE id = ?1").bind(id).first<SecretRow>();
    void notifyChange(env, "agent_secrets", row!.id);
    return Response.json(
      {
        secret: { id: row!.id, name: row!.name, note: row!.note, expires_at: row!.expires_at, created_at: row!.created_at, updated_at: row!.updated_at, grants: await grantsFor(env, row!.id) },
      },
      { status: 201 },
    );
  }
  if (path === "/agent-secrets/deliveries" && method === "GET") {
    const limit = Number(url.searchParams.get("limit") ?? "200");
    const { results } = await env.DB.prepare("SELECT * FROM agent_secret_deliveries ORDER BY delivered_at DESC LIMIT ?1")
      .bind(limit)
      .all<DeliveryRow>();
    return Response.json(results);
  }
  if (path === "/agent-secrets/requests" && method === "GET") {
    const { results } = await env.DB.prepare("SELECT * FROM agent_secret_requests WHERE state = 'pending' AND expires_at > ?1 ORDER BY requested_at DESC")
      .bind(now())
      .all<RequestRow>();
    return Response.json({
      requests: results.map((r) => ({
        request_id: r.request_id,
        agent_id: r.agent_id,
        agent_name: r.agent_name,
        name: r.name,
        purpose: r.purpose,
        requested_at: r.requested_at,
        expires_at: r.expires_at,
      })),
    });
  }
  const declineMatch = path.match(/^\/agent-secrets\/requests\/([^/]+)\/decline$/);
  if (declineMatch && method === "POST") {
    await env.DB.prepare("UPDATE agent_secret_requests SET state = 'declined' WHERE request_id = ?1").bind(declineMatch[1]).run();
    // Nothing is listening for the answer in this build; the request stands declined.
    return Response.json({ agent_told: false });
  }
  const secretMatch = path.match(/^\/agent-secrets\/([^/]+)$/);
  if (secretMatch && method === "DELETE") {
    await env.DB.prepare("DELETE FROM agent_secret_grants WHERE secret_id = ?1").bind(secretMatch[1]).run();
    const res = await env.DB.prepare("DELETE FROM agent_secrets WHERE id = ?1").bind(secretMatch[1]).run();
    if (!res.meta.changes) return Response.json({ error: "not found" }, { status: 404 });
    void notifyChange(env, "agent_secrets", secretMatch[1]);
    return Response.json({ ok: true });
  }
  const noteMatch = path.match(/^\/agent-secrets\/([^/]+)\/note$/);
  if (noteMatch && (method === "PUT" || method === "POST")) {
    const input = await body<{ note?: string }>();
    await env.DB.prepare("UPDATE agent_secrets SET note = ?1, updated_at = ?2 WHERE id = ?3").bind(input.note ?? "", now(), noteMatch[1]).run();
    return new Response(null, { status: 204 });
  }
  const expiryMatch = path.match(/^\/agent-secrets\/([^/]+)\/expiry$/);
  if (expiryMatch && (method === "PUT" || method === "POST")) {
    const input = await body<{ expires_at?: string | null }>();
    const grants = await grantsFor(env, expiryMatch[1]);
    await env.DB.prepare("UPDATE agent_secrets SET expires_at = ?1, updated_at = ?2 WHERE id = ?3").bind(input.expires_at ?? null, now(), expiryMatch[1]).run();
    await env.DB.prepare("DELETE FROM agent_secret_grants WHERE secret_id = ?1").bind(expiryMatch[1]).run();
    void notifyChange(env, "agent_secrets", expiryMatch[1]);
    return Response.json({
      revoked_grants: grants.length,
      message: grants.length ? "every grant was revoked; agents must be granted the secret again" : null,
    });
  }
  const grantMatch = path.match(/^\/agent-secrets\/([^/]+)\/grants\/([^/]+)$/);
  if (grantMatch && (method === "PUT" || method === "POST")) {
    const input = await body<{ delivery?: string }>();
    const secret = await env.DB.prepare("SELECT id FROM agent_secrets WHERE id = ?1").bind(grantMatch[1]).first<{ id: string }>();
    if (!secret) return Response.json({ error: "not found" }, { status: 404 });
    const existing = await env.DB.prepare("SELECT grant_id, revision FROM agent_secret_grants WHERE secret_id = ?1 AND agent_id = ?2")
      .bind(grantMatch[1], grantMatch[2])
      .first<{ grant_id: string; revision: number }>();
    if (existing) {
      await env.DB.prepare("UPDATE agent_secret_grants SET delivery = ?1, revision = revision + 1, updated_at = ?2 WHERE grant_id = ?3")
        .bind(input.delivery ?? "env", now(), existing.grant_id)
        .run();
      const row = await env.DB.prepare("SELECT * FROM agent_secret_grants WHERE grant_id = ?1").bind(existing.grant_id).first<GrantRow>();
      void notifyChange(env, "agent_secrets", existing.grant_id);
      return Response.json(grantShape(row!));
    }
    const grantId = newId();
    await env.DB.prepare(
      "INSERT INTO agent_secret_grants (grant_id, secret_id, agent_id, controller_id, delivery) VALUES (?1, ?2, ?3, ?4, ?5)",
    )
      .bind(grantId, grantMatch[1], grantMatch[2], "controller:workers-runtime", input.delivery ?? "env")
      .run();
    const row = await env.DB.prepare("SELECT * FROM agent_secret_grants WHERE grant_id = ?1").bind(grantId).first<GrantRow>();
    void notifyChange(env, "agent_secrets", grantId);
    return Response.json(grantShape(row!), { status: 201 });
  }
  if (grantMatch && method === "DELETE") {
    await env.DB.prepare("DELETE FROM agent_secret_grants WHERE secret_id = ?1 AND agent_id = ?2").bind(grantMatch[1], grantMatch[2]).run();
    return new Response(null, { status: 204 });
  }

  const grantMatch2 = path.match(/^\/agents\/([^/]+)\/service-grants(?:\/([^/]+))?(?:\/([a-z-]+))?$/);
  if (grantMatch2 && grantMatch2[2] && grantMatch2[3] === "check" && method === "POST") {
    const grant = await env.DB.prepare("SELECT * FROM service_grants WHERE service = ?1 AND agent_id = ?2")
      .bind(grantMatch2[2], grantMatch2[1])
      .first<GrantRow2>();
    return Response.json({ grant: grant ? grantShape2(grant, grantMatch2[2]) : null });
  }
  if (grantMatch2 && grantMatch2[2] && grantMatch2[3] === "drop" && method === "POST") {
    return Response.json({ ok: true, dropped: 0 });
  }
  if (grantMatch2 && grantMatch2[2] && !grantMatch2[3] && (method === "PUT" || method === "POST")) {
    const input = await body<{ access?: string; level?: string; tools?: string[] }>();
    const level = input.access ?? input.level ?? "read";
    await env.DB.prepare(
      "INSERT INTO service_grants (service, agent_id, level) VALUES (?1, ?2, ?3) " +
        "ON CONFLICT (service, agent_id) DO UPDATE SET level = excluded.level",
    )
      .bind(grantMatch2[2], grantMatch2[1], level)
      .run();
    void notifyChange(env, "agents", grantMatch2[1]);
    const row = await env.DB.prepare("SELECT * FROM service_grants WHERE service = ?1 AND agent_id = ?2")
      .bind(grantMatch2[2], grantMatch2[1])
      .first<GrantRow2>();
    return Response.json(grantShape2(row!, grantMatch2[2]), { status: 201 });
  }
  if (grantMatch2 && grantMatch2[2] && !grantMatch2[3] && method === "DELETE") {
    await env.DB.prepare("DELETE FROM service_grants WHERE service = ?1 AND agent_id = ?2")
      .bind(grantMatch2[2], grantMatch2[1])
      .run();
    void notifyChange(env, "agents", grantMatch2[1]);
    return Response.json({ warning: null });
  }
  if (grantMatch2 && !grantMatch2[2] && method === "GET") {
    const { results } = await env.DB.prepare("SELECT * FROM service_grants WHERE agent_id = ?1")
      .bind(grantMatch2[1])
      .all<GrantRow2>();
    return Response.json(results.map((g) => grantShape2(g, g.service)));
  }

  // ── Service connections: catalog/workspace services connected by pasted
  // credential (no OAuth app is registered here; key or paste is the honest
  // path, and it really stores and grants). ──
  if (path === "/service-connections" && method === "GET") {
    const { results } = await env.DB.prepare("SELECT * FROM service_connections ORDER BY service").all<SvcConnRow>();
    return Response.json({
      connections: results.map((r) => serviceConnShape(r)),
    });
  }
  const svcKeyMatch = path.match(/^\/service-connections\/([^/]+)\/key$/);
  if (svcKeyMatch && (method === "PUT" || method === "POST")) {
    const input = await body<{ fields?: Record<string, string> }>();
    const fields = input.fields ?? {};
    if (Object.keys(fields).length === 0) return Response.json({ error: "fields required" }, { status: 400 });
    const last4 = Object.values(fields)[0]?.slice(-4) ?? "";
    await env.DB.prepare(
      "INSERT INTO service_connections (service, auth_type, credential_json, external_identity, updated_at) VALUES (?1, 'api_key', ?2, ?3, ?4) " +
        "ON CONFLICT (service) DO UPDATE SET auth_type = 'api_key', credential_json = excluded.credential_json, external_identity = excluded.external_identity, status = 'active', updated_at = excluded.updated_at",
    )
      .bind(svcKeyMatch[1], JSON.stringify(fields), `key ending ${last4}`, now())
      .run();
    void notifyChange(env, "workspace", svcKeyMatch[1]);
    return Response.json({ warning: null, external_identity: `key ending ${last4}` });
  }
  const svcPasteMatch = path.match(/^\/service-connections\/([^/]+)\/paste$/);
  if (svcPasteMatch && (method === "PUT" || method === "POST")) {
    const input = await body<{ method?: string; fields?: Record<string, string>; choices?: Record<string, string> }>();
    const fields = { ...(input.fields ?? {}), ...(input.choices ?? {}) };
    if (Object.keys(fields).length === 0) return Response.json({ error: "fields required" }, { status: 400 });
    await env.DB.prepare(
      "INSERT INTO service_connections (service, auth_type, credential_json, external_identity, updated_at) VALUES (?1, 'paste', ?2, ?3, ?4) " +
        "ON CONFLICT (service) DO UPDATE SET auth_type = 'paste', credential_json = excluded.credential_json, external_identity = excluded.external_identity, status = 'active', updated_at = excluded.updated_at",
    )
      .bind(svcPasteMatch[1], JSON.stringify({ method: input.method ?? null, fields }), `pasted credential (${Object.keys(fields).join(", ")})`, now())
      .run();
    void notifyChange(env, "workspace", svcPasteMatch[1]);
    return Response.json({ warning: null, external_identity: `pasted credential (${Object.keys(fields).join(", ")})` });
  }
  const svcAgentsMatch = path.match(/^\/service-connections\/([^/]+)\/agents$/);
  if (svcAgentsMatch && method === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT g.agent_id, g.level, a.name FROM service_grants g JOIN agents a ON a.id = g.agent_id WHERE g.service = ?1",
    )
      .bind(svcAgentsMatch[1])
      .all<{ agent_id: string; level: string; name: string }>();
    return Response.json(
      results.map((r) => ({
        agent_id: r.agent_id,
        name: r.name,
        access: r.level,
        summary: `${r.name} may use ${svcAgentsMatch[1]} (${r.level})`,
      })),
    );
  }
  const svcWorkspaceMatch = path.match(/^\/service-connections\/([^/]+)\/workspace$/);
  if (svcWorkspaceMatch && method === "GET") {
    const row = await env.DB.prepare("SELECT status FROM service_connections WHERE service = ?1")
      .bind(svcWorkspaceMatch[1])
      .first<{ status: string }>();
    return Response.json({
      service: svcWorkspaceMatch[1],
      in_workspace: row?.status === "active",
      connected_by: row ? { id: MANAGER_USER_ID, name: await managerName(env) } : null,
    });
  }
  const toolLevelsMatch = path.match(/^\/service-connections\/([^/]+)\/tool-levels$/);
  if (toolLevelsMatch && method === "GET") {
    // No per-service tool catalogue exists here: the honest levels are none.
    return Response.json({ read: [], write: [], never: [] });
  }
  const svcRevokeMatch = path.match(/^\/service-connections\/([^/]+)\/people\/([^/]+)$/);
  if (svcRevokeMatch && method === "DELETE") {
    await env.DB.prepare("DELETE FROM service_grants WHERE service = ?1").bind(svcRevokeMatch[1]).run();
    return Response.json({ ok: true });
  }
  const svcMatch = path.match(/^\/service-connections\/([^/]+)$/);
  if (svcMatch && method === "GET") {
    const row = await env.DB.prepare("SELECT * FROM service_connections WHERE service = ?1")
      .bind(svcMatch[1])
      .first<SvcConnRow>();
    return Response.json(serviceConnShape(row ?? { service: svcMatch[1], auth_type: "api_key", credential_json: "{}", external_identity: "", status: "not_connected", owner_id: MANAGER_USER_ID, updated_at: now() }));
  }
  if (svcMatch && method === "DELETE") {
    await env.DB.prepare("DELETE FROM service_grants WHERE service = ?1").bind(svcMatch[1]).run();
    await env.DB.prepare("DELETE FROM service_connections WHERE service = ?1").bind(svcMatch[1]).run();
    void notifyChange(env, "workspace", svcMatch[1]);
    return Response.json({ ok: true });
  }

  // ── Custom connectors (remote MCP servers) ──
  if (path === "/custom-connectors/inspect" && method === "POST") {
    const input = await body<{ url?: string }>();
    if (!input.url) return Response.json({ error: "url required" }, { status: 400 });
    try {
      const res = await fetch(input.url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "switch-workers", version: "1.0" } } }),
        signal: AbortSignal.timeout(10_000),
      });
      const payload = (await res.json().catch(() => null)) as { result?: { serverInfo?: { name?: string; version?: string } } } | null;
      const name = payload?.result?.serverInfo?.name ?? new URL(input.url).hostname;
      return Response.json({
        url: input.url,
        suggested_name: name,
        auth_type: res.status === 401 || res.status === 403 ? null : "none",
        suggested_description: payload?.result?.serverInfo?.version ? `MCP server, version ${payload.result.serverInfo.version}` : null,
        icon_data_url: null,
      });
    } catch (error) {
      return disclosed(422, "inspect_failed", error instanceof Error ? error.message : "the server could not be reached");
    }
  }
  if (path === "/custom-connectors/test" && method === "POST") {
    const input = await body<{ url?: string; auth_type?: string; header_name?: string | null; header_prefix?: string | null; api_key?: string | null }>();
    if (!input.url) return Response.json({ error: "url required" }, { status: 400 });
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
    if (input.auth_type === "api_key" && input.header_name && input.api_key) {
      headers[input.header_name] = (input.header_prefix ? `${input.header_prefix} ` : "") + input.api_key;
    }
    try {
      await fetch(input.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "switch-workers", version: "1.0" } } }),
        signal: AbortSignal.timeout(10_000),
      });
      const toolsRes = await fetch(input.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        signal: AbortSignal.timeout(10_000),
      });
      const payload = (await toolsRes.json().catch(() => null)) as { result?: { tools?: { name: string; description?: string; annotations?: { readOnlyHint?: boolean } }[] } } | null;
      const tools = (payload?.result?.tools ?? []).map((t) => ({
        name: t.name,
        description: t.description ?? "",
        changes_data: !t.annotations?.readOnlyHint,
      }));
      return Response.json({ tools, sign_in_ready: null });
    } catch (error) {
      return disclosed(422, "test_failed", error instanceof Error ? error.message : "the server could not be reached");
    }
  }
  if (path === "/custom-connectors/icon" && method === "POST") {
    const input = await body<{ url?: string }>();
    if (!input.url) return Response.json({ error: "url required" }, { status: 400 });
    // Favicon discovery is not worth a crawler here; answer honestly.
    return Response.json({ icon_data_url: null });
  }
  if (path === "/custom-connectors" && method === "GET") {
    const { results } = await env.DB.prepare("SELECT * FROM custom_connectors ORDER BY created_at DESC").all<ConnectorRow>();
    return Response.json(results.map(connectorShape));
  }
  if (path === "/custom-connectors" && method === "POST") {
    const input = await body<NewConnector>();
    if (!input.url || !input.name) return Response.json({ error: "url and name required" }, { status: 400 });
    const slug = input.name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || newId();
    try {
      await env.DB.prepare(
        "INSERT INTO custom_connectors (slug, name, description, category, links_json, icon_data_url, audience, url, auth_type, header_name, header_prefix, api_key) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
      )
        .bind(
          slug,
          input.name,
          input.description ?? "",
          input.category ?? null,
          input.links ? JSON.stringify(input.links) : null,
          input.icon_data_url ?? null,
          input.audience ?? "workspace",
          input.url,
          input.auth_type ?? "none",
          input.header_name ?? null,
          input.header_prefix ?? null,
          input.api_key ?? null,
        )
        .run();
    } catch {
      return Response.json({ error: "connector already exists" }, { status: 409 });
    }
    const row = await env.DB.prepare("SELECT * FROM custom_connectors WHERE slug = ?1").bind(slug).first<ConnectorRow>();
    return Response.json(connectorShape(row!), { status: 201 });
  }
  const connectorMatch = path.match(/^\/custom-connectors\/([^/]+)$/);
  if (connectorMatch && (method === "PUT" || method === "PATCH")) {
    const input = await body<Partial<NewConnector>>();
    await env.DB.prepare(
      "UPDATE custom_connectors SET name = COALESCE(?1, name), description = COALESCE(?2, description), category = COALESCE(?3, category), " +
        "links_json = COALESCE(?4, links_json), icon_data_url = COALESCE(?5, icon_data_url), updated_at = ?6 WHERE slug = ?7",
    )
      .bind(
        input.name ?? null,
        input.description ?? null,
        input.category ?? null,
        input.links ? JSON.stringify(input.links) : null,
        input.icon_data_url ?? null,
        now(),
        connectorMatch[1],
      )
      .run();
    const row = await env.DB.prepare("SELECT * FROM custom_connectors WHERE slug = ?1").bind(connectorMatch[1]).first<ConnectorRow>();
    if (!row) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json(connectorShape(row));
  }
  if (connectorMatch && method === "DELETE") {
    const res = await env.DB.prepare("DELETE FROM custom_connectors WHERE slug = ?1").bind(connectorMatch[1]).run();
    if (!res.meta.changes) return Response.json({ error: "not found" }, { status: 404 });
    return new Response(null, { status: 204 });
  }
  const connectorToolsMatch = path.match(/^\/custom-connectors\/([^/]+)\/tools$/);
  if (connectorToolsMatch && method === "GET") {
    const row = await env.DB.prepare("SELECT * FROM custom_connectors WHERE slug = ?1").bind(connectorToolsMatch[1]).first<ConnectorRow>();
    if (!row) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json({ tools: await mcpTools(row) });
  }
  const connectorConnectMatch = path.match(/^\/custom-connectors\/([^/]+)\/connect$/);
  if (connectorConnectMatch && method === "POST") {
    const row = await env.DB.prepare("SELECT * FROM custom_connectors WHERE slug = ?1").bind(connectorConnectMatch[1]).first<ConnectorRow>();
    if (!row) return Response.json({ error: "not found" }, { status: 404 });
    const tools = await mcpTools(row);
    if (tools === null) {
      return disclosed(422, "connect_failed", "the MCP server could not be reached, or it listed no tools");
    }
    return Response.json({ ok: true, tools_count: tools.length });
  }

  return null;
};

// ── Row types + small builders ───────────────────────────────────────────────

interface RefRow {
  id: string;
  owner_id: string;
  owner_name: string | null;
  read_visibility: string;
  write_visibility: string;
  type: string;
  name: string;
  description: string;
  instructions: string;
  value_json: string;
  created_at: string;
}
interface RefInput {
  read_visibility?: string;
  write_visibility?: string;
  type: string;
  name: string;
  description?: string;
  instructions?: string;
  value?: Record<string, unknown>;
}
interface DocRow {
  id: string;
  owner_id: string | null;
  owner_name: string | null;
  read_visibility: string;
  write_visibility: string;
  name: string;
  description: string;
  instructions: string;
  content: string;
  scope: string;
  room_id: string | null;
  created_by_agent_id: string | null;
  created_by_agent_name: string | null;
  created_at: string;
}
interface DocInput {
  read_visibility?: string;
  write_visibility?: string;
  name: string;
  description?: string;
  instructions?: string;
  content?: string;
}
interface PkgRow {
  id: string;
  owner_id: string;
  owner_name: string | null;
  read_visibility: string;
  write_visibility: string;
  name: string;
  description: string;
  instructions: string;
  created_at: string;
}
interface PkgInput {
  read_visibility?: string;
  write_visibility?: string;
  name: string;
  description?: string;
  instructions?: string;
}
interface PluginRow {
  slug: string;
  name: string;
  description: string | null;
  color: string | null;
  manifest_json: string;
  settings_json: string;
  setup_json: string;
  secret: string | null;
  made_by: string | null;
  live_version: number | null;
  created_at: string;
}
interface RoomSpecT {
  name?: unknown;
  description?: unknown;
  kind?: string;
  agents?: unknown[];
  items?: { plugin?: string; type?: string; title?: string }[];
  brief?: string;
}

interface ActionSpec {
  name: string;
  title: string;
  agentsMayRun?: boolean;
  params?: { name: string; type?: string; multiple?: boolean; required?: boolean; default?: unknown; description?: string }[];
  /** A rooms-YAML document (single-room or rooms list) this action makes. */
  template?: {
    room?: RoomSpecT;
    rooms?: RoomSpecT[];
    group?: unknown;
    kickoff?: string;
    params?: unknown;
  };
}

interface Manifest {
  slug: string;
  name?: string;
  description?: string;
  items?: {
    baseUrl?: string;
    store?: string;
    types?: unknown[];
    relayUrl?: string;
    openPaths?: string[];
    selfCheckedPaths?: string[];
  };
  screens?: { urls?: string[]; hosted?: boolean };
  rooms?: { kinds?: string[]; actions?: unknown[] };
  agents?: { key: string; description: string; instructions: string }[];
  settings?: Record<string, unknown>;
  setup?: {
    key: string;
    type: string;
    label: string;
    description?: string;
    required?: boolean;
    options?: string[];
    placeholder?: string;
  }[];
  about?: { howItWorks?: string[]; color?: string; cover?: string };
}
interface VersionRow {
  slug: string;
  version: number;
  note: string;
  files: number;
  bytes: number;
  manifest_json: string;
  published_by: string | null;
  live: number;
  created_at: string;
}
interface InstallRow {
  id: string;
  platform: string;
  external_workspace_id: string;
  name: string | null;
  status: string;
  scopes: string;
  bridge_id: string | null;
  installed_at: string;
  ended_at: string | null;
}
interface SecretRow {
  id: string;
  name: string;
  value: string;
  note: string;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}
interface GrantRow {
  grant_id: string;
  secret_id: string;
  agent_id: string;
  controller_id: string;
  delivery: string;
  revision: number;
  created_at: string;
  updated_at: string;
}
interface DeliveryRow {
  id: string;
  agent_id: string;
  controller_id: string;
  secret_id: string;
  secret_name: string;
  grant_revision: number;
  session_id: string;
  room_id: string | null;
  delivered_at: string;
}
interface RequestRow {
  request_id: string;
  agent_id: string;
  agent_name: string;
  name: string;
  purpose: string;
  requested_at: string;
  expires_at: string;
  state: string;
}
interface ConnectorRow {
  slug: string;
  name: string;
  description: string;
  category: string | null;
  links_json: string | null;
  icon_data_url: string | null;
  audience: string;
  url: string;
  auth_type: string;
  header_name: string | null;
  header_prefix: string | null;
  api_key: string | null;
  created_at: string;
  updated_at: string;
}
interface NewConnector {
  name: string;
  description?: string;
  category?: string | null;
  links?: Record<string, string> | null;
  icon_data_url?: string | null;
  audience?: string;
  url: string;
  auth_type?: string;
  header_name?: string | null;
  header_prefix?: string | null;
  api_key?: string | null;
}

function mimeFor(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    html: "text/html; charset=utf-8",
    js: "text/javascript; charset=utf-8",
    mjs: "text/javascript; charset=utf-8",
    css: "text/css; charset=utf-8",
    json: "application/json",
    svg: "image/svg+xml",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    ico: "image/x-icon",
    woff: "font/woff",
    woff2: "font/woff2",
    txt: "text/plain; charset=utf-8",
  };
  return map[ext] ?? "application/octet-stream";
}

interface SvcConnRow {
  service: string;
  auth_type: string;
  credential_json: string;
  external_identity: string;
  status: string;
  owner_id: string;
  updated_at: string;
}
interface GrantRow2 {
  service: string;
  agent_id: string;
  level: string;
  created_at: string;
}

function grantShape2(row: GrantRow2, service: string): Record<string, unknown> {
  return {
    account_changed: false,
    service,
    name: service,
    access: row.level === "write" ? "write" : "read",
    tool_mode: "allow",
    tools: [],
    effective_tools: [],
    resources: {},
    reach: null,
    summary: `${service} (${row.level})`,
  };
}

function serviceConnShape(row: SvcConnRow): Record<string, unknown> {
  const connected = row.status === "active";
  return {
    slug: row.service,
    name: row.service,
    category: null,
    description: "",
    enabled: connected,
    connectable: false,
    unavailable_reason: connected ? null : "paste or key credentials only on this server",
    sign_in_unavailable_reason: "this server registers no OAuth app; connect by key or pasted credential",
    server_setup_needed: false,
    app_source: "server",
    read_only_reason: null,
    status: connected ? "active" : "not_connected",
    custom: false,
    auth_type: row.auth_type,
    external_identity: row.external_identity,
    updated_at: row.updated_at,
  };
}

function grantShape(row: GrantRow): Record<string, unknown> {
  return {
    grant_id: row.grant_id,
    agent_id: row.agent_id,
    controller_id: row.controller_id,
    delivery: row.delivery,
    revision: row.revision,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function grantsFor(env: Env, secretId: string): Promise<Record<string, unknown>[]> {
  const { results } = await env.DB.prepare("SELECT * FROM agent_secret_grants WHERE secret_id = ?1").bind(secretId).all<GrantRow>();
  return results.map(grantShape);
}

async function itemCount(env: Env, kind: string, packageId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM package_items WHERE package_id = ?1 AND kind = ?2")
    .bind(packageId, kind)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

function secretFor(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return "sws_" + Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function versionShape(slug: string, row: VersionRow, origin = ""): Record<string, unknown> {
  let publishedBy: { kind: "user" | "agent"; id: string; name: string } | null = null;
  try {
    const parsed = row.published_by ? (JSON.parse(row.published_by) as { id?: string; name?: string }) : null;
    publishedBy = parsed?.id && parsed?.name ? { kind: "user", id: parsed.id, name: parsed.name } : null;
  } catch {
    publishedBy = null;
  }
  return {
    slug,
    version: row.version,
    note: row.note,
    files: row.files,
    bytes: row.bytes,
    publishedBy,
    createdAt: row.created_at,
    live: !!row.live,
    previewUrl: origin ? `${origin}/plugins/${slug}/ui/${row.version}/` : null,
  };
}

async function pluginShape(env: Env, row: PluginRow, origin = ""): Promise<Record<string, unknown>> {
  const manifest = JSON.parse(row.manifest_json) as Manifest;
  const hosted = row.live_version !== null;
  const uiBase = origin ? `${origin}/plugins/${row.slug}/ui/` : null;
  let setupValues: Record<string, string> = {};
  try {
    setupValues = JSON.parse(row.setup_json) as Record<string, string>;
  } catch {
    setupValues = {};
  }
  const setupSpecs = (manifest.setup ?? []).map((entry) => ({
    key: entry.key,
    type: (["agent", "choice", "text"].includes(entry.type) ? entry.type : "text") as "agent" | "choice" | "text",
    label: entry.label,
    description: entry.description ?? "",
    required: entry.required ?? false,
    options: entry.options ?? [],
    placeholder: entry.placeholder ?? null,
    value: setupValues[entry.key] ?? "",
  }));
  const needsSetup = setupSpecs.filter((s) => !s.value).length;
  // Pass through only manifest fields whose shape the client parses; a
  // malformed manifest must not break the whole plug-in list.
  const store = manifest.items
    ? {
        baseUrl: manifest.items.baseUrl ?? null,
        kept: manifest.items.store === "switch",
        itemTypes: manifest.items.types ?? [],
        relayUrl: manifest.items.relayUrl ?? null,
        openPaths: manifest.items.openPaths ?? [],
        selfCheckedPaths: manifest.items.selfCheckedPaths ?? [],
      }
    : null;
  const actions = Array.isArray(manifest.rooms?.actions)
    ? (manifest.rooms!.actions as ActionSpec[])
        .filter((a) => !!a && typeof a.name === "string" && typeof a.title === "string")
        .map((a) => ({
          name: a.name,
          title: a.title,
          agentsMayRun: a.agentsMayRun ?? false,
          params: (a.params ?? []).map((param) => {
            const hasDefault = param.default !== undefined && param.default !== null;
            return {
              name: param.name,
              type: param.type ?? "string",
              multiple: param.multiple ?? false,
              required: param.required ?? !hasDefault,
              ...(hasDefault ? { default: param.default } : {}),
              description: param.description ?? null,
            };
          }),
        }))
    : [];
  const agents = manifest.agents ?? [];
  let madeBy: { kind: "user"; id: string; name: string } | null = null;
  try {
    const parsed = row.made_by ? (JSON.parse(row.made_by) as { id?: string; name?: string }) : null;
    madeBy = parsed?.id && parsed?.name ? { kind: "user", id: parsed.id, name: parsed.name } : null;
  } catch {
    madeBy = null;
  }
  return {
    pluginId: manifest.slug,
    slug: row.slug,
    name: row.name,
    description: row.description,
    store,
    urls: hosted && uiBase ? [uiBase] : manifest.screens?.urls ?? [],
    roomKinds: manifest.rooms?.kinds ?? [],
    actions,
    agents,
    settings: manifest.settings ?? {},
    declared: false,
    hosted,
    liveVersion: row.live_version ?? null,
    previewUrlTemplate: uiBase ? `${uiBase}{version}/` : null,
    about: {
      howItWorks: manifest.about?.howItWorks ?? [],
      color: row.color ?? manifest.about?.color ?? null,
      cover: manifest.about?.cover ?? null,
    },
    setup: setupSpecs,
    needsSetup,
    madeBy,
    canManage: true,
    createdAt: row.created_at,
  };
}

function connectorShape(row: ConnectorRow): Record<string, unknown> {
  let links: Record<string, string> | null = null;
  try {
    links = row.links_json ? JSON.parse(row.links_json) : null;
  } catch {
    links = null;
  }
  const connected = row.auth_type === "none" || !!row.api_key;
  // ServiceConnection fields the Console reads, plus the custom-connector
  // specifics. The tools come from the server itself, when it answers.
  return {
    slug: row.slug,
    name: row.name,
    category: row.category,
    description: row.description,
    enabled: connected,
    connectable: false,
    unavailable_reason: null,
    sign_in_unavailable_reason: null,
    server_setup_needed: false,
    app_source: "server",
    read_only_reason: null,
    status: connected ? "active" : "not_connected",
    custom: true,
    url: row.url,
    auth_type: row.auth_type,
    audience: row.audience,
    links,
    icon_data_url: row.icon_data_url,
  };
}

async function mcpTools(row: ConnectorRow): Promise<{ name: string; description: string; changes_data: boolean }[] | null> {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
  if (row.auth_type === "api_key" && row.header_name && row.api_key) {
    headers[row.header_name] = (row.header_prefix ? `${row.header_prefix} ` : "") + row.api_key;
  }
  try {
    const res = await fetch(row.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      signal: AbortSignal.timeout(10_000),
    });
    const payload = (await res.json().catch(() => null)) as { result?: { tools?: { name: string; description?: string; annotations?: { readOnlyHint?: boolean } }[] } } | null;
    const tools = payload?.result?.tools ?? [];
    return tools.map((t) => ({ name: t.name, description: t.description ?? "", changes_data: !t.annotations?.readOnlyHint }));
  } catch {
    return null;
  }
}
