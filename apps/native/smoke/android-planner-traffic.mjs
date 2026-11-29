import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { appId } from "../package-android-development.mjs";
import { observePlannerCommands } from "./android-planner-fixture.mjs";

const schedule = "nativeReminders:schedule";
const slot = "no_backup/localprovider-hosted-" + createHash("sha256").update("http://127.0.0.1:3230").digest("hex") + ".bin";

export function plannerTraffic() {
  const counts = { adds: 0, updates: 0, removes: 0, nativeReads: 0, refreshRequests: 0, identityAdvances: 0, unclassified: 0 };
  // The Java read explicitly closes its connection and the Rust provider constructs a client per call.
  // Only classify their first content-length POST. Stop observing the WebSocket at its GET handshake.
  function observeDownstream(socket) {
    let prefix = Buffer.alloc(0);
    const finish = () => { socket.off("data", inspect); prefix = Buffer.alloc(0); };
    function inspect(chunk) {
      const limit = 16384;
      prefix = Buffer.concat([prefix, chunk.subarray(0, limit - prefix.length)]);
      if (prefix.length < 5) return;
      if (prefix.toString("ascii", 0, 5) !== "POST ") return finish();
      const end = prefix.indexOf("\r\n\r\n");
      if (end >= 0) {
        const headers = prefix.toString("latin1", 0, end);
        const length = Number(/\r\ncontent-length:\s*(\d+)\s*(?:\r\n|$)/i.exec(headers)?.[1]);
        if (Number.isInteger(length) && prefix.length >= end + 4 + length) {
          try {
            const { path } = JSON.parse(prefix.toString("utf8", end + 4, end + 4 + length));
            if (headers.startsWith("POST /api/query ") && path === schedule) {
              if (/\r\nauthorization: *Bearer \S+/i.test(headers)) counts.nativeReads++;
              else counts.unclassified++;
            } else if (headers.startsWith("POST /api/mutation ") && path === "auth:refreshSession") {
              counts.refreshRequests++;
            }
          } catch { counts.unclassified++; }
          return finish();
        }
      }
      if (prefix.length === limit) { counts.unclassified++; finish(); }
    }
    socket.on("data", inspect);
    socket.once("close", () => {
      if (prefix.length) counts.unclassified++;
      finish();
    });
  }

  async function measure(page, adb, enable, stop) {
    const cdp = await page.context().newCDPSession(page);
    const scheduleIds = new Set();
    function frame({ requestId, response }, outgoing) {
      if (response.opcode !== 1) { counts.unclassified++; return; }
      const raw = response.payloadData;
      // Ignore authentication frames, pings and unrelated traffic without decoding their payload.
      if (!raw.includes(outgoing ? '"ModifyQuerySet"' : '"Transition"')) {
        if (!outgoing && raw.includes('"TransitionChunk"')) counts.unclassified++;
        return;
      }
      try {
        const message = JSON.parse(raw);
        if (message.type !== (outgoing ? "ModifyQuerySet" : "Transition")) return;
        if (!outgoing && message.endVersion.identity > message.startVersion.identity) counts.identityAdvances++;
        for (const mod of message.modifications) {
          const id = requestId + "/" + mod.queryId;
          if (outgoing && mod.type === "Add" && mod.udfPath === schedule) {
            scheduleIds.add(id);
            counts.adds++;
          } else if (scheduleIds.has(id)) {
            if (outgoing && mod.type === "Remove") { counts.removes++; scheduleIds.delete(id); }
            else if (!outgoing && mod.type === "QueryUpdated") counts.updates++;
            else if (!outgoing && mod.type === "QueryFailed") counts.unclassified++;
          }
        }
      } catch { counts.unclassified++; }
    }
    cdp.on("Network.webSocketFrameSent", event => frame(event, true));
    cdp.on("Network.webSocketFrameReceived", event => frame(event, false));
    const snapshot = () => ({ at: performance.now(), counts: { ...counts } });
    function report(label, start, end) {
      const delta = Object.fromEntries(Object.keys(counts).map(k => [k, end.counts[k] - start.counts[k]]));
      console.log(label, JSON.stringify({ elapsedMs: Math.round(end.at - start.at), ...delta }));
      assert.equal(delta.unclassified, 0);
      return delta;
    }
    const fingerprint = () => {
      const value = adb("shell", "run-as", appId, "sha256sum", slot).split(/\s+/)[0];
      assert.ok(/^[a-f0-9]{64}$/.test(value));
      return value;
    };
    let bridge;
    async function verifyRemindersOff() {
      await enable.waitFor();
      assert.equal(await page.evaluate(() => document.visibilityState), "visible");
      const start = await bridge.read();
      await delay(3000);
      assert.equal(await enable.isVisible(), true);
      assert.equal(await page.evaluate(() => document.visibilityState), "visible");
      assert.deepEqual(await bridge.read(), start, "A paired planner with reminders off must leave the reminder bridge idle");
    }
    try {
      await cdp.send("Network.enable");
      // Open the observed socket with CDP attached. Protected resume finishes before opt-in.
      await page.reload({ waitUntil: "domcontentloaded" });
      await enable.waitFor();
      bridge = await observePlannerCommands(page, ["android_reminder_session"]);
      await verifyRemindersOff();
      const start = snapshot();
      await enable.click();
      await stop.waitFor();
      const setup = snapshot();
      const initial = report("Opt-in to enabled", start, setup);
      assert.ok((await bridge.read()).android_reminder_session > 0, "Expected to observe native reminder opt-in");
      assert.ok(initial.adds >= 1 && initial.updates >= 1 && initial.nativeReads >= 1, "Missing setup transport evidence");
      const original = fingerprint();
      let previous = snapshot();
      const idleStart = previous.at;
      let rotations = 0;
      let advances = 0;
      let quietWindows = 0;
      for (let i = 1; i <= 3; i++) {
        await delay(Math.max(0, idleStart + 25000 * i - performance.now()));
        const end = snapshot();
        const delta = report("Idle " + i, previous, end);
        previous = end;
        rotations += delta.refreshRequests;
        advances += delta.identityAdvances;
        if (delta.refreshRequests === 0) quietWindows++;
        assert.equal(await stop.isVisible(), true);
        assert.equal(await page.evaluate(() => document.visibilityState), "visible");
        assert.ok(adb("shell", "dumpsys", "window").split(/\r?\n/).some(line =>
          line.includes("mCurrentFocus=") && line.includes(appId + "/")));
        assert.deepEqual([delta.adds, delta.removes, delta.nativeReads], [0, 0, 0]);
      }
      assert.ok(rotations > 0 && advances > 0 && quietWindows > 0, "Expected quiet windows and an accepted identity refresh");
      assert.ok(fingerprint() !== original, "Expected a newly sealed session record during idle observation");
      await stop.click();
      await verifyRemindersOff();
      console.log("No reminder bridge calls in either three-second off window, before opt-in and after Stop.");
    } finally {
      if (bridge) await bridge.close();
      await cdp.detach();
    }
  }
  return { observeDownstream, measure };
}
