import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { OAuthMetadata } from "@modelcontextprotocol/server";
import { all, one, type Db } from "../db/index.ts";
import { ROLE_SCOPES, SCOPES, isRole, isScope, type Role, type Scope } from "../app/policy.ts";
import type { Config } from "../config.ts";
import { checkPassword } from "./passwords.ts";
import { ClientError, redirectAllowed, registerClient, resolveClient, type Client } from "./clients.ts";
import { chooseOrgPage, consentPage, errorPage, loginPage, type OrgChoice } from "./pages.ts";
import { mountSettings } from "./settings.ts";
import { pkceMatches, sameSecret, secret, sha256, signAccessToken, type SigningKey } from "./tokens.ts";

/**
 * A small OAuth 2.1 authorization server: the part the MCP SDK leaves to you. It signs people in with
 * the app's own accounts, asks which organization and which scopes, and issues tokens bound to exactly
 * one user in one organization for one resource (the MCP endpoint).
 *
 * Implemented: RFC 8414 metadata, authorization code + PKCE (S256 only), RFC 8707 resource indicators in
 * both requests, refresh token rotation with reuse detection, RFC 7009 revocation, RFC 9207 `iss` in the
 * redirect, Client ID Metadata Documents, RFC 7591 registration, and pre-registered clients.
 */

const SESSION_COOKIE = "wo_session";

