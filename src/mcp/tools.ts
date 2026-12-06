import { createHash, randomBytes } from "node:crypto";
import {
  acceptedContent,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type CallToolResult,
  type InputRequiredResult,
  type McpServer,
  type RequestStateCodec,
  type ScopeChallengeHandler,
  type ServerContext,
  type ToolAnnotations,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { ROLE_SCOPES, type Actor, type Scope } from "../app/policy.ts";
import {
  addDays,
  getJob,
  insertJob,
  isoDate,
  jobSummary,
  planJob,
  PRIORITIES,
  Refusal,
  searchJobs,
  STATUSES,
  type JobPlan,
} from "../app/jobs.ts";
import type { Db, Queryable } from "../db/index.ts";
import type { AuditLog, Outcome } from "./audit.ts";
import type { RateLimiter } from "./limits.ts";
import { callerOf } from "./verify.ts";

export interface ToolDeps {
  db: Db;
  audit: AuditLog;
  limits: RateLimiter;
  today: () => string;
  /** The request's protocol era. Confirmation forms need 2026-07-28 (input_required); see create_job. */
  era: "legacy" | "modern";
  /** Seals the confirmation request create_job sends, so only an answer to it can create the job. */
  confirmations: Confirmations;
}

/** What create_job's requestState carries: which job the person was asked about, as a digest. */
export interface PendingConfirmation {
  tool: "create_job";
  plan: string;
  /** Each confirmation can create one job; a replayed answer is asked again. */
  nonce: string;
}

const CONFIRM_SECONDS = 600;

/**
 * create_job's requestState (MCP 2026-07-28 multi-round-trip requests). It goes out with the
 * confirmation form and must come back with the answer: HMAC-signed by this process, bound to the same
 * grant, ten minutes, and good for one job. The key and the spent list live in memory, since one process
 * serves both rounds; a restart only means the person is asked again.
 */
export class Confirmations {
  private readonly codec: RequestStateCodec<PendingConfirmation> = createRequestStateCodec({
    key: randomBytes(32),
    ttlSeconds: CONFIRM_SECONDS,
    bind: (ctx) => `${ctx.mcpReq.method}\0${callerOf(ctx.http?.authInfo).actor.grantId}`,
  });
  private readonly spent = new Map<string, number>();

  /** For ServerOptions.requestState.verify: the SDK refuses a state that fails it before the tool runs. */
  readonly verify = (state: string, ctx: ServerContext) => this.codec.verify(state, ctx);

  mint(plan: string, ctx: ServerContext): Promise<string> {
    return this.codec.mint({ tool: "create_job", plan, nonce: randomBytes(12).toString("base64url") }, ctx);
  }

  /** True the first time a confirmation is used to write; false for a replay. */
  spend(nonce: string): boolean {
    const now = Date.now();
    for (const [n, until] of this.spent) if (until < now) this.spent.delete(n);
    if (this.spent.has(nonce)) return false;
    this.spent.set(nonce, now + CONFIRM_SECONDS * 1000);
    return true;
  }
}

type Result = CallToolResult | InputRequiredResult;
interface Done {
  result: Result;
  rows: number;
  outcome?: Outcome;
  reason?: string;
  /** The handler already wrote this call's audit row (create_job, inside the job's transaction). */
  recorded?: boolean;
}

/** Writes the call's audit row through `q`; create_job uses it inside the job's transaction. */
type RecordCall = (
  done: { outcome: Outcome; rows: number; reason?: string | undefined },
  q: Queryable,
) => Promise<void>;

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "a date written YYYY-MM-DD");

/**
 * The four tools. Each one goes through `guarded`: the organization's off switch, its rate limit, then
 * the handler, whose every query is scoped to the caller's organization and role. Whatever happens is
 * written to the audit log, including refusals.
 */
