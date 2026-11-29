import { v, type Infer } from "convex/values";
import { env } from "../_generated/server";

type Environment = Readonly<Record<string, string | undefined>>;
export type OAuthConfig = { issuer: string; jwksUrl: string; resource: string };

function httpsUrl(value: string) {
  if (/[\s?#]/u.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return undefined;
    return url;
  } catch {
    return undefined;
  }
}

export function validOAuthConfig(config: OAuthConfig) {
  const resource = httpsUrl(config.resource);
  return resource?.pathname === "/mcp" && resource.href === config.resource
    && !!httpsUrl(config.issuer) && !!httpsUrl(config.jwksUrl);
}

export function oauthConfig(values: Environment = env): OAuthConfig | undefined {
  const issuer = values.KLAXON_OAUTH_ISSUER;
  const jwksUrl = values.KLAXON_OAUTH_JWKS_URL;
  const resource = values.KLAXON_OAUTH_RESOURCE;
  if (!issuer || !jwksUrl || !resource) return undefined;
  const config = { issuer, jwksUrl, resource };
  return validOAuthConfig(config) ? config : undefined;
}

export function validOAuthIdentity(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256
    && value === value.trim() && !/[\x00-\x1f\x7f]/u.test(value);
}

export const principalFields = { issuer: v.string(), subject: v.string(), clientId: v.string() };
export const oauthPrincipal = v.object(principalFields);
export type OAuthPrincipal = Infer<typeof oauthPrincipal>;
type Mapping = OAuthPrincipal & { workspacePublicId: string; credentialPublicId: string };

export function samePrincipal(left: OAuthPrincipal | undefined, right: OAuthPrincipal) {
  return left?.issuer === right.issuer && left.subject === right.subject && left.clientId === right.clientId;
}

// A small operator-managed deployment allowlist. Ambiguous or malformed lists disable binding.
export function oauthBindings(): Mapping[] {
  const input = process.env.KLAXON_OAUTH_BINDINGS;
  if (!input || input.length > 32_768) return [];
  const config = oauthConfig();
  if (!config) return [];
  try {
    const mappings = JSON.parse(input);
    if (!Array.isArray(mappings) || mappings.length > 64) return [];
    const principals = new Set<string>(), targets = new Set<string>();
    for (const entry of mappings) {
      if (!entry || typeof entry !== "object" ||
        !["issuer","subject","clientId","workspacePublicId","credentialPublicId"].every(k =>
          typeof entry[k] === "string" && entry[k].length > 0 && entry[k].length <= 512)) return [];
      const issuer = new URL(entry.issuer);
      if (issuer.protocol !== "https:" || issuer.search || issuer.hash || issuer.username || issuer.password) return [];
      const principal = JSON.stringify([entry.issuer, entry.subject, entry.clientId]);
      const target = JSON.stringify([entry.workspacePublicId, entry.credentialPublicId]);
      if (principals.has(principal) || targets.has(target)) return [];
      principals.add(principal);
      targets.add(target);
    }
    return mappings.filter((entry: Mapping) => entry.issuer === config.issuer
      && validOAuthIdentity(entry.subject) && validOAuthIdentity(entry.clientId));
  } catch {
    return [];
  }
}
