import { exchangeGithubAuthorization, githubOAuthConfig } from "./githubOAuth";
import { authorizationVerifier } from "./providerAuthorizationProof";
import { providerOAuthCallback } from "./providerOAuthCallback";

export function defineGithubOAuthCallback(send: typeof fetch = (url, options) => fetch(url, options)) {
  return providerOAuthCallback("github", async (pending, code) => {
    const config = githubOAuthConfig();
    if (config.appId !== pending.appId || config.clientId !== pending.clientId || config.redirectUri !== pending.redirectUri) {
      throw new Error("GitHub configuration changed");
    }
    return exchangeGithubAuthorization(send, config, code, await authorizationVerifier("github", pending.nonce), pending.binding);
  }, "Review the saved installation ID, selected repositories, and administrator access in Klaxon Settings, then start again.");
}
