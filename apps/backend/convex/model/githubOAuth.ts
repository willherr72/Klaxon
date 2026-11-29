import { ConvexError } from "convex/values";
import { importPKCS8, SignJWT } from "jose";
import { consentPolicy, validGithubInstallationId, validRepository } from "./connectionPolicy";
import { parseGithubTimestamp } from "./githubPullRequest";
import { oauthJson, oauthRecord, validOAuthRedirect, validOAuthToken, type OAuthHttpFailure } from "./providerOAuthHttp";
import { installationBinding, validGithubAdminLogin, type GithubInstallationBinding, type ProviderTokens } from "./providerTokens";
import { githubRateLimit } from "./githubRateLimit";

export const githubCallbackPath = "/integrations/github/callback";
const apiRoot = "https://api.github.com";
const pageSize = 30;
const pageLimit = 10;
type Config = { appId: string; clientId: string; clientSecret: string; privateKey: string; redirectUri: string };
type Binding = { accountId: string; requestedScopes?: string[]; scopeIds: string[] };

function unavailable(): never { throw new ConvexError({ code: "GITHUB_AUTHORIZATION_UNAVAILABLE" }); }

export function githubOAuthConfig(): Config {
  const appId = process.env.KLAXON_GITHUB_APP_ID;
  const clientId = process.env.KLAXON_GITHUB_CLIENT_ID;
  const clientSecret = process.env.KLAXON_GITHUB_CLIENT_SECRET;
  const privateKey = process.env.KLAXON_GITHUB_PRIVATE_KEY?.trim();
  const redirectUri = process.env.KLAXON_GITHUB_REDIRECT_URI;
  if (!appId || !validGithubInstallationId(appId) || !clientId || !/^[A-Za-z0-9._-]{1,256}$/u.test(clientId) ||
      !validOAuthToken(clientSecret) || !privateKey || privateKey.length > 16_384 ||
      !/^-----BEGIN PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PRIVATE KEY-----$/u.test(privateKey) ||
      !redirectUri || !validOAuthRedirect(redirectUri, githubCallbackPath)) return unavailable();
  return { appId, clientId, clientSecret, privateKey, redirectUri };
}

export function githubAuthorizationUrl(config: Pick<Config, "clientId" | "redirectUri">, state: string, challenge: string) {
  const url = new URL("https://github.com/login/oauth/authorize");
  url.search = new URLSearchParams({ client_id: config.clientId, redirect_uri: config.redirectUri, state,
    code_challenge: challenge, code_challenge_method: "S256" }).toString();
  return url.href;
}

function permitted(value: unknown, requested: string[], installation: boolean) {
  if (!oauthRecord(value) || !requested.every(scope => value[scope.split(":")[0]] === "read")) return false;
  // The installation can support optional checks even when this token requests only PRs.
  return Object.entries(value).every(([name, level]) => level === "read" &&
    (name === "metadata" || requested.includes(name + ":read") || (installation && name === "checks")));
}

type ReadPage = (page: number) => Promise<Record<string, unknown>>;

async function authorizedRepositories(read: ReadPage, names: string[]) {
  const wanted = new Set(names.map(name => name.toLowerCase()));
  const found = new Map<string, number>();
  const seenIds = new Set<number>();
  let total: number | undefined;
  for (let page = 1; page <= pageLimit; page++) {
    const { repositories, total_count: count } = await read(page);
    const offset = (page - 1) * pageSize;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count <= offset ||
        (total !== undefined && total !== count) || !Array.isArray(repositories) ||
        repositories.length !== Math.min(pageSize, count - offset)) return unavailable();
    total = count;
    for (const repo of repositories) {
      if (!oauthRecord(repo) || typeof repo.id !== "number" || !Number.isSafeInteger(repo.id) || repo.id <= 0 ||
          seenIds.has(repo.id) || typeof repo.full_name !== "string") return unavailable();
      seenIds.add(repo.id);
      const name = repo.full_name.toLowerCase();
      if (!wanted.has(name)) continue;
      if (!validRepository(repo.full_name) || found.has(name) || !oauthRecord(repo.permissions) || repo.permissions.admin !== true) return unavailable();
      found.set(name, repo.id);
    }
    if (found.size === wanted.size) return found;
    if (offset + repositories.length === count) break;
  }
  return unavailable();
}

function verifyMintedRepositories(repositories: unknown, verified: Map<string, number>) {
  if (!Array.isArray(repositories) || repositories.length !== verified.size) return unavailable();
  const remaining = new Map(verified);
  for (const repo of repositories) {
    if (!oauthRecord(repo) || typeof repo.full_name !== "string" || !validRepository(repo.full_name) ||
        typeof repo.id !== "number") return unavailable();
    const name = repo.full_name.toLowerCase();
    if (remaining.get(name) !== repo.id) return unavailable();
    remaining.delete(name);
  }
}

