import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { z } from "zod";
import { one, type Db } from "../db/index.ts";
import { secret } from "./tokens.ts";

/**
 * Who is asking for a token. The MCP authorization spec (2026-07-28) prefers, in order: a client the
 * server already knows (pre-registered), a Client ID Metadata Document (the client_id is an HTTPS URL
 * whose JSON describes the client), and Dynamic Client Registration, which it keeps for older clients.
 * All three end up as the same record.
 */
export interface Client {
  clientId: string;
  name: string;
  redirectUris: string[];
  source: "preregistered" | "metadata_document" | "dcr";
  /** Shown on the consent screen: the host that vouches for the name, when one does. */
  verifiedHost: string | undefined;
}

export class ClientError extends Error {
  override name = "ClientError";
}

const MetadataDocument = z.object({
  client_id: z.string(),
  client_name: z.string().min(1).max(100).optional(),
  redirect_uris: z.array(z.string()).min(1).max(10),
  token_endpoint_auth_method: z.string().optional(),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
});

export const Registration = z.object({
  redirect_uris: z.array(z.string()).min(1).max(10),
  client_name: z.string().min(1).max(100).optional(),
  token_endpoint_auth_method: z.literal("none").optional(),
  grant_types: z.array(z.enum(["authorization_code", "refresh_token"])).optional(),
  response_types: z.array(z.literal("code")).optional(),
});

const Preregistered = z.array(
  z
    .object({
      client_id: z.string().regex(/^[\w.-]{3,64}$/, "letters, digits, dot, dash or underscore"),
      client_name: z.string().min(1).max(100),
      redirect_uris: z.array(z.string()).min(1).max(10),
    })
    .strict(),
);

/**
 * Loads clients the operator registered ahead of time (the spec's first choice): a JSON array of
 * { client_id, client_name, redirect_uris }. Existing entries are updated, so the file stays the source.
 */
export async function loadPreregistered(db: Db, json: string): Promise<number> {
  const parsed = Preregistered.safeParse(JSON.parse(json));
  if (!parsed.success) {
    throw new ClientError(
      `Bad clients file: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }
  for (const c of parsed.data) {
    for (const uri of c.redirect_uris) checkRedirectUri(uri);
    await db.query(
      `insert into oauth_clients (client_id, client_name, redirect_uris, source) values ($1, $2, $3, 'preregistered')
       on conflict (client_id) do update set client_name = excluded.client_name, redirect_uris = excluded.redirect_uris,
         source = 'preregistered'`,
      [c.client_id, c.client_name, c.redirect_uris],
    );
  }
  return parsed.data.length;
}

export interface ClientOptions {
  allowLoopbackMetadata: boolean;
  fetch?: typeof fetch;
}

const MAX_DOCUMENT_BYTES = 5 * 1024;
const MAX_CACHED = 200;
const cache = new Map<string, { client: Client; until: number }>();
/** One answer for every network failure, so the error can't be used to map the server's network. */
const UNREACHABLE = "Couldn't fetch the client's metadata document.";

export async function resolveClient(db: Db, clientId: string, opts: ClientOptions): Promise<Client> {
  if (/^https?:\/\//i.test(clientId)) return fetchMetadataDocument(clientId, opts);
  const row = await one<{
    client_id: string;
    client_name: string;
    redirect_uris: string[];
    source: "preregistered" | "dcr";
  }>(db, "select client_id, client_name, redirect_uris, source from oauth_clients where client_id = $1", [
    clientId,
  ]);
  if (!row) throw new ClientError(`Unknown client_id "${clientId}".`);
  return {
    clientId: row.client_id,
    name: row.client_name,
    redirectUris: row.redirect_uris,
    source: row.source,
    verifiedHost: undefined,
  };
}

/** RFC 7591 registration of a public client. */
export async function registerClient(db: Db, body: unknown): Promise<Client & { issuedAt: number }> {
  const parsed = Registration.safeParse(body);
  if (!parsed.success) {
    throw new ClientError(
      parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "),
    );
  }
  for (const uri of parsed.data.redirect_uris) checkRedirectUri(uri);
  const clientId = `dcr_${secret().slice(0, 22)}`;
  const name = parsed.data.client_name ?? "Unnamed client";
  await db.query(
    "insert into oauth_clients (client_id, client_name, redirect_uris, source) values ($1, $2, $3, 'dcr')",
    [clientId, name, parsed.data.redirect_uris],
  );
  return {
    clientId,
    name,
    redirectUris: parsed.data.redirect_uris,
    source: "dcr",
    verifiedHost: undefined,
    issuedAt: Math.floor(Date.now() / 1000),
  };
}

/**
 * Fetches a Client ID Metadata Document. The URL comes from whoever opened /authorize, so the fetch is
 * fenced: HTTPS only, a path is required, private and loopback addresses are refused, no redirects, five
 * seconds, five kilobytes, and the document must name itself as the client_id.
 */
async function fetchMetadataDocument(clientId: string, opts: ClientOptions): Promise<Client> {
  const hit = cache.get(clientId);
  if (hit && hit.until > Date.now()) return hit.client;

  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    throw new ClientError("client_id is not a valid URL.");
  }
  const loopbackOk = opts.allowLoopbackMetadata && isLoopbackHost(url.hostname);
  if (url.protocol !== "https:" && !loopbackOk) throw new ClientError("A client_id URL must use https.");
  if (
    url.pathname === "/" ||
    url.hash ||
    url.username ||
    url.password ||
    /\/\.\.?(\/|$)/.test(url.pathname)
  ) {
    throw new ClientError("A client_id URL needs a path and no fragment, credentials or dot segments.");
  }
  if (!loopbackOk) await refusePrivateAddress(url.hostname);

  const res = await (opts.fetch ?? fetch)(url, {
    redirect: "error",
    signal: AbortSignal.timeout(5000),
    headers: { accept: "application/json" },
  }).catch(() => {
    throw new ClientError(UNREACHABLE);
  });
  if (!res.ok) throw new ClientError(`The client's metadata document answered HTTP ${res.status}.`);
  const text = await readCapped(res, MAX_DOCUMENT_BYTES);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ClientError("The client's metadata document isn't JSON.");
  }
  const doc = MetadataDocument.safeParse(json);
  if (!doc.success)
    throw new ClientError("The client's metadata document is missing redirect_uris or client_id.");
  if (doc.data.client_id !== clientId) {
    throw new ClientError("The metadata document's client_id doesn't match the URL it was fetched from.");
  }
  if ((doc.data.token_endpoint_auth_method ?? "none") !== "none") {
    throw new ClientError('Only public clients (token_endpoint_auth_method "none") are supported.');
  }
  for (const uri of doc.data.redirect_uris) checkRedirectUri(uri);

  const client: Client = {
    clientId,
    name: doc.data.client_name ?? url.hostname,
    redirectUris: doc.data.redirect_uris,
    source: "metadata_document",
    verifiedHost: url.hostname,
  };
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get("cache-control") ?? "")?.[1] ?? 300);
  const now = Date.now();
  for (const [id, entry] of cache) if (entry.until < now || cache.size >= MAX_CACHED) cache.delete(id);
  cache.set(clientId, { client, until: now + Math.min(maxAge, 3600) * 1000 });
  return client;
}

