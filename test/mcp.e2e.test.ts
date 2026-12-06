import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Running } from "../src/serve.ts";
import { call, connectAs, startServers, type Connected } from "./helpers.ts";

let running: Running;
beforeAll(async () => {
  running = await startServers();
});
afterAll(async () => {
  await running?.close();
});

describe("the SDK client, end to end over OAuth", () => {
  let jordan: Connected;
  beforeAll(async () => {
    jordan = await connectAs(
      running,
      { email: "jordan@blake.example", org: "kestrel" },
      { elicit: "accept" },
    );
  });
  afterAll(() => jordan?.close());

  it("asked which organization, then got a token bound to it", async () => {
    const pages = jordan.browser.pages.join("\n");
    expect(pages).toContain("Which organization?");
    expect(pages).toContain("Kestrel Electric");
    expect(jordan.provider.stored?.scope).toBe("jobs:read jobs:write");
  });

  it("lists the four tools with the server's instructions", async () => {
    const { tools } = await jordan.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["create_job", "get_job", "job_summary", "search_jobs"]);
    expect(jordan.client.getInstructions()).toContain("Connected to Kestrel Electric as Jordan Blake");
  });

  it("searches only Kestrel's jobs", async () => {
    const res = await call(jordan, "search_jobs", { from: "2026-12-08", to: "2026-12-08" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.jobs.length).toBeGreaterThan(0);
    expect(res.data.jobs.every((j: { number: string }) => j.number.startsWith("KES-"))).toBe(true);
  });

  it("creates a job only after the person confirms", async () => {
    const res = await call(jordan, "create_job", {
      customer: "Harbor View Dental",
      title: "EV charger install",
      scheduled_for: "2026-12-10",
      assignee: "Omar",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.created.number).toMatch(/^KES-\d+$/);
    expect(res.data.created.assigned_to).toBe("Omar Haddad");
  });
});
