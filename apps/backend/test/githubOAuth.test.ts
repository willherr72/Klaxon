import { exportPKCS8, generateKeyPair, jwtVerify } from "jose";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { exchangeGithubAuthorization, githubAuthorizationUrl, githubOAuthConfig, githubRenewalFailure, renewGithubInstallation } from "../convex/model/githubOAuth";

const config = { appId: "41", clientId: "Iv1.fixture", clientSecret: "fixture-client-secret", privateKey: "",
  redirectUri: "https://fixture.example/integrations/github/callback" };
const binding = { accountId: "52", scopeIds: ["Fixture/One", "Fixture/Two"], requestedScopes: ["pull_requests:read"] };
const apiRoot = "https://api.github.com";
const verifier = "v".repeat(43);
const readPr = { metadata: "read", pull_requests: "read" };
const user = { access_token: "user-token", token_type: "bearer", scope: "", refresh_token: "user-refresh" };
const actor = { id: 305, login: "fixture-admin", type: "User" };
const proof = { appId: "41", clientId: "Iv1.fixture", installationId: "52", userId: actor.id, login: actor.login,
  repositories: [{ name: "fixture/one", id: 601 }, { name: "fixture/two", id: 602 }] };
const install = { id: 52, app_id: 41, target_type: "Organization", repository_selection: "selected",
  permissions: { ...readPr, checks: "read" }, suspended_at: null };
const one = { id: 601, full_name: "fixture/one", permissions: { admin: true } };
const two = { id: 602, full_name: "fixture/two", permissions: { admin: true } };
const pages = { total_count: 2, repositories: [two, one] };
const mint = () => ({ token: "installation-token", permissions: readPr, repository_selection: "selected",
  repositories: [one, two], expires_at: new Date(Date.now() + 3_600_000).toISOString() });
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
beforeAll(async () => {
  keys = await generateKeyPair("RS256", { extractable: true });
  config.privateKey = await exportPKCS8(keys.privateKey);
});
afterEach(() => vi.unstubAllEnvs());

function exchange(responses: Response[], selection = binding) {
  const send = vi.fn<typeof fetch>();
  for (const response of responses) send.mockResolvedValueOnce(response);
  return { send, result: exchangeGithubAuthorization(send, config, "auth-code", verifier, selection) };
}
function replies(installation = {}, repoPage = {}, grant = {}, userGrant = {}) {
  return [Response.json({ ...user, ...userGrant }), Response.json({ ...install, ...installation }),
    Response.json({ ...pages, ...repoPage }), Response.json(actor), Response.json({ ...mint(), ...grant }, { status: 201 })];
}

test("authorization binds PKCE and the callback without requesting user scopes or exposing app credentials", () => {
  for (const [name, value] of Object.entries({ APP_ID: config.appId, CLIENT_ID: config.clientId, CLIENT_SECRET: config.clientSecret,
    PRIVATE_KEY: config.privateKey, REDIRECT_URI: config.redirectUri })) vi.stubEnv("KLAXON_GITHUB_" + name, value);
  const url = new URL(githubAuthorizationUrl(githubOAuthConfig(), "oauth-state", "challenge"));
  expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
  expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: config.clientId, redirect_uri: config.redirectUri,
    state: "oauth-state", code_challenge: "challenge", code_challenge_method: "S256" });
  vi.stubEnv("KLAXON_GITHUB_PRIVATE_KEY", "fixture-not-a-private-key");
  expect(() => githubOAuthConfig()).toThrow("GITHUB_AUTHORIZATION_UNAVAILABLE");
});

