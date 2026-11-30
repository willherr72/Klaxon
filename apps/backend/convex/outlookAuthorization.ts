import { outlookAuthorizationUrl, outlookOAuthConfig } from "./model/outlookOAuth";
import { defineProviderAuthorization } from "./model/providerAuthorization";
import { outlookOidcNonce } from "./model/providerAuthorizationProof";

export const { start, claim, finish } = defineProviderAuthorization("outlook", outlookOAuthConfig,
  async (config, state, challenge, seed) => outlookAuthorizationUrl(config, state, challenge, await outlookOidcNonce(seed)));
