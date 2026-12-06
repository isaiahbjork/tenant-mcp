import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Running } from "../src/serve.ts";
import {
  authorizeUrl,
  Browser,
  pkce,
  REDIRECT,
  register,
  signIn,
  startServers,
  text,
  token,
} from "./helpers.ts";

let running: Running;
beforeAll(async () => {
  running = await startServers();
});
afterAll(async () => {
  await running?.close();
});

const get = (url: URL | string) => fetch(url, { redirect: "manual" });

describe("metadata", () => {
  it("publishes RFC 8414 metadata with S256 only, metadata documents and the iss parameter", async () => {
    const m = await (await fetch(`${running.config.issuer}/.well-known/oauth-authorization-server`)).json();
    expect(m.issuer).toBe(running.config.issuer);
    expect(m.code_challenge_methods_supported).toEqual(["S256"]);
    expect(m.client_id_metadata_document_supported).toBe(true);
    expect(m.authorization_response_iss_parameter_supported).toBe(true);
    expect(m.token_endpoint_auth_methods_supported).toEqual(["none"]);
    expect(m.scopes_supported).toEqual(["jobs:read", "jobs:write", "invoices:read"]);
  });
});

describe("/authorize refuses bad requests", () => {
  let clientId: string;
  const { challenge } = pkce();
  beforeAll(async () => {
    clientId = await register(running);
  });

  it("shows an error page, never a redirect, for an unknown client or an unregistered redirect_uri", async () => {
    const unknown = await get(authorizeUrl(running, "nobody", challenge));
    expect(unknown.status).toBe(400);
    expect(text(await unknown.text())).toContain('Unknown client_id "nobody"');
    const elsewhere = await get(
      authorizeUrl(running, clientId, challenge, { redirect_uri: "https://evil.example/cb" }),
    );
    expect(elsewhere.status).toBe(400);
    expect(elsewhere.headers.get("location")).toBeNull();
  });

  it("accepts the registered loopback redirect on any port (RFC 8252), but not another path", async () => {
    const otherPort = await get(
      authorizeUrl(running, clientId, challenge, { redirect_uri: "http://127.0.0.1:53111/callback" }),
    );
    expect(otherPort.status).toBe(200);
    const otherPath = await get(
      authorizeUrl(running, clientId, challenge, { redirect_uri: "http://127.0.0.1:9/other" }),
    );
    expect(otherPath.status).toBe(400);
  });

  it.each([
    [{ code_challenge: undefined }, "invalid_request"],
    [{ code_challenge_method: "plain" }, "invalid_request"],
    [{ resource: undefined }, "invalid_target"],
    [{ resource: "http://127.0.0.1:1/other" }, "invalid_target"],
    [{ scope: "jobs:read admin" }, "invalid_scope"],
    [{ response_type: "token" }, "unsupported_response_type"],
  ])("redirects back with an error for %j", async (extra, error) => {
    const res = await get(authorizeUrl(running, clientId, challenge, extra));
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get("location")!);
    expect(to.origin + to.pathname).toBe(REDIRECT);
    expect(to.searchParams.get("error")).toBe(error);
    expect(to.searchParams.get("state")).toBe("st");
    expect(to.searchParams.get("iss")).toBe(running.config.issuer);
  });
});