test("mints a restricted installation token only after the user proves admin access on every saved repository", async () => {
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  const { result, send } = exchange(replies({}, {}, { expires_at: expiresAt }));
  expect(await result).toEqual({ accessToken: "installation-token", expiresAt: Date.parse(expiresAt), githubInstallation: proof });
  expect(send.mock.calls.map(([url]) => url)).toEqual(["https://github.com/login/oauth/access_token",
    apiRoot + "/app/installations/52", apiRoot + "/user/installations/52/repositories?per_page=30&page=1",
    apiRoot + "/user", apiRoot + "/app/installations/52/access_tokens"]);
  const [code, installation, repoPage, who, minted] = send.mock.calls.map(([,init]) => init!);
  expect(Object.fromEntries(new URLSearchParams(String(code.body)))).toEqual({ code: "auth-code", code_verifier: verifier,
    client_id: config.clientId, client_secret: config.clientSecret, redirect_uri: config.redirectUri });
  expect(new Headers(repoPage.headers).get("authorization")).toBe("Bearer user-token");
  expect(new Headers(who.headers).get("authorization")).toBe("Bearer user-token");
  const bearer = new Headers(installation.headers).get("authorization");
  expect(new Headers(minted.headers).get("authorization")).toBe(bearer);
  const { payload } = await jwtVerify(bearer!.slice(7), keys.publicKey, { algorithms: ["RS256"], issuer: config.clientId });
  expect(payload.exp! - payload.iat!).toBeLessThanOrEqual(600);
  expect(JSON.parse(String(minted.body))).toEqual({ permissions: { pull_requests: "read" }, repository_ids: [601,602] });
  for (const init of [code, installation, repoPage, who, minted]) {
    expect(init).toMatchObject({ credentials: "omit", redirect: "error" });
    expect(init.signal).toBeTruthy();
  }
});

test("checks are granted only on express consent", async () => {
  const selection = { ...binding, requestedScopes: ["checks:read", "pull_requests:read"] };
  const { result, send } = exchange(replies({}, {}, { permissions: install.permissions }), selection);
  await expect(result).resolves.toMatchObject({ accessToken: "installation-token" });
  expect(JSON.parse(String(send.mock.calls.at(-1)?.[1]?.body)).permissions).toEqual({ checks: "read", pull_requests: "read" });
});

test("invalid installation authority and user grant errors cannot reach token creation", async () => {
  for (const installation of [{ id: 5 }, { app_id: 42 }, { target_type: undefined }, { target_type: "Enterprise" },
    { target_type: "Other" }, { client_id: "unrelated" }, { suspended_at: "2025-01-01T12:00:00Z" },
    { repository_selection: "all" }, { permissions: { ...readPr, contents: "read" } }, { permissions: { pull_requests: "write" } }]) {
    const { result, send } = exchange(replies(installation));
    await expect(result).rejects.toThrow("GITHUB_AUTHORIZATION_UNAVAILABLE");
    expect(send).toHaveBeenCalledTimes(2);
  }
  const { result, send } = exchange(replies({}, {}, {}, { scope: "repo" }));
  await expect(result).rejects.toThrow("GITHUB_AUTHORIZATION_UNAVAILABLE");
  expect(send).toHaveBeenCalledTimes(1);
});

test("missing, ambiguous or unauthorized repository evidence cannot reach token creation", async () => {
  for (const repositories of [[one], [one, { ...two, permissions: { admin: false } }], [one, { ...two, permissions: undefined }],
    [one, { ...two, id: one.id }], [one, { ...one, id: two.id }], [one, { ...two, full_name: "different/two" }]]) {
    const { result, send } = exchange(replies({}, { total_count: repositories.length, repositories }));
    await expect(result).rejects.toThrow("GITHUB_AUTHORIZATION_UNAVAILABLE");
    expect(send).toHaveBeenCalledTimes(3);
  }
});

test("repository proofs allow GitHub ASCII case variation only", async () => {
  const selection = { ...binding, scopeIds: ["fixture/Klaxon"] };
  const proper = { ...one, full_name: "Fixture/klaxon" };
  const confusable = { ...proper, full_name: "Fixture/Klaxon" };
  for (const [observed, minted] of [[confusable, proper], [proper, confusable]]) {
    await expect(exchange(replies({}, { total_count: 1, repositories: [observed] }, { repositories: [minted] }), selection).result)
      .rejects.toThrow("GITHUB_AUTHORIZATION_UNAVAILABLE");
  }
});

