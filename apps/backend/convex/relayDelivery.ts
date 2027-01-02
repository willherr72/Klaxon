"use node";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import ipaddr from "ipaddr.js";
import { makeFunctionReference as ref } from "convex/server";
import { v } from "convex/values";
import { internalAction } from "./_generated/server";
import { openProviderBytes } from "./model/providerTokens";
import { eventArgs } from "./model/relayTables";

type Destination = { subscription: string; iv: string; sealed: string };
export function trusted(raw: string) {
  const url = new URL(raw);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    url.port ||
    !/(^|\.)(openai\.com|chatgpt\.com)$/.test(url.hostname)
  )
    throw Error("Invalid destination");
  return url;
}
async function post(sub: Destination, id: string, body: string) {
  const clear = await openProviderBytes(new TextEncoder().encode("relay:" + sub.subscription), sub);
  const target = JSON.parse(new TextDecoder().decode(clear));
  const key = Buffer.from(target.secret.slice(6), "base64");
  if (
    key.length < 24 ||
    key.length > 64 ||
    key.toString("base64").replace(/=+$/, "") !== target.secret.slice(6).replace(/=+$/, "")
  )
    throw Error("Invalid signing key");
  const url = trusted(target.url);
  const { address, family } = await lookup(url.hostname, { family: 4 });
  if (ipaddr.process(address).range() !== "unicast") throw Error("Invalid address");
  const time = Math.floor(Date.now() / 1000);
  const mac = createHmac("sha256", key)
    .update(id + "." + time + "." + body)
    .digest("base64");
  // Connect to the validated address, keep certificate verification on the original hostname.
  // A dedicated connection and no redirects prevent resolving a different target later.
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request(
      {
        host: address,
        family,
        servername: url.hostname,
        port: 443,
        path: url.pathname + url.search,
        method: "POST",
        agent: false,
        signal: AbortSignal.timeout(6000),
        headers: {
          Host: url.hostname,
          "content-type": "application/json",
          "webhook-id": id,
          "webhook-timestamp": String(time),
          "webhook-signature": "v1," + mac,
          "x-mcp-subscription-id": sub.subscription,
        },
      },
      (res) => {
        let response = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          response += chunk;
          if (response.length > 4096) res.destroy(Error("Response too large"));
        });
        res.on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode ?? 500, body: response }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}
export const verify = internalAction({
  args: { subscription: v.string(), iv: v.string(), sealed: v.string() },
  handler: async (_ctx, args) => {
    try {
      const challenge = randomUUID();
      const res = await post(args, randomUUID(), JSON.stringify({ type: "verification", challenge }));
      if (res.status < 200 || res.status >= 300) return false;
      const echoed = JSON.parse(res.body).challenge;
      return typeof echoed === "string" && timingSafeEqual(Buffer.from(echoed), Buffer.from(challenge));
    } catch {
      return false;
    }
  },
});
export const send = internalAction({
  args: eventArgs,
  handler: async (ctx, args): Promise<void> => {
    const data = await ctx.runQuery(ref<"query">("relay:delivery"), args);
    if (!data) return;
    let status = 0;
    try {
      status = (await post(data.sub, data.event.eventId, JSON.stringify(data.event))).status;
    } catch {
      /* retry transient connection failures */
    }
    if (status === 410) await ctx.runMutation(ref<"mutation">("relay:gone"), { id: data.sub._id, iv: data.sub.iv });
    if (args.attempt < 4 && (!status || status === 429 || status === 408 || status >= 500)) {
      await ctx.scheduler.runAfter(5000 * 4 ** args.attempt, ref<"action">("relayDelivery:send"), {
        ...args,
        attempt: args.attempt + 1,
      });
    }
  },
});
