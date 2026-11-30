import { githubAuthorizationUrl, githubOAuthConfig } from "./model/githubOAuth";
import { defineProviderAuthorization } from "./model/providerAuthorization";

export const { start, claim, finish } = defineProviderAuthorization("github", githubOAuthConfig, githubAuthorizationUrl);
