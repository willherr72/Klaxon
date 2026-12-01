import { getAuthUserId } from "@convex-dev/auth/server";
import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { query } from "./_generated/server";
import { authorize, requireSessionUser } from "./model/access";
import { boundedPage } from "./model/pagination";
import { backedGithubSource } from "./model/githubRefresh";
import { pullRequestSummary } from "./model/githubPullRequest";

type Connection = Doc<"integrationConnections">;

// Display identity from the stored URL (keeps the author's casing); the lowercased key is the fallback.
function identity(link: Doc<"externalLinks">) {
  const key = link.githubPrKey!;
  const fallback = key.split("#");
  let parts: RegExpExecArray | null = null;
  try { parts = /^\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)(?:\/|$)/u.exec(new URL(link.canonicalUrl ?? "").pathname); } catch { /* fallback */ }
  const repository = parts && parts[1].toLowerCase() + "#" + parts[2] === key ? parts[1] : fallback[0];
  const number = Number(fallback[1]);
  return { reference: repository + "#" + number, repository, number };
}

/**
 * Every tracked GitHub PR link on a non-archived task in the workspace, one bounded index page at a time.
 * Metadata follows exactly the privacy rules of `links.list`: only the workspace owner, and only through
 * their own active, secret-backed connection in this workspace. Everything else is `unverified`.
 * A page can hold fewer rows than requested when links on archived tasks are skipped; follow `continueCursor`.
 */
export const list = query({
  args: { workspaceId: v.id("workspaces"), paginationOpts: paginationOptsValidator },
  handler: async (ctx, { workspaceId, paginationOpts }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const { role } = await authorize(ctx.db, workspaceId, userId, "read");
    const result = await ctx.db.query("externalLinks").withIndex("by_workspace_removed_github_pr", q =>
      // Strings sort after undefined, so "" starts at the first link that has a PR key.
      q.eq("workspaceId", workspaceId).eq("removedAt", undefined).gte("githubPrKey", ""))
      .paginate(boundedPage(paginationOpts));
    const taskIds = new Set(result.page.map(link => link.taskId));
    const tasks = new Map(await Promise.all(Array.from(taskIds, async id => [id, await ctx.db.get("tasks", id)] as const)));
    const connectionIds = new Set<Id<"integrationConnections">>();
    if (role === "owner") for (const link of result.page) if (link.githubPullRequest) connectionIds.add(link.githubPullRequest.connectionId);
    const connections = new Map<Id<"integrationConnections">, Connection | null>(await Promise.all(Array.from(connectionIds, async id => {
      const source = await ctx.db.get("integrationConnections", id);
      const owned = source?.provider === "github" && source.state === "active" && source.userId === userId && source.workspaceId === workspaceId;
      return [id, owned ? await backedGithubSource(ctx.db, source) : null] as const;
    })));
    const page = [];
    for (const link of result.page) {
      const task = tasks.get(link.taskId);
      if (!task || task.workspaceId !== workspaceId || task.status === "archived" || !link.githubPrKey) continue;
      const connection = link.githubPullRequest ? connections.get(link.githubPullRequest.connectionId) ?? null : null;
      const pullRequest = connection?.userId === userId ? pullRequestSummary(link, connection) : null;
      page.push({
        publicId: link.publicId, canonicalUrl: link.canonicalUrl, label: link.label, ...identity(link),
        task: { publicId: task.publicId, title: task.title, status: task.status },
        ...(pullRequest ? { verification: "verified" as const, pullRequest } : { verification: "unverified" as const }),
      });
    }
    return { ...result, page };
  },
});
