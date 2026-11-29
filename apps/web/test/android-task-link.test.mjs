import assert from "node:assert/strict";
import { test } from "node:test";
import { nativeTaskLink, parseNativeTaskLink } from "../src/native-task-link.ts";

test("Android task links carry only workspace and task public IDs", () => {
  const link = nativeTaskLink("workspace", "legacy/task:1");
  assert.equal(link, "klaxon-dev://task/workspace/legacy%2Ftask%3A1");
  assert.deepEqual(parseNativeTaskLink(link), { workspaceId: "workspace", taskId: "legacy/task:1" });
  for (const invalid of [
    "klaxon://task/workspace/task", "klaxon-dev://other/workspace/task",
    "klaxon-dev://task/workspace", "klaxon-dev://task/workspace/task/extra",
    "klaxon-dev://task/workspace/task?token=secret", "klaxon-dev://task/workspace/task#extra",
    "klaxon-dev://task/workspace/%20", "klaxon-dev://task/workspace/%ZZ",
    "klaxon-dev://task/workspace/" + "a".repeat(129),
  ]) assert.equal(parseNativeTaskLink(invalid), undefined);
});

test("Windows candidate links retain legacy IDs and open only in the pinned deployment", () => {
  const scheme = "klaxon-v2-offline-proof-v2";
  const link = nativeTaskLink("team:one", "legacy/三", scheme);
  assert.equal(link, scheme + "://task/team%3Aone/legacy%2F%E4%B8%89");
  assert.deepEqual(parseNativeTaskLink(link, scheme), { workspaceId: "team:one", taskId: "legacy/三" });
  assert.equal(parseNativeTaskLink(link, "klaxon-v2-other"), undefined);
  assert.equal(parseNativeTaskLink(link), undefined);
  for (const value of [link + "#extra", link + "?q=1", link.replace("%2F", "%2f"), link.replace("%3A", ":")]) {
    assert.equal(parseNativeTaskLink(value, scheme), undefined);
  }
});
