import { appendFileSync } from "node:fs";
import { all, type Db, type Queryable } from "../db/index.ts";
import { RateLimiter } from "./limits.ts";

export type Outcome =
  | "ok"
  | "denied"
  | "invalid"
  | "confirm_requested"
  | "not_confirmed"
  | "rate_limited"
  | "disabled"
  | "error";

export interface AuditEvent {
  orgId: string | undefined;
  userId: string | undefined;
  clientId: string | undefined;
  grantId: string | undefined;
  tool: string;
  args: unknown;
  outcome: Outcome;
  reason?: string | undefined;
  rows: number;
  ms: number;
}

export interface AuditRow {
  at: string;
  org_id: string | null;
  user_id: string | null;
  client_id: string | null;
  tool: string;
  args: unknown;
  outcome: Outcome;
  reason: string | null;
  rows_returned: number;
  ms: number;
}

/**
 * Every tool call lands here, allowed or refused: who, which organization, through which client, the
 * tool and its arguments, what happened, how many rows went back and how long it took. Requests the
 * token check refuses are recorded too when the token names a person (a revoked grant, a removed member,
 * a missing scope). Written as the service, outside the tenant's transaction, so a failed call is still
 * recorded; a created job's row is the exception, written in the job's own transaction (`insert`).
 * Optionally mirrored to a JSONL file (the recorded session uses that).
 */
export class AuditLog {
  private readonly db: Db;
  private readonly file: string | undefined;
  private readonly refusals = new RateLimiter();

  constructor(db: Db, file?: string) {
    this.db = db;
    this.file = file;
  }

  /**
   * A refusal before any tool ran (a revoked grant's 401, a step-up 403). At most ten a minute per
   * connection are written, so a client retrying a dead token can't flood the log.
   */
  async recordRefusal(e: AuditEvent): Promise<void> {
    if (this.refusals.take(e.grantId ?? "-", 10) > 0) return;
    await this.record(e);
  }

  /** Writes the row and mirrors it to the file. */
  async record(e: AuditEvent): Promise<void> {
    await this.insert(e, this.db);
    this.mirror(e);
  }

  /** Writes the row through `q`, which may be a transaction; call `mirror` once it has committed. */
  async insert(e: AuditEvent, q: Queryable): Promise<void> {
    await q.query(
      `insert into audit_events (org_id, user_id, client_id, grant_id, tool, args, outcome, reason, rows_returned, ms)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        e.orgId,
        e.userId,
        e.clientId,
        e.grantId,
        e.tool,
        JSON.stringify(e.args ?? {}),
        e.outcome,
        e.reason,
        e.rows,
        e.ms,
      ],
    );
  }

  mirror(e: AuditEvent): void {
    if (!this.file) return;
    appendFileSync(
      this.file,
      `${JSON.stringify({
        at: new Date().toISOString(),
        org: e.orgId,
        user: e.userId,
        client: e.clientId,
        tool: e.tool,
        args: e.args,
        outcome: e.outcome,
        ...(e.reason ? { reason: e.reason } : {}),
        rows: e.rows,
        ms: e.ms,
      })}\n`,
    );
  }

  async recent(opts: { orgId?: string | undefined; limit?: number }): Promise<AuditRow[]> {
    const rows = await all<AuditRow>(
      this.db,
      `select to_char(at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at, org_id, user_id, client_id, tool,
              args, outcome, reason, rows_returned, ms
       from audit_events where ($1::text is null or org_id = $1) order by id desc limit $2`,
      [opts.orgId ?? null, opts.limit ?? 50],
    );
    return rows.reverse();
  }
}
