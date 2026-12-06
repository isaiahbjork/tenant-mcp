import type { Running } from "../src/serve.ts";
import { connectAs, type Choice, type Connected } from "./helpers.ts";
import type {
  Call,
  CreateInput,
  ResourceSpec,
  Session,
  TenantTarget,
  UpdateResult,
} from "./preflight/api/target.ts";

/**
 * preflight's TenantTarget over MCP. "jobs" is the one resource: create = create_job (the test client
 * confirms the form, as the person would), read = get_job, list = search_jobs. There are no update or
 * delete tools, so those checks don't apply; canaries stay in the throwaway database.
 */
export class McpTarget implements TenantTarget {
  private readonly running: Running;
  private readonly identities: Record<string, Choice & { tenant: string }>;
  private readonly sessions: Connected[] = [];
  /** A customer of each tenant, for create_job. */
  private readonly customers = new Map<string, string>();

  constructor(running: Running, identities: Record<string, Choice & { tenant: string }>) {
    this.running = running;
    this.identities = identities;
  }

  resources(): ResourceSpec[] {
    return [
      {
        name: "jobs",
        ops: { create: true, read: true, list: true, update: false, delete: false },
        extraReads: [],
        updates: [],
      },
    ];
  }

  async signIn(label: string): Promise<Session> {
    const who = this.identities[label];
    if (!who) throw new Error(`no identity ${label}`);
    const conn = await connectAs(this.running, who, { elicit: "accept" });
    this.sessions.push(conn);
    const row = await this.running.db.query<{ name: string }>(
      "select name from customers where org_id = $1 order by name limit 1",
      [who.tenant],
    );
    this.customers.set(who.tenant, row.rows[0]!.name);
    return {
      label,
      tenant: who.tenant,
      credentials: conn,
      secrets: [conn.provider.stored!.access_token],
      created: false,
    };
  }

  async canSignIn(): Promise<boolean> {
    return false;
  }

  selfId(): string | undefined {
    return undefined;
  }

  async create(as: Session | null, _resource: string, input: CreateInput) {
    const tenant = as?.tenant ?? this.identities.a!.tenant;
    const args = {
      customer: this.customers.get(tenant)!,
      title: `Canary ${input.marker}`,
      scheduled_for: "2026-12-20",
      ...input.extra,
    };
    const call = await this.call(as, "create_job", args);
    const body = call.body as { created?: { number?: string } } | null;
    return { call, id: call.ok ? body?.created?.number : undefined, marked: true };
  }

  read(as: Session | null, _resource: string, id: string): Promise<Call> {
    return this.call(as, "get_job", { number: id });
  }

  list(as: Session | null): Promise<Call> {
    return this.call(as, "search_jobs", { query: "Canary", limit: 50 });
  }

  async update(): Promise<UpdateResult | undefined> {
    return undefined;
  }

  async remove(): Promise<Call> {
    throw new Error("there is no delete tool");
  }

  async close(): Promise<void> {
    for (const s of this.sessions) await s.close();
  }

  private async call(as: Session | null, tool: string, args: Record<string, unknown>): Promise<Call> {
    const route = `tools/call ${tool}`;
    const sent = `${route} ${JSON.stringify(args)}`;
    const repro = `call ${tool} with ${JSON.stringify(args)} as ${as ? `identity ${as.label}` : "a signed-out caller"}`;
    if (!as) {
      // No token at all: the request never reaches a tool.
      const res = await fetch(this.running.config.resource, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: tool, arguments: args },
        }),
      });
      const text = await res.text();
      return { route, status: res.status, ok: res.ok, body: null, text, sent, repro };
    }
    const conn = as.credentials as Connected;
    const res = (await conn.client.callTool({ name: tool, arguments: args })) as {
      isError?: boolean;
      content: Array<{ text?: string }>;
    };
    const text = res.content.map((p) => p.text ?? "").join("");
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return { route, status: 200, ok: !res.isError, body, text, sent, repro };
  }
}
