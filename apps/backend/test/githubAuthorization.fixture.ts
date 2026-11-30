// This transport is available only in the disposable backend copy.
import { base64url, importJWK, jwtVerify } from "jose";

const appId = 731, installationId = 832, repoId = 934;
const login = "fixture-org", name = "planner", fullName = login + "/" + name;
const granted = { pull_requests: "read", metadata: "read" };
const userToken = "inert-github-fixture-user-token";
const actor = { id: 1611, login: "fixture-admin", type: "User" };
const denied = () => new Response(null, { status: 403 });

export const syntheticGithubAuthorization: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  if (init?.redirect !== "error") return denied();
  const url = new URL(request.url);
  if (request.method === "POST" && request.url === "https://github.com/login/oauth/access_token") {
    const form = new URLSearchParams(await request.text());
    const verifier = form.get("code_verifier") ?? "";
    const challenge = base64url.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
    if (!/^[A-Za-z0-9_-]{43}$/.test(verifier) || form.get("code") !== "fixture-" + challenge ||
        form.get("client_id") !== process.env.KLAXON_GITHUB_CLIENT_ID ||
        form.get("client_secret") !== process.env.KLAXON_GITHUB_CLIENT_SECRET ||
        form.get("redirect_uri") !== process.env.KLAXON_GITHUB_REDIRECT_URI) return denied();
    return Response.json({ token_type: "bearer", access_token: userToken, scope: "", expires_in: 28800 });
  }
  if (url.origin !== "https://api.github.com") return denied();
  const admin = process.env.KLAXON_FIXTURE_GITHUB_ADMIN === "yes";
  const repo = { id: repoId, name, full_name: fullName, owner: { type: "Organization", login }, private: true,
    permissions: { admin, push: admin, pull: true } };
  const auth = request.headers.get("authorization") ?? "";
  const firstExpiry = Number(process.env.KLAXON_FIXTURE_GITHUB_FIRST_EXPIRES_AT ?? 0);
  const renewed = firstExpiry > 0 && Date.now() >= firstExpiry;
  const installationToken = renewed ? "inert-renewed-provider-fixture" : "inert-local-provider-fixture";
  if (auth === "Bearer " + installationToken && request.method === "GET") {
    if (url.pathname === "/installation/repositories") return Response.json({ total_count: 1, repositories: [repo] });
    if (url.pathname === "/repos/" + fullName + "/collaborators/" + actor.login + "/permission") {
      return Response.json({ permission: admin ? "admin" : "read", role_name: admin ? "admin" : "read",
        user: { ...actor, permissions: repo.permissions } });
    }
    return denied();
  }
  if (auth === "Bearer " + userToken) {
    if (request.method === "GET" && url.pathname === "/user") return Response.json(actor);
    if (request.method === "GET" && url.pathname === "/user/installations/832/repositories") {
      return Response.json({ total_count: 1, repositories: [repo] });
    }
    return denied();
  }
  if (!auth.startsWith("Bearer ")) return denied();
  const key = await importJWK(JSON.parse(process.env.KLAXON_FIXTURE_GITHUB_PUBLIC_JWK ?? "{}"), "RS256");
  const { payload } = await jwtVerify(auth.slice(7), key, { algorithms: ["RS256"], requiredClaims: ["iat", "exp", "iss"] });
  if (![String(appId), process.env.KLAXON_GITHUB_CLIENT_ID].includes(String(payload.iss))) return denied();
  const path = "/app/installations/" + installationId;
  if (url.pathname === path && request.method === "GET") {
    return Response.json({ id: installationId, app_id: appId, client_id: process.env.KLAXON_GITHUB_CLIENT_ID,
      account: repo.owner, repository_selection: "selected", permissions: granted, suspended_at: null, target_type: "Organization" });
  }
  if (url.pathname === path + "/access_tokens" && request.method === "POST") {
    const { repository_ids, permissions } = await request.json();
    if (!Array.isArray(repository_ids) || repository_ids.length !== 1 || repository_ids[0] !== repoId ||
        !permissions || permissions.pull_requests !== "read" || Object.keys(permissions).some(key =>
          key !== "pull_requests" && !(key === "metadata" && permissions.metadata === "read"))) return denied();
    const expiresAt = !renewed && firstExpiry > 0 ? firstExpiry : Date.now() + 3_600_000;
    return Response.json({ token: installationToken, expires_at: new Date(expiresAt).toISOString(),
      permissions: granted, repository_selection: "selected" }, { status: 201 });
  }
  return denied();
};
