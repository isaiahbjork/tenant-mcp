# preflight's tenant probe, copied

`api/probe.ts`, `api/target.ts`, `findings.ts`, `guard.ts`, `redact.ts` and `rules.ts` are copied unchanged from
[isaiahbjork/preflight](https://github.com/isaiahbjork/preflight) at commit `fb5b753` (MIT, same author).
`config.ts` and `api/openapi.ts` hold the two small pieces of preflight's files that those import.

The probe talks to an app only through its `TenantTarget` interface. preflight implements it over HTTP
from an OpenAPI file; [`../mcp-target.ts`](../mcp-target.ts) implements it over MCP tool calls, so the same
cross-tenant checks run against this server: tenant B creates canary jobs through `create_job`, then
tenant A, a signed-out caller and a technician try to reach them through `get_job` and `search_jobs`.
