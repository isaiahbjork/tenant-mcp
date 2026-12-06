import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Running } from "../src/serve.ts";
import { signIn, startServers, text } from "./helpers.ts";

/** The app's AI access page, driven through its own forms as each person. */
let running: Running;
beforeAll(async () => {
  running = await startServers();
});
afterAll(async () => {
  await running?.close();
});

async function session(email: string): Promise<string> {
  const res = await fetch(`${running.config.issuer}/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: running.config.issuer },
    body: new URLSearchParams({ return_to: "/settings", email, password: "sample-password" }),
  });
  return res.headers.getSetCookie()[0]!.split(";")[0]!;
}

async function page(cookie: string): Promise<{ html: string; csrf: string }> {
  const html = await (await fetch(`${running.config.issuer}/settings`, { headers: { cookie } })).text();
  return { html, csrf: /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "" };
}

async function post(cookie: string, path: string, form: Record<string, string>): Promise<Response> {
  return fetch(`${running.config.issuer}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: {
      cookie,
      origin: running.config.issuer,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(form),
  });
}

describe("AI access settings", () => {
  it("lets the owner see and revoke a connection, and keeps it listed as disconnected", async () => {
    await signIn(running, { email: "jordan@blake.example", org: "kestrel" });
    const dana = await session("dana@kestrel.example");
    const before = await page(dana);
    expect(text(before.html)).toContain("Manual client Jordan Blake jobs:read jobs:write");
    const grant = (
      await running.db.query<{ id: string }>(
        "select id from grants where user_id = 'u_jordan' and org_id = 'kestrel' and revoked_at is null",
      )
    ).rows[0]!.id;

    expect((await post(dana, "/settings/revoke", { csrf: before.csrf, grant })).status).toBe(303);
    expect(text((await page(dana)).html)).toMatch(
      /Disconnected \d{4}-\d\d-\d\d \d\d:\d\d: revoked in settings/,
    );
  });

  it("lets only the owner switch AI access off, and shows the audit log only to the owner", async () => {
    const jordan = await session("jordan@blake.example");
    const mine = await page(jordan);
    expect(mine.html).not.toContain("Recent tool calls");
    const refused = await post(jordan, "/settings/ai-access", {
      csrf: mine.csrf,
      org: "kestrel",
      enabled: "false",
    });
    expect(refused.status).toBe(403);

    const dana = await session("dana@kestrel.example");
    const owner = await page(dana);
    expect(owner.html).toContain("Recent tool calls");
    await post(dana, "/settings/ai-access", { csrf: owner.csrf, org: "kestrel", enabled: "false" });
    const { rows } = await running.db.query<{ on: boolean }>(
      "select mcp_enabled as on from orgs where id = 'kestrel'",
    );
    expect(rows[0]!.on).toBe(false);
  });

  it("refuses a change without the page's CSRF token", async () => {
    const dana = await session("dana@kestrel.example");
    expect(
      (await post(dana, "/settings/ai-access", { csrf: "x", org: "kestrel", enabled: "true" })).status,
    ).toBe(403);
  });
});
