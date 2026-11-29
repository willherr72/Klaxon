import { ConvexError } from "convex/values";
import { base64url } from "jose";

const utf8 = new TextEncoder();

// A database nonce lets retries reconstruct the same state and S256 verifier.
// Neither capability is stored or passed in a registered internal function.
export const authorizationProviders = {
  linear: { title: "Linear", table: "linearAuthorizationAttempts" },
  outlook: { title: "Outlook", table: "outlookAuthorizationAttempts" },
  github: { title: "GitHub", table: "githubAuthorizationAttempts" },
} as const;
export type OAuthProvider = keyof typeof authorizationProviders;

async function derive(provider: OAuthProvider, purpose: "state" | "verifier" | "oidc-nonce", nonce: string) {
  const encoded = process.env.KLAXON_PROVIDER_STORAGE_KEY ?? "";
  const code = provider.toUpperCase() + "_AUTHORIZATION_UNAVAILABLE";
  if (!/^[A-Za-z0-9_-]{43}$/.test(encoded)) throw new ConvexError({ code });
  const bytes = new Uint8Array(base64url.decode(encoded));
  if (base64url.encode(bytes) !== encoded) throw new ConvexError({ code });
  const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signed = await crypto.subtle.sign("HMAC", key, utf8.encode(JSON.stringify([`klaxon-${provider}-oauth-v1`, purpose, nonce])));
  return base64url.encode(new Uint8Array(signed));
}

export const authorizationState = (provider: OAuthProvider, nonce: string) => derive(provider, "state", nonce);
export const authorizationVerifier = (provider: OAuthProvider, nonce: string) => derive(provider, "verifier", nonce);
export const outlookVerifier = (nonce: string) => authorizationVerifier("outlook", nonce);
export const outlookOidcNonce = (nonce: string) => derive("outlook", "oidc-nonce", nonce);
export async function authorizationChallenge(provider: OAuthProvider, nonce: string) {
  const verifier = await authorizationVerifier(provider, nonce);
  return base64url.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(verifier))));
}
