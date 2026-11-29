import { providerOAuthCallback } from "./providerOAuthCallback";
import { linearVerifier } from "./linearAuthorizationProof";
import { exchangeLinearAuthorization, linearOAuthConfig } from "./linearOAuth";

export function defineLinearOAuthCallback(send: typeof fetch = (url, options) => fetch(url, options)) {
  return providerOAuthCallback("linear", async (pending, code) => {
    const config = linearOAuthConfig();
    if (config.clientId !== pending.clientId || config.redirectUri !== pending.redirectUri) {
      throw new Error("Linear configuration changed");
    }
    return exchangeLinearAuthorization(send, config, code, await linearVerifier(pending.nonce), pending.binding.accountId);
  });
}
