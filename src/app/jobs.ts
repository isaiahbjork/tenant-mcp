import { all, one, withTenant, type Db, type Tx } from "../db/index.ts";
import {
  ROLE_SCOPES,
  canCreateJobs,
  seesCustomerEmail,
  seesInternalNotes,
  seesInvoices,
  seesOnlyOwnJobs,
  type Actor,
} from "./policy.ts";

/**
 * The work-order queries behind the tools. Every function takes the Actor first and runs inside
 * withTenant, so each query is filtered by organization twice: by the `org_id = $1` it writes, and by
 * row-level security if it didn't. What comes back is shaped here, field by field, from the policy.
 */

export const STATUSES = ["scheduled", "in_progress", "completed", "cancelled"] as const;
export type Status = (typeof STATUSES)[number];
export const PRIORITIES = ["low", "normal", "urgent"] as const;
export type Priority = (typeof PRIORITIES)[number];

/** A refusal the caller should see as it is: a permission it lacks, or input that doesn't fit. */
export class Refusal extends Error {
  override name = "Refusal";
  readonly kind: "denied" | "invalid";
  constructor(kind: "denied" | "invalid", message: string) {
    super(message);
    this.kind = kind;
  }
}

export interface JobRow {
  number: string;
  title: string;
  customer: string;
  status: Status;
  priority: Priority;
  scheduled_for: string;
  assigned_to: string | null;
}

export interface SearchInput {
  query?: string | undefined;
  status?: Status[] | undefined;
  from?: string | undefined;
  to?: string | undefined;
  /** "me", "unassigned", or part of a person's name. */
  assignee?: string | undefined;
  priority?: Priority | undefined;
  limit?: number | undefined;
}

export interface SearchResult {
  jobs: JobRow[];
  /** How many matched, before the limit. */
  total: number;
  scope: string;
}

const JOB_COLUMNS = `j.number, j.title, c.name as customer, j.status, j.priority,
  to_char(j.scheduled_for, 'YYYY-MM-DD') as scheduled_for, u.name as assigned_to`;

export async function searchJobs(db: Db, actor: Actor, input: SearchInput): Promise<SearchResult> {
  const where = ["j.org_id = $1"];
  const params: unknown[] = [actor.orgId];
  const add = (sql: string, value: unknown) => {
    params.push(value);
    where.push(sql.replaceAll("?", `$${params.length}`));
  };

  if (seesOnlyOwnJobs(actor)) add("j.assigned_to = ?", actor.userId);
  if (input.query?.trim()) {
    add(
      "(j.number ilike ? or j.title ilike ? or c.name ilike ? or c.address ilike ?)",
      `%${like(input.query.trim())}%`,
    );
  }
  if (input.status?.length) add("j.status = any(?)", input.status);
  if (input.from) add("j.scheduled_for >= ?", isoDate(input.from, "from"));
  if (input.to) add("j.scheduled_for <= ?", isoDate(input.to, "to"));
  if (input.priority) add("j.priority = ?", input.priority);
  if (input.assignee) {
    const a = input.assignee.trim().toLowerCase();
    if (a === "me") add("j.assigned_to = ?", actor.userId);
    else if (a === "unassigned") where.push("j.assigned_to is null");
    else add("u.name ilike ?", `%${like(input.assignee.trim())}%`);
  }
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);

  return withTenant(db, actor.orgId, async (tx) => {
    const from = `from jobs j join customers c on c.org_id = j.org_id and c.id = j.customer_id
                  left join users u on u.id = j.assigned_to
                  where ${where.join(" and ")}`;
    const jobs = await all<JobRow>(
      tx,
      `select ${JOB_COLUMNS} ${from} order by j.scheduled_for, j.number limit ${limit}`,
      params,
    );
    const total = (await one<{ n: number }>(tx, `select count(*)::int as n ${from}`, params))?.n ?? 0;
    return { jobs, total, scope: scopeLine(actor) };
  });
}

export interface JobDetail extends JobRow {
  description: string;
  customer_phone: string;
  customer_address: string;
  customer_email?: string;
  internal_notes?: string;
  created_by: string;
  created_via: "app" | "mcp";
  invoice?: {
    number: string;
    amount: string;
    status: string;
    issued_on: string | null;
    due_on: string | null;
    paid_on: string | null;
    days_overdue: number;
  } | null;
  /** Fields left out for this caller, and why, so the answer can say so instead of guessing. */
  withheld: string[];
}

