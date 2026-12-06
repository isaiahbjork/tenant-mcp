/**
 * Who may do what. Everything a tool returns or changes is decided here, from three inputs: the
 * organization the token is bound to, the person's role there (read from the database on every request,
 * so a demotion takes effect at once), and the scopes they granted the client.
 */

export const SCOPES = ["jobs:read", "jobs:write", "invoices:read"] as const;
export type Scope = (typeof SCOPES)[number];

export const SCOPE_TEXT: Record<Scope, string> = {
  "jobs:read": "See jobs, their customers and the schedule",
  "jobs:write": "Create jobs (you confirm each one)",
  "invoices:read": "See invoice amounts and what is overdue",
};

export const ROLES = ["owner", "dispatcher", "technician", "bookkeeper"] as const;
export type Role = (typeof ROLES)[number];

/** The most each role can grant a client. A token never carries more than its role allows. */
export const ROLE_SCOPES: Record<Role, readonly Scope[]> = {
  owner: ["jobs:read", "jobs:write", "invoices:read"],
  dispatcher: ["jobs:read", "jobs:write"],
  technician: ["jobs:read"],
  bookkeeper: ["jobs:read", "invoices:read"],
};

/** The caller of a tool: one person in one organization, through one client. */
export interface Actor {
  orgId: string;
  orgName: string;
  userId: string;
  userName: string;
  role: Role;
  /** The token's scopes, cut down to what the role allows today. */
  scopes: Scope[];
  clientId: string;
  grantId: string;
}

export function isScope(s: string): s is Scope {
  return (SCOPES as readonly string[]).includes(s);
}

export function isRole(s: string): s is Role {
  return (ROLES as readonly string[]).includes(s);
}

/** The scopes a token may actually use: what was granted, intersected with what the role allows now. */
export function effectiveScopes(granted: readonly string[], role: Role): Scope[] {
  return ROLE_SCOPES[role].filter((s) => granted.includes(s));
}

export function has(actor: Actor, scope: Scope): boolean {
  return actor.scopes.includes(scope);
}

/** Technicians see only the jobs assigned to them. */
export function seesOnlyOwnJobs(actor: Actor): boolean {
  return actor.role === "technician";
}

export function canCreateJobs(actor: Actor): boolean {
  return has(actor, "jobs:write") && (actor.role === "owner" || actor.role === "dispatcher");
}

/** Invoice amounts need both the scope and a role that handles money. */
export function seesInvoices(actor: Actor): boolean {
  return has(actor, "invoices:read") && (actor.role === "owner" || actor.role === "bookkeeper");
}

/** Customer email is for the office; the crew gets the phone number and address. */
export function seesCustomerEmail(actor: Actor): boolean {
  return actor.role !== "technician";
}

/** Internal notes: the office, and the technician assigned to that job. */
export function seesInternalNotes(actor: Actor, assignedTo: string | null): boolean {
  if (actor.role === "owner" || actor.role === "dispatcher") return true;
  return actor.role === "technician" && assignedTo === actor.userId;
}
