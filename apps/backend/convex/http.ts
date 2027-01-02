import { desktop } from "./model/relayHttp";
import { httpRouter, makeFunctionReference } from "convex/server";
import { httpAction } from "./_generated/server";
import { alertPlanPath } from "./alertKeys";
import { hashAlertKey } from "./model/alertKeys";
import { agentMcp } from "./model/agentMcp";
import { hashAgentToken } from "./model/agentCredentials";
import { bearerFrom, dispatchAgentRequest, errorResponse, json, readAgentRequest } from "./model/agentHttp";
import { oauthMetadataPath, oauthMetadataResponse } from "./model/agentOAuth";
import { agentEndpoints, type AgentEndpoint } from "./model/agentEndpoints";
import { serverRoutes } from "./model/oauthServerConfig";
import { registerOAuthServer } from "./model/oauthServerHttp";
import { obsidianCaptureArgs } from "./obsidianCapture";
import { linearCallbackPath } from "./model/linearOAuth";
import { defineLinearOAuthCallback } from "./model/linearOAuthCallback";
import { linearWebhook, linearWebhookPath } from "./model/linearWebhookHttp";
import { outlookCallbackPath } from "./model/outlookOAuth";
import { defineOutlookOAuthCallback } from "./model/outlookOAuthCallback";
import { githubCallbackPath } from "./model/githubOAuth";
import { defineGithubOAuthCallback } from "./model/githubOAuthCallback";

const http = httpRouter();
const alertPlanQuery = makeFunctionReference<"query", { keyHash: string; now: number; briefing?: "include" | "only" },
  Record<string, unknown> | null>("alertKeys:plan");
// A phone's background read of its reminder alerts, with the read-only key its planner session issued (alertKeys.ts).
http.route({ path: alertPlanPath, method: "POST", handler: httpAction(async (ctx, request) => {
  const header = request.headers.get("authorization") ?? "";
  const keyHash = header.startsWith("Bearer ") ? await hashAlertKey(header.slice(7)) : null;
  const mode = request.headers.get("x-klaxon-briefing");
  const plan = keyHash ? await ctx.runQuery(alertPlanQuery, { keyHash, now: Date.now(),
    ...(mode === "include" || mode === "only" ? { briefing: mode } : {}) }) : null;
  return plan
    ? new Response(JSON.stringify(plan), { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } })
    : new Response(null, { status: 401, headers: { "cache-control": "no-store" } });
}) });
http.route({ path: linearWebhookPath, method: "POST", handler: linearWebhook });
http.route({ path: linearCallbackPath, method: "GET", handler: defineLinearOAuthCallback() });
http.route({ path: outlookCallbackPath, method: "GET", handler: defineOutlookOAuthCallback() });
http.route({ path: githubCallbackPath, method: "GET", handler: defineGithubOAuthCallback() });
const capture: AgentEndpoint = { name: "obsidian_capture", path: "obsidian/capture", handler: "obsidianCapture:create",
  kind: "mutation", scope: "tasks:write", schema: obsidianCaptureArgs, description: "Capture a reviewed selection and its source note." };
const browserTaskPaths = new Set(["tasks/list", "tasks/complete", "tasks/reopen", capture.path]);

for (const endpoint of [...agentEndpoints, capture]) {
  http.route({
    path: `/api/v1/${endpoint.path}`,
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      let response: Response;
      try {
        const tokenHash = await hashAgentToken(bearerFrom(request));
        const body = await readAgentRequest(request, endpoint.schema);
        response = json(await dispatchAgentRequest(ctx, endpoint, body, { tokenHash }));
      } catch (error) {
        response = errorResponse(error);
      }
      // Obsidian webviews use the explicit bearer and omit browser credentials.
      if (browserTaskPaths.has(endpoint.path)) response.headers.set("access-control-allow-origin", "*");
      return response;
    }),
  });
}

const taskPreflight = httpAction(async (_ctx, request) => {
  const fields = request.headers.get("access-control-request-headers")?.toLowerCase().split(",").map(s => s.trim()) ?? [];
  if (new URL(request.url).search || request.headers.get("access-control-request-method") !== "POST" ||
      !fields.includes("authorization") || fields.some(s => s !== "authorization" && s !== "content-type")) {
    return new Response(null, { status: 403 });
  }
  return new Response(null, { status: 204, headers: {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "POST",
    "access-control-allow-headers": "Authorization, Content-Type",
    "cache-control": "no-store",
  } });
});
for (const path of browserTaskPaths) {
  http.route({ path: `/api/v1/${path}`, method: "OPTIONS", handler: taskPreflight });
}

for (const method of ["POST", "GET", "DELETE"] as const) {
  http.route({ path: "/mcp", method, handler: agentMcp });
}

for (const path of [oauthMetadataPath, serverRoutes.resourceMetadataRoot]) {
  http.route({ path, method: "GET", handler: httpAction(async (_ctx, request) => oauthMetadataResponse(request)) });
}
registerOAuthServer(http);

http.route({ path: "/api/relay/exchange", method: "POST", handler: desktop });
export default http;
