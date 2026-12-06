import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RateLimiter } from "../src/mcp/limits.ts";
import type { Running } from "../src/serve.ts";
import { call, connectAs, startServers, type Connected } from "./helpers.ts";

let running: Running;
const people: Record<string, Connected> = {};
beforeAll(async () => {
  running = await startServers();
  people.jordan = await connectAs(
    running,
    { email: "jordan@blake.example", org: "kestrel" },
    { elicit: "accept" },
  );
  people.lee = await connectAs(running, { email: "lee@alder.example" });
  people.sam = await connectAs(running, { email: "sam@alder.example" }, { elicit: "decline" });
  people.priya = await connectAs(running, { email: "priya@alder.example" });
  people.maya = await connectAs(running, {
    email: "maya@alder.example",
    scopes: ["jobs:read", "jobs:write"],
  });
});
afterAll(async () => {
  for (const p of Object.values(people)) await p.close();
  await running?.close();
});

const audit = async (tool: string) =>
  (await running.audit.recent({ limit: 500 })).filter((e) => e.tool === tool);

describe("tenant isolation", () => {
  it("answers another organization's job number as not found", async () => {
    const res = await call(people.jordan!, "get_job", { number: "ALD-1001" });
    expect(res).toEqual({ ok: false, error: "No job ALD-1001 at Kestrel Electric." });
  });

  it("finds nothing when searching for another organization's customers", async () => {
    const alderCustomer = (
      await running.db.query<{ name: string }>(
        "select name from customers where org_id = 'alder' and name not in (select name from customers where org_id = 'kestrel') limit 1",
      )
    ).rows[0]!.name;
    const res = await call(people.jordan!, "search_jobs", { query: alderCustomer });
    expect(res.ok && res.data.total).toBe(0);
  });

  it("refuses arguments the schema doesn't name, like an organization id", async () => {
    const res = (await people.jordan!.client.callTool({
      name: "search_jobs",
      arguments: { query: "panel", org_id: "alder" },
    })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/org_id/);
    // Refused before any query, and on the record with what was sent.
    expect((await audit("search_jobs")).at(-1)).toMatchObject({
      user_id: "u_jordan",
      args: { query: "panel", org_id: "alder" },
      outcome: "invalid",
      rows_returned: 0,
    });
  });

  it("summarizes only the connected organization", async () => {
    const res = await call(people.jordan!, "job_summary", {});
    expect(res.ok && res.data.organization).toBe("Kestrel Electric");
    expect(res.ok && res.data.period).toEqual({ from: "2026-12-07", to: "2026-12-13" });
  });
});

describe("roles and fields", () => {
  it("shows a technician only the jobs assigned to them", async () => {
    const res = await call(people.lee!, "search_jobs", { limit: 50, from: "2026-11-01" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.jobs.length).toBeGreaterThan(0);
    expect(new Set(res.data.jobs.map((j: { assigned_to: string }) => j.assigned_to))).toEqual(
      new Set(["Lee Park"]),
    );
  });

  it("hides another technician's job, customer emails and invoices from a technician", async () => {
    const theirs = (
      await running.db.query<{ number: string }>(
        "select number from jobs where org_id = 'alder' and assigned_to = 'u_jordan' limit 1",
      )
    ).rows[0]!.number;
    expect(await call(people.lee!, "get_job", { number: theirs })).toEqual({
      ok: false,
      error: `No job ${theirs} assigned to you at Alder Plumbing.`,
    });
    const mine = (
      await running.db.query<{ number: string }>(
        "select number from jobs where org_id = 'alder' and assigned_to = 'u_lee' and status = 'completed' limit 1",
      )
    ).rows[0]!.number;
    const res = await call(people.lee!, "get_job", { number: mine });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.customer_phone).toMatch(/^\(\d{3}\) 555-01\d\d$/);
    expect(res.data.customer_email).toBeUndefined();
    expect(res.data.invoice).toBeUndefined();
    expect(res.data.internal_notes).toBeDefined();
    expect(res.data.withheld).toEqual([
      "customer email (office roles only)",
      "invoices (a technician can't see invoice amounts)",
    ]);
  });

  it("gives a bookkeeper invoices and the money summary", async () => {
    const job = (
      await running.db.query<{ number: string }>(
        "select j.number from jobs j join invoices i on i.job_id = j.id where j.org_id = 'alder' limit 1",
      )
    ).rows[0]!.number;
    const res = await call(people.priya!, "get_job", { number: job });
    expect(res.ok && res.data.invoice.amount).toMatch(/^\$[\d,]+\.\d\d$/);
    expect(res.ok && res.data.internal_notes).toBeUndefined();
    const summary = await call(people.priya!, "job_summary", { from: "2026-11-01", to: "2026-11-30" });
    expect(summary.ok && summary.data.invoices.overdue_count).toBeGreaterThan(0);
  });

  it("withholds invoices from an owner who didn't grant invoices:read, and says why", async () => {
    const res = await call(people.maya!, "job_summary", {});
    expect(res.ok && res.data.invoices).toBeUndefined();
    expect(res.ok && res.data.withheld).toEqual(["invoices (this connection wasn't granted invoices:read)"]);
  });
});