describe("consent", () => {
  it("binds the token to the organization picked, and to what the role can grant", async () => {
    const lee = await signIn(running, { email: "lee@alder.example" });
    expect(lee.status).toBe(200);
    expect(lee.body.scope).toBe("jobs:read");
    const claims = JSON.parse(Buffer.from(lee.body.access_token.split(".")[1], "base64url").toString());
    expect(claims).toMatchObject({
      sub: "u_lee",
      org: "alder",
      aud: running.config.resource,
      scope: "jobs:read",
    });
  });

  it("shows a technician which scopes the role can't grant", async () => {
    const clientId = await register(running);
    const browser = new Browser();
    await browser.consent(authorizeUrl(running, clientId, pkce().challenge), { email: "lee@alder.example" });
    const page = text(browser.pages.at(-1)!);
    expect(page).toContain("Alder Plumbing");
    expect(page).toContain("a technician can't grant this");
  });

  it("asks a person in two organizations which one", async () => {
    const res = await signIn(running, { email: "jordan@blake.example", org: "alder" });
    const claims = JSON.parse(Buffer.from(res.body.access_token.split(".")[1], "base64url").toString());
    expect(claims.org).toBe("alder");
    expect(res.body.scope).toBe("jobs:read");
  });

  it("can leave a scope unticked", async () => {
    const res = await signIn(running, { email: "maya@alder.example", scopes: ["jobs:read"] });
    expect(res.body.scope).toBe("jobs:read");
  });

  it("returns access_denied when the person says no", async () => {
    const clientId = await register(running);
    const back = await new Browser().consent(authorizeUrl(running, clientId, pkce().challenge), {
      email: "maya@alder.example",
      decision: "deny",
    });
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("code")).toBeNull();
  });

  it("refuses a consent post without the session's CSRF token, and one from another origin", async () => {
    const res = await fetch(`${running.config.issuer}/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example" },
      body: "decision=allow",
    });
    expect(res.status).toBe(403);
    const clientId = await register(running);
    const url = authorizeUrl(running, clientId, pkce().challenge);
    const form = new URLSearchParams([...url.searchParams, ["decision", "allow"], ["org", "alder"]]);
    const noCsrf = await fetch(`${running.config.issuer}/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: running.config.issuer },
      body: form,
    });
    expect(noCsrf.status).toBe(403);
    expect(text(await noCsrf.text())).toContain("Session expired");
  });

  it("refuses a form post that carries neither Origin nor Sec-Fetch-Site: same-origin", async () => {
    const login = (headers: Record<string, string>) =>
      fetch(`${running.config.issuer}/login`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
        body: new URLSearchParams({
          return_to: "/settings",
          email: "maya@alder.example",
          password: "sample-password",
        }),
      });
    expect((await login({})).status).toBe(403);
    expect((await login({ "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await login({ "sec-fetch-site": "same-origin" })).status).toBe(303);
  });

  it("serves its pages unframeable, uncached, and with forms that post only here or to the client", async () => {
    const signedIn = await fetch(`${running.config.issuer}/login`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: running.config.issuer },
      body: new URLSearchParams({
        return_to: "/settings",
        email: "maya@alder.example",
        password: "sample-password",
      }),
    });
    const cookie = signedIn.headers.getSetCookie()[0]!.split(";")[0]!;
    const consent = await fetch(authorizeUrl(running, await register(running), pkce().challenge), {
      headers: { cookie },
    });
    expect(text(await consent.text())).toContain("wants to use your Work Orders account");
    const csp = consent.headers.get("content-security-policy")!;
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain(`form-action 'self' ${new URL(REDIRECT).origin}`);
    expect(consent.headers.get("x-frame-options")).toBe("DENY");
    expect(consent.headers.get("cache-control")).toBe("no-store");
    const settings = await fetch(`${running.config.issuer}/settings`, { headers: { cookie } });
    expect(settings.headers.get("content-security-policy")).toContain("form-action 'self';");
  });
});

