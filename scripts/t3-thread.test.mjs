import assert from "node:assert/strict";
import test from "node:test";
import * as backend from "../apps/backend/convex/model/t3Thread.ts";
import * as frontend from "../apps/web/src/task-detail/t3-thread.ts";

const environment = "11111111-1111-4111-8111-111111111111";
const host = "https://app.t3.codes/threads/" + environment + "/";
const chip = "t3-thread://v2/" + environment + "/";

// The two apps also build independently. Exercise their URI contracts together.
for (const [name, parser] of [["backend", backend], ["frontend", frontend]]) {
  test(name + " preserves the exact T3 thread identity through Copy thread and chip forms", () => {
    for (const [id, encoded] of [
      ["22222222-2222-4222-8222-222222222222", "22222222-2222-4222-8222-222222222222"],
      ["thread:delegated-task:command%3Amcp%3Aexample", "thread%3Adelegated-task%3Acommand%253Amcp%253Aexample"],
      ["sample.local", "sample%2Elocal"],
      ["review!(café)", "review%21%28caf%C3%A9%29"],
    ]) {
      assert.equal(parser.t3ThreadUrl(chip + id), host + encoded);
      assert.equal(parser.t3ThreadUrl(host + encoded), host + encoded);
    }
  });

  test(name + " limits T3 navigation to a single exact hosted session", () => {
    for (const invalid of [
      chip, chip + "..", chip + "%2e%2e", chip + "id/other", chip + "id?state=demo", chip + "id#fragment",
      chip + "%252Fother", chip + "x%5Cy", chip + "x%0Ay", chip + "%", chip + "x".repeat(4096),
      host + "child:id", host + "id?code=test", host + "id#part", host + "%252E%252E", host + "id/other",
      "t3-thread://v1/task", "t3-thread://v2/one", "https://user@app.t3.codes/threads/one/two",
      "https://app.t3.codes:443/threads/a/b", "https://app.t3.codes.example/threads/a/b",
      "file:///example", "javascript:void(0)",
    ]) assert.equal(parser.t3ThreadUrl(invalid), undefined, invalid);
    assert.equal(parser.isT3ThreadCandidate(host + "id?state=test"), true);
    assert.equal(parser.isT3ThreadCandidate("https://docs.example/threads/one/two"), false);
  });
}