export function registerTools(server: McpServer, deps: ToolDeps): void {
  define(
    server,
    deps,
    "search_jobs",
    {
      title: "Search jobs",
      description:
        "Find jobs (work orders) in the connected organization. Filter by words in the job number, title, " +
        'customer name or address; by status; by scheduled date range; by assignee ("me", "unassigned", ' +
        "or part of a name); and by priority. Returns up to `limit` jobs in schedule order and the total " +
        "that matched. Only the connected organization's jobs are searched; another company on Work Orders isn't " +
        "a customer here, and no results for its name says nothing about its schedule. Technicians only ever " +
        "see jobs assigned to them.",
      inputSchema: z
        .object({
          query: z
            .string()
            .max(100)
            .optional()
            .describe("Words to match in job number, title, customer or address"),
          status: z.array(z.enum(STATUSES)).optional().describe("Only these statuses"),
          from: date.optional().describe("Earliest scheduled date, YYYY-MM-DD"),
          to: date.optional().describe("Latest scheduled date, YYYY-MM-DD"),
          assignee: z.string().max(60).optional().describe('"me", "unassigned", or part of a person\'s name'),
          priority: z.enum(PRIORITIES).optional(),
          limit: z.number().int().min(1).max(50).optional().describe("Default 20"),
        })
        .strict(),
      annotations: { readOnlyHint: true, openWorldHint: false },
      scopeChallenge: stepUp(deps, "jobs:read"),
    },
    async (args, actor) => {
      const found = await searchJobs(deps.db, actor, args);
      return { result: json(found), rows: found.jobs.length };
    },
  );

  define(
    server,
    deps,
    "get_job",
    {
      title: "Get a job",
      description:
        "One job by its number (like KES-1042): customer contact and address, schedule, assignee, internal " +
        "notes and its invoice, each only if the caller's role and granted scopes allow it. Fields left out " +
        "are listed in `withheld` with the reason.",
      inputSchema: z
        .object({ number: z.string().regex(/^[A-Za-z]{2,5}-\d{1,6}$/, "a job number like KES-1042") })
        .strict(),
      annotations: { readOnlyHint: true, openWorldHint: false },
      scopeChallenge: stepUp(deps, "jobs:read"),
    },
    async (args, actor) => {
      const job = await getJob(deps.db, actor, args.number, deps.today());
      return { result: json(job), rows: 1 };
    },
  );

  define(
    server,
    deps,
    "job_summary",
    {
      title: "Summarize jobs",
      description:
        "Counts for a date range (default: this week, Monday to Sunday): jobs by status, per technician, " +
        "unassigned upcoming jobs and open urgent ones. With invoices:read and an owner or bookkeeper role it " +
        "adds money: invoiced and collected in the range, outstanding, overdue, and the oldest overdue invoice.",
      inputSchema: z
        .object({
          from: date.optional().describe("First day, YYYY-MM-DD"),
          to: date.optional().describe("Last day, YYYY-MM-DD"),
        })
        .strict(),
      annotations: { readOnlyHint: true, openWorldHint: false },
      scopeChallenge: stepUp(deps, "jobs:read"),
    },
    async (args, actor) => {
      const today = deps.today();
      const monday = addDays(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7));
      const from = args.from ?? (args.to ? addDays(isoDate(args.to, "to"), -6) : monday);
      const to = args.to ?? (args.from ? addDays(isoDate(args.from, "from"), 6) : addDays(monday, 6));
      const summary = await jobSummary(deps.db, actor, { from, to }, today);
      return {
        result: json(summary),
        rows: Object.values(summary.jobs_by_status).reduce((a, b) => a + b, 0),
      };
    },
  );

  const createShape = z
    .object({
      customer: z.string().min(1).max(100).describe("An existing customer's name"),
      title: z.string().min(1).max(120).describe('What the job is, e.g. "EV charger install"'),
      scheduled_for: date.describe("YYYY-MM-DD, today or later"),
      priority: z.enum(PRIORITIES).optional().describe("Default normal"),
      assignee: z
        .string()
        .max(60)
        .optional()
        .describe("Part of a team member's name; leave out to leave it unassigned"),
      description: z.string().max(2000).optional().describe("Shown to the person in full before it's saved"),
    })
    .strict();
  const Confirmation = z.object({
    confirm: z.boolean().meta({ title: "Create this job" }),
  });

  define(
    server,
    deps,
    "create_job",
    {
      title: "Create a job",
      description:
        "Schedule a new job for an existing customer. Owners and dispatchers only, with the jobs:write scope. " +
        "Before anything is written the person using this client is asked to confirm the job, every field of " +
        "it, through a form their client shows them; the model can't answer that form. If they decline, or " +
        "the client can't show the form, nothing is created.",
      inputSchema: createShape,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      scopeChallenge: stepUp(deps, "jobs:write"),
    },
    async (args, actor, ctx, record) => {
      const plan = await planJob(deps.db, actor, args, deps.today());
      const digest = planDigest(plan);

      // An answer counts only if it comes back with the requestState this server sealed when it asked,
      // for this grant and this exact job, once. Anything else (an answer sent on the first call, after
      // the arguments changed, or replayed after a job was created from it) is ignored and the person is
      // asked again.
      const pending = ctx.mcpReq.requestState<PendingConfirmation>();
      const answered = pending?.tool === "create_job" && pending.plan === digest;
      if (answered) {
        const answer = inputResponse(ctx.mcpReq.inputResponses, "confirm");
        if (answer.kind === "elicit" && answer.action !== "accept") {
          return refused(
            "not_confirmed",
            `Not created: the confirmation was ${answer.action === "decline" ? "declined" : "dismissed"}.`,
          );
        }
        const confirmed = acceptedContent(ctx.mcpReq.inputResponses, "confirm", Confirmation);
        if (confirmed?.confirm === true && deps.confirmations.spend(pending.nonce)) {
          const job = await insertJob(deps.db, actor, plan, (tx) => record({ outcome: "ok", rows: 1 }, tx));
          return { result: json({ created: job, confirmed_by: actor.userName }), rows: 1, recorded: true };
        }
        if (confirmed && !confirmed.confirm)
          return refused("not_confirmed", "Not created: the box wasn't ticked.");
      }
      const ignored =
        Object.keys(ctx.mcpReq.inputResponses ?? {}).length > 0
          ? answered
            ? "The answer was for a confirmation already used to create a job; it was ignored."
            : "An answer arrived that wasn't for a confirmation this server sent for this job; it was ignored."
          : undefined;

      // Ask the person, not the model. On 2026-07-28 connections the form travels in an input_required
      // result and the client retries the call with the answer, so no session is needed. A 2025-era
      // stateless connection has no way to carry the answer back, so it gets a plain refusal.
      const caps = server.server.getClientCapabilities();
      if (deps.era !== "modern" || !caps?.elicitation) {
        const message =
          "Not created: this client can't show a confirmation form, and jobs are only created after the person " +
          "confirms them. Create it in the Work Orders app, or connect with a client that supports MCP " +
          "elicitation (protocol 2026-07-28).";
        return { ...refused("not_confirmed", message), reason: ignored ? `${message} ${ignored}` : message };
      }
      return {
        result: inputRequired({
          inputRequests: {
            confirm: inputRequired.elicit({
              message: confirmText(plan, actor),
              requestedSchema: Confirmation,
            }),
          },
          requestState: await deps.confirmations.mint(digest, ctx),
        }),
        rows: 0,
        outcome: "confirm_requested",
        ...(ignored ? { reason: ignored } : {}),
      };
    },
  );
}