test("wrong HTTP status and oversized provider bodies cannot authorize a connection", async () => {
  const wrongStatus = replies();
  wrongStatus[4] = Response.json(mint(), { status: 200 });
  await expect(exchange(wrongStatus).result).rejects.toThrow("GITHUB_AUTHORIZATION_UNAVAILABLE");
  const oversized = replies();
  oversized[2] = Response.json({ ...pages, extra: "x".repeat(512 * 1024) });
  await expect(exchange(oversized).result).rejects.toThrow("GITHUB_AUTHORIZATION_UNAVAILABLE");
});

test("the issued grant must match the verified names, numeric IDs, permission set and one-hour lifetime", async () => {
  for (const grant of [{ permissions: { ...readPr, checks: "read" } }, { permissions: { ...readPr, metadata: "write" } },
    { permissions: {} }, { repository_selection: "all" }, { repositories: [one] },
    { repositories: [one, two, { id: 11, full_name: "other/repo" }] }, { repositories: [one, one] },
    { repositories: [one, { ...two, id: 603 }] }, { repositories: [one, { ...two, full_name: "else/two" }] },
    { expires_at: "2020-01-01T01:00:00Z" }, { expires_at: "2050-01-01T01:00:00Z" }, { token: "" }]) {
    await expect(exchange(replies({}, {}, grant)).result).rejects.toThrow("GITHUB_AUTHORIZATION_UNAVAILABLE");
  }
});

test("when the mint omits its repository list, the new token must prove its entire repository set", async () => {
  const responses = replies({}, {}, { repositories: undefined, repository_selection: undefined });
  responses.push(Response.json({ total_count: 2, repositories: [two, one] }));
  const { result, send } = exchange(responses);
  await expect(result).resolves.toMatchObject({ accessToken: "installation-token" });
  const [url, init] = send.mock.calls[5];
  expect(url).toBe(apiRoot + "/installation/repositories?per_page=100&page=1");
  expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer installation-token");
  for (const body of [{ total_count: 3, repositories: [one, two] }, { total_count: 2, repositories: [one] },
    { total_count: 2, repositories: [one, { ...two, id: 71 }] }]) {
    await expect(exchange([...replies({}, {}, { repositories: undefined }), Response.json(body)]).result)
      .rejects.toThrow("GITHUB_AUTHORIZATION_UNAVAILABLE");
  }
});

test("bounded pagination uses only fixed GitHub URLs and accepts selected repos on later pages", async () => {
  const unrelated = Array.from({ length: 29 }, (_, i) => ({ id: i + 1, full_name: "fixture/unrelated-" + i }));
  const responses = replies();
  responses.splice(2, 1, Response.json({ total_count: 31, repositories: [one, ...unrelated] },
    { headers: { link: '<https://another.example>; rel="next"' } }), Response.json({ total_count: 31, repositories: [two] }));
  const { result, send } = exchange(responses);
  await expect(result).resolves.toMatchObject({ accessToken: "installation-token" });
  expect(send.mock.calls[3][0]).toBe(apiRoot + "/user/installations/52/repositories?per_page=30&page=2");
});

test("large installations succeed on early admin evidence and limit requests for missing selections", async () => {
  function page(n: number) {
    return Array.from({ length: 30 }, (_, i) => ({ id: n * 30 + i + 1, full_name: "fixture/unrelated-" + n + "-" + i }));
  }
  await expect(exchange(replies({}, { total_count: 100_000, repositories: [one, two, ...page(0).slice(2)] })).result)
    .resolves.toMatchObject({ accessToken: "installation-token" });
  const responses = replies().slice(0, 2);
  for (let n = 0; n < 10; n++) responses.push(Response.json({ total_count: 100_000, repositories: page(n) }));
  const huge = exchange(responses);
  await expect(huge.result).rejects.toThrow("GITHUB_AUTHORIZATION_UNAVAILABLE");
  expect(huge.send).toHaveBeenCalledTimes(12);
});

