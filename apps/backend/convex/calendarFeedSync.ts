"use node";

import { createHash } from "node:crypto";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { readFeed } from "./model/calendarFeedHttp";
import { parseFeed } from "./model/calendarFeedParse";
import { openProviderTokens } from "./model/providerTokens";

/**
 * One scheduled read of a calendar feed. Runs in Node because a personal Google feed holds every event
 * ever saved and can be several megabytes before it is cut down to the sync window.
 */
export const run = internalAction({
  args: { checkpointId: v.id("syncCheckpoints"), connectionRevision: v.number() },
  handler: async (ctx, args): Promise<void> => {
    const prepared = await ctx.runMutation(internal.calendarFeed.begin, args);
    if (!prepared) return;
    let address: string;
    try {
      address = (await openProviderTokens(prepared.binding, prepared.secretRevision, prepared.envelope)).accessToken;
    } catch {
      await ctx.runMutation(internal.calendarFeed.fail, { ...args, error: "rejected" });
      return;
    }
    const read = await readFeed(address);
    if (read.kind !== "text") {
      await ctx.runMutation(internal.calendarFeed.fail, { ...args, error: read.kind });
      return;
    }
    const parsed = await parseFeed(read.text, prepared.window);
    if (!parsed) {
      await ctx.runMutation(internal.calendarFeed.fail, { ...args, error: "unreadable" });
      return;
    }
    const contentHash = createHash("sha256").update(JSON.stringify(parsed.instances)).digest("base64url");
    await ctx.runMutation(internal.calendarFeed.apply, { ...args, window: prepared.window, instances: parsed.instances,
      truncated: parsed.truncated, contentHash });
  },
});
