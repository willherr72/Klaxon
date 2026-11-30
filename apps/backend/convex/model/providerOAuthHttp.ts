import { readBoundedJson } from "./agentHttp";

type Reject = () => never;
export type OAuthHttpFailure = { status: number; headers: Headers };
export const validOAuthToken = (value: unknown): value is string => typeof value === "string" && /^[!-~]{1,8192}$/.test(value);
export function oauthRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validOAuthRedirect(redirectUri: string, path: string) {
  if (!URL.canParse(redirectUri)) return false;
  const url = new URL(redirectUri);
  const loopback = url.protocol === "http:" && url.hostname === "127.0.0.1" && !!url.port;
  return (url.protocol === "https:" || loopback) && redirectUri === url.origin + path;
}

export function oauthCallbackParams(request: Request, reject: Reject): { state: string; code?: string } {
  if (request.method !== "GET" || request.url.length > 8192) return reject();
  const params = new URL(request.url).searchParams;
  const states = params.getAll("state"), codes = params.getAll("code"), errors = params.getAll("error");
  if (states.length !== 1 || !/^[A-Za-z0-9_-]{43}$/.test(states[0])) return reject();
  if (errors.length === 1 && errors[0] && !codes.length) return { state: states[0] };
  if (errors.length || codes.length !== 1 || !validOAuthToken(codes[0])) return reject();
  return { state: states[0], code: codes[0] };
}

export async function oauthJson(send: typeof fetch, url: string, init: RequestInit, limit: number,
  reject: (failure?: OAuthHttpFailure) => never, expectedStatus = 200) {
  let response: Response | undefined;
  let httpFailure: OAuthHttpFailure | undefined;
  try {
    response = await send(url, { ...init, redirect: "error", credentials: "omit", signal: init.signal ?? AbortSignal.timeout(15_000) });
    if (!response.redirected && (!response.url || response.url === url)) {
      if (response.status !== expectedStatus) {
        httpFailure = { status: response.status, headers: response.headers };
      } else if (response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() === "application/json") {
        const result = await readBoundedJson(response, limit);
        if (oauthRecord(result)) return result;
      }
    }
  } catch { return reject(); }
  finally { void response?.body?.cancel().catch(() => undefined); }
  return reject(httpFailure);
}
