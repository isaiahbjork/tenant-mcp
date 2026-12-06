import {
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type OAuthClientInformationMixed,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthTokens,
} from "@modelcontextprotocol/client";
import { loadConfig, type Config } from "../src/config.ts";
import { clearClientCache } from "../src/auth/clients.ts";
import { start, type Running, type StartOptions } from "../src/serve.ts";

export const TODAY = "2026-12-07";

/** Both servers on free ports, an in-memory database with the sample data, "today" pinned. */
export async function startServers(opts: StartOptions & { config?: Partial<Config> } = {}): Promise<Running> {
  clearClientCache();
  const base = loadConfig({
    TENANT_MCP_ISSUER: "http://127.0.0.1:0",
    TENANT_MCP_RESOURCE: "http://127.0.0.1:0/mcp",
    TENANT_MCP_DATA: "",
    TENANT_MCP_TODAY: TODAY,
    TENANT_MCP_TIME_ZONE: "UTC",
  });
  return start({ ...base, allowLoopbackClientMetadata: true, sampleHints: false, ...opts.config }, opts);
}

export interface Choice {
  email: string;
  password?: string;
  /** Organization id to pick when the person belongs to more than one. */
  org?: string;
  /** Scopes to leave ticked; default: every one the page offers. */
  scopes?: string[];
  decision?: "allow" | "deny";
}

/**
 * A person at the browser: follows the authorization URL through the real sign-in, organization and
 * consent pages (HTML forms, a cookie jar, no JavaScript), and returns the URL the server redirected
 * back to. It submits exactly what a person clicking the page would.
 */
export class Browser {
  private readonly cookies = new Map<string, string>();
  /** Each page's HTML, in order, for assertions. */
  readonly pages: string[] = [];

  async consent(authorizationUrl: URL | string, choice: Choice): Promise<URL> {
    let url = new URL(authorizationUrl);
    let res = await this.get(url);
    for (let step = 0; step < 6; step++) {
      if (res.status === 302 || res.status === 303) {
        const to = new URL(res.headers.get("location")!, url);
        if (to.origin !== url.origin) return to;
        url = to;
        res = await this.get(url);
        continue;
      }
      const html = await res.text();
      this.pages.push(html);
      if (res.status >= 400) throw new Error(`HTTP ${res.status}: ${text(html)}`);
      if (html.includes('action="/login"')) {
        res = await this.post(new URL("/login", url), {
          return_to: field(html, "return_to"),
          email: choice.email,
          password: choice.password ?? "sample-password",
        });
      } else if (html.includes('name="org"') && html.includes('type="radio"')) {
        const next = new URL("/authorize", url);
        for (const [k, v] of hiddenFields(html)) next.searchParams.set(k, v);
        next.searchParams.set("org", choice.org ?? "");
        url = next;
        res = await this.get(url);
      } else if (html.includes('name="decision"')) {
        const form = Object.fromEntries(hiddenFields(html));
        const offered = [...html.matchAll(/name="scope_([a-z:]+)"[^>]*checked/g)].map((m) => m[1]!);
        for (const s of offered) if (!choice.scopes || choice.scopes.includes(s)) form[`scope_${s}`] = "on";
        form.decision = choice.decision ?? "allow";
        res = await this.post(new URL("/authorize", url), form);
      } else {
        throw new Error(`Unexpected page: ${text(html).slice(0, 200)}`);
      }
    }
    throw new Error("Too many steps");
  }

  private async get(url: URL): Promise<Response> {
    return this.capture(await fetch(url, { redirect: "manual", headers: { cookie: this.cookieHeader() } }));
  }

  private async post(url: URL, form: Record<string, string>): Promise<Response> {
    return this.capture(
      await fetch(url, {
        method: "POST",
        redirect: "manual",
        headers: {
          cookie: this.cookieHeader(),
          origin: url.origin,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(form),
      }),
    );
  }

  private capture(res: Response): Response {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const [name, value] = pair!.split("=");
      this.cookies.set(name!, value ?? "");
    }
    return res;
  }

