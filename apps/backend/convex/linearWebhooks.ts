import { ConvexError, type Infer, v } from "convex/values";
import { internal } from "./_generated/api";
import { action, internalMutation, internalQuery, mutation, query, type QueryCtx } from "./_generated/server";
import { owned } from "./connections";
import { importFilters } from "./linearSync";
import { activeLinearConsent, canonicalLinearWebhookId, claimFor, currentWebhook, openLinearWebhookSecret,
  revokeLinearWebhook, sealLinearWebhookSecret, type LinearWebhookProof } from "./model/linearWebhookBinding";
import { requireExpectedRevision, runOperation, type OperationResult } from "./model/operations";

const target = { workspaceId: v.id("workspaces"), publicId: v.string() };
const write = { ...target, operationId: v.string(), expectedRevision: v.number(), expectedHookRevision: v.number() };
const registration = { ...write, organizationId: v.string(), webhookId: v.string() };
const targetArgs = v.object(target);

async function ownedLinear(ctx: QueryCtx, { workspaceId, publicId }: Infer<typeof targetArgs>) {
  const access = await owned(ctx, workspaceId, publicId);
  if (access.connection.provider !== "linear") throw new ConvexError("LINEAR_WEBHOOK_UNAVAILABLE");
  return access;
}

function callbackUrl() {
  const site = process.env.CONVEX_SITE_URL;
  if (!site || !URL.canParse(site)) throw new ConvexError("LINEAR_WEBHOOK_UNAVAILABLE");
  const url = new URL(site);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) || url.username || url.password ||
      url.search || url.hash || url.pathname !== "/") throw new ConvexError("LINEAR_WEBHOOK_UNAVAILABLE");
  return url.origin + "/integrations/linear/webhook";
}

export const status = query({
  args: target,
  handler: async (ctx, args) => {
    const { connection } = await ownedLinear(ctx, args);
    const claim = connection.linearWebhookClaimId && await ctx.db.get("linearWebhookClaims", connection.linearWebhookClaimId);
    const hook = claim?.connectionId === connection._id && claim.registration;
    return { callbackUrl: callbackUrl(), revision: connection.linearWebhookRevision ?? 0, enabled: !!hook,
      ...(hook && { webhookId: hook.webhookId, organizationId: hook.organizationId }) };
  },
});

export const prepareRegistration = internalQuery({
  args: target,
  handler: async (ctx, args) => {
    const { connection } = await ownedLinear(ctx, args);
    if (!await activeLinearConsent(ctx.db, connection)) throw new ConvexError("LINEAR_WEBHOOK_UNAVAILABLE");
    return { connectionId: connection._id, userId: connection.userId };
  },
});

// Only the action receives the raw signing secret. The transactional write receives its envelope.
export const register = action({
  args: { ...registration, signingSecret: v.string() },
  handler: async (ctx, { signingSecret, ...args }): Promise<OperationResult> => {
    const target = { workspaceId: args.workspaceId, publicId: args.publicId };
    const owner = await ctx.runQuery(internal.linearWebhooks.prepareRegistration, target);
    const webhookId = canonicalLinearWebhookId(args.webhookId);
    const organizationId = canonicalLinearWebhookId(args.organizationId);
    const hookRevision = args.expectedHookRevision + 1;
    if (!webhookId || !organizationId || !Number.isSafeInteger(hookRevision) || hookRevision < 1)
      throw new ConvexError("LINEAR_WEBHOOK_INVALID");
    const proof: LinearWebhookProof = { ...owner, workspaceId: target.workspaceId, connectionRevision: args.expectedRevision,
      hookRevision, webhookId, organizationId };
    const envelope = await sealLinearWebhookSecret(proof, signingSecret);
    return ctx.runMutation(internal.linearWebhooks.commitRegistration, { ...args, webhookId, organizationId, ...envelope });
  },
});

export const commitRegistration = internalMutation({
  args: { ...registration, sealed: v.string(), iv: v.string() },
  handler: async (ctx, args): Promise<OperationResult> => {
    const { workspace, userId, connection } = await ownedLinear(ctx, args);
    if (!await activeLinearConsent(ctx.db, connection)) throw new ConvexError("LINEAR_WEBHOOK_UNAVAILABLE");
    const { webhookId, organizationId, expectedRevision, expectedHookRevision, operationId, publicId, iv, sealed } = args;
    const hookRevision = expectedHookRevision + 1;
    const proof = { workspaceId: workspace._id, userId, connectionId: connection._id, connectionRevision: expectedRevision,
      hookRevision, webhookId, organizationId };
    const signingSecret = await openLinearWebhookSecret({ proof, iv, sealed });
    // runOperation persists only the canonical fingerprint. Retries generate a fresh encryption IV.
    return runOperation(ctx.db, { workspace, actor: { kind: "user", userId }, origin: "app", action: "connection.registerLinearWebhook",
      targetPublicId: publicId, expectedRevision, operationId, input: { webhookId, organizationId, expectedHookRevision, signingSecret } },
    async ({ db }) => {
      requireExpectedRevision(expectedRevision, connection.revision);
      requireExpectedRevision(expectedHookRevision, connection.linearWebhookRevision ?? 0);
      const { claim, webhookIdHash } = await claimFor(db, webhookId);
      if (claim && claim.connectionId !== connection._id) throw new ConvexError("LINEAR_WEBHOOK_ID_IN_USE");
      if (connection.linearWebhookClaimId && connection.linearWebhookClaimId !== claim?._id)
        await revokeLinearWebhook(db, connection);
      const registration = { webhookId, organizationId, iv, sealed };
      const claimId = claim?._id ?? await db.insert("linearWebhookClaims", { webhookIdHash, connectionId: connection._id, registration });
      if (claim) await db.patch(claim._id, { registration });
      await db.patch(connection._id, { linearWebhookClaimId: claimId, linearWebhookRevision: hookRevision });
      return { target: { kind: "connection", id: connection._id }, targetPublicId: publicId, beforeRevision: expectedRevision, revision: expectedRevision };
    });
  },
});

export const remove = mutation({
  args: write,
  handler: async (ctx, args) => {
    const { workspace, userId, connection } = await ownedLinear(ctx, args);
    const { operationId, expectedRevision, expectedHookRevision, publicId } = args;
    return runOperation(ctx.db, { workspace, actor: { kind: "user", userId }, origin: "app", action: "connection.removeLinearWebhook",
      targetPublicId: publicId, operationId, expectedRevision, input: { expectedHookRevision } }, async ({ db }) => {
      requireExpectedRevision(expectedRevision, connection.revision);
      requireExpectedRevision(expectedHookRevision, connection.linearWebhookRevision ?? 0);
      if (!connection.linearWebhookClaimId) throw new ConvexError("LINEAR_WEBHOOK_UNAVAILABLE");
      await revokeLinearWebhook(db, connection);
      return { target: { kind: "connection", id: connection._id }, targetPublicId: publicId, beforeRevision: expectedRevision, revision: expectedRevision };
    });
  },
});

export const lookup = internalQuery({
  args: { webhookId: v.string() },
  handler: async ({ db }, { webhookId }) => {
    const current = await currentWebhook(db, webhookId);
    if (!current) return null;
    const { row, proof, iv, sealed } = current;
    const filters = await importFilters(db, row);
    const scopeIds = row.scopeIds.filter(id => filters.every(filter => !filter.scopeIds || filter.scopeIds.includes(id)));
    const excludedObjectIds = [...new Set(filters.flatMap(filter => filter.excludedObjectIds ?? []))];
    return { proof, iv, sealed, accountId: row.accountId, scopeIds, excludedObjectIds };
  },
});
