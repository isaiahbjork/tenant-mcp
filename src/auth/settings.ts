import type { Context, Hono } from "hono";
import { all, one, type Db } from "../db/index.ts";
import { esc, layout } from "./pages.ts";
import { sameSecret } from "./tokens.ts";

/**
 * The app's own "AI access" settings, where the controls a person needs live: the owner's off switch
 * for the organization, every connected client (with revoke), and the recent tool calls from the audit
 * log. Members see and revoke their own connections; owners see everyone's.
 */

export interface SettingsDeps {
  db: Db;
  readSession(c: Context): Promise<{ userId: string; csrf: string } | undefined>;
  loginPage(returnTo: string): Promise<string>;
}

interface OrgRow {
  id: string;
  name: string;
  role: string;
  enabled: boolean;
  calls_per_minute: number;
}

interface GrantRow {
  id: string;
  org_id: string;
  client_name: string;
  client_id: string;
  user_name: string;
  user_id: string;
  scopes: string[];
  created: string;
  last_used: string | null;
  /** When and why it was disconnected, for grants revoked in the last 30 days. */
  revoked: string | null;
  revoked_reason: string | null;
}

interface EventRow {
  at: string;
  user_name: string | null;
  client_id: string | null;
  tool: string;
  args: Record<string, unknown>;
  outcome: string;
  reason: string | null;
  rows_returned: number;
}

export function mountSettings(app: Hono, deps: SettingsDeps): void {
  const { db } = deps;

  app.get("/", (c) => c.redirect("/settings", 302));

  app.get("/settings", async (c) => {
    const session = await deps.readSession(c);
    if (!session) return c.html(await deps.loginPage("/settings"));
    const orgs = await all<OrgRow>(
      db,
      `select o.id, o.name, m.role, o.mcp_enabled as enabled, o.mcp_calls_per_minute as calls_per_minute
       from memberships m join orgs o on o.id = m.org_id where m.user_id = $1 order by o.name`,
      [session.userId],
    );
    const user = await one<{ name: string }>(db, "select name from users where id = $1", [session.userId]);
    const sections: string[] = [];
    for (const org of orgs) {
      const owner = org.role === "owner";
      const grants = await all<GrantRow>(
        db,
        `select g.id, g.org_id, g.client_name, g.client_id, u.name as user_name, g.user_id, g.scopes,
                to_char(g.created_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI') as created,
                (select to_char(max(a.at) at time zone 'UTC', 'YYYY-MM-DD HH24:MI') from audit_events a
                 where a.grant_id = g.id) as last_used,
                to_char(g.revoked_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI') as revoked, g.revoked_reason
         from grants g join users u on u.id = g.user_id
         where g.org_id = $1 and (g.revoked_at is null or g.revoked_at > now() - interval '30 days')
           and ($2 or g.user_id = $3)
         order by g.revoked_at is not null, g.created_at desc`,
        [org.id, owner, session.userId],
      );
      const events = owner
        ? await all<EventRow>(
            db,
            `select to_char(a.at at time zone 'UTC', 'MM-DD HH24:MI:SS') as at, u.name as user_name, a.client_id,
                    a.tool, a.args, a.outcome, a.reason, a.rows_returned
             from audit_events a left join users u on u.id = a.user_id
             where a.org_id = $1 order by a.id desc limit 12`,
            [org.id],
          )
        : [];
      sections.push(orgSection(org, grants, events, owner, session.csrf));
    }
    return c.html(
      layout(
        "AI access",
        `<div class="card"><h1>AI access</h1><p class="muted" style="margin:0">Signed in as ${esc(user?.name)}. Apps connected
through MCP act as you, in one organization, with the scopes you allowed.</p></div>${sections.join("")}`,
        "",
        true,
      ),
    );
  });

  app.post("/settings/ai-access", async (c) => {
    const session = await deps.readSession(c);
    const form = await c.req.parseBody();
    if (!session || !sameSecret(String(form.csrf ?? ""), session.csrf)) return c.text("Session expired", 403);
    const owns = await one(
      db,
      "select 1 from memberships where org_id = $1 and user_id = $2 and role = 'owner'",
      [String(form.org), session.userId],
    );
    if (!owns) return c.text("Only the organization's owner can change this.", 403);
    await db.query("update orgs set mcp_enabled = $2 where id = $1", [
      String(form.org),
      form.enabled === "true",
    ]);
    return c.redirect("/settings", 303);
  });

  app.post("/settings/revoke", async (c) => {
    const session = await deps.readSession(c);
    const form = await c.req.parseBody();
    if (!session || !sameSecret(String(form.csrf ?? ""), session.csrf)) return c.text("Session expired", 403);
    await db.query(
      `update grants g set revoked_at = now(), revoked_reason = 'revoked in settings'
       where g.id = $1 and g.revoked_at is null and (g.user_id = $2 or exists (
         select 1 from memberships m where m.org_id = g.org_id and m.user_id = $2 and m.role = 'owner'))`,
      [String(form.grant), session.userId],
    );
    return c.redirect("/settings", 303);
  });
}

