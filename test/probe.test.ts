import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "../src/app/policy.ts";
import type { Db } from "../src/db/index.ts";
import type { Running } from "../src/serve.ts";
import { McpTarget } from "./mcp-target.ts";
import { probeTenants } from "./preflight/api/probe.ts";
import { Guard } from "./preflight/guard.ts";
import { startServers } from "./helpers.ts";

/**
 * preflight's two-tenant probe, run against the MCP server. Then the same probe against two broken
 * builds, so a clean result means something: one with both locks removed (it must find the leak) and one
 * with only the code's org filter removed (row-level security must still hold).
 */

type Flaw = "none" | "no-locks" | "no-code-filter";
const state = vi.hoisted(() => ({ flaw: "none" as Flaw }));

vi.mock("../src/app/jobs.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/app/jobs.ts")>();
  const { withTenant } = await import("../src/db/index.ts");
  // get_job with the org filter left out of its SQL, as a hurried change might.
  const unfiltered = async (q: Pick<Db, "query">, number: string) =>
    (
      await q.query<Record<string, unknown>>(
        `select j.number, j.title, c.name as customer, j.status from jobs j
         join customers c on c.id = j.customer_id where upper(j.number) = $1`,
        [number.toUpperCase()],
      )
    ).rows[0];
  return {
    ...real,
    getJob: async (db: Db, actor: Actor, number: string, today: string) => {
      if (state.flaw === "none") return real.getJob(db, actor, number, today);
      const row =
        state.flaw === "no-locks"
          ? await unfiltered(db, number)
          : await withTenant(db, actor.orgId, (tx) => unfiltered(tx, number));
      if (!row) throw new real.Refusal("invalid", `No job ${number} at ${actor.orgName}.`);
      return { ...row, withheld: [] };
    },
  };
});

const identities = {
  a: { email: "sam@alder.example", tenant: "alder" },
  b: { email: "dana@kestrel.example", tenant: "kestrel" },
  a_readonly: { email: "lee@alder.example", tenant: "alder" },
};

let running: Running;
let target: McpTarget;
beforeEach(async () => {
  running = await startServers();
  target = new McpTarget(running, identities);
});
afterEach(async () => {
  state.flaw = "none";
  await target.close();
  await running.close();
});

async function probe() {
  const guard = new Guard({ allow_hosts: [], max_requests: 200, requests_per_second: 20 });
  return probeTenants(target, { guard, tenantField: "org_id", readonlyMember: true });
}

describe("preflight's tenant probe over MCP", () => {
  it("finds nothing: no cross-tenant read, signed-out read, tenant-field write or technician write", async () => {
    const result = await probe();
    expect(result.findings).toEqual([]);
    const jobs = result.coverage.find((c) => c.target === "jobs")!;
    expect(jobs.skipped).toBeUndefined();
    expect(jobs.checks).toEqual([
      "canary created by each tenant",
      "signed-out read",
      "read and list as tenant A",
      "swept for B's credentials and records",
      "create as A with org_id set to B's tenant",
      "writes as a read-only member",
    ]);
    expect(result.callers?.join(" ")).toMatch(/read-only member/);
  });

  it("catches a get_job that lost both its org filter and row-level security", async () => {
    state.flaw = "no-locks";
    const result = await probe();
    expect(result.findings.map((f) => f.rule)).toContain("api/cross-tenant-read");
  });

  it("stays clean when only the code's org filter is lost: row-level security holds", async () => {
    state.flaw = "no-code-filter";
    const result = await probe();
    expect(result.findings).toEqual([]);
  });
});
