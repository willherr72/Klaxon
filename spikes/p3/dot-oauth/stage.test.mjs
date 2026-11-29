import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as staging from "./stage.mjs";

const baseline = "acb475fc1aade22909c119af5c6b0793d2254170";
const source = fileURLToPath(new URL(".", import.meta.url));
const repository = resolve(source, "../../..");

test("the dependency snapshot permits omitted platform optionals and rejects drift in the installed graph", () => {
  const required = { version: "1.0.0", integrity: "sha512-synthetic" };
  const optional = { version: "1.2.0", integrity: "sha512-other-platform", optional: true };
  const lock = packages => ({ lockfileVersion: 3, packages });
  const expected = lock({ "": {}, "node_modules/sdk": required, "node_modules/optional": optional });
  const pinnedInstall = { "node_modules/sdk": required };
  assert.doesNotThrow(() => staging.checkDependencySnapshot(expected, lock(pinnedInstall)));
  for (const changed of [
    {}, { "node_modules/sdk": { ...required, version: "2.0.0" } },
    { "node_modules/sdk": { ...required, integrity: "sha512-different" } },
    { ...pinnedInstall, "node_modules/sdk/node_modules/future": required },
  ]) assert.throws(() => staging.checkDependencySnapshot(expected, lock(changed)), /pinned dependency lock/);
});

test("staging reads only pinned backend blobs and the reviewed local fixture overlay", async () => {
  const temp = await realpath(tmpdir());
  const sandbox = await mkdtemp(join(temp, "klaxon-dot-pin-test-"));
  const checkout = join(sandbox, "checkout");
  const git = (cwd, args) => execFileSync("git", ["-C", cwd, ...args], { windowsHide: true });
  try {
    await mkdir(checkout);
    git(checkout, ["init", "--quiet"]);
    // Share the existing local object store without setting up a remote.
    const alternate = git(repository, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]).toString().trim();
    const objectsFile = join(checkout, ".git", "objects", "info", "alternates");
    await writeFile(objectsFile, alternate + "\n", { flag: "wx" });
    git(checkout, ["restore", "--source=" + baseline, "--worktree", "--", "apps/backend"]);
    const copied = join(checkout, "spikes/p3/dot-oauth");
    await mkdir(copied, { recursive: true });
    await cp(join(source, "stage.mjs"), join(copied, "stage.mjs"));
    await cp(join(source, "fixture"), join(copied, "fixture"), { recursive: true });
    const backend = join(checkout, "apps/backend");
    await writeFile(join(backend, "convex/nextPhaseOnly.ts"), "export const laterPhase = true;\n");
    await writeFile(join(backend, "convex/tasks.ts"), "// local replacement\n");
    await writeFile(join(backend, "package.json"), "{}\n");
    await writeFile(join(copied, "fixture/unreviewed.ts"), "export const extra = true;\n");
    const stage = dest => spawnSync(process.execPath, [join(copied, "stage.mjs"), dest], { windowsHide: true });
    const target = join(sandbox, "staged");
    const result = stage(target);
    assert.equal(result.status, 0, result.stderr.toString());
    for (const name of ["convex/nextPhaseOnly.ts", "convex/unreviewed.ts"]) {
      await assert.rejects(stat(join(target, name)), { code: "ENOENT" });
    }
    for (const name of ["convex/tasks.ts", "package.json", "package-lock.json", "tsconfig.json", ".gitignore"]) {
      assert.deepEqual(await readFile(join(target, name)), git(repository, ["cat-file", "blob", baseline + ":apps/backend/" + name]));
    }
    assert.deepEqual(await readFile(join(target, "convex/dotOAuth/routes.ts")), await readFile(join(copied, "fixture/dotOAuth/routes.ts")));
    await rm(objectsFile);
    const missing = stage(join(sandbox, "missing-pin"));
    assert.notEqual(missing.status, 0, "an unavailable baseline must fail before the live backend can be copied");
    await assert.rejects(stat(join(sandbox, "missing-pin/convex/schema.ts")), { code: "ENOENT" });
  } finally {
    assert.equal(dirname(await realpath(sandbox)), temp);
    await rm(sandbox, { recursive: true });
  }
});
