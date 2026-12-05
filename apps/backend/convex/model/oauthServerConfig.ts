import { CompactSign, compactVerify, importJWK, type JWK } from "jose";

// Configuration for Klaxon's built-in OAuth 2.1 authorization server. It is
// active only when the site origin and a valid signing key are configured.
// Any malformed setting turns the whole server off (fail closed).

type Environment = Readonly<Record<string, string | undefined>>;
export type PublicJwk = { kty: "RSA"; kid: string; n: string; e: string; alg: "RS256"; use: "sig" };
export type RedirectRule = { origin: string; path: string; segment: boolean };
export type ServerConfig = {
  issuer: string;
  resource: string;
  signingKey: JWK & { kid: string };
  publicKeys: PublicJwk[];
  redirectRules: RedirectRule[];
};

export const serverRoutes = {
  metadata: "/.well-known/oauth-authorization-server",
  resourceMetadata: "/.well-known/oauth-protected-resource/mcp",
  resourceMetadataRoot: "/.well-known/oauth-protected-resource",
  jwks: "/oauth/jwks",
  register: "/oauth/register",
  authorize: "/oauth/authorize",
  token: "/oauth/token",
  revoke: "/oauth/revoke",
} as const;

// ChatGPT's documented connector callbacks: the stable URI used with servers
// that return RFC 9207 `iss`, and the per-connection callback form.
export const defaultRedirectAllowlist = [
  "https://chatgpt.com/connector_platform_oauth_redirect",
  "https://chatgpt.com/connector/oauth/*",
];

const base64url = /^[A-Za-z0-9_-]+$/u;
const keyId = /^[A-Za-z0-9_-]{1,64}$/u;
const segment = /^[A-Za-z0-9_-]{1,128}$/u;

function origin(value: string | undefined) {
  if (!value || !/^https:\/\/[a-z0-9.-]+(?::\d{1,5})?$/u.test(value)) return;
  try {
    const url = new URL(value);
    return url.origin === value ? value : undefined;
  } catch { return; }
}

function rsaPublic(value: unknown, requirePrivate: boolean): PublicJwk | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const key = value as Record<string, unknown>;
  const { kty, kid, n, e, alg, use } = key;
  if (kty !== "RSA" || typeof kid !== "string" || !keyId.test(kid) || typeof n !== "string" || typeof e !== "string" ||
      !base64url.test(n) || !base64url.test(e) || n.length < 342 || n.length > 1366 || e.length > 8 ||
      (alg !== undefined && alg !== "RS256") || (use !== undefined && use !== "sig")) return;
  const privateFields = ["d", "p", "q", "dp", "dq", "qi"];
  if (requirePrivate && !privateFields.every(field => typeof key[field] === "string" && base64url.test(key[field] as string))) return;
  return { kty: "RSA", kid, n, e, alg: "RS256", use: "sig" };
}

function parseJson(value: string | undefined): unknown {
  if (!value || value.length > 16_384) return;
  try { return JSON.parse(value); } catch { return; }
}

// An entry is an exact HTTPS callback URL, or one ending in `/*`, which allows
// exactly one further path segment of letters, digits, `_` or `-`.
export function redirectRules(input: string | undefined): RedirectRule[] | undefined {
  const entries = input === undefined ? defaultRedirectAllowlist : input.split(/[\s,]+/u).filter(Boolean);
  if (entries.length < 1 || entries.length > 16) return;
  const rules: RedirectRule[] = [];
  for (const entry of entries) {
    const wildcard = entry.endsWith("/*");
    const text = wildcard ? entry.slice(0, -1) : entry;
    const url = canonicalRedirect(text);
    if (!url || (wildcard && !url.pathname.endsWith("/"))) return;
    rules.push({ origin: url.origin, path: url.pathname, segment: wildcard });
  }
  return rules;
}

// A registrable callback: canonical HTTPS URL, DNS host, no credentials,
// port, query or fragment.
export function canonicalRedirect(value: string) {
  if (value.length > 512 || /[\s#?*\\]|%2a/iu.test(value)) return;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash ||
        url.href !== value || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/u.test(url.hostname)) return;
    return url;
  } catch { return; }
}

