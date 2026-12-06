import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createAdaptorServer } from "@hono/node-server";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/server";
import { readFileSync } from "node:fs";
import { loadPreregistered } from "./auth/clients.ts";
import { createAuthServer } from "./auth/server.ts";
import { loadSigningKey, type SigningKey } from "./auth/tokens.ts";
import { portOf, today, type Config } from "./config.ts";
import { one, openDb, type Db } from "./db/index.ts";
import { seed } from "./db/seed.ts";
import { AuditLog } from "./mcp/audit.ts";
import { RateLimiter } from "./mcp/limits.ts";
import { createMcpApp } from "./mcp/server.ts";
import { tokenVerifier } from "./mcp/verify.ts";

export interface Running {
  /** With the real ports filled in, when the config asked for port 0. */
  config: Config;
  db: Db;
  audit: AuditLog;
  key: SigningKey;
  close(): Promise<void>;
}

export interface StartOptions {
  db?: Db;
  /** Mirror the audit log to this JSONL file. */
  auditFile?: string | undefined;
  verifier?: OAuthTokenVerifier;
  limits?: RateLimiter;
}

/**
 * Starts the authorization server and the MCP server, each on its own port. An empty database gets the
 * sample data first. Port 0 in either URL means "pick a free one" (tests).
 */
export async function start(input: Config, opts: StartOptions = {}): Promise<Running> {
  const db = opts.db ?? (await openDb(input.dataDir ? join(input.dataDir, "pg") : undefined));
  const config = { ...input };
  if (!(await one(db, "select 1 from orgs limit 1"))) await seed(db, { today: today(config) });
  if (config.clientsFile) await loadPreregistered(db, readFileSync(config.clientsFile, "utf8"));
  const key = await loadSigningKey(config.dataDir);
  const audit = new AuditLog(db, opts.auditFile);

  // Listen first so port 0 resolves, then point each server at the other's real URL.
  let authFetch: (req: Request) => Response | Promise<Response> = () => new Response(null, { status: 503 });
  let mcpFetch: (req: Request) => Response | Promise<Response> = () => new Response(null, { status: 503 });
  const authServer = createAdaptorServer({ fetch: (req: Request) => authFetch(req) });
  const mcpServer = createAdaptorServer({ fetch: (req: Request) => mcpFetch(req) });
  const authPort = await listen(authServer, portOf(config.issuer), config.host);
  const mcpPort = await listen(mcpServer, portOf(config.resource), config.host);
  config.issuer = withPort(config.issuer, authPort).replace(/\/$/, "");
  config.resource = withPort(config.resource, mcpPort);

  authFetch = createAuthServer(db, config, key).fetch;
  mcpFetch = createMcpApp({
    db,
    config,
    verifier: opts.verifier ?? tokenVerifier(db, config),
    audit,
    limits: opts.limits ?? new RateLimiter(),
    today: () => today(config),
  }).fetch;

  return {
    config,
    db,
    audit,
    key,
    async close() {
      await Promise.all([close(authServer), close(mcpServer)]);
      if (!opts.db) await db.close();
    },
  };
}

type NodeServer = ReturnType<typeof createAdaptorServer>;

function listen(server: NodeServer, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve((server.address() as AddressInfo).port));
  });
}

function close(server: NodeServer): Promise<void> {
  return new Promise((resolve) => {
    if ("closeAllConnections" in server) server.closeAllConnections();
    server.close(() => resolve());
  });
}

function withPort(url: string, port: number): string {
  const u = new URL(url);
  u.port = String(port);
  return u.toString();
}
