import { z } from "zod";

/**
 * Everything that differs between a laptop and a deployment, read once from the environment. The
 * authorization server and the MCP server are separate origins on purpose: the MCP server only ever
 * verifies tokens, and could sit in front of a real identity provider instead.
 */
const Env = z.object({
  TENANT_MCP_ISSUER: z.url().default("http://localhost:4100"),
  TENANT_MCP_RESOURCE: z.url().default("http://localhost:4200/mcp"),
  TENANT_MCP_HOST: z.string().default("127.0.0.1"),
  TENANT_MCP_DATA: z.string().default(".data"),
  TENANT_MCP_TODAY: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "TENANT_MCP_TODAY must be YYYY-MM-DD")
    .optional(),
  TENANT_MCP_TIME_ZONE: z.string().default(Intl.DateTimeFormat().resolvedOptions().timeZone),
  TENANT_MCP_ACCESS_TOKEN_SECONDS: z.coerce.number().int().min(60).max(3600).default(600),
  TENANT_MCP_REFRESH_TOKEN_DAYS: z.coerce.number().int().min(1).max(90).default(30),
  TENANT_MCP_CLIENTS: z.string().optional(),
  TENANT_MCP_LOG: z.string().optional(),
});

export interface Config {
  /** The authorization server's issuer URL; its port is where it listens. */
  issuer: string;
  /** The MCP endpoint's canonical URL: the RFC 8707 resource, and the audience of every access token. */
  resource: string;
  /** The interface both servers bind to. */
  host: string;
  /** PGlite data folder and signing keys. Undefined keeps everything in memory (tests). */
  dataDir: string | undefined;
  timeZone: string;
  /** Pins "today" (YYYY-MM-DD) for recorded runs and tests; otherwise the date in timeZone. */
  fixedToday: string | undefined;
  accessTokenSeconds: number;
  refreshTokenSeconds: number;
  authCodeSeconds: number;
  sessionSeconds: number;
  /** Lets client metadata documents be fetched over http from loopback addresses. Tests only. */
  allowLoopbackClientMetadata: boolean;
  /** Shows the sample accounts on the sign-in page. */
  sampleHints: boolean;
  /** A JSON file of pre-registered clients, loaded at startup. */
  clientsFile: string | undefined;
  /** One stderr line per MCP request: who, method, protocol revision, client capabilities. */
  logRequests: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Bad environment:\n${lines.join("\n")}`);
  }
  const e = parsed.data;
  return {
    issuer: e.TENANT_MCP_ISSUER.replace(/\/$/, ""),
    resource: e.TENANT_MCP_RESOURCE,
    host: e.TENANT_MCP_HOST,
    dataDir: e.TENANT_MCP_DATA || undefined,
    timeZone: e.TENANT_MCP_TIME_ZONE,
    fixedToday: e.TENANT_MCP_TODAY,
    accessTokenSeconds: e.TENANT_MCP_ACCESS_TOKEN_SECONDS,
    refreshTokenSeconds: e.TENANT_MCP_REFRESH_TOKEN_DAYS * 86_400,
    authCodeSeconds: 60,
    sessionSeconds: 8 * 3600,
    allowLoopbackClientMetadata: false,
    sampleHints: true,
    clientsFile: e.TENANT_MCP_CLIENTS || undefined,
    logRequests: Boolean(e.TENANT_MCP_LOG) && e.TENANT_MCP_LOG !== "0",
  };
}

export function portOf(url: string): number {
  const u = new URL(url);
  return Number(u.port || (u.protocol === "https:" ? 443 : 80));
}

/** Today's date (YYYY-MM-DD) where the business is. */
export function today(config: Pick<Config, "fixedToday" | "timeZone">): string {
  if (config.fixedToday) return config.fixedToday;
  return new Intl.DateTimeFormat("en-CA", { timeZone: config.timeZone }).format(new Date());
}
