import { makeFunctionReference } from "convex/server";
import { httpAction } from "../_generated/server";
import { sha256 } from "./operations";
import { authorizationProviders, type OAuthProvider } from "./providerAuthorizationProof";
import { oauthCallbackParams } from "./providerOAuthHttp";
import { sealProviderTokens, type ProviderTokens } from "./providerTokens";

type Pending = { binding: Parameters<typeof sealProviderTokens>[0]; expectedSecretRevision: number;
  nonce: string; clientId: string; redirectUri: string; tenantId?: string; appId?: string };

function outcome(provider: string, complete: boolean, retryGuidance?: string) {
  const text = complete ? "sign-in complete. Return to Klaxon Settings." :
    "sign-in was not completed. " + (retryGuidance ?? "Return to Klaxon Settings to start again.");
  return new Response(provider + " " + text, { status: complete ? 200 : 400, headers: {
    "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'", "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  } });
}

export function providerOAuthCallback(provider: OAuthProvider,
  exchange: (pending: Pending, code: string) => Promise<ProviderTokens>, retryGuidance?: string) {
  const { title } = authorizationProviders[provider];
  const module = provider + "Authorization";
  const claim = makeFunctionReference<"mutation", { stateHash: string }, Pending>(module + ":claim");
  const finish = makeFunctionReference<"mutation", {
    stateHash: string; accountId: string; grantedScopes: string[]; iv: string; sealed: string;
  }, null>(module + ":finish");
  return httpAction(async (ctx, request) => {
    try {
      const { state, code } = oauthCallbackParams(request, () => { throw new Error("Invalid callback"); });
      const stateHash = await sha256(new TextEncoder().encode(state));
      const pending = await ctx.runMutation(claim, { stateHash });
      const grantedScopes = pending.binding.requestedScopes;
      if (!code || !grantedScopes) return outcome(title, false, retryGuidance);
      const tokens = await exchange(pending, code);
      const envelope = await sealProviderTokens(pending.binding, pending.expectedSecretRevision + 1, tokens);
      await ctx.runMutation(finish, { stateHash, accountId: pending.binding.accountId, grantedScopes, ...envelope });
      return outcome(title, true);
    } catch {
      // Exchange and signature errors can contain sensitive provider material.
      return outcome(title, false, retryGuidance);
    }
  });
}