export function allowedRedirect(config: Pick<ServerConfig, "redirectRules">, value: string) {
  const url = canonicalRedirect(value);
  if (!url) return false;
  return config.redirectRules.some(rule => url.origin === rule.origin && (rule.segment
    ? url.pathname.startsWith(rule.path) && segment.test(url.pathname.slice(rule.path.length))
    : url.pathname === rule.path));
}

let cached: { key: string; config: ServerConfig | undefined } | undefined;

export function serverConfig(values: Environment = process.env): ServerConfig | undefined {
  const raw = [values.CONVEX_SITE_URL, values.KLAXON_OAUTH_SIGNING_JWK, values.KLAXON_OAUTH_PREVIOUS_JWK,
    values.KLAXON_OAUTH_REDIRECT_URIS];
  const key = JSON.stringify(raw);
  if (cached?.key === key) return cached.config;
  const config = parse(values);
  cached = { key, config };
  return config;
}

function parse(values: Environment): ServerConfig | undefined {
  const issuer = origin(values.CONVEX_SITE_URL);
  if (!issuer || !values.KLAXON_OAUTH_SIGNING_JWK) return;
  const signing = parseJson(values.KLAXON_OAUTH_SIGNING_JWK);
  const current = rsaPublic(signing, true);
  if (!current) return;
  const publicKeys = [current];
  if (values.KLAXON_OAUTH_PREVIOUS_JWK !== undefined && values.KLAXON_OAUTH_PREVIOUS_JWK !== "") {
    const previous = rsaPublic(parseJson(values.KLAXON_OAUTH_PREVIOUS_JWK), false);
    if (!previous || previous.kid === current.kid) return;
    publicKeys.push(previous);
  }
  const allowlist = values.KLAXON_OAUTH_REDIRECT_URIS;
  const rules = redirectRules(allowlist === "" ? undefined : allowlist);
  if (!rules) return;
  const { kty, n, e, d, p, q, dp, dq, qi } = signing as Record<string, string>;
  return {
    issuer, resource: issuer + "/mcp", publicKeys, redirectRules: rules,
    signingKey: { kty, n, e, d, p, q, dp, dq, qi, kid: current.kid, alg: "RS256" },
  };
}

const usable = new WeakMap<ServerConfig, Promise<boolean>>();

function integer(value: string | undefined) {
  if (!value) throw new Error("Missing RSA parameter");
  const bytes = atob(value.replace(/-/gu, "+").replace(/_/gu, "/") + "=".repeat((4 - value.length % 4) % 4));
  let result = 0n;
  for (let index = 0; index < bytes.length; index++) result = (result << 8n) | BigInt(bytes.charCodeAt(index));
  return result;
}

// The CRT parameters must describe the same key as n, e and d. WebCrypto signs
// with the CRT values alone, so a mismatched d would otherwise go unnoticed.
function consistentRsa(key: JWK) {
  const [n, e, d, p, q, dp, dq, qi] = [key.n, key.e, key.d, key.p, key.q, key.dp, key.dq, key.qi].map(integer);
  return p > 1n && q > 1n && n === p * q && dp === d % (p - 1n) && dq === d % (q - 1n) &&
    (e * d) % (p - 1n) === 1n && (e * d) % (q - 1n) === 1n && (qi * q) % p === 1n;
}

// Proves once per configuration that the private key is a consistent RSA key,
// imports as an RS256 signing key and matches its published public key.
export function signingKeyWorks(config: ServerConfig) {
  let check = usable.get(config);
  if (!check) {
    check = (async () => {
      try {
        if (!consistentRsa(config.signingKey)) return false;
        const [privateKey, publicKey] = await Promise.all([importJWK(config.signingKey, "RS256"),
          importJWK(config.publicKeys[0], "RS256")]);
        const probe = await new CompactSign(new TextEncoder().encode("klaxon-oauth-key-check"))
          .setProtectedHeader({ alg: "RS256" }).sign(privateKey);
        await compactVerify(probe, publicKey, { algorithms: ["RS256"] });
        return true;
      } catch { return false; }
    })();
    usable.set(config, check);
  }
  return check;
}

// Returns the configuration only for requests addressed to the configured
// origin, and only when its signing key works.
export async function serverConfigFor(request: Request) {
  const config = serverConfig();
  if (!config || new URL(request.url).origin !== config.issuer) return;
  return await signingKeyWorks(config) ? config : undefined;
}
