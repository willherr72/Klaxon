import assert from "node:assert/strict";
import test from "node:test";
import * as backend from "../apps/backend/convex/model/obsidianNoteUri.ts";
import * as web from "../apps/web/src/task-detail/obsidian-note.ts";

for (const [name, uri] of [["backend", backend], ["planner", web]]) {
  test(name + " round-trips one logical vault and an exact relative note path", () => {
    const alias = "Work & personal";
    const path = "Planning/First café #2 (95%).md";
    const query = "vault=Work%20%26%20personal&file=Planning%2FFirst%20caf%C3%A9%20%232%20(95%25).md";
    const portable = "obsidian://open?" + query;
    assert.equal(uri.formatObsidianNote(alias, path), portable);
    assert.deepEqual(uri.parseObsidianNote(portable), { vaultAlias: alias, notePath: path });
    assert.equal(uri.localObsidianNoteUrl("local work", path),
      "obsidian://klaxon-open?vault=local%20work&file=" + encodeURIComponent(path));
    assert.equal(uri.parseObsidianNote(portable + "&file=other.md"), undefined);
    assert.equal(uri.parseObsidianNote(portable + "#comment"), undefined);
    assert.equal(uri.parseObsidianNote(portable.replace("open?", "other?")), undefined);
    assert.equal(uri.parseObsidianNote(portable.replace("Planning%2F", "../")), undefined);
  });
  test(name + " rejects ambiguous or nonportable targets", () => {
    for (const path of ["", "dir/", "/note.md", "a//b.md", "a/../b.md", "./note.md", "C:/note.md", "a\\b.md",
      "a\nb.md", "note.png", "file.md/.", "foo./note.md", "CON.md", "a".repeat(1024) + ".md", "\ud800.md"]) {
      assert.equal(uri.formatObsidianNote("work", path), undefined, JSON.stringify(path));
    }
    for (const vault of ["", ".", "..", "a/b", "a\\b", "a\nb", "work "]) {
      assert.equal(uri.formatObsidianNote(vault, "note.md"), undefined, JSON.stringify(vault));
    }
  });
  test(name + " opens a mapped note at the portable URL length limit", () => {
    const overhead = "obsidian://open?vault=A&file=.md".length;
    const room = 4096 - overhead;
    const stem = "日".repeat(Math.floor(room / 9)) + "a".repeat(room % 9);
    const portable = uri.formatObsidianNote("A", stem + ".md");
    assert.equal(portable.length, 4096);
    assert.equal(uri.localObsidianNoteUrl("A", stem + ".md"), portable.replace("://open?", "://klaxon-open?"));
    assert.equal(uri.localObsidianNoteUrl("A", stem + "a.md"), undefined);
  });
}