type Reject = (failure?: OAuthHttpFailure) => never;
type RequestContext = { send: typeof fetch; signal: AbortSignal; reject: Reject };

function headers(bearer: string) {
  return { Accept: "application/vnd.github+json", Authorization: "Bearer " + bearer,
    "User-Agent": "Klaxon", "X-GitHub-Api-Version": "2026-03-10" };
}

async function installationGrant(context: RequestContext, config: Config, accountId: string, requested: string[]) {
  const {send, signal, reject} = context;
  const now = Math.floor(Date.now() / 1000);
  const key = await importPKCS8(config.privateKey, "RS256");
  const jwt = await new SignJWT({}).setProtectedHeader({ alg: "RS256" }).setIssuer(config.clientId)
    .setIssuedAt(now - 60).setExpirationTime(now + 300).sign(key);
  const url = apiRoot + "/app/installations/" + accountId;
  const installation = await oauthJson(send, url, { method: "GET", headers: headers(jwt), signal }, 64 * 1024, reject);
  if (installation.id !== Number(accountId) || installation.app_id !== Number(config.appId) ||
      (installation.client_id !== undefined && installation.client_id !== config.clientId) ||
      (installation.target_type !== "User" && installation.target_type !== "Organization") || installation.suspended_at !== null ||
      installation.repository_selection !== "selected" || !permitted(installation.permissions, requested, true)) return unavailable();
  return { jwt, url };
}

async function mint(context: RequestContext, installation: {jwt:string; url:string}, requested: string[],
  proof: GithubInstallationBinding, excludedToken?: string) {
  const {send, signal, reject} = context;
  const permissions = Object.fromEntries(requested.map(scope => [scope.split(":")[0], "read"]));
  const grant = await oauthJson(send, installation.url + "/access_tokens", {
    method: "POST", headers: { ...headers(installation.jwt), "Content-Type": "application/json" }, signal,
    body: JSON.stringify({ repository_ids: proof.repositories.map(repo => repo.id), permissions }),
  }, 1024 * 1024, reject, 201);
  if (!validOAuthToken(grant.token) || grant.token === excludedToken || "error" in grant ||
      (grant.repository_selection !== undefined && grant.repository_selection !== "selected") ||
      !permitted(grant.permissions, requested, false)) return unavailable();
  const expiresAt = typeof grant.expires_at === "string" && parseGithubTimestamp(grant.expires_at);
  const receivedAt = Date.now();
  // GitHub installation tokens have a one-hour lifetime. Allow one minute of clock skew.
  if (!expiresAt || expiresAt <= receivedAt || expiresAt > receivedAt + 61 * 60_000) return unavailable();
  const expected = new Map(proof.repositories.map(repo => [repo.name.toLowerCase(), repo.id]));
  let repositories = grant.repositories;
  if (repositories === undefined) {
    // This field is optional. At most 64 consented repos fit on this 100-item page.
    const list = await oauthJson(send, apiRoot + "/installation/repositories?per_page=100&page=1",
      {method:"GET", headers: headers(grant.token), signal}, 1024 * 1024, reject);
    if (list.total_count !== expected.size) return unavailable();
    repositories = list.repositories;
  }
  verifyMintedRepositories(repositories, expected);
  if (expiresAt <= Date.now()) return unavailable();
  signal.throwIfAborted();
  return { accessToken: grant.token, expiresAt, githubInstallation: proof };
}

function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export async function exchangeGithubAuthorization(send: typeof fetch, config: Config, code: string, verifier: string,
  binding: Binding): Promise<ProviderTokens> {
  try {
    const { accountId, scopeIds, requestedScopes } = binding;
    if (!validGithubInstallationId(accountId) || !requestedScopes || !validOAuthToken(code) ||
        !/^[A-Za-z0-9._~-]{43,128}$/u.test(verifier)) return unavailable();
    consentPolicy("github", accountId, scopeIds, requestedScopes);
    const signal = AbortSignal.timeout(30_000);
    const context = {send, signal, reject: unavailable};
    const userGrant = await oauthJson(send, "https://github.com/login/oauth/access_token", {
      method: "POST", signal, headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, code,
        code_verifier: verifier, redirect_uri: config.redirectUri }).toString(),
    }, 32 * 1024, unavailable);
    if ("error" in userGrant || userGrant.scope !== "" || typeof userGrant.token_type !== "string" ||
        userGrant.token_type.toLowerCase() !== "bearer" || !validOAuthToken(userGrant.access_token)) return unavailable();
    const installation = await installationGrant(context, config, accountId, requestedScopes);
    const userHeaders = headers(userGrant.access_token);
    const repoUrl = apiRoot + "/user/installations/" + accountId + "/repositories?per_page=" + pageSize + "&page=";
    const verified = await authorizedRepositories(page => oauthJson(send, repoUrl + page,
      {method:"GET", headers:userHeaders, signal}, 512 * 1024, unavailable), scopeIds);
    const user = await oauthJson(send, apiRoot + "/user", {method:"GET", headers:userHeaders, signal}, 64 * 1024, unavailable);
    if (user.type !== "User" || !positiveId(user.id) || !validGithubAdminLogin(user.login)) return unavailable();
    const proof = { appId: config.appId, clientId: config.clientId, installationId: accountId, userId: user.id, login: user.login,
      repositories: scopeIds.map(name => ({name: name.toLowerCase(), id: verified.get(name.toLowerCase())!})) };
    return await mint(context, installation, requestedScopes, proof, userGrant.access_token);
  } catch { return unavailable(); }
}

