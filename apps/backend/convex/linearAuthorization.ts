import { linearAuthorizationUrl, linearOAuthConfig } from "./model/linearOAuth";
import { defineProviderAuthorization } from "./model/providerAuthorization";

export const { start, claim, finish } = defineProviderAuthorization("linear", linearOAuthConfig, linearAuthorizationUrl);
