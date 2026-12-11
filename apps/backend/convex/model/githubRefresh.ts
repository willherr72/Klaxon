import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { validGrantedScopes } from "./connectionPolicy";
import { githubPrKey, manualReference } from "./githubPullRequest";
import { automaticImportsDeferred } from "./integrationCadenceJobs";

type Link = Doc<"externalLinks">;
type Connection = Doc<"integrationConnections">;
const maxConnections = 32;
export const maximumFailures = 5;
export const job = v.object({linkId: v.id("externalLinks"), operationId: v.string()});
export const jobLifetimeMs = 120_000;

export function manualPrKey(link: Link) {
  if (!manualReference(link) || !link.canonicalUrl || !URL.canParse(link.canonicalUrl)) return;
  const key = githubPrKey(new URL(link.canonicalUrl));
  if (key && Number(key.split("#")[1]) <= 2_147_483_647) return key;
}

export async function backedGithubSource(db: DatabaseReader, source: Connection) {
  const id = source.secretRef && db.normalizeId("integrationSecrets", source.secretRef);
  const secret = id ? await db.get(id) : null;
  return secret?.connectionId === source._id ? source : null;
}

export async function refreshSources(db: DatabaseReader, workspaceId: Id<"workspaces">, userId: Id<"users">, links: Link[]) {
  const repositories = new Set<string>();
  for (const link of links) {
    const key = manualPrKey(link);
    if (key) repositories.add(key.split("#")[0]);
  }
  if (!repositories.size) return [];
  const candidates = await db.query("integrationConnections").withIndex("by_workspace_user_provider_state", q =>
    q.eq("workspaceId", workspaceId).eq("userId", userId).eq("provider", "github").eq("state", "active")).take(maxConnections + 1);
  if (candidates.length > maxConnections) return [];
  const matches = candidates.filter(row => row.scopeIds.some(repo => repositories.has(repo.toLowerCase())) &&
    validGrantedScopes("github", row.requestedScopes, row.grantedScopes));
  const verified = await Promise.all(matches.map(row => backedGithubSource(db, row)));
  return verified.filter((row): row is Connection => row !== null);
}

export function selectRefreshSource(link: Link, sources: Connection[], prior: Connection | null | undefined) {
  const key = manualPrKey(link);
  if (!key) return;
  const [slug, prNumber] = key.split("#");
  const matches = sources.filter(source => source.scopeIds.some(repo => repo.toLowerCase() === slug));
  const cached = link.githubPullRequest;
  const priorActive = cached && matches.find(source => source._id === cached.connectionId);
  if (cached && !priorActive && !(prior?._id === cached.connectionId && prior.workspaceId === link.workspaceId &&
      prior.provider === "github" && prior.state === "disconnected")) return;
  const connection = priorActive || (matches.length === 1 ? matches[0] : undefined);
  if (!connection) return;
  const repository = connection.scopeIds.find(repo => repo.toLowerCase() === slug)!;
  return {connection, repository, number: Number(prNumber), key};
}

export function lastConfirmation(job: Link["githubRefreshJob"]) {
  // Successful jobs (including legacy rows) already timestamp the confirmation.
  return job?.lastResult === "confirmed" ? job.lastResultAt : job?.lastConfirmedAt;
}

export type AutomaticRefresh = NonNullable<NonNullable<Link["githubRefreshJob"]>["automatic"]>;

export async function cadenceAllowsRead(db: DatabaseReader, source: Connection, repository: string, automatic: AutomaticRefresh) {
  if (automaticImportsDeferred()) return false;
  const row = await db.get(automatic.checkpointId);
  const cadence = row?.githubCadence;
  return row?.workspaceId === source.workspaceId && row.connectionId === source._id &&
    row.stream === "github:auto:" + repository && !!cadence?.intervalHours && !cadence.usageDeferred &&
    cadence.ownerId === source.userId && cadence.connectionRevision === source.revision && cadence.revision === automatic.cadenceRevision;
}

export async function refreshStatus(db: DatabaseReader, link: Link, source: Connection, repository: string, now: number) {
  const stored = link.githubRefreshJob;
  const current = stored?.connectionId === source._id && stored.connectionRevision === source.revision &&
    stored.linkRevision === link.revision ? stored : undefined;
  const staleAutomatic = current?.operationId && current.automatic && !await cadenceAllowsRead(db, source, repository, current.automatic);
  const retryAt = Math.max(staleAutomatic ? 0 : current?.retryAt ?? 0, source.githubRateLimitedUntil ?? 0);
  let state: "ready" | "queued" | "exhausted" | "cooldown" = "ready";
  if (retryAt > now) {
    if ((current?.failures ?? 0) >= maximumFailures) state = "exhausted";
    else if (current?.operationId && (source.githubRateLimitedUntil ?? 0) <= now) state = "queued";
    else state = "cooldown";
  }
  // Opening Pull requests confirms every tracked PR in the repository at once without touching each link.
  const batch = (await db.query("syncCheckpoints").withIndex("by_workspace_connection_stream", q => q.eq("workspaceId", source.workspaceId)
    .eq("connectionId", source._id).eq("stream", "github:auto:" + repository)).unique())?.githubBatch;
  const batchConfirmedAt = batch?.lastConfirmedRevision === source.revision ? batch.lastConfirmedAt : undefined;
  const linkConfirmedAt = lastConfirmation(current);
  const lastConfirmedAt = Math.max(linkConfirmedAt ?? 0, batchConfirmedAt ?? 0) || undefined;
  const last = batchConfirmedAt !== undefined && batchConfirmedAt > (current?.lastResultAt ?? 0)
    ? {lastResult: "confirmed" as const, lastResultAt: batchConfirmedAt}
    : current?.lastResult ? {lastResult: current.lastResult, lastResultAt: current.lastResultAt} : {};
  return {connectionPublicId: source.publicId, connectionRevision: source.revision, state,
    ...((current?.failures ?? 0) >= maximumFailures && {automaticRetriesStopped: true}),
    ...(lastConfirmedAt !== undefined ? {lastConfirmedAt} : {}),
    ...last,
    ...(state === "ready" ? {} : {retryAt})};
}
