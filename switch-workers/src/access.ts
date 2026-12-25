// Optional Cloudflare Access enforcement.
//
// Set CF_ACCESS_TEAM (the <team> of team.cloudflareaccess.com) and
// CF_ACCESS_AUD (the Access application's AUD tag) and every request must
// carry a valid Cf-Access-Jwt-Assertion JWT. Leave both unset and the app
// relies on its own ACCESS_TOKEN/ADMIN_TOKEN auth.

interface AccessCerts {
  keys: JsonWebKey[];
}
let certsCache: { team: string; certs: AccessCerts; fetchedAt: number } | null = null;

async function getAccessCerts(team: string): Promise<AccessCerts> {
  // Public keys, refreshed hourly. A cache of immutable data, not request state.
  if (certsCache?.team === team && Date.now() - certsCache.fetchedAt < 3_600_000) {
    return certsCache.certs;
  }
  const response = await fetch(`https://${team}.cloudflareaccess.com/cdn-cgi/access/certs`);
  if (!response.ok) {
    throw new Error(`fetching Access certs failed: ${response.status}`);
  }
  const certs = (await response.json()) as AccessCerts;
  certsCache = { team, certs, fetchedAt: Date.now() };
  return certs;
}

function b64urlToBytes(segment: string): Uint8Array {
  const b64 = segment.replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
  const raw = atob(b64 + pad);
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/** Returns null when the request may pass, or a ready error Response. */
export async function verifyCfAccess(request: Request, team?: string, aud?: string): Promise<Response | null> {
  if (!team) return null; // Access enforcement not configured.
  const jwt = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!jwt) {
    return Response.json({ error: "missing Cloudflare Access token" }, { status: 401 });
  }
  if (!aud) {
    return Response.json({ error: "CF_ACCESS_AUD must be set with CF_ACCESS_TEAM" }, { status: 500 });
  }
  const [headerB64, payloadB64, signatureB64] = jwt.split(".");
  if (!headerB64 || !payloadB64 || !signatureB64) {
    return Response.json({ error: "malformed Access token" }, { status: 401 });
  }
  const header = JSON.parse(atob(b64urlToBytes(headerB64).toString())) as { kid?: string; alg?: string };
  const certs = await getAccessCerts(team);
  const jwk = certs.keys.find((key) => (key as { kid?: string }).kid === header.kid);
  if (header.alg !== "RS256" || !jwk) {
    return Response.json({ error: "no matching Access key" }, { status: 401 });
  }
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASHA256", hash: "SHA-256" }, false, ["verify"]);
  const valid = await crypto.subtle.verify(
    "RSASHA256",
    key,
    b64urlToBytes(signatureB64),
    new TextEncoder().encode(`${headerB64}.${payloadB64}`),
  );
  if (!valid) {
    return Response.json({ error: "invalid Access token signature" }, { status: 401 });
  }
  const payload = JSON.parse(atob(b64urlToBytes(payloadB64).toString())) as { aud?: string | string[] };
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audiences.includes(aud)) {
    return Response.json({ error: "Access token audience mismatch" }, { status: 403 });
  }
  return null;
}