function renew(replies: Response[], bound = proof) {
  const send = vi.fn<typeof fetch>();
  for (const reply of replies) send.mockResolvedValueOnce(reply);
  return { send, result: renewGithubInstallation(send, config, binding, bound) };
}

const admin = () => Response.json({ permission: "admin", user: actor });

test("renews only the consented installation and repository IDs after checking the original human on every repository", async () => {
  const grant = mint();
  const { result, send } = renew([Response.json(install), Response.json(grant, { status: 201 }), admin(), admin()]);
  expect(await result).toEqual({accessToken: grant.token, expiresAt: Date.parse(grant.expires_at), githubInstallation: proof});
  expect(send.mock.calls.map(([url]) => url)).toEqual([apiRoot + "/app/installations/52", apiRoot + "/app/installations/52/access_tokens",
    apiRoot + "/repos/fixture/one/collaborators/fixture-admin/permission", apiRoot + "/repos/fixture/two/collaborators/fixture-admin/permission"]);
  const [, issue, first, second] = send.mock.calls.map(([, init]) => init!);
  expect(JSON.parse(String(issue.body))).toEqual({repository_ids: [601,602], permissions: {pull_requests: "read"}});
  for (const init of [first, second]) {
    expect(init).toMatchObject({method: "GET", credentials: "omit", redirect: "error"});
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + grant.token);
  }
  expect(new Set(send.mock.calls.map(([, init]) => init?.signal)).size).toBe(1);
});

test("invalid human identity cannot register renewability or mint a grant", async () => {
  for (const invalid of [{}, { ...actor, type: "Bot" }, { ...actor, id: 0 }, { ...actor, login: "../bad" }]) {
    const responses = replies();
    responses[3] = Response.json(invalid);
    const { result, send } = exchange(responses);
    await expect(result).rejects.toThrow("GITHUB_AUTHORIZATION_UNAVAILABLE");
    expect(send).toHaveBeenCalledTimes(4);
  }
});

test("mismatched renewal proof cannot contact GitHub", async () => {
  for (const bound of [{...proof, appId:"42"}, {...proof, clientId:"other"}, {...proof, installationId:"523"},
    {...proof, repositories:[proof.repositories[0]]}, {...proof, repositories:[...proof.repositories, {id:4, name:"other/repo"}]},
    {...proof, repositories:[proof.repositories[0], {...proof.repositories[1], id:601}]},
    {...proof, login:"../fixture-admin"}, {...proof, userId:0}]) {
    const {result, send} = renew([], bound);
    expect(await result.catch(githubRenewalFailure)).toEqual({kind:"unauthorized"});
    expect(send).not.toHaveBeenCalled();
  }
});

test("changed authority, incomplete mint evidence or loss of administrator on even the last repository denies renewal", async () => {
  const grants = [ { ...mint(), repositories: [one, {...two,id:603}] }, { ...mint(), permissions:{...readPr, checks:"read"} },
    { ...mint(), repositories:[one] } ];
  const failures = [
    [Response.json({...install, suspended_at:"2026-11-01T12:00:00Z"})],
    ...grants.map(grant => [Response.json(install), Response.json(grant, {status:201})]),
    ...[{permission:"write", user:actor}, {permission:"admin", user:{...actor, id:612}}, {permission:"admin", user:{...actor, login:"other"}},
      {permission:"admin",user:{...actor, type:"Bot"}}, {user:actor}].map(body =>
      [Response.json(install), Response.json(mint(), {status:201}), admin(), Response.json(body)]),
  ];
  for (const responses of failures) {
    const {result, send} = renew(responses);
    expect(await result.catch(githubRenewalFailure)).toEqual({kind:"unauthorized"});
    expect(send).toHaveBeenCalledTimes(responses.length);
  }
});

