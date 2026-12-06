#!/usr/bin/env node
import { rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig, today } from "./config.ts";
import { openDb } from "./db/index.ts";
import { seed } from "./db/seed.ts";
import { AuditLog } from "./mcp/audit.ts";
import { start } from "./serve.ts";

const HELP = `tenant-mcp: a remote MCP server for a multi-tenant work-order app

  tenant-mcp serve [--audit-file audit.jsonl]   start the sign-in server and the MCP server
  tenant-mcp reset [--today YYYY-MM-DD]         delete the data folder and load fresh sample data
  tenant-mcp audit [--org kestrel] [--limit 50] print the audit log (with the server stopped)

Environment: TENANT_MCP_ISSUER (http://localhost:4100), TENANT_MCP_RESOURCE (http://localhost:4200/mcp),
TENANT_MCP_HOST (127.0.0.1), TENANT_MCP_DATA (.data), TENANT_MCP_TODAY, TENANT_MCP_TIME_ZONE,
TENANT_MCP_ACCESS_TOKEN_SECONDS (600), TENANT_MCP_REFRESH_TOKEN_DAYS (30), TENANT_MCP_CLIENTS (a JSON file
of pre-registered clients), TENANT_MCP_LOG (1: one stderr line per MCP request).`;

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      "audit-file": { type: "string" },
      today: { type: "string" },
      org: { type: "string" },
      limit: { type: "string" },
    },
  });
  const config = loadConfig();

  if (command === "serve") {
    const running = await start(config, { auditFile: values["audit-file"] });
    const c = running.config;
    console.log(`Sign-in and consent  ${c.issuer}
MCP endpoint         ${c.resource}
Data                 ${c.dataDir ?? "in memory"}, today is ${today(c)}

Connect Claude Code:
  claude mcp add --transport http work-orders ${c.resource}
then run /mcp in Claude Code and choose work-orders to sign in.
Sample accounts use the password "sample-password"; jordan@blake.example belongs to two organizations.`);
    const stop = async () => {
      await running.close();
      process.exit(0);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    return new Promise<number>(() => {});
  }

  if (command === "reset") {
    if (!config.dataDir) throw new Error("TENANT_MCP_DATA is empty; nothing to reset.");
    rmSync(config.dataDir, { recursive: true, force: true });
    const db = await openDb(join(config.dataDir, "pg"));
    const day = values.today ?? today(config);
    await seed(db, { today: day });
    await db.close();
    console.log(`Fresh sample data in ${config.dataDir}, built around ${day}.`);
    return 0;
  }

  if (command === "audit") {
    if (!config.dataDir) throw new Error("TENANT_MCP_DATA is empty; there is no saved audit log.");
    const db = await openDb(join(config.dataDir, "pg"));
    const rows = await new AuditLog(db).recent({ orgId: values.org, limit: Number(values.limit ?? 50) });
    for (const r of rows) console.log(JSON.stringify(r));
    await db.close();
    return 0;
  }

  console.log(HELP);
  return command && command !== "help" && command !== "--help" ? 1 : 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: Error) => {
    console.error(e.message);
    process.exit(1);
  },
);
