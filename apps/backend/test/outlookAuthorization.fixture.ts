// Only the disposable backend installs this transport. The browser fixture signs
// its own Microsoft identity response and leaves the public key here for verification.
export const syntheticOutlookAuthorization: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  const authority = "https://login.microsoftonline.com/" + process.env.KLAXON_OUTLOOK_TENANT_ID;
  if (init?.redirect !== "error") return new Response(null, { status: 400 });
  if (request.method === "GET" && request.url === authority + "/discovery/v2.0/keys") {
    return Response.json({ keys: [JSON.parse(process.env.KLAXON_FIXTURE_OUTLOOK_PUBLIC_JWK!)] });
  }
  if (request.method !== "POST" || request.url !== authority + "/oauth2/v2.0/token") {
    return new Response(null, { status: 400 });
  }
  const reply = JSON.parse(process.env.KLAXON_FIXTURE_OUTLOOK_CODE_RESPONSE!);
  const form = new URLSearchParams(await request.text());
  const verifier = form.get("code_verifier") ?? "";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  if (form.get("code") !== reply.code || challenge !== reply.challenge || form.get("grant_type") !== "authorization_code" ||
      form.get("client_id") !== process.env.KLAXON_OUTLOOK_CLIENT_ID ||
      form.get("client_secret") !== process.env.KLAXON_OUTLOOK_CLIENT_SECRET ||
      form.get("redirect_uri") !== process.env.KLAXON_OUTLOOK_REDIRECT_URI) {
    return new Response(null, { status: 400 });
  }
  if (process.env.KLAXON_FIXTURE_OUTLOOK_GRAPH_PORT) {
    const renewed = process.env.KLAXON_FIXTURE_OUTLOOK_REAUTHORIZATION === "yes";
    return Response.json({ token_type: "Bearer", expires_in: renewed ? 3600 : 20, scope: "Calendars.ReadBasic",
      access_token: renewed ? process.env.KLAXON_FIXTURE_OUTLOOK_SECOND_TOKEN : process.env.KLAXON_FIXTURE_OUTLOOK_FIRST_TOKEN,
      id_token: reply.idToken });
  }
  return Response.json({ token_type: "Bearer", expires_in: 3600, scope: "Calendars.ReadBasic",
    access_token: process.env.KLAXON_FIXTURE_OUTLOOK_REAUTHORIZATION === "yes"
      ? "inert-local-reauthorized-fixture" : "inert-local-provider-fixture", id_token: reply.idToken });
};