describe("/token", () => {
  it("rejects a wrong PKCE verifier, a wrong resource and a wrong redirect_uri", async () => {
    const clientId = await register(running);
    const cases: Array<[Record<string, string>, string]> = [
      [{ code_verifier: pkce().verifier }, "invalid_grant"],
      [{ resource: "http://127.0.0.1:1/mcp" }, "invalid_target"],
      [{ redirect_uri: "http://127.0.0.1:10/callback" }, "invalid_grant"],
    ];
    for (const [change, error] of cases) {
      const { verifier, challenge } = pkce();
      const back = await new Browser().consent(authorizeUrl(running, clientId, challenge), {
        email: "sam@alder.example",
      });
      const res = await token(running, {
        grant_type: "authorization_code",
        client_id: clientId,
        code: back.searchParams.get("code")!,
        code_verifier: verifier,
        redirect_uri: REDIRECT,
        resource: running.config.resource,
        ...change,
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe(error);
    }
  });

  it("treats a reused authorization code as stolen and revokes its grant", async () => {
    const first = await signIn(running, { email: "sam@alder.example" });
    expect(first.status).toBe(200);
    const again = await token(running, {
      grant_type: "authorization_code",
      client_id: first.clientId,
      code: first.code,
      code_verifier: first.verifier,
      redirect_uri: REDIRECT,
      resource: running.config.resource,
    });
    expect(again.body.error).toBe("invalid_grant");
    const refresh = await token(running, {
      grant_type: "refresh_token",
      client_id: first.clientId,
      refresh_token: first.body.refresh_token,
      resource: running.config.resource,
    });
    expect(refresh.body.error).toBe("invalid_grant");
  });

  it("rotates refresh tokens, and a replayed one revokes the grant", async () => {
    const first = await signIn(running, { email: "sam@alder.example" });
    const refresh = (t: string) =>
      token(running, {
        grant_type: "refresh_token",
        client_id: first.clientId,
        refresh_token: t,
        resource: running.config.resource,
      });
    const second = await refresh(first.body.refresh_token);
    expect(second.status).toBe(200);
    expect(second.body.refresh_token).not.toBe(first.body.refresh_token);
    const replay = await refresh(first.body.refresh_token);
    expect(replay.body.error).toBe("invalid_grant");
    const third = await refresh(second.body.refresh_token);
    expect(third.body.error).toBe("invalid_grant");
  });

  it("lets a refresh narrow the scopes but not widen them", async () => {
    const first = await signIn(running, { email: "maya@alder.example", scopes: ["jobs:read", "jobs:write"] });
    const wider = await token(running, {
      grant_type: "refresh_token",
      client_id: first.clientId,
      refresh_token: first.body.refresh_token,
      scope: "jobs:read invoices:read",
    });
    expect(wider.body.error).toBe("invalid_scope");
  });

  it("refuses a code issued to another client", async () => {
    const first = await signIn(running, { email: "sam@alder.example" });
    const thief = await register(running);
    const res = await token(running, {
      grant_type: "authorization_code",
      client_id: thief,
      code: first.code,
      code_verifier: first.verifier,
      redirect_uri: REDIRECT,
      resource: running.config.resource,
    });
    expect(res.body.error).toBe("invalid_grant");
  });
});

describe("client registration", () => {
  it("refuses http redirect URIs that aren't loopback, and confidential clients", async () => {
    for (const body of [
      { redirect_uris: ["http://app.example/cb"] },
      { redirect_uris: ["https://app.example/cb"], token_endpoint_auth_method: "client_secret_basic" },
    ]) {
      const res = await fetch(`${running.config.issuer}/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("invalid_client_metadata");
    }
  });

  it("warns on the consent page that a self-registered name isn't verified", async () => {
    const clientId = await register(running);
    const browser = new Browser();
    await browser.consent(authorizeUrl(running, clientId, pkce().challenge), { email: "maya@alder.example" });
    expect(text(browser.pages.at(-1)!)).toContain("This app registered itself");
  });
});

describe("client ID metadata documents", () => {
  let doc: Server;
  let base: string;
  const docs = new Map<string, unknown>();
  beforeAll(async () => {
    doc = createServer((req, res) => {
      const body = docs.get(req.url!);
      res.writeHead(body ? 200 : 404, { "content-type": "application/json", "cache-control": "max-age=0" });
      res.end(body ? JSON.stringify(body) : "");
    });
    await new Promise<void>((r) => doc.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(doc.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => doc.close(() => r())));

  it("fetches the document and shows its host on the consent page", async () => {
    const clientId = `${base}/client.json`;
    docs.set("/client.json", {
      client_id: clientId,
      client_name: "Desk Assistant",
      redirect_uris: ["http://127.0.0.1/callback"],
      token_endpoint_auth_method: "none",
    });
    const browser = new Browser();
    const back = await browser.consent(
      authorizeUrl(running, clientId, pkce().challenge, { redirect_uri: "http://127.0.0.1:61000/callback" }),
      { email: "maya@alder.example" },
    );
    expect(back.searchParams.get("code")).toBeTruthy();
    const page = text(browser.pages.at(-1)!);
    expect(page).toContain("Desk Assistant wants to use your Work Orders account");
    expect(page).toContain("Client details published at 127.0.0.1");
  });

  it("refuses a document that names a different client_id", async () => {
    const clientId = `${base}/liar.json`;
    docs.set("/liar.json", { client_id: `${base}/other.json`, redirect_uris: ["http://127.0.0.1/callback"] });
    const res = await get(
      authorizeUrl(running, clientId, pkce().challenge, { redirect_uri: "http://127.0.0.1:5/callback" }),
    );
    expect(res.status).toBe(400);
    expect(text(await res.text())).toContain("doesn't match the URL");
  });
});

describe("pre-registered clients", () => {
  it("loads them from the clients file, and shows them on consent like any other", async () => {
    const { loadPreregistered } = await import("../src/auth/clients.ts");
    const n = await loadPreregistered(
      running.db,
      JSON.stringify([{ client_id: "desk-app", client_name: "Desk app", redirect_uris: [REDIRECT] }]),
    );
    expect(n).toBe(1);
    const browser = new Browser();
    const back = await browser.consent(authorizeUrl(running, "desk-app", pkce().challenge), {
      email: "maya@alder.example",
    });
    expect(back.searchParams.get("code")).toBeTruthy();
    const consent = text(browser.pages.at(-1)!);
    expect(consent).toContain("Desk app wants to use your Work Orders account");
    expect(consent).toContain("registered by Work Orders' administrators");
    expect(consent).not.toContain("registered itself");
    await expect(
      loadPreregistered(
        running.db,
        JSON.stringify([{ client_id: "x y", client_name: "n", redirect_uris: [REDIRECT] }]),
      ),
    ).rejects.toThrow(/Bad clients file/);
  });
});
