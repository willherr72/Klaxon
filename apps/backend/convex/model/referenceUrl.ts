const credentialParameters = new Set([
  "token", "bearer", "authorization", "access_token", "refresh_token", "id_token", "auth_token", "bearer_token",
  "accesstoken", "refreshtoken", "idtoken", "authtoken", "bearertoken",
  "api_key", "apikey", "x-api-key", "client_secret", "oauth_token", "oauth_signature",
  "sig", "signature", "x-amz-signature", "x-amz-security-token", "x-goog-signature",
]);

function hasCredential(params: URLSearchParams) {
  for (const [name, value] of params) {
    if (value && credentialParameters.has(name.toLowerCase())) return true;
  }
  return false;
}

export function hasReferenceCredential(input: URL | string) {
  let url: URL;
  try {
    url = typeof input === "string" ? new URL(input) : input;
  } catch {
    // Older v1 archives allow arbitrary strings in this field.
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (hasCredential(url.searchParams)) return true;
  // A fragment may be a parameter list or a route followed by its query.
  // Keep a literal question mark inside a parameter value as part of that value.
  const fragment = url.hash.slice(1).replace(/^[^?=&]*\?/, "");
  return hasCredential(new URLSearchParams(fragment));
}
