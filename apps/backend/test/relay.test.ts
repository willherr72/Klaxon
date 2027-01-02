import { createRequire } from "node:module";
import { resolve } from "node:path";
import { EventEmitter } from "node:events";
import { createHmac } from "node:crypto";

const sent = vi.hoisted(() => [] as { headers: Record<string, string>; body: string }[]);
vi.mock("node:dns/promises", () => ({ lookup: async () => ({ address: "1.1.1.1", family: 4 }) }));
vi.mock("node:https", () => ({
  request: (args: { headers: Record<string, string> }, onReply: (r: unknown) => void) => {
    const req = Object.assign(new EventEmitter(), {
      end(body: string) {
        sent.push({ headers: args.headers, body });
        const response = Object.assign(new EventEmitter(), { statusCode: 200, setEncoding() {} });
        onReply(response);
        response.emit("data", JSON.stringify({ challenge: JSON.parse(body).challenge }));
        response.emit("end");
      },
    });
    return req;
  },
}));
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import { expect, test, vi } from "vitest";
import { hashAgentToken } from "../convex/model/agentCredentials";
import schema from "../convex/schema";
import { insertProject, insertWorkspace, recordVersion, taskRecord } from "./fixtures";
vi.mock("@convex-dev/auth/server", () => ({ getAuthUserId: async () => null }));
async function setup() {
  const t = convexTest({
    schema,
    modules: {
      "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
      "../convex/http.ts": () => import("../convex/http"),
      "../convex/relayDelivery.ts": () => import("../convex/relayDelivery"),
      "../convex/relay.ts": () => import("../convex/relay"),
      "../convex/agentCredentials.ts": () => import("../convex/agentCredentials"),
      "../convex/agentTasks.ts": () => import("../convex/agentTasks"),
      "../convex/agentTaskActions.ts": () => import("../convex/agentTaskActions"),
    },
  });
  const token = "klx_" + "a".repeat(64),
    other = "klx_" + "c".repeat(64),
    pc = "klx_" + "b".repeat(64);
  const [tokenHash, otherHash, deviceHash] = await Promise.all([token, other, pc].map(hashAgentToken));
  const credentialId = await t.run(async ({ db }) => {
    const workspaceId = await insertWorkspace(db, "relay");
    const userId = (await db.get("workspaces", workspaceId))!.ownerId;
    await db.insert("memberships", { workspaceId, userId, role: "owner", publicId: "member", ...recordVersion });
    const grant = {
      workspaceId,
      userId,
      scopes: ["tasks:read", "tasks:write"],
      expiresAt: Date.now() + 60000,
      label: "ChatGPT",
      ...recordVersion,
    };
    await db.insert("agentCredentials", { ...grant, publicId: "other", tokenHash: otherHash });
    return db.insert("agentCredentials", {
      ...grant,
      publicId: "dot",
      tokenHash,
      oauthPrincipal: { issuer: "https://issuer.test", subject: "me", clientId: "dot" },
    });
  });
  const topic = "1".repeat(64);
  await t.mutation(anyApi.relay.pair, { credentialId, tokenHash: deviceHash, topic });
  const post = async (method: string, params: object = {}, auth = token) => {
    const res = await t.fetch("/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        authorization: "Bearer " + auth,
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 }),
    });
    const raw = await res.text();
    return JSON.parse(raw.startsWith("event:") ? raw.split("data: ")[1].split("\n")[0] : raw);
  };
  const call = async (name: string, input: object = {}) =>
    (await post("tools/call", { name, arguments: input })).result;
  const sync = (body: object, key = pc) =>
    t.fetch("/api/relay/exchange", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key },
      body: JSON.stringify(body),
    });
  return { t, post, call, sync, credentialId, topic, other, pc };
}