/** A redirect URI a client may register: https, or http on a loopback address (RFC 8252). */
export function checkRedirectUri(uri: string): void {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    throw new ClientError(`redirect_uri "${uri}" is not a URL.`);
  }
  if (u.hash) throw new ClientError(`redirect_uri "${uri}" has a fragment.`);
  if (u.protocol === "https:") return;
  if (u.protocol === "http:" && isLoopbackHost(u.hostname)) return;
  throw new ClientError(`redirect_uri "${uri}" must be https, or http on localhost.`);
}

/**
 * Whether `requested` is one of the client's redirect URIs. Exact match, except that a loopback URI may
 * use any port (RFC 8252 section 7.3): native clients like Claude Code listen on a port picked at run time.
 */
export function redirectAllowed(client: Client, requested: string): boolean {
  if (client.redirectUris.includes(requested)) return true;
  let r: URL;
  try {
    r = new URL(requested);
  } catch {
    return false;
  }
  if (r.protocol !== "http:" || !isLoopbackHost(r.hostname)) return false;
  return client.redirectUris.some((uri) => {
    const u = new URL(uri);
    return (
      u.protocol === "http:" &&
      u.hostname === r.hostname &&
      u.pathname === r.pathname &&
      u.search === r.search
    );
  });
}

export function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}

async function refusePrivateAddress(host: string): Promise<void> {
  const bare = host.replace(/^\[|\]$/g, "");
  const addresses = isIP(bare) ? [{ address: bare }] : await lookup(host, { all: true }).catch(() => []);
  if (addresses.length === 0 || addresses.some(({ address }) => isPrivate(address))) {
    throw new ClientError(UNREACHABLE);
  }
}

/** Addresses a metadata document must never be fetched from: private, loopback, link-local, reserved. */
const NOT_PUBLIC = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  NOT_PUBLIC.addSubnet(net, bits, "ipv4");
}
for (const [net, bits] of [
  ["::", 96], // unspecified, loopback, IPv4-compatible
  ["64:ff9b::", 96], // NAT64
  ["64:ff9b:1::", 48],
  ["100::", 64], // discard
  ["2002::", 16], // 6to4
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10], // site-local
  ["ff00::", 8],
] as const) {
  NOT_PUBLIC.addSubnet(net, bits, "ipv6");
}

export function isPrivate(ip: string): boolean {
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:") && isIP(v.slice(7)) === 4) return isPrivate(v.slice(7));
  const family = isIP(v);
  if (family === 0) return true;
  return NOT_PUBLIC.check(v, family === 6 ? "ipv6" : "ipv4");
}

async function readCapped(res: Response, max: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new ClientError(`The client's metadata document is over ${max} bytes.`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Tests register their own documents; this keeps one test's cache out of the next. */
export function clearClientCache(): void {
  cache.clear();
}