/** The pages' Content-Security-Policy: no scripts, inline styles only, forms post here (and to `redirect`). */
function pageCsp(redirect?: string): string {
  return [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    `form-action 'self'${redirect ? ` ${redirect}` : ""}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join("; ");
}

export function authMetadata(config: Config): OAuthMetadata {
  const i = config.issuer;
  return {
    issuer: i,
    authorization_endpoint: `${i}/authorize`,
    token_endpoint: `${i}/token`,
    registration_endpoint: `${i}/register`,
    revocation_endpoint: `${i}/revoke`,
    jwks_uri: `${i}/jwks.json`,
    scopes_supported: [...SCOPES],
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  } as OAuthMetadata;
}

interface AuthRequest {
  client: Client;
  redirectUri: string;
  state: string | undefined;
  codeChallenge: string;
  resource: string;
  scopes: Scope[];
  /** The query parameters as received, to carry through the sign-in and consent forms. */
  params: Record<string, string>;
}

type Checked = { ok: AuthRequest } | { page: string; status: 400 } | { redirect: string };

export function createAuthServer(db: Db, config: Config, key: SigningKey): Hono {
  const app = new Hono();
  const clientOpts = { allowLoopbackMetadata: config.allowLoopbackClientMetadata };
  const origin = new URL(config.issuer).origin;

  // Forms post only from this origin. Browsers send Origin on every POST (Sec-Fetch-Site too); a POST
  // with another origin is cross-site, and one with neither didn't come from a page here.
  app.use("*", async (c, next) => {
    if (c.req.method === "POST" && !["/token", "/register", "/revoke"].includes(c.req.path)) {
      const from = c.req.header("origin");
      const sameOrigin = from ? from === origin : c.req.header("sec-fetch-site") === "same-origin";
      if (!sameOrigin) return c.html(errorPage("Request refused", "That form came from another site."), 403);
    }
    await next();
    // Pages can't be framed (clickjacking the Allow button), cached (they carry CSRF tokens) or sniffed,
    // and their forms post only here. The consent pages also allow the client's redirect, which a
    // browser checks form-action against after the post.
    if (c.res.headers.get("content-type")?.startsWith("text/html")) {
      if (!c.res.headers.has("content-security-policy"))
        c.res.headers.set("content-security-policy", pageCsp());
      c.res.headers.set("x-frame-options", "DENY");
      c.res.headers.set("x-content-type-options", "nosniff");
      c.res.headers.set("cache-control", "no-store");
    }
  });

  app.get("/.well-known/oauth-authorization-server", (c) => {
    c.header("access-control-allow-origin", "*");
    return c.json(authMetadata(config));
  });

  app.get("/jwks.json", (c) => {
    c.header("access-control-allow-origin", "*");
    c.header("cache-control", "public, max-age=300");
    return c.json({ keys: [key.publicJwk] });
  });

  // Dynamic Client Registration (RFC 7591). The 2026-07-28 MCP spec keeps it for clients that predate
  // metadata documents; public clients only, redirect URIs checked like any other.
  app.post("/register", async (c) => {
    const body = await c.req.json().catch(() => undefined);
    try {
      const client = await registerClient(db, body);
      return c.json(
        {
          client_id: client.clientId,
          client_id_issued_at: client.issuedAt,
          client_name: client.name,
          redirect_uris: client.redirectUris,
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        },
        201,
      );
    } catch (e) {
      if (e instanceof ClientError)
        return c.json({ error: "invalid_client_metadata", error_description: e.message }, 400);
      throw e;
    }
  });

  app.get("/authorize", async (c) => {
    const checked = await checkAuthRequest(c.req.query());
    if ("page" in checked) return c.html(checked.page, checked.status);
    if ("redirect" in checked) return c.redirect(checked.redirect, 302);
    const req = checked.ok;

    const session = await readSession(c);
    if (!session) {
      return c.html(
        loginPage({
          returnTo: `/authorize?${new URLSearchParams(req.params)}`,
          clientName: req.client.name,
          hints: config.sampleHints ? await sampleHints() : undefined,
        }),
      );
    }
    const orgs = await membershipsOf(session.userId);
    const user = (await one<{ name: string; email: string }>(
      db,
      "select name, email from users where id = $1",
      [session.userId],
    ))!;
    if (orgs.length === 0)
      return c.html(errorPage("No organization", "This account isn't a member of any organization."), 403);

    const wanted = c.req.query("org");
    const org = orgs.find((o) => o.id === wanted) ?? (orgs.length === 1 ? orgs[0] : undefined);
    const { org: _o, choose: _c, ...carry } = req.params;
    c.header("content-security-policy", pageCsp(new URL(req.redirectUri).origin));
    if (!org || c.req.query("choose")) {
      return c.html(chooseOrgPage({ params: carry, clientName: req.client.name, userName: user.name, orgs }));
    }
    if (!org.enabled) {
      return c.redirect(
        errorRedirect(req, "access_denied", `AI access to ${org.name} is switched off.`),
        302,
      );
    }
    return c.html(
      consentPage({
        params: { ...carry, org: org.id },
        csrf: session.csrf,
        client: req.client,
        user,
        org,
        otherOrgs: orgs.length - 1,
        requested: req.scopes,
        allowed: ROLE_SCOPES[org.role],
        redirectUri: req.redirectUri,
        accessMinutes: Math.round(config.accessTokenSeconds / 60),
        refreshDays: Math.round(config.refreshTokenSeconds / 86_400),
      }),
    );
  });

  app.post("/login", async (c) => {
    const form = await c.req.parseBody();
    const email = String(form.email ?? "")
      .trim()
      .toLowerCase();
    const returnTo = String(form.return_to ?? "");
    if (!returnTo.startsWith("/authorize?") && returnTo !== "/settings")
      return c.html(errorPage("Sign-in failed", "Start from the app."), 400);
    const user = await one<{ id: string; password_hash: string }>(
      db,
      "select id, password_hash from users where lower(email) = $1",
      [email],
    );
    const ok = user ? await checkPassword(String(form.password ?? ""), user.password_hash) : false;
    if (!user || !ok) {
      return c.html(
        loginPage({
          returnTo,
          clientName: undefined,
          error: "That email and password don't match.",
          email,
          hints: config.sampleHints ? await sampleHints() : undefined,
        }),
        401,
      );
    }
    const value = secret();
    await db.query(
      `insert into auth_sessions (id, user_id, csrf, expires_at) values ($1, $2, $3, now() + make_interval(secs => $4))`,
      [sha256(value), user.id, secret(), config.sessionSeconds],
    );
    setCookie(c, SESSION_COOKIE, value, {
      httpOnly: true,
      sameSite: "Lax",
      secure: config.issuer.startsWith("https:"),
      path: "/",
      maxAge: config.sessionSeconds,
    });
    return c.redirect(returnTo, 303);
  });

  app.post("/logout", async (c) => {
    const value = getCookie(c, SESSION_COOKIE);
    if (value) await db.query("delete from auth_sessions where id = $1", [sha256(value)]);
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.html(errorPage("Signed out", "You can close this tab."));
  });

  // The consent decision. Everything is checked again: the request, the session, CSRF, membership, role.
  app.post("/authorize", async (c) => {
    const form = Object.fromEntries(
      Object.entries(await c.req.parseBody()).map(([k, v]) => [k, String(v)]),
    ) as Record<string, string>;
    const { csrf, decision, org: orgId, ...rest } = form;
    const query = Object.fromEntries(Object.entries(rest).filter(([k]) => !k.startsWith("scope_")));
    const checked = await checkAuthRequest(query);
    if ("page" in checked) return c.html(checked.page, checked.status);
    if ("redirect" in checked) return c.redirect(checked.redirect, 302);
    const req = checked.ok;

    const session = await readSession(c);
    if (!session || !csrf || !sameSecret(csrf, session.csrf)) {
      return c.html(errorPage("Session expired", "Start the connection again from the app."), 403);
    }
    if (decision !== "allow")
      return c.redirect(errorRedirect(req, "access_denied", "The user said no."), 302);

    const org = (await membershipsOf(session.userId)).find((o) => o.id === orgId);
    if (!org) return c.html(errorPage("Not a member", "You aren't a member of that organization."), 403);
    if (!org.enabled)
      return c.redirect(
        errorRedirect(req, "access_denied", `AI access to ${org.name} is switched off.`),
        302,
      );

    const ticked = req.scopes.filter((s) => form[`scope_${s}`] === "on");
    const scopes = ticked.filter((s) => ROLE_SCOPES[org.role].includes(s));
    if (scopes.length === 0)
      return c.redirect(errorRedirect(req, "access_denied", "No scopes were allowed."), 302);

    const grantId = `g_${secret().slice(0, 20)}`;
    const code = secret();
    await db.transaction(async (tx) => {
      await tx.query(
        `insert into grants (id, user_id, org_id, client_id, client_name, scopes, resource)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [grantId, session.userId, org.id, req.client.clientId, req.client.name, scopes, req.resource],
      );
      await tx.query(
        `insert into auth_codes (code_hash, grant_id, redirect_uri, code_challenge, expires_at)
         values ($1, $2, $3, $4, now() + make_interval(secs => $5))`,
        [sha256(code), grantId, req.redirectUri, req.codeChallenge, config.authCodeSeconds],
      );
    });
    const to = new URL(req.redirectUri);
    to.searchParams.set("code", code);
    if (req.state !== undefined) to.searchParams.set("state", req.state);
    to.searchParams.set("iss", config.issuer);
    return c.redirect(to.toString(), 302);
  });

  app.post("/token", async (c) => {
    c.header("cache-control", "no-store");
    const form = Object.fromEntries(
      Object.entries(await c.req.parseBody()).map(([k, v]) => [k, String(v)]),
    ) as Record<string, string>;
    const fail = (error: string, description: string, status: 400 | 401 = 400) =>
      c.json({ error, error_description: description }, status);

    if (!form.client_id) return fail("invalid_client", "client_id is required.", 401);
    try {
      await resolveClient(db, form.client_id, clientOpts);
    } catch (e) {
      if (e instanceof ClientError) return fail("invalid_client", e.message, 401);
      throw e;
    }

    if (form.grant_type === "authorization_code") {
      const code = await one<{
        grant_id: string;
        redirect_uri: string;
        code_challenge: string;
        expired: boolean;
      }>(
        db,
        `select grant_id, redirect_uri, code_challenge, expires_at < now() as expired
         from auth_codes where code_hash = $1`,
        [sha256(form.code ?? "")],
      );
      if (!code) return fail("invalid_grant", "Unknown authorization code.");
      // Marked used in one statement that only succeeds once, so two requests racing with the same code
      // can't both get past here. A code used twice means it leaked: revoke everything issued from it
      // (RFC 6749 section 4.1.2).
      const claimed = await one(
        db,
        "update auth_codes set used_at = now() where code_hash = $1 and used_at is null returning 1",
        [sha256(form.code ?? "")],
      );
      if (!claimed) {
        await revokeGrant(code.grant_id, "authorization code reused");
        return fail("invalid_grant", "This authorization code was already used.");
      }
      if (code.expired) return fail("invalid_grant", "The authorization code expired.");
      const grant = await liveGrant(code.grant_id);
      if (!grant) return fail("invalid_grant", "The grant behind this code was revoked.");
      if (grant.client_id !== form.client_id)
        return fail("invalid_grant", "The code was issued to another client.");
      if (form.redirect_uri !== code.redirect_uri)
        return fail("invalid_grant", "redirect_uri doesn't match the request.");
      if (!pkceMatches(form.code_verifier ?? "", code.code_challenge)) {
        return fail("invalid_grant", "code_verifier doesn't match the code_challenge.");
      }
      if (form.resource !== grant.resource) {
        return fail(
          "invalid_target",
          `resource must be ${grant.resource}, the one this code was issued for.`,
        );
      }
      const problem = await grantProblem(grant);
      if (problem) return fail("invalid_grant", problem);
      return c.json(await issueTokens(grant, grant.scopes));
    }

    if (form.grant_type === "refresh_token") {
      const hash = sha256(form.refresh_token ?? "");
      const row = await one<{ grant_id: string; expired: boolean; used_at: string | null }>(
        db,
        "select grant_id, expires_at < now() as expired, used_at from refresh_tokens where token_hash = $1",
        [hash],
      );
      if (!row) return fail("invalid_grant", "Unknown refresh token.");
      if (row.used_at) {
        // Rotation: each refresh token works once. A second use means two parties hold it.
        await revokeGrant(row.grant_id, "refresh token reused");
        return fail("invalid_grant", "This refresh token was already used; the grant is now revoked.");
      }
      if (row.expired) return fail("invalid_grant", "The refresh token expired.");
      const grant = await liveGrant(row.grant_id);
      if (!grant) return fail("invalid_grant", "The grant was revoked.");
      if (grant.client_id !== form.client_id)
        return fail("invalid_grant", "The token was issued to another client.");
      if (form.resource !== undefined && form.resource !== grant.resource) {
        return fail("invalid_target", `resource must be ${grant.resource}.`);
      }
      const problem = await grantProblem(grant);
      if (problem) return fail("invalid_grant", problem);
      let scopes = grant.scopes;
      if (form.scope) {
        const asked = form.scope.split(" ").filter(Boolean);
        if (!asked.every((s) => grant.scopes.includes(s as Scope))) {
          return fail("invalid_scope", "A refresh can narrow the scopes, not add to them.");
        }
        scopes = asked as Scope[];
      }
      // Rotation, claimed in one statement: of two requests racing with the same token, one wins and the
      // other is treated as the reuse it is.
      const claimed = await one(
        db,
        "update refresh_tokens set used_at = now() where token_hash = $1 and used_at is null returning 1",
        [hash],
      );
      if (!claimed) {
        await revokeGrant(row.grant_id, "refresh token reused");
        return fail("invalid_grant", "This refresh token was already used; the grant is now revoked.");
      }
      return c.json(await issueTokens(grant, scopes));
    }

    return fail("unsupported_grant_type", "Use authorization_code or refresh_token.");
  });

  // RFC 7009. Revoking a refresh token revokes its grant, which also stops its access tokens.
  app.post("/revoke", async (c) => {
    const form = await c.req.parseBody();
    const row = await one<{ grant_id: string }>(
      db,
      "select grant_id from refresh_tokens where token_hash = $1",
      [sha256(String(form.token ?? ""))],
    );
    if (row) await revokeGrant(row.grant_id, "revoked by the client");
    return c.body(null, 200);
  });

  mountSettings(app, {
    db,
    readSession,
    loginPage: async (returnTo) =>
      loginPage({
        returnTo,
        clientName: undefined,
        hints: config.sampleHints ? await sampleHints() : undefined,
      }),
  });

  async function checkAuthRequest(q: Record<string, string>): Promise<Checked> {
    const bad = (message: string): Checked => ({ page: errorPage("Can't connect", message), status: 400 });
    if (!q.client_id) return bad("The request has no client_id.");
    let client: Client;
    try {
      client = await resolveClient(db, q.client_id, clientOpts);
    } catch (e) {
      if (e instanceof ClientError) return bad(e.message);
      throw e;
    }
    // Until the redirect URI is known good, errors are shown here, never sent anywhere.
    if (!q.redirect_uri || !redirectAllowed(client, q.redirect_uri)) {
      return bad(
        `redirect_uri ${q.redirect_uri ? `"${q.redirect_uri}" ` : ""}isn't registered for ${client.name}.`,
      );
    }
    const base = { client, redirectUri: q.redirect_uri, state: q.state };
    const toClient = (error: string, description: string): Checked => ({
      redirect: errorRedirect(base, error, description),
    });
    if (q.response_type !== "code") return toClient("unsupported_response_type", "Only response_type=code.");
    if (!q.code_challenge || q.code_challenge_method !== "S256") {
      return toClient("invalid_request", "PKCE with code_challenge_method=S256 is required.");
    }
    if (q.resource !== config.resource) {
      return toClient("invalid_target", `resource must be ${config.resource}.`);
    }
    const asked = (q.scope ?? "").split(" ").filter(Boolean);
    const unknown = asked.filter((s) => !isScope(s));
    if (unknown.length) return toClient("invalid_scope", `Unknown scope: ${unknown.join(", ")}.`);
    const scopes = (asked.length ? asked : [...SCOPES]).filter(isScope);
    return {
      ok: {
        ...base,
        codeChallenge: q.code_challenge,
        resource: q.resource,
        scopes,
        params: Object.fromEntries(Object.entries(q).filter(([k]) => k !== "csrf" && k !== "decision")),
      },
    };
  }

  function errorRedirect(
    req: { redirectUri: string; state: string | undefined },
    error: string,
    description: string,
  ): string {
    const to = new URL(req.redirectUri);
    to.searchParams.set("error", error);
    to.searchParams.set("error_description", description);
    if (req.state !== undefined) to.searchParams.set("state", req.state);
    to.searchParams.set("iss", config.issuer);
    return to.toString();
  }

  async function readSession(c: Context): Promise<{ userId: string; csrf: string } | undefined> {
    const value = getCookie(c, SESSION_COOKIE);
    if (!value) return undefined;
    const row = await one<{ user_id: string; csrf: string }>(
      db,
      "select user_id, csrf from auth_sessions where id = $1 and expires_at > now()",
      [sha256(value)],
    );
    return row ? { userId: row.user_id, csrf: row.csrf } : undefined;
  }

  async function membershipsOf(userId: string): Promise<OrgChoice[]> {
    const rows = await all<{ id: string; name: string; role: string; enabled: boolean }>(
      db,
      `select o.id, o.name, m.role, o.mcp_enabled as enabled from memberships m join orgs o on o.id = m.org_id
       where m.user_id = $1 order by o.name`,
      [userId],
    );
    return rows.filter((r) => isRole(r.role)).map((r) => ({ ...r, role: r.role as Role }));
  }

  async function sampleHints() {
    return all<{ email: string; name: string; orgs: string }>(
      db,
      `select u.email, u.name, string_agg(o.name || ' ' || m.role, ' and ' order by o.name) as orgs
       from users u join memberships m on m.user_id = u.id join orgs o on o.id = m.org_id
       where u.id in ('u_jordan', 'u_maya', 'u_lee') group by u.email, u.name order by u.name`,
    );
  }

  interface Grant {
    id: string;
    user_id: string;
    org_id: string;
    client_id: string;
    scopes: Scope[];
    resource: string;
  }

  async function liveGrant(id: string): Promise<Grant | undefined> {
    return one<Grant>(
      db,
      "select id, user_id, org_id, client_id, scopes, resource from grants where id = $1 and revoked_at is null",
      [id],
    );
  }

  /** Re-checked on every token request: the person must still be a member, and AI access still on. */
  async function grantProblem(grant: Grant): Promise<string | undefined> {
    const row = await one<{ enabled: boolean; name: string; member: boolean }>(
      db,
      `select o.mcp_enabled as enabled, o.name,
              exists (select 1 from memberships m where m.org_id = o.id and m.user_id = $2) as member
       from orgs o where o.id = $1`,
      [grant.org_id, grant.user_id],
    );
    if (!row?.member) return "The user is no longer a member of this organization.";
    if (!row.enabled) return `AI access to ${row.name} is switched off.`;
    return undefined;
  }

  async function revokeGrant(id: string, reason: string): Promise<void> {
    await db.query(
      "update grants set revoked_at = now(), revoked_reason = $2 where id = $1 and revoked_at is null",
      [id, reason],
    );
  }

  async function issueTokens(grant: Grant, scopes: Scope[]) {
    const access = await signAccessToken(key, {
      issuer: config.issuer,
      audience: grant.resource,
      subject: grant.user_id,
      seconds: config.accessTokenSeconds,
      claims: { client_id: grant.client_id, scope: scopes.join(" "), org: grant.org_id, gid: grant.id },
    });
    const refresh = secret();
    await db.query(
      `insert into refresh_tokens (token_hash, grant_id, expires_at) values ($1, $2, now() + make_interval(secs => $3))`,
      [sha256(refresh), grant.id, config.refreshTokenSeconds],
    );
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: config.accessTokenSeconds,
      refresh_token: refresh,
      scope: scopes.join(" "),
    };
  }

  return app;
}