function orgSection(
  org: OrgRow,
  grants: GrantRow[],
  events: EventRow[],
  owner: boolean,
  csrf: string,
): string {
  const toggle = owner
    ? `<form class="inline" method="post" action="/settings/ai-access"><input type="hidden" name="csrf" value="${esc(csrf)}">
<input type="hidden" name="org" value="${esc(org.id)}"><input type="hidden" name="enabled" value="${org.enabled ? "false" : "true"}">
<button type="submit">${org.enabled ? "Switch off" : "Switch on"}</button></form>`
    : "";
  const status = `<span class="pill ${org.enabled ? "on" : "off"}">${org.enabled ? "On" : "Off"}</span>`;
  const grantRows = grants.length
    ? `<div class="scroll"><table><tr><th>App</th>${owner ? "<th>Person</th>" : ""}<th>Scopes</th><th>Connected</th><th>Last call</th><th></th></tr>${grants
        .map(
          (
            g,
          ) => `<tr><td>${esc(g.client_name)}</td>${owner ? `<td>${esc(g.user_name)}</td>` : ""}<td>${g.scopes
            .map((s) => `<code>${esc(s)}</code>`)
            .join(" ")}</td><td>${esc(g.created)}</td><td>${esc(g.last_used ?? "never")}</td>
<td>${
            g.revoked
              ? `<span class="small muted">Disconnected ${esc(g.revoked)}: ${esc(g.revoked_reason)}</span>`
              : `<form class="inline" method="post" action="/settings/revoke"><input type="hidden" name="csrf" value="${esc(csrf)}">
<input type="hidden" name="grant" value="${esc(g.id)}"><button type="submit">Revoke</button></form>`
          }</td></tr>`,
        )
        .join("")}</table></div>`
    : `<p class="small muted" style="margin:10px 0 0">No apps connected in the last 30 days.</p>`;
  const eventRows = owner
    ? `<h2 style="margin-top:18px">Recent tool calls</h2>${
        events.length
          ? `<div class="scroll"><table><tr><th>When (UTC)</th><th>Person</th><th>Tool</th><th>Arguments</th><th>Result</th></tr>${events
              .map(
                (
                  e,
                ) => `<tr><td>${esc(e.at)}</td><td>${esc(e.user_name)}</td><td><code>${esc(e.tool)}</code></td>
<td><code>${esc(JSON.stringify(e.args))}</code></td><td class="${e.outcome === "ok" ? "outcome-ok" : "outcome-no"}">${esc(
                  e.outcome === "ok"
                    ? `ok, ${e.rows_returned} row${e.rows_returned === 1 ? "" : "s"}`
                    : e.outcome.replace("_", " "),
                )}</td></tr>`,
              )
              .join("")}</table></div>`
          : `<p class="small muted">None yet.</p>`
      }`
    : "";
  return `<div class="card"><div class="row"><div><h2>${esc(org.name)}</h2><span class="small muted">You are ${esc(
    org.role === "owner" ? "the owner" : `a ${org.role}`,
  )} · up to ${org.calls_per_minute} tool calls a minute</span></div><div>AI access ${status} ${toggle}</div></div>
${grantRows}${eventRows}</div>`;
}