// Opt in from the Relay checkout. Load its Node 24 code outside the mocked
// webhook transport, while all Klaxon calls still run inside convex-test.
const relayRoot = process.env.RELAY_TEST_ROOT;
if (relayRoot) {
  test("paired Relay desktop round trip with Dot and phone replies", async () => {
    const { call, sync, t, credentialId } = await setup();
    await t.run(async ({ db }) => {
      const { workspaceId } = (await db.get(credentialId))!;
      const projectId = await insertProject(db, workspaceId, "fixture-board");
      const taskId = await db.insert(
        "tasks",
        taskRecord(workspaceId, "design", {
          projectId,
          description: "private-local schematic",
          priority: "urgent",
        }),
      );
      await db.insert("taskSteps", {
        workspaceId,
        taskId,
        publicId: "step",
        title: "Check J3",
        completed: false,
        rank: 0,
        ...recordVersion,
      });
      await db.insert("tasks", taskRecord(workspaceId, "assigned", { projectId, tags: ["T3"] }));
    });
    const { verifyHandoff } = createRequire(import.meta.url)(resolve(relayRoot, "test/klaxon-handoff.js"));
    await verifyHandoff({ call, sync });
  });
}

test("real Klaxon MCP advertises Relay events and tools only to the chosen grant", async () => {
  const { post, other, call, sync, t, topic, credentialId } = await setup();
  const init = await post("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  });
  expect(init.result.capabilities.events).toEqual({});
  expect((await post("events/list")).result.events[0].name).toEqual("relay.attention");
  expect(JSON.stringify(await post("tools/list"))).toContain("relay_propose");
  expect(JSON.stringify(await post("tools/list", {}, other))).not.toContain("relay_propose");
  expect((await sync({}, other)).status).toBe(401);
  const ping = (await call("relay_ping")).structuredContent.ping;
  expect((await (await sync({ hello: true })).json()).ping).toBe(ping);
  await sync({ pong: ping });
  expect((await call("relay_inbox")).structuredContent.acknowledged).toBe(ping);
  expect(await t.query(anyApi.relay.signal, { topic })).toBe(2);
  await t.run(({ db }) => db.patch("agentCredentials", credentialId, { revokedAt: Date.now() }));
  expect((await sync({})).status).toBe(403);
});
test("queued drafts and exact-version answers survive retries, stay separate from T3 and reject conflicting choices", async () => {
  const { call, sync } = await setup();
  const d = {
    key: "test-key",
    project: "Widget",
    revision: "B",
    title: "Pinout",
    brief: "Check D1",
    question: "Which pin?",
  };
  const first = (await call("relay_propose", d)).structuredContent;
  expect(first.state).toBe("queued");
  expect((await call("relay_propose", d)).structuredContent.id).toBe(first.id);
  expect((await call("relay_propose", { ...d, brief: "other" })).isError).toBe(true);
  const before = await (await sync({})).json();
  expect(before.next.draft).toEqual(d);
  expect((await (await sync({})).json()).next.id).toBe(first.id);
  const snapshot = {
    version: 1,
    updated: new Date().toISOString(),
    state: "question",
    question: { id: "q", text: d.question },
  };
  const id = first.id;
  expect((await (await sync({ change: { id, snapshot, receipt: "received" } })).json()).next).toBeNull();
  const reply = { id, version: 1, questionId: "q", answer: "D2" };
  expect((await call("relay_answer", { ...reply, version: 2 })).isError).toBe(true);
  expect((await call("relay_answer", reply)).structuredContent.delivery).toBe("queued");
  expect((await call("relay_answer", { ...reply, answer: "D4" })).isError).toBe(true);
  expect((await (await sync({})).json()).next.reply).toEqual(reply);
  await sync({
    change: { id, snapshot: { version: 2, state: "draft", updated: snapshot.updated }, receipt: "answered" },
  });
  expect((await call("relay_read", { id })).structuredContent.delivery).toBe("answered");
  expect((await call("relay_answer", reply)).structuredContent.delivery).toBe("answered");
  expect((await (await sync({})).json()).next).toBeNull();
  expect((await call("relay_read", { id })).structuredContent.state).toBe("draft");
  await sync({
    change: { id, snapshot: { version: 3, state: "accepted", updated: snapshot.updated, decisions: ["Pin D2"] } },
  });
  expect((await call("relay_memory", { project: "Widget", revision: "C" })).structuredContent.decisions).toEqual([]);
  expect((await call("relay_memory", { project: "Widget", revision: "B" })).structuredContent.decisions).toEqual([
    { id, text: "Pin D2" },
  ]);
});
test("draft and earlier answer receipts cannot settle a different question or rewrite a published version", async () => {
  const { call, sync } = await setup();
  const { id } = (
    await call("relay_propose", {
      key: "steps",
      project: "Board",
      revision: "B",
      title: "Pinout",
      brief: "Check J2",
    })
  ).structuredContent;
  const updated = new Date().toISOString();
  const question = (version: number) => ({
    version,
    updated,
    state: "question",
    question: { id: "q" + version, text: "Question " + version },
  });
  const update = async (data: object) => {
    const response = await sync({ change: { id, ...data } });
    expect(response.status).toBe(200);
    return response.json();
  };
  const read = async () => (await call("relay_read", { id })).structuredContent;
  await update({ snapshot: question(1), receipt: "received" });
  const first = { version: 1, questionId: "q1" };
  await call("relay_answer", { id, ...first, answer: "J2" });
  await update({ snapshot: question(5), receipt: "answered" }); // Legacy desktop.
  const second = { version: 5, questionId: "q5" };
  const reply = { id, ...second, answer: "Pin 1" };
  expect((await call("relay_answer", reply)).structuredContent.delivery).toBe("queued");
  const duplicate = await update({ snapshot: { ...question(1), version: 5 }, receipt: "received" });
  expect(duplicate.next.reply).toEqual(reply);
  expect((await read()).question.id).toBe("q5");
  const snapshot = { version: 6, state: "draft", updated };
  const late = await update({ snapshot, receipt: "received" });
  expect(late.next.reply).toEqual(reply);
  expect(late.bindReplies).toBe(true);
  for (const replyTo of [first, { ...second, version: 1 }, { ...second, questionId: "q1" }]) {
    const result = await update({ snapshot, receipt: "answered", replyTo });
    expect(result.next.reply).toEqual(reply);
  }
  const correct = { snapshot, receipt: "changed", replyTo: second };
  expect((await update(correct)).next).toBeNull();
  expect((await update(correct)).next).toBeNull();
  expect(await read()).toMatchObject({ state: "draft", version: 6, delivery: "changed" });
});

test("invalid callback destinations and unsigned subscriptions cannot enable Relay events", async () => {
  const { post, call } = await setup();
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "A".repeat(43));
  try {
    const delivery = { mode: "webhook", url: "https://localhost/private", secret: "whsec_" + "A".repeat(32) };
    const params = { name: "relay.attention", arguments: {}, delivery };
    expect((await post("events/subscribe", params)).error.code).toBe(-32015);
    expect((await post("events/subscribe", { ...params, delivery: { ...delivery, secret: "bad" } })).error.code).toBe(
      -32602,
    );
    expect((await post("events/unsubscribe", params)).result).toEqual({});
    expect((await call("relay_inbox")).structuredContent.events).toBe(false);
  } finally {
    vi.unstubAllEnvs();
  }
});
test("subscribe, renew and revoke a signed event subscription without sending private questions", async () => {
  const { post, call, sync, t } = await setup();
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "A".repeat(43));
  try {
    const params = {
      name: "relay.attention",
      arguments: {},
      cursor: null,
      delivery: { mode: "webhook", url: "https://chatgpt.com/test", secret: "whsec_" + "A".repeat(32) },
    };
    const first = await post("events/subscribe", params);
    expect(first.result?.id).toBeTruthy();
    expect((await post("events/subscribe", params)).result.id).toBe(first.result.id);
    const info = await (await sync({ hello: true })).json();
    expect(info.eventsUntil).toBeGreaterThan(Date.now());
    expect((await call("relay_inbox")).structuredContent.events).toBe(true);
    const d = { key: "one", project: "Check", revision: "B", title: "Connector", brief: "No disclosure" };
    const { id } = (await call("relay_propose", d)).structuredContent;
    const change = {
      id,
      snapshot: {
        version: 1,
        state: "question",
        updated: new Date().toISOString(),
        question: { text: "Secret question", id: "x" },
      },
      receipt: "received",
    };
    await sync({ change });
    await t.finishInProgressScheduledFunctions();
    const active = await t.run(async ({ db }) => await db.query("relaySubscriptions").collect());
    expect(active).toHaveLength(1);
    expect(JSON.stringify(active)).not.toContain("chatgpt.com");
    const item = await t.run(async ({ db }) => (await db.query("relayItems").first())!);
    const job = { item: item._id, subscription: active[0]._id, version: 1, attempt: 0 };
    // Run the scheduled action deterministically even on test runners with fake timers.
    if (!sent.some((x) => JSON.parse(x.body).eventId)) await t.action(anyApi.relayDelivery.send, job);
    const event = sent.find((x) => JSON.parse(x.body).eventId)!;
    const payload = JSON.parse(event.body);
    expect(payload.data).toEqual({ id, state: "question", version: 1 });
    expect(event.body).not.toContain("Secret question");
    const h = event.headers;
    const signed = createHmac("sha256", Buffer.alloc(24))
      .update(h["webhook-id"] + "." + h["webhook-timestamp"] + "." + event.body)
      .digest("base64");
    expect(h["webhook-signature"]).toBe("v1," + signed);
    // A newer question can arrive while the previous answer receipt is in
    // flight. Do not schedule an event that delivery will immediately drop.
    const replyTo = { questionId: "x", version: 1 };
    await call("relay_answer", { id, ...replyTo, answer: "J2" });
    const scheduled = () => t.run(async ({ db }) => (await db.system.query("_scheduled_functions").collect()).length);
    const before = await scheduled();
    const newer = { ...change.snapshot, version: 5, question: { id: "y", text: "Next pin?" } };
    await sync({ change: { id, snapshot: newer } });
    expect(await scheduled()).toBe(before);
    const receipt = {
      id,
      replyTo,
      receipt: "answered",
      snapshot: { version: 2, state: "draft", updated: change.snapshot.updated },
    };
    expect((await (await sync({ change: receipt })).json()).next).toBeNull();
    await sync({ change: receipt });
    expect(await scheduled()).toBe(before + 1);
    expect((await call("relay_read", { id })).structuredContent).toMatchObject({
      delivery: "answered",
      state: "question",
      version: 5,
      question: newer.question,
    });
    await t.finishInProgressScheduledFunctions();
    expect((await post("events/unsubscribe", params)).result).toEqual({});
    expect((await call("relay_inbox")).structuredContent.events).toBe(false);
    expect(await t.query(anyApi.relay.delivery, job)).toBeNull();
  } finally {
    vi.unstubAllEnvs();
  }
});

test("a ping finishes in two desktop exchanges and an old pong never masks a newer ping", async () => {
  const { call, sync } = await setup();
  const ping = async () => (await call("relay_ping")).structuredContent.ping as string;
  const first = await ping();
  const hello = await (await sync({ hello: true })).json();
  expect(hello.ping).toBe(first);
  expect((await (await sync({ pong: first })).json()).ping).toBeNull();
  const second = await ping();
  expect(second).not.toBe(first);
  expect((await (await sync({ pong: first })).json()).ping).toBe(second);
  expect((await call("relay_inbox")).structuredContent.acknowledged).toBe(first);
  expect((await (await sync({ pong: second })).json()).ping).toBeNull();
  expect((await (await sync({ pong: second })).json()).ping).toBeNull();
  expect((await call("relay_inbox")).structuredContent.acknowledged).toBe(second);
});
