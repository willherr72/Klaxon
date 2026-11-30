import { expect, test, vi } from "vitest";
import { exchangeLinearAuthorization, LinearRenewalRateLimit, renewLinearAuthorization } from "../convex/model/linearOAuth";

const config = { clientId: "fixture-client", clientSecret: "fixture&client=secret",
  redirectUri: "https://planner.example/integrations/linear/callback" };
const oldRefresh = "fixture&old=refresh";
const grant = { access_token: "fixture-successor-access", refresh_token: "fixture-successor-refresh",
  token_type: "Bearer", scope: "read", expires_in: 86_399 };
const viewer = { data: { viewer: { id: "fixture-owner" } } };
const failure = { data: { code: "LINEAR_AUTHORIZATION_UNAVAILABLE" } };
const renew = (send: typeof fetch) => renewLinearAuthorization(send, config, oldRefresh, "fixture-owner");

test.each([["read"], [["read"]]])("renews the saved grant and checks its viewer with scope %j", async (scope) => {
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ ...grant, scope }))
    .mockResolvedValueOnce(Response.json(viewer));
  const before = Date.now();
  const tokens = await renew(send);
  expect(tokens).toEqual({ accessToken: grant.access_token, refreshToken: grant.refresh_token, expiresAt: expect.any(Number) });
  expect(tokens.expiresAt).toBeGreaterThanOrEqual(before + 86_399_000);
  expect(tokens.expiresAt).toBeLessThanOrEqual(Date.now() + 86_399_000);
  expect(send).toHaveBeenCalledTimes(2);
  const [[url, request], [viewerUrl, viewerRequest]] = send.mock.calls;
  expect(url).toBe("https://api.linear.app/oauth/token");
  expect(request).toMatchObject({ method: "POST", redirect: "error", credentials: "omit" });
  expect(Object.fromEntries(new Headers(request?.headers))).toEqual({
    accept: "application/json", "content-type": "application/x-www-form-urlencoded",
  });
  expect([...new URLSearchParams(String(request?.body))].sort()).toEqual([
    ["client_id", config.clientId], ["client_secret", config.clientSecret],
    ["grant_type", "refresh_token"], ["refresh_token", oldRefresh],
  ]);
  expect(viewerUrl).toBe("https://api.linear.app/graphql");
  expect(viewerRequest).toMatchObject({ method: "POST", redirect: "error", credentials: "omit" });
  expect(Object.fromEntries(new Headers(viewerRequest?.headers))).toEqual({
    accept: "application/json", authorization: "Bearer fixture-successor-access", "content-type": "application/json",
  });
  expect(JSON.parse(String(viewerRequest?.body))).toEqual({
    query: expect.stringMatching(/^query\s*(\w+\s*)?\{\s*viewer\s*\{\s*id\s*\}\s*\}$/),
  });
});

test("requires a distinct successor pair, a positive bounded lifetime and exactly the saved scope", async () => {
  for (const fields of [{ refresh_token: undefined }, { refresh_token: oldRefresh }, { refresh_token: "" },
    { access_token: oldRefresh }, { access_token: grant.refresh_token }, { access_token: "broken bearer" },
    { token_type: "other" }, { expires_in: undefined }, { expires_in: 0 }, { expires_in: -1 },
    { expires_in: 0.5 }, { expires_in: 86_401 }, { expires_in: "300" },
    { scope: undefined }, { scope: "read write" }, { scope: ["read", "admin"] }, { error: "fixture-private-error" }]) {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ ...grant, ...fields }));
    await expect(renew(send)).rejects.toMatchObject(failure);
    expect(send).toHaveBeenCalledTimes(1);
  }
});

test("rejects an invalid saved refresh token before making a request", async () => {
  const send = vi.fn<typeof fetch>();
  await expect(renewLinearAuthorization(send, config, "bad token", "fixture-owner")).rejects.toMatchObject(failure);
  expect(send).not.toHaveBeenCalled();
});

test("a denied, lost or oversized token response cannot start a viewer check or a second exchange", async () => {
  for (const outcome of [
    new Error("fixture-private-network-detail"),
    Response.json({ error: "invalid_grant", error_description: oldRefresh }, { status: 400 }),
    Response.json({ error: "rate_limited", status: 429 }, { status: 503, headers: { "retry-after": "0" } }),
    Response.json({ ...grant, padding: "x".repeat(32 * 1024) }),
  ]) {
    const send = vi.fn<typeof fetch>();
    if (outcome instanceof Error) send.mockRejectedValueOnce(outcome);
    else send.mockResolvedValueOnce(outcome);
    await expect(renew(send)).rejects.toMatchObject(failure);
    expect(send).toHaveBeenCalledTimes(1);
  }
});

test("only a token-endpoint 429 can postpone renewal, using seconds or absolute millisecond reset headers", async () => {
  const now = Date.UTC(2026, 0, 1);
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    const delays: [HeadersInit, number | undefined][] = [
      [{ "retry-after": "27" }, 27_000],
      [{ "retry-after": "Thu, 01 Jan 2026 00:00:03 GMT" }, 3_000],
      [{ "retry-after": "2", "x-ratelimit-requests-remaining": "0", "x-ratelimit-requests-reset": String(now + 4_567) }, 4_567],
      [{ "retry-after": "nonsense" }, undefined],
    ];
    for (const [headers, expected] of delays) {
      const limited = new Response("fixture-private-provider-detail", { status: 429, headers });
      const send = vi.fn<typeof fetch>().mockResolvedValueOnce(limited);
      const result = await renew(send).catch((error: unknown) => error);
      expect(result).toBeInstanceOf(LinearRenewalRateLimit);
      expect((result as LinearRenewalRateLimit).retryAfterMs).toBe(expected);
      expect(String(result)).not.toContain("fixture-private-provider-detail");
      expect(send).toHaveBeenCalledTimes(1);
    }
  } finally { clock.mockRestore(); }
});

test("redirected, foreign and viewer-stage 429 responses keep renewal failures opaque", async () => {
  for (const [name, value] of [["redirected", true], ["url", "https://another.example/oauth/token"]] as const) {
    const response = Object.defineProperty(new Response(null, { status: 429 }), name, { value });
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(response);
    await expect(renew(send)).rejects.toMatchObject(failure);
    expect(send).toHaveBeenCalledTimes(1);
  }
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(grant))
    .mockResolvedValueOnce(new Response(null, { status: 429 }));
  await expect(renew(send)).rejects.toMatchObject(failure);
  expect(send).toHaveBeenCalledTimes(2);
});

test("an initial authorization-code exchange keeps its existing opaque rejection for a 429", async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 429 }));
  await expect(exchangeLinearAuthorization(send, config, "fixture-code", "fixture-verifier", "fixture-owner"))
    .rejects.toMatchObject(failure);
  expect(send).toHaveBeenCalledTimes(1);
});

test("a wrong, errored or oversized viewer response fails without replaying rotation", async () => {
  for (const data of [{ data: { viewer: { id: "different-owner" } } }, { ...viewer, errors: [{ message: oldRefresh }] },
    { ...viewer, padding: "x".repeat(32 * 1024) }]) {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(grant)).mockResolvedValueOnce(Response.json(data));
    await expect(renew(send)).rejects.toMatchObject(failure);
    expect(send).toHaveBeenCalledTimes(2);
  }
});
