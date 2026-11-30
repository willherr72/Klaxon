import { base64url, exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { exchangeOutlookAuthorization, outlookAuthorizationUrl, outlookOAuthConfig } from "../convex/model/outlookOAuth";

const tenantId = "33333333-3333-4333-8333-333333333333";
const clientId = "11111111-1111-4111-8111-111111111111";
const accountId = "22222222-2222-4222-8222-222222222222";
const config = { tenantId, clientId, clientSecret: "fixture-secret", redirectUri: "https://fixture.example/integrations/outlook/callback" };
const issuer = "https://login.microsoftonline.com/" + tenantId + "/v2.0";
const authority = "https://login.microsoftonline.com/" + tenantId;
const nonce = "n".repeat(43), verifier = "v".repeat(43);
const now = () => Math.floor(Date.now() / 1000);
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let jwk: Awaited<ReturnType<typeof exportJWK>>;
beforeAll(async () => {
  keys = await generateKeyPair("RS256", { extractable: true });
  jwk = { ...await exportJWK(keys.publicKey), kid: "fixture-key", use: "sig", alg: "RS256" };
});
afterEach(() => vi.unstubAllEnvs());

async function sign(claims = {}, header = {}) {
  return new SignJWT({ iss: issuer, tid: tenantId, aud: clientId, oid: accountId, nonce, sub: "fixture-subject",
    exp: now() + 300, iat: now(), ...claims }).setProtectedHeader({ kid: "fixture-key", alg: "RS256", ...header }).sign(keys.privateKey);
}
async function tokenResponse(claims = {}) {
  return { token_type: "Bearer", expires_in: 600, scope: "Calendars.ReadBasic", access_token: "fixture-access", id_token: await sign(claims) };
}
function exchange(token: object, keySet: object = { keys: [jwk] }) {
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(token)).mockResolvedValueOnce(Response.json(keySet));
  return { result: exchangeOutlookAuthorization(send, config, "fixture-code", verifier, nonce, accountId), send };
}

test("the Microsoft authorization request identifies one tenant and requests only basic calendar and sign-in scopes", () => {
  for (const [name, value] of Object.entries({ TENANT_ID: tenantId, CLIENT_ID: clientId,
    CLIENT_SECRET: config.clientSecret, REDIRECT_URI: config.redirectUri })) vi.stubEnv("KLAXON_OUTLOOK_" + name, value);
  const url = new URL(outlookAuthorizationUrl(outlookOAuthConfig(), "fixture-state", "challenge", nonce));
  expect(url.origin + url.pathname).toBe(authority + "/oauth2/v2.0/authorize");
  expect(Object.fromEntries(url.searchParams)).toMatchObject({ client_id: clientId, code_challenge: "challenge",
    response_type: "code", code_challenge_method: "S256", redirect_uri: config.redirectUri, state: "fixture-state", nonce });
  expect(url.searchParams.get("scope")?.split(" ").sort()).toEqual(["https://graph.microsoft.com/Calendars.ReadBasic", "openid", "profile"]);
  for (const broad of ["common", "organizations", "consumers", tenantId + "/v2.0"]) {
    vi.stubEnv("KLAXON_OUTLOOK_TENANT_ID", broad);
    expect(() => outlookOAuthConfig()).toThrow("OUTLOOK_AUTHORIZATION_UNAVAILABLE");
  }
});

test("identity and scope verification return only the expiring Graph grant", async () => {
  const token = await tokenResponse();
  const { send, result } = exchange({ ...token, scope: "openid https://graph.microsoft.com/Calendars.ReadBasic profile" });
  const grant = await result;
  expect(Object.keys(grant).sort()).toEqual(["accessToken", "expiresAt"]);
  expect(grant.accessToken).toBe(token.access_token);
  expect(grant.expiresAt).toBeGreaterThan(Date.now());
  expect(send.mock.calls.map(([url]) => url)).toEqual([authority + "/oauth2/v2.0/token", authority + "/discovery/v2.0/keys"]);
  const [, post] = send.mock.calls[0];
  expect(post).toMatchObject({ method: "POST", redirect: "error", credentials: "omit" });
  expect(Object.fromEntries(new URLSearchParams(String(post?.body)))).toMatchObject({ client_id: clientId,
    code: "fixture-code", grant_type: "authorization_code", code_verifier: verifier, client_secret: config.clientSecret,
    redirect_uri: config.redirectUri });
  expect(send.mock.calls[1][1]).toMatchObject({ method: "GET", redirect: "error", credentials: "omit" });
  expect(new Headers(send.mock.calls[1][1]?.headers).has("authorization")).toBe(false);
});

test("the verified object ID and saved account can use different GUID casing", async () => {
  const mailbox = "abcd0000-0000-4000-8000-000000000000";
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(await tokenResponse({ oid: mailbox })))
    .mockResolvedValueOnce(Response.json({ keys: [{ ...jwk, issuer: issuer.replace(tenantId, "{tenantid}") }] }));
  await expect(exchangeOutlookAuthorization(send, config, "fixture-code", verifier, nonce, mailbox.toUpperCase()))
    .resolves.toMatchObject({ accessToken: "fixture-access" });
});

test("a wrong account, tenant, issuer, nonce, audience, expiry or signature cannot authorize the saved connection", async () => {
  for (const claims of [{ oid: clientId }, { tid: clientId }, { iss: issuer + "/other" }, { nonce: "stale" },
    { aud: [clientId, accountId] }, { aud: accountId }, { exp: now() - 1 }, { sub: "" }, { iat: now() + 3600 },
    { azp: accountId }, { at_hash: "unrelated" }]) {
    await expect(exchange(await tokenResponse(claims)).result).rejects.toThrow("OUTLOOK_AUTHORIZATION_UNAVAILABLE");
  }
  const token = await tokenResponse();
  const altered = token.id_token.split(".");
  altered[1] = base64url.encode(JSON.stringify({ ...JSON.parse(new TextDecoder().decode(base64url.decode(altered[1]))), sub: "different" }));
  await expect(exchange({ ...token, id_token: altered.join(".") }).result).rejects.toThrow("OUTLOOK_AUTHORIZATION_UNAVAILABLE");
});

test("unrequested resources, excess grants and untrusted signing keys fail closed", async () => {
  const token = await tokenResponse();
  for (const scope of ["", "openid", "Calendars.ReadBasic Calendars.Read", "Calendars.ReadBasic offline_access",
    "https://unrelated.example/Calendars.ReadBasic", "Calendars.ReadBasic User.Read"]) {
    await expect(exchange({ ...token, scope }).result).rejects.toThrow("OUTLOOK_AUTHORIZATION_UNAVAILABLE");
  }
  await expect(exchange({ ...token, refresh_token: "unrequested" }).result).rejects.toThrow("OUTLOOK_AUTHORIZATION_UNAVAILABLE");
  for (const keys of [[], [jwk, jwk], [{ ...jwk, issuer: "https://unrelated.example" }], [{ ...jwk, kid: "another" }]]) {
    await expect(exchange(token, { keys }).result).rejects.toThrow("OUTLOOK_AUTHORIZATION_UNAVAILABLE");
  }
  const { send, result } = exchange({ ...token, id_token: await sign({}, { jku: "https://ignored.example/keys" }) });
  await expect(result).rejects.toThrow("OUTLOOK_AUTHORIZATION_UNAVAILABLE");
  expect(send.mock.calls.some(([url]) => String(url).includes("ignored.example"))).toBe(false);
});
