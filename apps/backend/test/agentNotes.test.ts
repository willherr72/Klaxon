import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { writeNoteSection } from "../convex/model/dayNoteStore";
import schema from "../convex/schema";
import { insertWorkspace, recordVersion } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

// Every note here is synthetic.
const ownerText = "Standup moved to 10.\n\n## Ideas\n- Try the new valve supplier\n";

async function setup(scopes = ["captures:read", "captures:write"]) {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/workspaces.ts": () => import("../convex/workspaces"),
    "../convex/dayNotes.ts": () => import("../convex/dayNotes"),
    "../convex/agentNotes.ts": () => import("../convex/agentNotes"),
  } });
  const owner = await t.run(({ db }) => db.insert("users", {}));
  const app = t.withIdentity({ subject: owner });
  const { _id: workspaceId } = await app.mutation(anyApi.workspaces.ensurePersonal, {});
  const tokenHash = "b".repeat(64);
  const { workspacePublicId, credentialId } = await t.run(async ({ db }) => {
    const workspace = (await db.get("workspaces", workspaceId))!;
    const credentialId = await db.insert("agentCredentials", { workspaceId, userId: owner, publicId: "dot", label: "Dot",
      tokenHash, scopes, expiresAt: Date.now() + 600_000, ...recordVersion });
    const other = await insertWorkspace(db, "other");
    await db.insert("dayNotes", { workspaceId: other, localDate: "2026-12-08", publicId: "foreign-note",
      body: "Foreign rundown valve", ...recordVersion });
    return { workspacePublicId: workspace.publicId, credentialId };
  });
  const auth = { tokenHash, workspacePublicId };
  const save = (localDate: string, body: string, expectedRevision = 0) => app.mutation(anyApi.dayNotes.save,
    { workspaceId, localDate, operationId: crypto.randomUUID(), expectedRevision, body });
  const get = (localDate: string) => t.query(anyApi.agentNotes.get, { ...auth, localDate });
  const write = (args: Record<string, unknown>) => t.mutation(anyApi.agentNotes.writeSection, { ...auth,
    localDate: "2026-12-08", operationId: crypto.randomUUID(), reason: "Nightly work rundown",
    heading: "## Work rundown", body: "- Finished: Fix board issues", ...args });
  return { t, app, auth, workspaceId, credentialId, save, get, write };
}

test("reads every dated note in the workspace, newest first, by page, range, search and date", async () => {
  const { t, auth, save, get } = await setup();
  await save("2026-12-06", "Older note about the pump");
  await save("2026-12-07", "x".repeat(2500) + " valve");
  await save("2026-12-08", ownerText);
  const first = await t.query(anyApi.agentNotes.list, { ...auth, limit: 2 });
  expect(first.items.map((note: { localDate: string }) => note.localDate)).toEqual(["2026-12-08", "2026-12-07"]);
  expect(first.items[1]).toMatchObject({ revision: 1, bodyTruncated: true });
  expect(first.items[1].body).toHaveLength(2000);
  expect(first.items[0]).toMatchObject({ body: ownerText, publicId: expect.any(String), updatedAt: expect.any(Number) });
  expect(first.items[0].bodyTruncated).toBeUndefined();
  const second = await t.query(anyApi.agentNotes.list, { ...auth, limit: 2, cursor: first.nextCursor });
  expect(second).toMatchObject({ items: [{ localDate: "2026-12-06" }], nextCursor: null });
  const range = await t.query(anyApi.agentNotes.list, { ...auth, from: "2026-12-07", to: "2026-12-07" });
  expect(range.items.map((note: { localDate: string }) => note.localDate)).toEqual(["2026-12-07"]);
  await expect(t.query(anyApi.agentNotes.list, { ...auth, from: "2026-12-08", to: "2026-12-07" })).rejects.toThrow("INVALID_ARGUMENT");
  await expect(t.query(anyApi.agentNotes.list, { ...auth, from: "2026-02-30" })).rejects.toThrow("INVALID_ARGUMENT");

  const found = await t.query(anyApi.agentNotes.search, { ...auth, text: "valve" });
  // The other workspace's matching note stays out of every read.
  expect(found.items.map((note: { localDate: string }) => note.localDate).sort()).toEqual(["2026-12-07", "2026-12-08"]);
  expect(found.items.find((note: { localDate: string }) => note.localDate === "2026-12-07").excerpt).toMatch(/valve$/u);
  expect(await get("2026-12-08")).toMatchObject({ note: { localDate: "2026-12-08", revision: 1, body: ownerText } });
  expect(await get("2026-12-09")).toEqual({ note: null });
  await expect(get("12/08/2026")).rejects.toThrow("INVALID_ARGUMENT");
});

