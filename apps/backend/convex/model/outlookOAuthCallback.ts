import { outlookOidcNonce, outlookVerifier } from "./providerAuthorizationProof";
import { providerOAuthCallback } from "./providerOAuthCallback";
import { exchangeOutlookAuthorization, outlookOAuthConfig, outlookUnavailable } from "./outlookOAuth";

export function defineOutlookOAuthCallback(send: typeof fetch = (url, options) => fetch(url, options)) {
  return providerOAuthCallback("outlook", async (pending, code) => {
    const config = outlookOAuthConfig();
    if (config.clientId !== pending.clientId || config.tenantId !== pending.tenantId ||
        config.redirectUri !== pending.redirectUri) return outlookUnavailable();
    return exchangeOutlookAuthorization(send, config, code, await outlookVerifier(pending.nonce),
      await outlookOidcNonce(pending.nonce), pending.binding.accountId);
  });
}
