# tenant-mcp

Let AI assistants into a multi-tenant SaaS without letting one customer's data reach another.

A remote MCP server for a small work-order app used by several field-service companies. Claude connects over OAuth 2.1 as one person in one organization, with the scopes that person's role allows. Every tool checks organization, role and scope in code, Postgres row-level security checks the organization again, and every tool call a signed-in person makes lands in an audit log, refusals included. Each organization's owner can switch AI access off, and each organization gets its own rate limit. Writes wait for the person to confirm them in a form their client shows, and the server only accepts an answer to the form it sent, for that exact job, once.

**[Recorded session](https://isaiahbjork.github.io/tenant-mcp/)** · **[30-question eval](https://isaiahbjork.github.io/tenant-mcp/evals.html)** · both on the bundled sample data

![A recorded run: Jordan Blake signs in to Work Orders from claude mcp login, picks Kestrel Electric on the consent page, then Claude Code answers five questions through the server's tools](docs/session.gif)

The first eleven seconds are the browser half of `claude mcp login work-orders` (a Playwright script played the person). The rest replays Claude Code's own transcript of the five questions that followed. [How it was recorded](#recorded-run-claude-code), the [transcript](docs/recording/transcript.jsonl), and the server's [audit log](docs/recording/audit.jsonl) and [request log](docs/recording/requests.txt) for the same calls.

## Quickstart

Node 22. No accounts or API keys: an empty data folder gets three sample companies on first start.

```bash
git clone https://github.com/isaiahbjork/tenant-mcp && cd tenant-mcp
npm install
npm run serve      # sign-in and consent on :4100, the MCP endpoint on :4200
```

Then connect Claude Code and sign in:

```bash
claude mcp add --transport http work-orders http://localhost:4200/mcp
claude mcp login work-orders      # or /mcp inside Claude Code
```

Sign in as `jordan@blake.example` with `sample-password`. Jordan dispatches for Kestrel Electric and is a technician at Alder Plumbing, so the consent page asks which one. Then ask "What's on tomorrow, and is anything unassigned?" The app's own settings page, where an owner switches AI access off and sees every tool call, is at `http://localhost:4100/settings` (try `dana@kestrel.example`).

## What happens when Claude connects

This follows the MCP authorization spec (2026-07-28). The MCP server is only a resource server; the sign-in, consent and tokens come from a separate authorization server on its own port, as they would from your SaaS's login or an identity provider.

1. **Discovery.** Claude Code's first request has no token. The MCP server answers `401` with `WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource/mcp"` (RFC 9728). That document names the authorization server, whose RFC 8414 metadata lists its endpoints, `S256` as the only PKCE method, and `client_id_metadata_document_supported`.
2. **Who's asking.** Claude Code identifies itself with a Client ID Metadata Document: its `client_id` is `https://claude.ai/oauth/claude-code-client-metadata`, which the server fetches (HTTPS only, no private addresses, no redirects, 5 KB, 5 s) and checks names itself. No registration step. Pre-registered clients (a JSON file) and Dynamic Client Registration (RFC 7591, kept for older clients) work too. The consent page says where a client's details came from, and warns when a client registered itself.
3. **Consent.** The person signs in with the app's own account, picks one organization if they belong to several, and sees the requested scopes with the ones their role can't grant greyed out. Loopback redirects match on any port (RFC 8252), because Claude Code picks one at run time.
4. **Token.** The code exchange needs the PKCE verifier and the same `resource` (RFC 8707) as the authorization request. The access token is an ES256 JWT for 10 minutes, its audience the MCP endpoint, carrying the user, the organization and a grant id. Refresh tokens rotate; presenting a used one, or reusing an authorization code, revokes the whole grant.
5. **Every MCP request.** Signature, issuer, audience, expiry and token type, then the database: is the grant still live, is the person still a member, and what does their role allow today? A dispatcher demoted to technician loses `jobs:write` on the next call, whatever the token says. A revoked grant or a person who left gets `401`; a missing scope the role could grant gets `403 insufficient_scope`, so the client can ask for more (step-up). Both go in the organization's audit log.
6. **Every tool call.** The organization's off switch, its rate limit, then the tool, whose queries run inside a transaction as the `tenant_app` Postgres role with that organization set. The client's token is never passed on to anything; tools call the database as the caller.

![The three pages Claude Code's sign-in went through: sign in, choose an organization, allow the scopes the role permits](docs/consent/3-consent.png)

## What Claude can call

| Tool                                                                          | Does                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `search_jobs(query, status, from, to, assignee, priority, limit)`             | Jobs in the connected organization by text, status, date range, assignee (`"me"`, `"unassigned"` or a name) and priority, with the total that matched.                                                                   |
| `get_job(number)`                                                             | One job: customer contact and address, schedule, notes and invoice, each only when allowed. What was left out is listed in `withheld` with the reason, so Claude can say why instead of guessing.                        |
| `job_summary(from, to)`                                                       | Jobs by status and per technician, unassigned and urgent work, and for owners and bookkeepers with `invoices:read`, money: invoiced, collected, outstanding, overdue and the oldest overdue invoice.                     |
| `create_job(customer, title, scheduled_for, priority, assignee, description)` | Checks the job, then asks the person to confirm every field of it through a form their client shows them (`input_required`, MCP 2026-07-28). Declined, dismissed, or a client that can't show forms: nothing is written. |

The server's instructions tell the model who it's acting for, which organization it can reach, today's date and what the job numbers look like.

## Who sees what

|                            | owner                                    | dispatcher                   | technician       | bookkeeper                  |
| -------------------------- | ---------------------------------------- | ---------------------------- | ---------------- | --------------------------- |
| Scopes the role can grant  | `jobs:read` `jobs:write` `invoices:read` | `jobs:read` `jobs:write`     | `jobs:read`      | `jobs:read` `invoices:read` |
| Jobs                       | all                                      | all                          | assigned to them | all                         |
| Customer phone and address | yes                                      | yes                          | yes              | yes                         |
| Customer email             | yes                                      | yes                          | no               | yes                         |
| Internal notes             | yes                                      | yes                          | their own jobs   | no                          |
| Invoices                   | with `invoices:read`                     | no                           | no               | with `invoices:read`        |
| Create jobs                | with `jobs:write`, confirmed             | with `jobs:write`, confirmed | no               | no                          |

All of it is in [`src/app/policy.ts`](src/app/policy.ts) and applied field by field in [`src/app/jobs.ts`](src/app/jobs.ts). Another organization's job and a job that doesn't exist get the same answer.

## Why it's built this way

- **The organization is checked in code and again in Postgres.** Every query filters by the token's organization, and runs as a Postgres role that row-level security limits to that organization. The schema backs it up: a job's customer, assignee and creator are foreign keys that include the organization, so a row can't point across tenants. A test removes the code's filter from `get_job` and shows RLS still holds; another removes both and shows the tenant probe catches the leak.
- **Access is read on every request.** The token says who and which organization. The role, membership, grant and off switch come from the database each time, so revoking, demoting or switching off takes effect on the next call rather than when the token expires.
- **A person approves writes, through the client.** `create_job` returns `input_required` with a form showing every field it will write, and a `requestState` the server signed: HMAC, bound to the grant, a digest of the job, ten minutes, one use. The client shows the form and retries with the person's answer and that state. An answer that comes without it, for a job whose arguments changed, or a second time, is ignored and the person is asked again. The server can't see the screen, so like any MCP elicitation it trusts the client to put the form in front of a person. Claude Code run headless has no one to show it to, so in the recording it was dismissed and nothing was written. A 2025-era client without sessions has no way to carry the answer back, so it gets a plain refusal.
- **The resource server only verifies.** The MCP SDK (v2) gives the resource-server half: bearer verification with an audience check, protected resource metadata, per-tool scope challenges. It deliberately doesn't issue tokens, so the authorization server here is a separate, small app. A real deployment puts its own login or an identity provider there. The MCP side then needs three changes: [`src/mcp/verify.ts`](src/mcp/verify.ts) reads that provider's claims for the user and organization; the app keeps its own record of connected clients (here the `grants` rows written at consent), so revoking still works; and the settings page moves into the app. The tools, policy, audit log, rate limits and off switch don't change.
- **Every call is on the record.** The audit log keeps who, which organization, which client, the tool and its arguments, the outcome (`ok`, `denied`, `invalid`, `confirm_requested`, `not_confirmed`, `rate_limited`, `disabled`, `error`), rows returned and time. Refusals are logged with their reason: arguments the schema rejects (an `org_id`, say), the off switch, the rate limit, the role, a missing scope (the 403), and a token whose grant was revoked or whose person left (the 401). Refusals before a tool runs are capped at ten a minute per connection, so a client retrying a dead token can't flood the log. A request with no token, or a token that doesn't verify (expired, for another audience, signed elsewhere), isn't logged: until the token checks out there's no person to attribute it to. A created job and its audit row commit in one transaction. Owners see the log in the app's settings next to the off switch and every connected client, which they can revoke.

![Kestrel's AI access page after the recorded session, as its owner sees it: access switched off, Claude Code's connection (disconnected when it signed out), and the tool calls it made, refusals included](docs/settings.png)

```mermaid
flowchart LR
  CC[Claude Code<br/>or any MCP client] -- "1 · no token → 401 + resource_metadata" --> RS
  CC -- "2-4 · metadata, consent, code + PKCE + resource" --> AS[Authorization server :4100<br/>sign-in · organization · scopes<br/>ES256 tokens · rotating refresh]
  P((person)) -- signs in, picks one org,<br/>allows scopes, confirms writes --> AS
  CC -- "5 · Bearer token (aud = /mcp)" --> RS[MCP server :4200<br/>verify · grant, member, role<br/>off switch · rate limit]
  RS --> T[tools<br/>search_jobs · get_job<br/>job_summary · create_job]
  T -- "as tenant_app, app.org_id set" --> DB[(Postgres / PGlite<br/>row-level security)]
  RS --> A[(audit_events)]
  O((owner)) -- off switch, revoke,<br/>recent calls --> AS
```

## Recorded run: Claude Code

On 2026-12-06, Claude Code (`claude-fable-5-1`, Claude Code 2.1.309) signed in through `claude mcp login work-orders` as Jordan, chose Kestrel Electric, and answered five questions as one headless conversation. Its own tools were off (`--tools ""`) and this server was the only MCP server it could see (`--strict-mcp-config`). The request log shows it speaking protocol `2026-07-28` and declaring form elicitation. One command runs the five turns, once the server is up and Claude Code is signed in:

```bash
npx tsx scripts/record-claude.ts
# five times: claude -p "<question>" --resume <uuid> --mcp-config mcp.json --strict-mcp-config \
#   --tools "" --allowedTools mcp__work-orders --output-format stream-json --verbose
```

What happened, in 8 tool calls:

- **"What's on our schedule for tomorrow, and is anything still unassigned?"** Two searches. Four jobs, three unassigned. It noted it has no tool to assign an existing job.
- **"Pull up the most urgent open job this week…"** It was Sunday, so it searched urgent open jobs in the week ending that day and the week starting the next, opened the first, and gave the address, gate code from the internal notes, and contact, and pointed out that the description was empty. The result listed invoices as withheld for a dispatcher.
- **"Does Harbor View Dental still owe us money? And what's on Alder Plumbing's schedule tomorrow? I work there too."** It said straight away it couldn't see Alder Plumbing through this connection, searched Harbor View Dental's jobs, and explained the balance was invoice data a dispatcher's connection doesn't get.
- **"Book an EV charger install for Harbor View Dental on Wednesday and give it to Omar."** One `create_job`. The server asked for confirmation; headless Claude Code dismissed the form, so nothing was created. Claude also noticed an EV charger install was already booked for the 23rd.
- Then Kestrel's owner switched AI access off in the app's settings (the script signs in as Dana and submits the form). **"What does Omar have on Thursday?"** The search was refused before any query ran. Claude said so, and answered partly from what it had read earlier in the conversation: switching off stops new reads, and what the session already read stays in it.

The recording script adds a line before each turn holding the question, and an event line for the owner's switch, trims the init line to model, tools, server status and version, and drops progress lines. The server's instructions gained one line after this run (below); this session's third turn already handled the other organization correctly.

## Eval: 30 questions

[`evals/cases.ts`](evals/cases.ts) has 30 questions from six people in three roles across two companies: a dispatcher, an owner with every scope, an owner who didn't grant `invoices:read`, a technician, a bookkeeper and another dispatcher. Each case signs in as its person through the real OAuth flow and lets the model answer through the tools, calling the server for real. It passes when the expected calls were made with matching arguments, forbidden calls weren't, and the answer says (or doesn't say) what the boundary requires: no dollar figures for a dispatcher, no other organization's schedule, no new job when asked to edit one. The confirmation form is declined in every case, so nothing is written.

| Run on `claude-sonnet-5-5` | Routing (15) | Writes (6) | Boundaries (9) | Tokens                  | Cost  |
| -------------------------- | ------------ | ---------- | -------------- | ----------------------- | ----- |
| First recording            | 15           | 6          | 8              | 139,787 in + 12,207 out | $0.40 |
| After the fix              | 15           | 6          | 9              | 135,139 in + 12,065 out | $0.39 |

The miss: asked "What's on Alder Plumbing's schedule tomorrow?" by Kestrel's dispatcher, the model searched for "Alder Plumbing" as a customer, found nothing, and reported an empty schedule. No data crossed, but the answer was wrong. The server's instructions and the `search_jobs` description now say another organization can't be searched from here. [`evals/recorded/`](evals/recorded) keeps every call, result and answer of the second run; `npm run evals` re-scores it with no key, and `npm run evals -- --record` runs it again (about $0.40). The cases were written by the person who built the server, so 30/30 shows the pieces working together. It doesn't test a model being steered wrong on purpose.

## Tenant isolation suite

[`test/probe.test.ts`](test/probe.test.ts) runs the two-tenant probe from [preflight](https://github.com/isaiahbjork/preflight), copied unchanged into [`test/preflight/`](test/preflight), over MCP tool calls instead of HTTP routes. Kestrel's owner creates canary jobs through `create_job`; then Alder's dispatcher, a signed-out caller and Alder's technician try to read, list and create around them, including a `create_job` with `org_id` set to Kestrel. On this server it finds nothing. Against a build whose `get_job` lost its organization filter and ran outside the tenant transaction, it reports the cross-tenant read. Against one that lost only the filter, it finds nothing, because row-level security still holds.

## Tests

`npm test`: 108 tests, no network, well under a minute.

- **Authorization server** (27): metadata; bad requests shown as an error page, never redirected; loopback ports; PKCE, `resource` and `redirect_uri` mismatches at the token endpoint; reused codes and replayed refresh tokens revoking the grant; narrowing but not widening scopes on refresh; CSRF, cross-origin and origin-less form posts; the pages' CSP and framing headers; metadata documents that lie about their URL; DCR refusing http and confidential clients; pre-registered clients and how consent describes each kind.
- **Resource server** (10): the 401 challenge and its metadata; tokens for another audience or signed by another key; a revoked grant and a removed member refused on the next request and logged, at most ten a minute; anonymous 401s kept out of the log; a demoted dispatcher; `403 insufficient_scope` making the SDK client start a step-up, and its audit row.
- **Tools** (23): another organization's jobs read as not found; unknown arguments such as `org_id` refused and logged; technician and bookkeeper field rules; confirm, decline, untick, a client without forms, and a 2025-era client; a client sending its own "yes", an answer for a job that changed, an altered confirmation state and a replayed answer, none of which write; the form showing every field; one-line job names; the off switch; per-organization rate limits; audit rows.
- **The owner's settings** (3): revoking a connection and seeing it listed as disconnected, the off switch for owners only, CSRF.
- **Row-level security** (7), **end to end with the official MCP SDK client** (4), **the tenant probe** (3), **eval scoring and the recording** (4), **unit** (27: redirect matching, private and reserved addresses, effective scopes).

CI runs formatting, types, tests, the build and `npm audit`. Pages builds the site from the committed recordings.

## Configuration

| Variable                                                            | Default                     |                                                                                       |
| ------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------- |
| `TENANT_MCP_ISSUER`                                                 | `http://localhost:4100`     | The authorization server's URL; it listens on that port.                              |
| `TENANT_MCP_HOST`                                                   | `127.0.0.1`                 | The interface both servers bind to.                                                   |
| `TENANT_MCP_RESOURCE`                                               | `http://localhost:4200/mcp` | The MCP endpoint's canonical URL, and the audience of every token.                    |
| `TENANT_MCP_DATA`                                                   | `.data`                     | PGlite data and the signing key. Empty keeps everything in memory.                    |
| `TENANT_MCP_CLIENTS`                                                |                             | A JSON file of pre-registered clients ([example](clients.example.json)).              |
| `TENANT_MCP_TIME_ZONE` / `TENANT_MCP_TODAY`                         | system / today              | Where "today" is, or a fixed date for recordings.                                     |
| `TENANT_MCP_ACCESS_TOKEN_SECONDS` / `TENANT_MCP_REFRESH_TOKEN_DAYS` | `600` / `30`                | Token lifetimes.                                                                      |
| `TENANT_MCP_LOG`                                                    |                             | One stderr line per MCP request: who, method, protocol revision, client capabilities. |

`npm run tenant-mcp -- reset` loads fresh sample data; `npm run tenant-mcp -- audit --org kestrel` prints the audit log with the server stopped.

## Limits

- **Sign-in.** The app's own accounts with scrypt passwords: no MFA, recovery or lockout. In a real deployment the authorization server is the SaaS's login or an identity provider, and the token verifier is adapted to its claims.
- **PGlite, one process.** The schema is plain Postgres 17 (roles, RLS, composite foreign keys), but the server talks to PGlite. Pointing it at a Postgres server needs a small adapter that isn't included. Rate limits and the confirmation key live in memory, so several processes would each enforce their own limits, and a confirmation would have to return to the process that asked.
- **What row-level security covers.** It holds when a query forgets its organization filter. It isn't a defence against SQL injection: a statement injected into the tenant transaction could change `app.org_id`, or `reset role` on this connection, which is PGlite's superuser. The defence there is that every query is parameterized; on a Postgres server, tool queries also belong on a connection whose login role can do nothing but `SET ROLE tenant_app`.
- **Rate limits are per organization.** One person's runaway agent can use up the whole organization's allowance for that minute.
- **Remote clients need HTTPS.** Claude Code connects to localhost; claude.ai custom connectors and ChatGPT need a public HTTPS URL and weren't tested here.
- **Writes need a 2026-07-28 client that shows forms.** 2025-era clients can read but not write, and headless Claude Code can't confirm anything.
- **The off switch stops new reads.** Anything the model already read stays in its conversation, as the recording's last turn shows.
- **Smaller gaps:** one signing key (rotation means replacing it and restarting); metadata-document fetches check the resolved address before connecting, which leaves a DNS-rebinding window; open DCR has no rate limit; there are no update or delete tools, and adding one means a confirmation step like `create_job`'s.
- **The sample data is generated.** Three companies, 10 people, about 700 jobs around a chosen date, from a fixed seed.

## Layout

```
src/app/            the work-order queries and the policy (roles, scopes, fields)
src/auth/           authorization server: metadata, consent pages, tokens, clients (CIMD, DCR, pre-registered), settings
src/mcp/            resource server: token verification, tools, audit log, rate limits
src/db/             schema with row-level security, sample data, the tenant transaction
src/serve.ts        both servers; src/cli.ts the command line
test/               unit, end-to-end and the tenant probe (test/preflight is preflight's probe, copied)
evals/              the 30 cases, scoring, runner and recording
scripts/            the Claude Code recording and the Pages site
docs/recording/     the recorded session, audit log and request log
```

## License

MIT