test("renewal uses bounded failure categories and preserves provider delay without exposing raw replies", async () => {
  for (const [status, headers, outcome] of [
    [429, {"retry-after":"120"}, {kind:"rate_limited",retryAfterMs:120_000}],
    [403, {"x-ratelimit-remaining":"0"}, {kind:"rate_limited"}],
    [403, {}, {kind:"unauthorized"}], [404, {}, {kind:"unauthorized"}],
    [503, {}, {kind:"transient"}],
  ] as const) {
    const {result} = renew([new Response("private", {status, headers})]);
    expect(await result.catch(githubRenewalFailure)).toEqual(outcome);
  }
  const timeout = vi.fn<typeof fetch>().mockRejectedValue(new DOMException("private", "TimeoutError"));
  expect(await renewGithubInstallation(timeout, config, binding, proof).catch(githubRenewalFailure)).toEqual({kind:"transient"});
});

function largestSelection() {
  const repositories = Array.from({length: 64}, (_, i) => ({name: "fixture/p-" + (i + 1), id: i + 1}));
  return { selected: { ...binding, scopeIds: repositories.map(repo => repo.name) }, bound: { ...proof, repositories },
    minted: { ...mint(), repositories: repositories.map(({id,name}) => ({id, full_name: name})) } };
}

test("the maximum repository grant completes within its lease with half-second permission responses", async () => {
  vi.useFakeTimers({toFake:["Date", "setTimeout", "clearTimeout"]});
  const deadline = new AbortController();
  const timer = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
    setTimeout(() => deadline.abort(), ms); return deadline.signal;
  });
  try {
    const {selected, bound, minted} = largestSelection();
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const inspected = new Set<string>();
    const began = Date.now();
    let active = 0, peak = 0, elapsed = 0;
    const send = vi.fn<typeof fetch>(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/app/installations/52") return Response.json(install);
      if (path.endsWith("/access_tokens")) return Response.json(minted, {status:201});
      expect(init?.signal).toBe(deadline.signal);
      inspected.add(path);
      active++;
      peak = Math.max(active, peak);
      markStarted();
      await new Promise<void>(resolve => setTimeout(resolve, 500));
      active--;
      elapsed = Date.now() - began;
      deadline.signal.throwIfAborted();
      return admin();
    });
    const result = renewGithubInstallation(send, config, selected, bound).catch(githubRenewalFailure);
    await started;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await result).toMatchObject({accessToken: minted.token});
    expect(inspected.size).toBe(64);
    expect(peak).toBe(4);
    expect(elapsed).toBe(8_000);
    expect(timer).toHaveBeenCalledWith(30_000);
  } finally { timer.mockRestore(); vi.useRealTimers(); }
});

test.each(["denied", "limited", "abort"])("a %s permission batch stops renewal before more repository checks", async outcome => {
  const { selected, bound, minted } = largestSelection();
  const deadline = new AbortController();
  const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  let calls = 0;
  try {
    const send = vi.fn<typeof fetch>(async input => {
      const path = new URL(String(input)).pathname;
      if (path === "/app/installations/52") return Response.json(install);
      if (path.endsWith("/access_tokens")) return Response.json(minted, {status:201});
      calls++;
      if (path.includes("/p-1/") && outcome === "abort") deadline.abort();
      if (path.includes("/p-2/") && outcome === "denied") return Response.json({permission:"write", user:actor});
      if (outcome === "limited") {
        if (path.includes("/p-1/")) return new Response(null, {status:503});
        if (path.includes("/p-2/")) return new Response(null, {status:429, headers:{"retry-after":"120"}});
        if (path.includes("/p-3/")) return new Response(null, {status:429, headers:{"retry-after":"180"}});
      }
      return admin();
    });
    const result = await renewGithubInstallation(send, config, selected, bound).catch(githubRenewalFailure);
    const expected = outcome === "limited" ? {kind:"rate_limited",retryAfterMs:180_000}
      : {kind:outcome === "denied" ? "unauthorized" : "transient"};
    expect(result).toEqual(expected);
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThanOrEqual(4);
  } finally { timer.mockRestore(); }
});