/**
 * Scope step-up (MCP authorization, 403 insufficient_scope): only when the person's role could grant the
 * missing scope. If it can't, re-consenting wouldn't help, so the call goes through and the tool refuses
 * with the reason instead. The 403 is recorded in the audit log like any other refusal.
 */
function stepUp(deps: ToolDeps, scope: Scope): ScopeChallengeHandler {
  return async ({ authInfo, request }) => {
    if (!authInfo) return undefined;
    const { actor, tokenScopes } = callerOf(authInfo);
    if (actor.scopes.includes(scope) || !ROLE_SCOPES[actor.role].includes(scope)) return undefined;
    const params = request.params as { name?: unknown; arguments?: unknown } | undefined;
    await deps.audit.record({
      orgId: actor.orgId,
      userId: actor.userId,
      clientId: actor.clientId,
      grantId: actor.grantId,
      tool: String(params?.name ?? request.method),
      args: params?.arguments ?? {},
      outcome: "denied",
      reason: `Needs ${scope}, which this connection wasn't given; answered 403 insufficient_scope so the client can ask the person for it.`,
      rows: 0,
      ms: 0,
    });
    return {
      scopes: [scope, ...tokenScopes.filter((s) => s !== scope)] as [string, ...string[]],
      errorDescription: `This needs the ${scope} scope`,
    };
  };
}

