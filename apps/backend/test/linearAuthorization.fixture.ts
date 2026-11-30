// Copied only into the disposable Convex test tree. Every result is local.
export const syntheticLinearAuthorization: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  if (init?.redirect !== "error" || request.method !== "POST") return new Response(null, { status: 400 });
  if (request.url === "https://api.linear.app/oauth/token") {
    const form = new URLSearchParams(await request.text());
    if (form.get("client_id") !== process.env.KLAXON_LINEAR_CLIENT_ID ||
        form.get("client_secret") !== process.env.KLAXON_LINEAR_CLIENT_SECRET) return new Response(null, { status: 401 });
    if (form.get("grant_type") === "refresh_token") {
      if (process.env.KLAXON_FIXTURE_LIMIT_LINEAR_RENEWAL === "true") {
        return Response.json({ error: "rate_limited" }, { status: 429, headers: { "Retry-After": "30" } });
      }
      const previous = ["fixture-renew-first", "fixture-renew-second"].indexOf(form.get("refresh_token") ?? "");
      if (previous < 0 || form.has("scope") || form.has("code")) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return Response.json({ access_token: previous === 0 ? "fixture-access-second" : "fixture-access-third",
        refresh_token: previous === 0 ? "fixture-renew-second" : "fixture-renew-third",
        token_type: "Bearer", scope: "read", expires_in: 3600 });
    }
    const verifier = form.get("code_verifier") ?? "";
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
      .replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
    if (form.get("grant_type") !== "authorization_code" || form.get("redirect_uri") !== process.env.KLAXON_LINEAR_REDIRECT_URI ||
        !/^[a-zA-Z0-9_-]{43}$/.test(verifier) || form.get("code") !== "fixture-" + challenge) {
      return new Response(null, { status: 400 });
    }
    return Response.json({ access_token: "fixture-access-first", refresh_token: "fixture-renew-first",
      token_type: "Bearer", scope: "read", expires_in: 1 });
  }
  if (request.url === "https://api.linear.app/graphql" &&
      ["Bearer fixture-access-first", "Bearer fixture-access-second", "Bearer fixture-access-third"]
        .includes(request.headers.get("Authorization") ?? "")) {
    const { query } = await request.json();
    if (/\bviewer\s*\{\s*id\s*\}/.test(query) && !/\b(?:mutation|subscription)\b/.test(query)) {
      return Response.json({ data: { viewer: { id: "technician" } } });
    }
  }
  return new Response(null, { status: 400 });
};