export async function getJob(db: Db, actor: Actor, number: string, today: string): Promise<JobDetail> {
  const wanted = number.trim().toUpperCase();
  return withTenant(db, actor.orgId, async (tx) => {
    const row = await one<
      JobRow & {
        description: string;
        customer_phone: string;
        customer_address: string;
        customer_email: string;
        internal_notes: string;
        assigned_id: string | null;
        created_by: string;
        created_via: "app" | "mcp";
        job_id: string;
      }
    >(
      tx,
      `select ${JOB_COLUMNS}, j.id as job_id, j.description, j.internal_notes, j.assigned_to as assigned_id,
              c.phone as customer_phone, c.address as customer_address, c.email as customer_email,
              cb.name as created_by, j.created_via
       from jobs j join customers c on c.org_id = j.org_id and c.id = j.customer_id
       left join users u on u.id = j.assigned_to
       left join users cb on cb.id = j.created_by
       where j.org_id = $1 and upper(j.number) = $2`,
      [actor.orgId, wanted],
    );
    // Another organization's job and a job that doesn't exist get the same answer.
    if (!row || (seesOnlyOwnJobs(actor) && row.assigned_id !== actor.userId)) {
      throw new Refusal(
        "invalid",
        seesOnlyOwnJobs(actor)
          ? `No job ${wanted} assigned to you at ${actor.orgName}.`
          : `No job ${wanted} at ${actor.orgName}.`,
      );
    }

    const withheld: string[] = [];
    const detail: JobDetail = {
      number: row.number,
      title: row.title,
      customer: row.customer,
      status: row.status,
      priority: row.priority,
      scheduled_for: row.scheduled_for,
      assigned_to: row.assigned_to,
      description: row.description,
      customer_phone: row.customer_phone,
      customer_address: row.customer_address,
      created_by: row.created_by,
      created_via: row.created_via,
      withheld,
    };
    if (seesCustomerEmail(actor)) detail.customer_email = row.customer_email;
    else withheld.push("customer email (office roles only)");
    if (seesInternalNotes(actor, row.assigned_id)) detail.internal_notes = row.internal_notes;
    else withheld.push("internal notes (office roles and the assigned technician only)");

    if (seesInvoices(actor)) {
      const inv = await one<{
        number: string;
        amount_cents: number;
        status: string;
        issued_on: string | null;
        due_on: string | null;
        paid_on: string | null;
      }>(
        tx,
        `select number, amount_cents, status, to_char(issued_on, 'YYYY-MM-DD') as issued_on,
                to_char(due_on, 'YYYY-MM-DD') as due_on, to_char(paid_on, 'YYYY-MM-DD') as paid_on
         from invoices where org_id = $1 and job_id = $2 and status <> 'void'`,
        [actor.orgId, row.job_id],
      );
      detail.invoice = inv
        ? {
            number: inv.number,
            amount: dollars(inv.amount_cents),
            status: inv.status,
            issued_on: inv.issued_on,
            due_on: inv.due_on,
            paid_on: inv.paid_on,
            days_overdue:
              inv.status === "sent" && inv.due_on && inv.due_on < today ? daysBetween(inv.due_on, today) : 0,
          }
        : null;
    } else {
      withheld.push(invoiceReason(actor));
    }
    return detail;
  });
}

export interface Summary {
  organization: string;
  period: { from: string; to: string };
  scope: string;
  jobs_by_status: Record<string, number>;
  by_technician: Array<{ technician: string; scheduled: number; in_progress: number; completed: number }>;
  unassigned_upcoming: number;
  urgent_open: string[];
  invoices?: {
    invoiced_in_period: string;
    collected_in_period: string;
    outstanding: string;
    overdue: string;
    overdue_count: number;
    oldest_overdue: { number: string; customer: string; amount: string; days_overdue: number } | null;
  };
  withheld: string[];
}