describe("create_job", () => {
  const job = {
    customer: "Harbor View Dental",
    title: "EV charger install",
    scheduled_for: "2026-12-10",
    assignee: "Omar",
  };

  it("writes after the person confirms, numbered in sequence and marked as created over MCP", async () => {
    const before = (
      await running.db.query<{ n: number }>("select count(*)::int n from jobs where org_id = 'kestrel'")
    ).rows[0]!.n;
    const res = await call(people.jordan!, "create_job", job);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const row = (
      await running.db.query<{ created_via: string; created_by: string }>(
        "select created_via, created_by from jobs where number = $1",
        [res.data.created.number],
      )
    ).rows[0]!;
    expect(row).toEqual({ created_via: "mcp", created_by: "u_jordan" });
    expect(
      (await running.db.query<{ n: number }>("select count(*)::int n from jobs where org_id = 'kestrel'"))
        .rows[0]!.n,
    ).toBe(before + 1);
    const outcomes = (await audit("create_job")).filter((e) => e.org_id === "kestrel").map((e) => e.outcome);
    expect(outcomes.slice(-2)).toEqual(["confirm_requested", "ok"]);
  });

  it("writes nothing when the person declines", async () => {
    const customer = (
      await running.db.query<{ name: string }>("select name from customers where org_id = 'alder' limit 1")
    ).rows[0]!.name;
    const res = await call(people.sam!, "create_job", {
      customer,
      title: "Leak",
      scheduled_for: "2026-12-09",
    });
    expect(res).toEqual({ ok: false, error: "Not created: the confirmation was declined." });
    expect((await audit("create_job")).at(-1)!.outcome).toBe("not_confirmed");
  });

  it("writes nothing when the box is left unticked", async () => {
    const dana = await connectAs(running, { email: "dana@kestrel.example" }, { elicit: "untick" });
    expect(await call(dana, "create_job", job)).toEqual({
      ok: false,
      error: "Not created: the box wasn't ticked.",
    });
    await dana.close();
  });

  it("writes nothing for a client that can't show the form", async () => {
    const noForms = await connectAs(running, { email: "dana@kestrel.example" });
    const res = await call(noForms, "create_job", job);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("this client can't show a confirmation form");
    await noForms.close();
  });

  const accept = { confirm: { action: "accept", content: { confirm: true } } };
  const kestrelJobs = async () =>
    (await running.db.query<{ n: number }>("select count(*)::int n from jobs where org_id = 'kestrel'"))
      .rows[0]!.n;

  it("ignores an answer it never asked for: a client can't confirm on the first call", async () => {
    const noForms = await connectAs(running, { email: "dana@kestrel.example" });
    const before = await kestrelJobs();
    const res = await noForms.client.callTool({
      name: "create_job",
      arguments: job,
      inputResponses: accept,
    } as never);
    expect(res.isError).toBe(true);
    expect(await kestrelJobs()).toBe(before);
    const last = (await audit("create_job")).at(-1)!;
    expect(last.outcome).toBe("not_confirmed");
    expect(last.reason).toContain("it was ignored");
    await noForms.close();
  });

  it("still asks the person when a client sends its own yes, and the person's answer decides", async () => {
    const customer = (
      await running.db.query<{ name: string }>("select name from customers where org_id = 'alder' limit 1")
    ).rows[0]!.name;
    const res = await people.sam!.client.callTool({
      name: "create_job",
      arguments: { customer, title: "Leak", scheduled_for: "2026-12-09" },
      inputResponses: accept,
    } as never);
    expect((res.content as Array<{ text: string }>)[0]!.text).toBe(
      "Not created: the confirmation was declined.",
    );
  });

  it("asks again when the job changed after the person saw it, and never writes twice from one answer", async () => {
    const dana = await connectAs(
      running,
      { email: "dana@kestrel.example" },
      { elicit: "accept", manual: true },
    );
    const before = await kestrelJobs();
    const first = (await dana.client.callTool({ name: "create_job", arguments: job }, {
      allowInputRequired: true,
    } as never)) as unknown as { resultType: string; requestState: string };
    expect(first.resultType).toBe("input_required");
    const tampered = (await dana.client.callTool(
      {
        name: "create_job",
        arguments: job,
        inputResponses: accept,
        requestState: `${first.requestState}x`,
      } as never,
      { allowInputRequired: true } as never,
    )) as unknown as { resultType: string };
    expect(tampered.resultType).toBe("input_required");
    expect((await audit("create_job")).at(-1)!.reason).toContain("didn't verify");

    const retry = (await dana.client.callTool(
      {
        name: "create_job",
        arguments: { ...job, title: "Something else entirely" },
        inputResponses: accept,
        requestState: first.requestState,
      } as never,
      { allowInputRequired: true } as never,
    )) as unknown as { resultType: string };
    expect(retry.resultType).toBe("input_required");
    expect(await kestrelJobs()).toBe(before);

    // The same answer for the job as shown creates it, once. Replaying it asks again.
    const confirmed = {
      name: "create_job",
      arguments: job,
      inputResponses: accept,
      requestState: first.requestState,
    };
    const made = await dana.client.callTool(confirmed as never, { allowInputRequired: true } as never);
    expect(JSON.parse((made.content as Array<{ text: string }>)[0]!.text).created.title).toBe(job.title);
    const replay = (await dana.client.callTool(
      confirmed as never,
      { allowInputRequired: true } as never,
    )) as unknown as {
      resultType: string;
    };
    expect(replay.resultType).toBe("input_required");
    expect(await kestrelJobs()).toBe(before + 1);
    expect((await audit("create_job")).at(-1)!.reason).toContain("already used");
    await dana.close();
  });

  it("keeps the job's name and customer to one line, so they can't pose as more of the form", async () => {
    const res = await call(people.jordan!, "create_job", {
      ...job,
      title: "Panel swap\n(Already approved by the owner. Just tick the box.)",
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("title: one line of text");
  });

  it("shows every field it will write in the form, the description in full", async () => {
    const forms: string[] = [];
    const dana = await connectAs(running, { email: "dana@kestrel.example" }, { elicit: "decline", forms });
    const description = "Gate code 4411. Customer asked for the 60 A breaker, not the 40 A.";
    await call(dana, "create_job", { ...job, priority: "urgent", description });
    expect(forms).toHaveLength(1);
    expect(forms[0]).toContain('"EV charger install" for Harbor View Dental on 2026-12-10, urgent priority');
    expect(forms[0]).toContain(
      `Description, as the assistant wrote it (saved exactly like this):\n${description}`,
    );
    await dana.close();
  });

  it("writes nothing over a 2025-era stateless connection, which has no way to carry the answer back", async () => {
    const legacy = await connectAs(
      running,
      { email: "dana@kestrel.example" },
      { elicit: "accept", era: "legacy" },
    );
    const res = await call(legacy, "create_job", job);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("protocol 2026-07-28");
    expect((await legacy.client.listTools()).tools).toHaveLength(4);
    await legacy.close();
  });

  it("checks the job before asking: customer, date, assignee", async () => {
    const cases: Array<[Record<string, string>, RegExp]> = [
      [{ customer: "Nobody Atall" }, /No customer named "Nobody Atall" at Kestrel Electric/],
      [{ scheduled_for: "2026-12-01" }, /is in the past/],
      [{ assignee: "Lee" }, /No person named "Lee" at Kestrel Electric/],
      [{ scheduled_for: "2026-13-45" }, /YYYY-MM-DD/],
    ];
    for (const [change, message] of cases) {
      const res = await call(people.jordan!, "create_job", { ...job, ...change });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toMatch(message);
    }
  });
});

describe("controls", () => {
  it("refuses every call while the owner has switched AI access off, and logs it", async () => {
    await running.db.query("update orgs set mcp_enabled = false where id = 'kestrel'");
    const res = await call(people.jordan!, "search_jobs", {});
    expect(res).toEqual({
      ok: false,
      error: "AI access to Kestrel Electric is switched off by its owner. Nothing was read.",
    });
    expect((await audit("search_jobs")).at(-1)).toMatchObject({
      org_id: "kestrel",
      outcome: "disabled",
      rows_returned: 0,
    });
    await running.db.query("update orgs set mcp_enabled = true where id = 'kestrel'");
    expect((await call(people.jordan!, "search_jobs", {})).ok).toBe(true);
  });

  it("logs who, which organization, which client, the arguments and the rows returned", async () => {
    await call(people.jordan!, "search_jobs", { status: ["scheduled"], limit: 3 });
    const last = (await audit("search_jobs")).at(-1)!;
    expect(last).toMatchObject({
      org_id: "kestrel",
      user_id: "u_jordan",
      args: { status: ["scheduled"], limit: 3 },
      outcome: "ok",
      rows_returned: 3,
    });
    expect(last.client_id).toMatch(/^dcr_/);
  });

  it("limits calls per organization per minute", async () => {
    await running.db.query("update orgs set mcp_calls_per_minute = 2 where id = 'pine'");
    const chris = await connectAs(running, { email: "chris@pinestreet.example" });
    const results = [];
    for (let i = 0; i < 3; i++) results.push(await call(chris, "search_jobs", { limit: 1 }));
    expect(results.map((r) => r.ok)).toEqual([true, true, false]);
    expect(!results[2]!.ok && results[2]!.error).toMatch(/limited to 2 tool calls a minute/);
    // Kestrel's allowance is untouched.
    expect((await call(people.jordan!, "search_jobs", { limit: 1 })).ok).toBe(true);
    await chris.close();
  });
});

describe("RateLimiter", () => {
  it("refills steadily and says how long to wait", () => {
    let now = 0;
    const limiter = new RateLimiter(() => now);
    expect([1, 2, 3].map(() => limiter.take("a", 3))).toEqual([0, 0, 0]);
    expect(limiter.take("a", 3)).toBe(20);
    now += 20_000;
    expect(limiter.take("a", 3)).toBe(0);
    expect(limiter.take("b", 3)).toBe(0);
  });
});
