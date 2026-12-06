import { describe, expect, it } from "vitest";
import { checkRedirectUri, isPrivate, redirectAllowed, type Client } from "../src/auth/clients.ts";
import { effectiveScopes } from "../src/app/policy.ts";

const claudeCode: Client = {
  clientId: "https://claude.ai/oauth/claude-code-client-metadata",
  name: "Claude Code",
  redirectUris: ["http://localhost/callback", "http://127.0.0.1/callback"],
  source: "metadata_document",
  verifiedHost: "claude.ai",
};

describe("redirect URIs", () => {
  it("matches a registered loopback URI on any port, same host and path", () => {
    expect(redirectAllowed(claudeCode, "http://localhost:52390/callback")).toBe(true);
    expect(redirectAllowed(claudeCode, "http://127.0.0.1:61000/callback")).toBe(true);
    expect(redirectAllowed(claudeCode, "http://localhost:52390/elsewhere")).toBe(false);
    expect(redirectAllowed(claudeCode, "http://localhost.evil.example:52390/callback")).toBe(false);
    expect(redirectAllowed(claudeCode, "https://localhost:52390/callback")).toBe(false);
  });

  it("only lets clients register https or loopback http", () => {
    expect(() => checkRedirectUri("https://app.example/cb")).not.toThrow();
    expect(() => checkRedirectUri("http://[::1]:8080/cb")).not.toThrow();
    expect(() => checkRedirectUri("http://app.example/cb")).toThrow();
    expect(() => checkRedirectUri("https://app.example/cb#frag")).toThrow();
    expect(() => checkRedirectUri("javascript:alert(1)")).toThrow();
  });
});

describe("metadata document fetches stay off private networks", () => {
  it.each([
    "10.0.0.5",
    "127.0.0.1",
    "169.254.169.254",
    "172.20.1.1",
    "192.168.1.10",
    "100.64.0.1",
    "::1",
    "fd00::1",
    "fe80::1",
    "febf::1",
    "::",
    "::ffff:10.0.0.1",
    "198.18.0.1",
    "224.0.0.251",
    "ff02::1",
    "255.255.255.255",
    "::10.0.0.1",
    "64:ff9b::a00:1",
    "2002:a00:1::1",
    "fec0::1",
  ])("%s is private", (ip) => expect(isPrivate(ip)).toBe(true));
  it.each(["160.79.104.10", "8.8.8.8", "2606:4700::1", "::ffff:8.8.8.8"])("%s is public", (ip) =>
    expect(isPrivate(ip)).toBe(false),
  );
});

describe("effective scopes", () => {
  it("never exceed what the role allows today", () => {
    expect(effectiveScopes(["jobs:read", "jobs:write", "invoices:read"], "dispatcher")).toEqual([
      "jobs:read",
      "jobs:write",
    ]);
    expect(effectiveScopes(["jobs:read", "jobs:write"], "technician")).toEqual(["jobs:read"]);
    expect(effectiveScopes(["invoices:read"], "bookkeeper")).toEqual(["invoices:read"]);
  });
});