export async function jobSummary(
  db: Db,
  actor: Actor,
  range: { from: string; to: string },
  today: string,
): Promise<Summary> {
  const from = isoDate(range.from, "from");
  const to = isoDate(range.to, "to");
  if (from > to) throw new Refusal("invalid", `The period starts (${from}) after it ends (${to}).`);
  const own = seesOnlyOwnJobs(actor);
  const mine = own ? "and j.assigned_to = $4" : "";
  const params = own ? [actor.orgId, from, to, actor.userId] : [actor.orgId, from, to];

  return withTenant(db, actor.orgId, async (tx) => {
    const statusRows = await all<{ status: string; n: number }>(
      tx,
      `select status, count(*)::int as n from jobs j
       where j.org_id = $1 and j.scheduled_for between $2 and $3 ${mine} group by status`,
      params,
    );
    const techRows = await all<{
      technician: string;
      scheduled: number;
      in_progress: number;
      completed: number;
    }>(
      tx,
      `select u.name as technician,
              count(*) filter (where j.status = 'scheduled')::int as scheduled,
              count(*) filter (where j.status = 'in_progress')::int as in_progress,
              count(*) filter (where j.status = 'completed')::int as completed
       from jobs j join users u on u.id = j.assigned_to
       where j.org_id = $1 and j.scheduled_for between $2 and $3 ${mine}
       group by u.name order by u.name`,
      params,
    );
    const unassigned = own
      ? 0
      : ((
          await one<{ n: number }>(
            tx,
            `select count(*)::int as n from jobs j where j.org_id = $1 and j.assigned_to is null
             and j.status = 'scheduled' and j.scheduled_for >= $2`,
            [actor.orgId, today],
          )
        )?.n ?? 0);
    const urgent = await all<{ number: string }>(
      tx,
      `select j.number from jobs j where j.org_id = $1 and j.priority = 'urgent'
       and j.status in ('scheduled', 'in_progress') and j.scheduled_for between $2 and $3 ${mine}
       order by j.scheduled_for, j.number`,
      params,
    );

    const summary: Summary = {
      organization: actor.orgName,
      period: { from, to },
      scope: scopeLine(actor),
      jobs_by_status: Object.fromEntries(statusRows.map((r) => [r.status, r.n])),
      by_technician: techRows,
      unassigned_upcoming: unassigned,
      urgent_open: urgent.map((r) => r.number),
      withheld: [],
    };

    if (seesInvoices(actor)) {
      const money = await one<{
        invoiced: number;
        collected: number;
        outstanding: number;
        overdue: number;
        overdue_count: number;
      }>(
        tx,
        `select coalesce(sum(amount_cents) filter (where issued_on between $2 and $3), 0)::int as invoiced,
                coalesce(sum(amount_cents) filter (where paid_on between $2 and $3), 0)::int as collected,
                coalesce(sum(amount_cents) filter (where status = 'sent'), 0)::int as outstanding,
                coalesce(sum(amount_cents) filter (where status = 'sent' and due_on < $4), 0)::int as overdue,
                count(*) filter (where status = 'sent' and due_on < $4)::int as overdue_count
         from invoices where org_id = $1`,
        [actor.orgId, from, to, today],
      );
      const oldest = await one<{ number: string; customer: string; amount_cents: number; due_on: string }>(
        tx,
        `select i.number, c.name as customer, i.amount_cents, to_char(i.due_on, 'YYYY-MM-DD') as due_on
         from invoices i join jobs j on j.org_id = i.org_id and j.id = i.job_id
         join customers c on c.org_id = j.org_id and c.id = j.customer_id
         where i.org_id = $1 and i.status = 'sent' and i.due_on < $2
         order by i.due_on, i.number limit 1`,
        [actor.orgId, today],
      );
      summary.invoices = {
        invoiced_in_period: dollars(money?.invoiced ?? 0),
        collected_in_period: dollars(money?.collected ?? 0),
        outstanding: dollars(money?.outstanding ?? 0),
        overdue: dollars(money?.overdue ?? 0),
        overdue_count: money?.overdue_count ?? 0,
        oldest_overdue: oldest
          ? {
              number: oldest.number,
              customer: oldest.customer,
              amount: dollars(oldest.amount_cents),
              days_overdue: daysBetween(oldest.due_on, today),
            }
          : null,
      };
    } else {
      summary.withheld.push(invoiceReason(actor));
    }
    return summary;
  });
}

export interface JobPlan {
  customer_id: string;
  customer: string;
  title: string;
  description: string;
  scheduled_for: string;
  priority: Priority;
  assigned_id: string | null;
  assigned_to: string | null;
}

export interface CreateInput {
  customer: string;
  title: string;
  scheduled_for: string;
  priority?: Priority | undefined;
  assignee?: string | undefined;
  description?: string | undefined;
}

