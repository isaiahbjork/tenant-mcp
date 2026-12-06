import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadSigningKey, signAccessToken } from "../src/auth/tokens.ts";
import type { Running } from "../src/serve.ts";
import { call, connectAs, signIn, startServers } from "./helpers.ts";

let running: Running;
beforeAll(async () => {
  running = await startServers();
});
afterAll(async () => {
  await running?.close();
});

/** A tools/list over plain HTTP with a bearer token, in the 2025 wire format (no envelope needed). */
async function rawList(bearer: string | undefined): Promise<Response> {
  return fetch(running.config.resource, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
}

describe("the 401 challenge and protected resource metadata", () => {
  it("answers an unauthenticated request with 401 and points at its metadata", async () => {
    const res = await rawList(undefined);
    expect(res.status).toBe(401);
    const challenge = res.headers.get("www-authenticate")!;
    expect(challenge).toMatch(/^Bearer /);
    const url = /resource_metadata="([^"]+)"/.exec(challenge)![1]!;
    expect(url).toBe(`${new URL(running.config.resource).origin}/.well-known/oauth-protected-resource/mcp`);
    const prm = await (await fetch(url)).json();
    expect(prm.resource).toBe(running.config.resource);
    expect(prm.authorization_servers).toEqual([running.config.issuer]);
  });

  it("accepts a token the server issued for it", async () => {
    const { body } = await signIn(running, { email: "maya@alder.example" });
    expect((await rawList(body.access_token)).status).toBe(200);
  });
});

describe("tokens that must not work", () => {
  const claims = { client_id: "x", scope: "jobs:read", org: "alder", gid: "g_none" };

  it("refuses a token signed for another audience, even with the right key", async () => {
    const { body } = await signIn(running, { email: "maya@alder.example" });
    const real = JSON.parse(Buffer.from(body.access_token.split(".")[1], "base64url").toString());
    const forged = await signAccessToken(running.key, {
      issuer: running.config.issuer,
      audience: "http://127.0.0.1:1/other-mcp",
      subject: "u_maya",
      seconds: 60,
      claims: { ...claims, gid: real.gid },
    });
    const res = await rawList(forged);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("issued for another resource");
  });

  it("refuses a token signed by another key", async () => {
    const other = await loadSigningKey(undefined);
    const forged = await signAccessToken(other, {
      issuer: running.config.issuer,
      audience: running.config.resource,
      subject: "u_maya",
      seconds: 60,
      claims,
    });
    expect((await rawList(forged)).status).toBe(401);
  });

  it("refuses a token whose grant was revoked, at its next use", async () => {
    const { body } = await signIn(running, { email: "maya@alder.example" });
    expect((await rawList(body.access_token)).status).toBe(200);
    await running.db.query("update grants set revoked_at = now() where user_id = 'u_maya'");
    const res = await rawList(body.access_token);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("revoked");
    // The token named a person, so the refused attempt is on Alder's record.
    const last = (await running.audit.recent({ orgId: "alder" })).at(-1)!;
    expect(last).toMatchObject({ user_id: "u_maya", tool: "tools/list", outcome: "denied" });
    expect(last.reason).toBe("The token's grant was revoked.");
  });

  it("writes at most ten refusals a minute for one connection", async () => {
    const { body } = await signIn(running, { email: "priya@alder.example" });
    await running.db.query("update grants set revoked_at = now() where user_id = 'u_priya'");
    for (let i = 0; i < 15; i++) expect((await rawList(body.access_token)).status).toBe(401);
    const rows = (await running.audit.recent({ orgId: "alder", limit: 100 })).filter(
      (e) => e.user_id === "u_priya",
    );
    expect(rows).toHaveLength(10);
  });

  it("keeps requests with no token, or a token it didn't sign, out of every organization's log", async () => {
    const before = (await running.audit.recent({ limit: 1000 })).length;
    expect((await rawList(undefined)).status).toBe(401);
    expect((await rawList("not-a-token")).status).toBe(401);
    expect((await running.audit.recent({ limit: 1000 })).length).toBe(before);
  });

  it("refuses a token after the person leaves the organization", async () => {
    await running.db.query(
      "insert into memberships (org_id, user_id, role) values ('kestrel', 'u_chris', 'bookkeeper')",
    );
    const { body } = await signIn(running, { email: "chris@pinestreet.example", org: "kestrel" });
    expect((await rawList(body.access_token)).status).toBe(200);
    await running.db.query("delete from memberships where user_id = 'u_chris' and org_id = 'kestrel'");
    expect((await rawList(body.access_token)).status).toBe(401);
    expect((await running.audit.recent({ orgId: "kestrel" })).at(-1)).toMatchObject({
      user_id: "u_chris",
      outcome: "denied",
      reason: "The user is no longer a member of this organization.",
    });
  });
});

describe("role changes apply at once", () => {
  it("cuts a demoted dispatcher's token down to what a technician may do", async () => {
    const sam = await connectAs(running, { email: "sam@alder.example" }, { elicit: "accept" });
    await running.db.query(
      "update memberships set role = 'technician' where user_id = 'u_sam' and org_id = 'alder'",
    );
    const res = await call(sam, "create_job", {
      customer: "x",
      title: "Leak",
      scheduled_for: "2026-12-09",
    });
    expect(res).toMatchObject({ ok: false });
    if (!res.ok) expect(res.error).toContain("A technician at Alder Plumbing can't create jobs");
    const list = await call(sam, "search_jobs", { limit: 50 });
    expect(list.ok && list.data.total).toBe(0);
    await sam.close();
  });
});

describe("scope step-up", () => {
  it("answers 403 insufficient_scope when a dispatcher's token lacks jobs:write", async () => {
    const sam = await connectAs(
      running,
      { email: "dana@kestrel.example", scopes: ["jobs:read"] },
      { elicit: "accept" },
    );
    sam.provider.lastUrl = undefined;
    await expect(
      sam.client.callTool({
        name: "create_job",
        arguments: { customer: "x", title: "Panel", scheduled_for: "2026-12-09" },
      }),
    ).rejects.toThrow();
    // The SDK client reacted to the 403 by starting a new authorization asking for the extra scope.
    const started = sam.provider.lastUrl as URL | undefined;
    const scope = started?.searchParams.get("scope") ?? "";
    expect(scope.split(" ")).toContain("jobs:write");
    // Recorded as a refusal; nothing ran.
    const last = (await running.audit.recent({ orgId: "kestrel" })).at(-1)!;
    expect(last).toMatchObject({
      user_id: "u_dana",
      tool: "create_job",
      outcome: "denied",
      rows_returned: 0,
    });
    expect(last.reason).toContain("403 insufficient_scope");
    await sam.close();
  });
});
