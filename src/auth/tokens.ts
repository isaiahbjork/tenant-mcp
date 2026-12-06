import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exportJWK, generateKeyPair, importJWK, SignJWT, type JWK } from "jose";

/** The access token's claims, beyond the registered ones (iss, sub, aud, exp, iat, jti). */
export interface AccessClaims {
  client_id: string;
  scope: string;
  /** The organization this token is bound to. */
  org: string;
  /** The grant it came from: revoking the grant stops the token at its next use. */
  gid: string;
}

export interface SigningKey {
  kid: string;
  privateKey: CryptoKey;
  publicJwk: JWK;
}

/**
 * One ES256 key pair. Kept in the data folder so tokens survive a restart; generated in memory when there
 * is no folder (tests). Rotation would publish two keys in the JWKS; with one issuer and 10-minute tokens,
 * replacing the file and restarting is enough here.
 */
export async function loadSigningKey(dataDir: string | undefined): Promise<SigningKey> {
  const file = dataDir ? join(dataDir, "signing-key.json") : undefined;
  if (file && existsSync(file)) {
    const jwk = JSON.parse(readFileSync(file, "utf8")) as JWK;
    const { d: _d, ...publicJwk } = jwk;
    return { kid: jwk.kid!, privateKey: (await importJWK(jwk, "ES256")) as CryptoKey, publicJwk };
  }
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const kid = randomBytes(8).toString("hex");
  const publicJwk = { ...(await exportJWK(publicKey)), kid, alg: "ES256", use: "sig" };
  if (file) {
    mkdirSync(dataDir!, { recursive: true });
    writeFileSync(file, JSON.stringify({ ...(await exportJWK(privateKey)), kid, alg: "ES256" }), {
      mode: 0o600,
    });
  }
  return { kid, privateKey, publicJwk };
}

export async function signAccessToken(
  key: SigningKey,
  opts: { issuer: string; audience: string; subject: string; seconds: number; claims: AccessClaims },
): Promise<string> {
  return new SignJWT({ ...opts.claims })
    .setProtectedHeader({ alg: "ES256", kid: key.kid, typ: "at+jwt" })
    .setIssuer(opts.issuer)
    .setAudience(opts.audience)
    .setSubject(opts.subject)
    .setIssuedAt()
    .setExpirationTime(`${opts.seconds}s`)
    .setJti(randomBytes(12).toString("base64url"))
    .sign(key.privateKey);
}

/** A random secret for codes, refresh tokens and session cookies. Only its hash is stored. */
export function secret(): string {
  return randomBytes(32).toString("base64url");
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

/** PKCE S256 (RFC 7636): BASE64URL(SHA256(verifier)) must equal the challenge sent at /authorize. */
export function pkceMatches(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  const a = Buffer.from(sha256(verifier));
  const b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
