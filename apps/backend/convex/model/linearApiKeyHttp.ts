import { readBoundedJson } from "./agentHttp";

// Linear personal API keys look like `lin_api_` followed by an alphanumeric secret.
export const linearApiKeyPattern = /^lin_api_[A-Za-z0-9]{20,128}$/u;

/**
 * Linear sends personal API keys bare and OAuth access tokens as a Bearer credential.
 * https://linear.app/developers/graphql#authentication
 */
export function linearAuthorizationHeader(credential: string) {
  return linearApiKeyPattern.test(credential) ? credential : "Bearer " + credential;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type LinearKeyViewer = { kind: "viewer"; id: string } | { kind: "rejected" } | { kind: "unverified" };

export async function verifyLinearApiKey(send: typeof fetch, key: string): Promise<LinearKeyViewer> {
  try {
    const response = await send("https://api.linear.app/graphql", {
      method: "POST", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(15_000),
      headers: { Authorization: linearAuthorizationHeader(key), Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ query: "query KlaxonLinearViewer { viewer { id } }" }),
    });
    if (response.status === 401 || response.status === 403) return { kind: "rejected" };
    if (response.status !== 200 && response.status !== 400) return { kind: "unverified" };
    const body = await readBoundedJson(response, 16_384);
    if (record(body) && Array.isArray(body.errors)) {
      const codes = body.errors.map(error => record(error) && record(error.extensions) && error.extensions.code);
      return codes.includes("AUTHENTICATION_ERROR") || codes.includes("UNAUTHENTICATED") ? { kind: "rejected" } : { kind: "unverified" };
    }
    const id = record(body) && record(body.data) && record(body.data.viewer) ? body.data.viewer.id : undefined;
    return typeof id === "string" && id.length > 0 && id.length <= 512 ? { kind: "viewer", id } : { kind: "unverified" };
  } catch {
    // Network and parse errors never echo the key.
    return { kind: "unverified" };
  }
}
