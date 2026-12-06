import { createMcpHonoApp } from "@modelcontextprotocol/hono";
import {
  createMcpHandler,
  getOAuthProtectedResourceMetadataUrl,
  McpServer,
  oauthMetadataResponse,
  requireBearerAuth,
  type AuthInfo,
  type OAuthTokenVerifier,
} from "@modelcontextprotocol/server";
import type { Context, Hono } from "hono";
import { SCOPES, SCOPE_TEXT } from "../app/policy.ts";
import { authMetadata } from "../auth/server.ts";
import { isLoopbackHost } from "../auth/clients.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/index.ts";
import type { AuditLog } from "./audit.ts";
import type { RateLimiter } from "./limits.ts";
import { registerTools } from "./tools.ts";
import { callerOf } from "./verify.ts";

export interface McpDeps {
  db: Db;
  config: Config;
  verifier: OAuthTokenVerifier;
  audit: AuditLog;
  limits: RateLimiter;
  today: () => string;
}

/**
 * The MCP endpoint: an OAuth resource server and nothing more. It publishes where its tokens come from
 * (RFC 9728 protected resource metadata, which the 401 challenge points at), accepts only tokens whose
 * audience is this endpoint, and builds a fresh MCP server per request around the verified caller. It
 * never sees a password and never forwards the client's token anywhere: the tools call the database as
 * the caller's organization and role.
 */
export function createMcpApp(deps: McpDeps): Hono {
  const { config } = deps;
  const resource = new URL(config.resource);
  const hosts = [...new Set([resource.hostname, "localhost", "127.0.0.1", "[::1]"])];
  const app = createMcpHonoApp({ host: config.host, allowedHosts: hosts });

  const metadata = {
    oauthMetadata: authMetadata(config),
    resourceServerUrl: resource,
    scopesSupported: [...SCOPES],
    resourceName: "Work Orders",
    dangerouslyAllowInsecureIssuerUrl: isLoopbackHost(new URL(config.issuer).hostname),
  };
  app.use("/.well-known/*", async (c, next) => oauthMetadataResponse(c.req.raw, metadata) ?? next());

  const gate = requireBearerAuth({
    verifier: deps.verifier,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
    expectedResource: resource,
  });

  const handler = createMcpHandler(({ era, authInfo }) => {
    const server = new McpServer(
      { name: "work-orders", title: "Work Orders", version: "0.1.0" },
      { instructions: instructionsFor(authInfo, deps.today()) },
    );
    registerTools(server, { db: deps.db, audit: deps.audit, limits: deps.limits, today: deps.today, era });
    return server;
  });

  app.all(resource.pathname, async (c: Context) => {
    const auth = await gate(c.req.raw);
    if (process.env.TENANT_MCP_LOG) logRequest(c, auth);
    if (auth instanceof Response) return auth;
    return handler.fetch(c.req.raw, { authInfo: auth, parsedBody: c.get("parsedBody") });
  });
  return app;
}

/** One line per MCP request on stderr (TENANT_MCP_LOG=1): who, which method, which protocol revision. */
function logRequest(c: Context, auth: AuthInfo | Response): void {
  const body = c.get("parsedBody") as
    | {
        method?: string;
        params?: { _meta?: Record<string, unknown>; protocolVersion?: string; capabilities?: unknown };
      }
    | undefined;
  const meta = body?.params?._meta ?? {};
  const who = auth instanceof Response ? `HTTP ${auth.status}` : callerOf(auth).actor.userId;
  const version = meta["io.modelcontextprotocol/protocolVersion"] ?? body?.params?.protocolVersion ?? "-";
  const caps = meta["io.modelcontextprotocol/clientCapabilities"] ?? body?.params?.capabilities;
  console.error(
    `[mcp] ${new Date().toISOString()} ${c.req.method} ${body?.method ?? "-"} ${who} protocol=${version}` +
      (caps ? ` client_capabilities=${JSON.stringify(caps)}` : ""),
  );
}

/** Tells the model who it's acting for, so "my jobs" and "tomorrow" mean something. */
function instructionsFor(auth: AuthInfo | undefined, today: string): string {
  const { actor, enabled, jobPrefix } = callerOf(auth);
  const allowed = actor.scopes.map((s) => `${s} (${SCOPE_TEXT[s].toLowerCase()})`).join("; ");
  return [
    `Connected to ${actor.orgName} as ${actor.userName}, whose role there is ${actor.role}.`,
    `This connection can only reach ${actor.orgName}; other organizations on Work Orders are not visible through it.`,
    "If the person asks about another organization (another company they work for, say), tell them this connection can't see it and that they can connect to it separately. Don't search for that organization's name as if it were a customer: finding nothing would wrongly suggest it has no work.",
    `Granted: ${allowed || "nothing"}.`,
    enabled
      ? ""
      : `AI access to ${actor.orgName} is currently switched off by its owner, so every tool call will be refused.`,
    `Today is ${today}. Dates are YYYY-MM-DD; job numbers look like ${jobPrefix}-1042.`,
    "create_job asks the person to confirm before it writes anything; you cannot confirm for them.",
  ]
    .filter(Boolean)
    .join("\n");
}