test("writes its own section beside the owner's text, replaces it on the next run and replays retries", async () => {
  const { t, credentialId, save, get, write } = await setup();
  await save("2026-12-08", ownerText);
  const firstArgs = { expectedRevision: 1, operationId: crypto.randomUUID() };
  const first = await write(firstArgs);
  expect(first).toMatchObject({ revision: 2, publicId: expect.any(String), activityEventPublicId: expect.any(String) });
  const afterFirst = (await get("2026-12-08")).note;
  expect(afterFirst.body).toBe("Standup moved to 10.\n\n## Ideas\n- Try the new valve supplier\n\n## Work rundown\n- Finished: Fix board issues");
  // A retry replays the receipt; the same operation ID with other content is refused.
  expect(await write(firstArgs)).toEqual(first);
  await expect(write({ ...firstArgs, body: "- Something else" })).rejects.toThrow("OPERATION_ID_CONFLICT");

  // The owner adds a line after the rundown; the next rundown replaces only its own section.
  await save("2026-12-08", afterFirst.body + "\n\n## Later\nCall the supplier back", 2);
  await write({ expectedRevision: 3, body: "- Worked on: Notes tools\n- Finished: Fix board issues\n" });
  const body = (await get("2026-12-08")).note.body;
  expect(body).toBe("Standup moved to 10.\n\n## Ideas\n- Try the new valve supplier\n\n## Work rundown\n" +
    "- Worked on: Notes tools\n- Finished: Fix board issues\n\n## Later\nCall the supplier back");
  expect(body.match(/## Work rundown/gu)).toHaveLength(1);

  // A date with no note gets one holding only the section.
  const created = await write({ localDate: "2026-12-09", expectedRevision: 0 });
  expect(await get("2026-12-09")).toEqual({ note: { publicId: created.publicId, localDate: "2026-12-09", revision: 1,
    updatedAt: expect.any(Number), body: "## Work rundown\n- Finished: Fix board issues" } });
  await t.run(async ({ db }) => {
    const events = await db.query("activityEvents").collect();
    expect(events.filter(event => event.action === "dayNote.writeSection")).toMatchObject([
      { actor: { kind: "agent", credentialId }, reason: "Nightly work rundown" },
      { actor: { kind: "agent", credentialId } }, { actor: { kind: "agent", credentialId } },
    ]);
  });
});

test("a note edited since it was read is refused and the owner's edit is kept", async () => {
  const { save, get, write } = await setup();
  await save("2026-12-08", ownerText);
  const read = (await get("2026-12-08")).note;
  // The owner types on another device between Dot's read and its write.
  await save("2026-12-08", ownerText + "Bring the gauge.", read.revision);
  await expect(write({ expectedRevision: read.revision })).rejects.toThrow("REVISION_CONFLICT");
  expect((await get("2026-12-08")).note).toMatchObject({ revision: 2, body: ownerText + "Bring the gauge." });
  await expect(write({ localDate: "2026-12-10", expectedRevision: 1 })).rejects.toThrow("REVISION_CONFLICT");
  // Read again and retry: both the owner's edit and the rundown are kept.
  await write({ expectedRevision: 2 });
  expect((await get("2026-12-08")).note.body).toBe(ownerText + "Bring the gauge.\n\n## Work rundown\n- Finished: Fix board issues");
});

test("stays inside its own workspace and grants", async () => {
  const { t, auth, credentialId, get, write } = await setup();
  await expect(t.query(anyApi.agentNotes.get, { ...auth, workspacePublicId: "other", localDate: "2026-12-08" }))
    .rejects.toThrow("AGENT_UNAUTHORIZED");
  await expect(write({ workspacePublicId: "other", expectedRevision: 1 })).rejects.toThrow("AGENT_UNAUTHORIZED");
  // The other workspace's note on the same date is not this workspace's note.
  expect(await get("2026-12-08")).toEqual({ note: null });
  await t.run(({ db }) => db.patch("agentCredentials", credentialId, { scopes: ["captures:read"] }));
  expect(await get("2026-12-08")).toEqual({ note: null });
  await expect(write({ expectedRevision: 0 })).rejects.toThrow("FORBIDDEN");
  await t.run(({ db }) => db.patch("agentCredentials", credentialId, { scopes: ["tasks:read", "reminders:write"] }));
  await expect(get("2026-12-08")).rejects.toThrow("FORBIDDEN");
  await expect(t.query(anyApi.agentNotes.list, auth)).rejects.toThrow("FORBIDDEN");
  await expect(t.query(anyApi.agentNotes.search, { ...auth, text: "valve" })).rejects.toThrow("FORBIDDEN");
  expect(await t.run(({ db }) => db.query("dayNotes").collect())).toHaveLength(1);
});

test("section writes keep every other line, line endings and code blocks", () => {
  expect(writeNoteSection("", "## Work rundown", "- Done")).toEqual({ body: "## Work rundown\n- Done", replaced: false });
  expect(writeNoteSection("Hi\r\n\r\n", "## R", "a\nb").body).toBe("Hi\r\n\r\n## R\r\na\r\nb");
  // Deeper headings stay in the section; a heading at its level ends it.
  const note = "# Day\n## R\nold\n### Sub\nold too\n## Next\nkeep";
  expect(writeNoteSection(note, "## R", "new")).toEqual({ body: "# Day\n## R\nnew\n\n## Next\nkeep", replaced: true });
  expect(writeNoteSection("# Day\n## R\nold\n# Top\nkeep", "## R", "new").body).toBe("# Day\n## R\nnew\n\n# Top\nkeep");
  // A heading inside a fenced code block is text, not a section.
  const fenced = "```\n## R\n```\nkeep";
  expect(writeNoteSection(fenced, "## R", "new").body).toBe(fenced + "\n\n## R\nnew");
  expect(() => writeNoteSection("## R\n- x\n## R\n- y", "## R", "z")).toThrow("NOTE_SECTION_AMBIGUOUS");
  expect(() => writeNoteSection("", "Work rundown", "x")).toThrow("INVALID_ARGUMENT");
  expect(() => writeNoteSection("", "## R", "## Other\nx")).toThrow("INVALID_ARGUMENT");
  expect(writeNoteSection("", "## R", "### Detail\nx").body).toBe("## R\n### Detail\nx");
  expect(() => writeNoteSection("x".repeat(65_530), "## R", "long section")).toThrow("INVALID_ARGUMENT");
  expect(writeNoteSection("keep\n## R\nold", "## R", "").body).toBe("keep\n## R");
});
