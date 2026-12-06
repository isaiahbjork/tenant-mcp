import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";
import {
  OAuthError,
  OAuthErrorCode,
  type AuthInfo,
  type OAuthTokenVerifier,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { one, type Db } from "../db/index.ts";
import { effectiveScopes, isRole, type Actor } from "../app/policy.ts";
import type { Config } from "../config.ts";

const Claims = z.object({
  sub: z.string(),
  aud: z.union([z.string(), z.array(z.string())]),
  exp: z.number(),
  client_id: z.string(),
  scope: z.string(),
  org: z.string(),
  gid: z.string(),
});

/** What the verifier attaches to AuthInfo.extra for the tools. */
export interface Caller {
  actor: Actor;
  /** The organization's off switch, read on this request. */
  enabled: boolean;
  callsPerMinute: number;
  /** Job numbers in this organization start with it: "KES". */
  jobPrefix: string;
  /** The scopes the token carries, before the role cut them down. */
  tokenScopes: string[];
}

/**
 * A token that verified but whose person can't use it any more: the grant was revoked, or they left the
 * organization. It answers 401 like any bad token, and carries who it was for the audit log.
 */
export class RefusedCaller extends OAuthError {
  readonly caller: { orgId: string; userId: string; clientId: string; grantId: string };

  constructor(message: string, caller: RefusedCaller["caller"]) {
    super(OAuthErrorCode.InvalidToken, message);
    this.caller = caller;
  }
}

export function callerOf(auth: AuthInfo | undefined): Caller {
  const caller = auth?.extra?.caller as Caller | undefined;
  if (!caller) throw new Error("tool called without a verified caller");
  return caller;
}

/**
 * Verifies an access token the way any resource server must: signature against the issuer's published
 * keys, issuer, audience (this MCP endpoint and nothing else), expiry and token type. Then it asks the
 * database what is true right now: the grant hasn't been revoked, the person is still a member, and
 * what their role allows. The token's own claims are never the last word on access.
 */
export function tokenVerifier(db: Db, config: Config, keys?: JWTVerifyGetKey): OAuthTokenVerifier {
  const jwks = keys ?? createRemoteJWKSet(new URL(`${config.issuer}/jwks.json`));
  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      let payload: unknown;
      try {
        ({ payload } = await jwtVerify(token, jwks, {
          issuer: config.issuer,
          audience: config.resource,
          typ: "at+jwt",
          algorithms: ["ES256"],
        }));
      } catch (e) {
        throw new OAuthError(OAuthErrorCode.InvalidToken, describe(e));
      }
      const claims = Claims.safeParse(payload);
      if (!claims.success) throw new OAuthError(OAuthErrorCode.InvalidToken, "The token is missing claims.");
      const c = claims.data;

      const row = await one<{
        revoked: boolean;
        grant_user: string;
        grant_org: string;
        role: string | null;
        org_name: string;
        user_name: string;
        enabled: boolean;
        calls_per_minute: number;
        job_prefix: string;
      }>(
        db,
        `select g.revoked_at is not null as revoked, g.user_id as grant_user, g.org_id as grant_org,
                m.role, o.name as org_name, u.name as user_name, o.mcp_enabled as enabled,
                o.mcp_calls_per_minute as calls_per_minute, o.job_prefix
         from grants g join orgs o on o.id = g.org_id join users u on u.id = g.user_id
         left join memberships m on m.org_id = g.org_id and m.user_id = g.user_id
         where g.id = $1`,
        [c.gid],
      );
      if (!row || row.grant_user !== c.sub || row.grant_org !== c.org) {
        throw new OAuthError(OAuthErrorCode.InvalidToken, "The token doesn't match a grant.");
      }
      const who = { orgId: c.org, userId: c.sub, clientId: c.client_id, grantId: c.gid };
      if (row.revoked) throw new RefusedCaller("The token's grant was revoked.", who);
      if (!row.role || !isRole(row.role)) {
        throw new RefusedCaller("The user is no longer a member of this organization.", who);
      }

      const tokenScopes = c.scope.split(" ").filter(Boolean);
      const actor: Actor = {
        orgId: c.org,
        orgName: row.org_name,
        userId: c.sub,
        userName: row.user_name,
        role: row.role,
        scopes: effectiveScopes(tokenScopes, row.role),
        clientId: c.client_id,
        grantId: c.gid,
      };
      const caller: Caller = {
        actor,
        enabled: row.enabled,
        callsPerMinute: row.calls_per_minute,
        jobPrefix: row.job_prefix,
        tokenScopes,
      };
      return {
        token,
        clientId: c.client_id,
        scopes: actor.scopes,
        expiresAt: c.exp,
        resource: new URL(config.resource),
        extra: { caller },
      };
    },
  };
}

function describe(e: unknown): string {
  if (e instanceof errors.JWTExpired) return "The token expired.";
  if (e instanceof errors.JWTClaimValidationFailed) {
    if (e.claim === "aud") return "The token was issued for another resource.";
    if (e.claim === "iss") return "The token comes from another issuer.";
    return `The token's ${e.claim} claim is wrong.`;
  }
  if (e instanceof errors.JWSSignatureVerificationFailed) return "The token's signature doesn't verify.";
  return "The token couldn't be verified.";
}
