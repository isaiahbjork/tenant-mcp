import type { OAuthMetadata } from "@modelcontextprotocol/server";
import { SCOPES } from "../app/policy.ts";
import type { Config } from "../config.ts";

/**
 * The authorization server's RFC 8414 metadata. The authorization server publishes it, and the MCP
 * server mirrors it next to its protected resource metadata for clients that look there. With an
 * identity provider in this role, this is the provider's document instead.
 */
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