interface ToolConfig<S extends z.ZodObject> {
  title: string;
  description: string;
  inputSchema: S;
  annotations: ToolAnnotations;
  scopeChallenge: ScopeChallengeHandler;
}

function define<S extends z.ZodObject>(
  server: McpServer,
  deps: ToolDeps,
  tool: string,
  config: ToolConfig<S>,
  run: (args: z.infer<S>, actor: Actor, ctx: ServerContext, record: RecordCall) => Promise<Done>,
): void {
  server.registerTool(tool, config, guarded(deps, tool, run) as never);
}

function guarded<A>(
  deps: ToolDeps,
  tool: string,
  run: (args: A, actor: Actor, ctx: ServerContext, record: RecordCall) => Promise<Done>,
) {
  return async (args: A, ctx: ServerContext): Promise<Result> => {
    const started = Date.now();
    const { actor, enabled, callsPerMinute } = callerOf(ctx.http?.authInfo);
    const base = {
      orgId: actor.orgId,
      userId: actor.userId,
      clientId: actor.clientId,
      grantId: actor.grantId,
      tool,
      args,
    };
    const record: RecordCall = (done, q) =>
      deps.audit.record({ ...base, ...done, ms: Date.now() - started }, q);
    const finish = async (done: Done): Promise<Result> => {
      if (!done.recorded) {
        await record({ outcome: done.outcome ?? "ok", reason: done.reason, rows: done.rows }, deps.db);
      }
      return done.result;
    };

    if (!enabled) {
      return finish(
        refused("disabled", `AI access to ${actor.orgName} is switched off by its owner. Nothing was read.`),
      );
    }
    const wait = deps.limits.take(actor.orgId, callsPerMinute);
    if (wait > 0) {
      return finish(
        refused(
          "rate_limited",
          `${actor.orgName} is limited to ${callsPerMinute} tool calls a minute. Try again in ${wait}s.`,
        ),
      );
    }
    try {
      return await finish(await run(args, actor, ctx, record));
    } catch (e) {
      if (e instanceof Refusal) return finish(refused(e.kind, e.message));
      await deps.audit.record({
        ...base,
        outcome: "error",
        reason: String(e),
        rows: 0,
        ms: Date.now() - started,
      });
      return {
        content: [{ type: "text", text: "The server hit an error; it has been logged." }],
        isError: true,
      };
    }
  };
}

function refused(outcome: Outcome, message: string): Done {
  return {
    result: { content: [{ type: "text", text: message }], isError: true },
    rows: 0,
    outcome,
    reason: message,
  };
}

function json(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 1) }] };
}

/** The form shows every field that will be written, the description in full. */
function confirmText(plan: JobPlan, actor: Actor): string {
  const who = plan.assigned_to ? `assigned to ${plan.assigned_to}` : "unassigned";
  return (
    `Create a job at ${actor.orgName}? "${plan.title}" for ${plan.customer} on ${plan.scheduled_for}, ` +
    `${plan.priority} priority, ${who}.` +
    (plan.description ? `\n\nDescription: ${plan.description}` : " No description.")
  );
}

function planDigest(plan: JobPlan): string {
  return createHash("sha256").update(JSON.stringify(plan)).digest("base64url");
}