type RenewalFailure = { kind: "unauthorized" | "transient" | "rate_limited"; retryAfterMs?: number };
export class GithubRenewalError extends Error {
  constructor(readonly failure: RenewalFailure) { super("GITHUB_RENEWAL_UNAVAILABLE"); }
}

export function githubRenewalFailure(error: unknown): RenewalFailure {
  return error instanceof GithubRenewalError ? error.failure : {kind:"transient"};
}

function renewalHttpError(failure?: OAuthHttpFailure): never {
  const status = failure?.status;
  if (failure && (status === 429 || (status === 403 &&
      (failure.headers.has("retry-after") || failure.headers.get("x-ratelimit-remaining") === "0")))) {
    throw new GithubRenewalError(githubRateLimit(failure.headers));
  }
  const unauthorized = status === 400 || status === 401 || status === 403 || status === 404 || status === 410 || status === 422;
  throw new GithubRenewalError({kind: unauthorized ? "unauthorized" : "transient"});
}

const permissionBatchSize = 4;

async function checkAdministrator(context: RequestContext, name: string, proof: GithubInstallationBinding, token: string) {
  const {send, signal, reject} = context;
  signal.throwIfAborted();
  const path = apiRoot + "/repos/" + name + "/collaborators/" + proof.login + "/permission";
  const permission = await oauthJson(send, path, {method:"GET", headers:headers(token), signal}, 64 * 1024, reject);
  const user = permission.user;
  if (permission.permission !== "admin" || !oauthRecord(user) || user.type !== "User" ||
      user.id !== proof.userId || !validGithubAdminLogin(user.login) ||
      user.login.toLowerCase() !== proof.login.toLowerCase() ||
      (user.permissions !== undefined && (!oauthRecord(user.permissions) || user.permissions.admin !== true))) return unavailable();
}

function rejectFailedPermissions(results: PromiseSettledResult<void>[]) {
  let failed = false;
  let rateLimit: RenewalFailure | undefined;
  for (const result of results) {
    if (result.status === "fulfilled") continue;
    failed = true;
    const failure = result.reason;
    if (failure instanceof ConvexError || (failure instanceof GithubRenewalError && failure.failure.kind === "unauthorized")) {
      throw new GithubRenewalError({kind:"unauthorized"});
    }
    const outcome = githubRenewalFailure(failure);
    if (outcome.kind === "rate_limited" && (!rateLimit || (outcome.retryAfterMs ?? 0) > (rateLimit.retryAfterMs ?? 0))) {
      rateLimit = outcome;
    }
  }
  if (failed) throw new GithubRenewalError(rateLimit ?? {kind:"transient"});
}

export async function renewGithubInstallation(send: typeof fetch, config: Config, binding: Binding,
  proof: GithubInstallationBinding): Promise<ProviderTokens> {
  try {
    const {accountId, requestedScopes} = binding;
    const verified = installationBinding(binding, proof);
    if (!requestedScopes || config.appId !== verified.appId || config.clientId !== verified.clientId) return unavailable();
    const signal = AbortSignal.timeout(30_000);
    const context = {send, signal, reject: renewalHttpError};
    const installation = await installationGrant(context, config, accountId, requestedScopes);
    const grant = await mint(context, installation, requestedScopes, verified);
    // Honor failures in this group before sending more requests under the same installation.
    for (let i = 0; i < verified.repositories.length; i += permissionBatchSize) {
      const batch = verified.repositories.slice(i, i + permissionBatchSize);
      const results = await Promise.allSettled(batch.map(({name}) => checkAdministrator(context, name, verified, grant.accessToken)));
      rejectFailedPermissions(results);
    }
    signal.throwIfAborted();
    if (grant.expiresAt <= Date.now()) return unavailable();
    return grant;
  } catch (error) {
    if (error instanceof GithubRenewalError) throw error;
    throw new GithubRenewalError({kind: error instanceof ConvexError ? "unauthorized" : "transient"});
  }
}