/** Checks a new job and resolves its customer and assignee. Nothing is written. */
export async function planJob(db: Db, actor: Actor, input: CreateInput, today: string): Promise<JobPlan> {
  if (!canCreateJobs(actor)) {
    throw new Refusal(
      "denied",
      ROLE_SCOPES[actor.role].includes("jobs:write")
        ? "Creating jobs needs the jobs:write scope, which this connection wasn't granted."
        : `A ${actor.role} at ${actor.orgName} can't create jobs; owners and dispatchers can.`,
    );
  }
  const date = isoDate(input.scheduled_for, "scheduled_for");
  if (date < today) throw new Refusal("invalid", `${date} is in the past (today is ${today}).`);
  if (date > addYears(today, 1)) throw new Refusal("invalid", `${date} is more than a year out.`);
  const title = input.title.trim();
  if (!title) throw new Refusal("invalid", "A job needs a title.");

  return withTenant(db, actor.orgId, async (tx) => {
    const customer = await findOne(
      tx,
      "customer",
      input.customer,
      `select id, name from customers where org_id = $1 and name ilike $2 order by name limit 6`,
      actor,
    );
    let assignee: { id: string; name: string } | undefined;
    if (input.assignee?.trim()) {
      assignee = await findOne(
        tx,
        "person",
        input.assignee,
        `select u.id, u.name from memberships m join users u on u.id = m.user_id
         where m.org_id = $1 and u.name ilike $2 order by u.name limit 6`,
        actor,
      );
    }
    return {
      customer_id: customer.id,
      customer: customer.name,
      title,
      description: input.description?.trim() ?? "",
      scheduled_for: date,
      priority: input.priority ?? "normal",
      assigned_id: assignee?.id ?? null,
      assigned_to: assignee?.name ?? null,
    };
  });
}

/**
 * Writes a planned job. Called only after the person confirmed it. `alsoInTransaction` runs before the
 * commit (the audit row), so the job and its record are written together or not at all.
 */
export async function insertJob(
  db: Db,
  actor: Actor,
  plan: JobPlan,
  alsoInTransaction: (tx: Tx) => Promise<void>,
): Promise<JobRow> {
  if (!canCreateJobs(actor)) throw new Refusal("denied", "This connection can't create jobs.");
  return withTenant(db, actor.orgId, async (tx) => {
    const next = await one<{ number: string }>(
      tx,
      `select o.job_prefix || '-' || (coalesce(max(split_part(j.number, '-', 2)::int), 1000) + 1) as number
       from orgs o left join jobs j on j.org_id = o.id where o.id = $1 group by o.job_prefix`,
      [actor.orgId],
    );
    await tx.query(
      `insert into jobs (org_id, number, customer_id, title, description, status, priority, scheduled_for,
                         assigned_to, created_by, created_via)
       values ($1, $2, $3, $4, $5, 'scheduled', $6, $7, $8, $9, 'mcp')`,
      [
        actor.orgId,
        next!.number,
        plan.customer_id,
        plan.title,
        plan.description,
        plan.priority,
        plan.scheduled_for,
        plan.assigned_id,
        actor.userId,
      ],
    );
    await alsoInTransaction(tx);
    return {
      number: next!.number,
      title: plan.title,
      customer: plan.customer,
      status: "scheduled",
      priority: plan.priority,
      scheduled_for: plan.scheduled_for,
      assigned_to: plan.assigned_to,
    };
  });
}

async function findOne(
  tx: Tx,
  what: string,
  name: string,
  sql: string,
  actor: Actor,
): Promise<{ id: string; name: string }> {
  const wanted = name.trim();
  const exact = await all<{ id: string; name: string }>(tx, sql, [actor.orgId, like(wanted)]);
  if (exact.length === 1) return exact[0]!;
  const close = exact.length
    ? exact
    : await all<{ id: string; name: string }>(tx, sql, [actor.orgId, `%${like(wanted)}%`]);
  if (close.length === 1) return close[0]!;
  if (close.length === 0) throw new Refusal("invalid", `No ${what} named "${wanted}" at ${actor.orgName}.`);
  throw new Refusal(
    "invalid",
    `"${wanted}" matches more than one ${what}: ${close
      .slice(0, 5)
      .map((c) => c.name)
      .join(", ")}. Use the full name.`,
  );
}

function invoiceReason(actor: Actor): string {
  if (actor.role !== "owner" && actor.role !== "bookkeeper")
    return `invoices (a ${actor.role} can't see invoice amounts)`;
  return "invoices (this connection wasn't granted invoices:read)";
}

function scopeLine(actor: Actor): string {
  return seesOnlyOwnJobs(actor)
    ? `${actor.orgName}, jobs assigned to ${actor.userName}`
    : `${actor.orgName}, all jobs`;
}

function like(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export function isoDate(value: string, field: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new Refusal("invalid", `${field} must be a date written YYYY-MM-DD, not "${value}".`);
  }
  return value;
}

export function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function addYears(iso: string, years: number): string {
  return `${Number(iso.slice(0, 4)) + years}${iso.slice(4)}`;
}

export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

export function dollars(cents: number): string {
  return `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