  private cookieHeader(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

function field(html: string, name: string): string {
  const m = new RegExp(`name="${name}" value="([^"]*)"`).exec(html);
  return decode(m?.[1] ?? "");
}

function hiddenFields(html: string): Array<[string, string]> {
  return [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [
    decode(m[1]!),
    decode(m[2]!),
  ]);
}

function decode(s: string): string {
  return s
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

export function text(html: string): string {
  return decode(html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

/** An OAuth client in memory, registering itself by DCR (the SDK's default when no metadata URL is set). */
export class MemoryProvider implements OAuthClientProvider {
  info: OAuthClientInformationMixed | undefined;
  stored: OAuthTokens | undefined;
  verifier: string | undefined;
  lastUrl: URL | undefined;
  readonly redirectUrl = "http://127.0.0.1:9/callback";
  readonly clientMetadata: OAuthClientMetadata = {
    client_name: "Test client",
    redirect_uris: ["http://127.0.0.1:9/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
  private discovery: unknown;

  clientInformation() {
    return this.info;
  }
  saveClientInformation(info: OAuthClientInformationMixed) {
    this.info = info;
  }
  tokens() {
    return this.stored;
  }
  saveTokens(tokens: OAuthTokens) {
    this.stored = tokens;
  }
  redirectToAuthorization(url: URL) {
    this.lastUrl = url;
  }
  saveCodeVerifier(v: string) {
    this.verifier = v;
  }
  codeVerifier() {
    if (!this.verifier) throw new Error("no verifier");
    return this.verifier;
  }
  saveDiscoveryState(state: unknown) {
    this.discovery = state;
  }
  discoveryState() {
    return this.discovery as never;
  }
}

export interface Connected {
  client: Client;
  provider: MemoryProvider;
  browser: Browser;
  close(): Promise<void>;
}

/**
 * Connects the official MCP SDK client to the server, the whole way: 401, discovery, registration,
 * the person's consent in the "browser", the code exchange, and the reconnect with the token.
 */
export async function connectAs(
  running: Running,
  choice: Choice,
  opts: { elicit?: "accept" | "decline" | "cancel" | "untick"; era?: "modern" | "legacy" } = {},
): Promise<Connected> {
  const url = new URL(running.config.resource);
  const provider = new MemoryProvider();
  const browser = new Browser();
  const make = () => {
    const client = new Client(
      { name: "tenant-mcp-tests", version: "1.0.0" },
      {
        capabilities: opts.elicit ? { elicitation: { form: {} } } : {},
        versionNegotiation: { mode: opts.era === "legacy" ? "legacy" : { pin: "2026-07-28" } },
      },
    );
    if (opts.elicit) {
      client.setRequestHandler("elicitation/create", async () =>
        opts.elicit === "untick"
          ? { action: "accept", content: { confirm: false } }
          : opts.elicit === "accept"
            ? { action: "accept", content: { confirm: true } }
            : { action: opts.elicit! },
      );
    }
    return client;
  };
  let client = make();
  try {
    await client.connect(new StreamableHTTPClientTransport(url, { authProvider: provider }));
  } catch (e) {
    if (!(e instanceof UnauthorizedError)) throw e;
    const back = await browser.consent(provider.lastUrl!, choice);
    if (back.searchParams.get("error")) {
      throw new Error(`${back.searchParams.get("error")}: ${back.searchParams.get("error_description")}`);
    }
    const transport = new StreamableHTTPClientTransport(url, { authProvider: provider });
    await transport.finishAuth(back.searchParams);
    client = make();
    await client.connect(new StreamableHTTPClientTransport(url, { authProvider: provider }));
  }
  return { client, provider, browser, close: () => client.close() };
}

/** The JSON a tool returned, or its error text. */
export async function call(
  c: Connected,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ ok: true; data: any } | { ok: false; error: string }> {
  const res = (await c.client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: Array<{ type: string; text?: string }>;
  };
  const body = res.content.map((p) => p.text ?? "").join("");
  return res.isError ? { ok: false, error: body } : { ok: true, data: JSON.parse(body) };
}
