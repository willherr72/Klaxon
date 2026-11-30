import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The P2 calendar predates the interval pivot indexes. Read its committed code,
// manifest and lockfile directly from the local Git object database.
export const baselineCommit = "53cd7ea9056306b8b64755041958f67baa2378a9";

export async function prepareUpgradeBaseline(fixture, env) {
  const project = join(fixture, "baseline");
  const archive = join(fixture, "baseline.tar");
  await mkdir(project);
  const options = { cwd: project, env, windowsHide: true, timeout: 120_000, stdio: "ignore" };
  const repository = fileURLToPath(new URL("../../../", import.meta.url));
  execFileSync("git.exe", ["-C", repository, "archive", "--format=tar", "-o", archive,
    baselineCommit + ":apps/backend", "convex", "package.json", "package-lock.json"], {
    ...options, env: { ...env, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_CONFIG_NOSYSTEM: "1" },
  });
  execFileSync(join(env.SystemRoot, "System32", "tar.exe"), ["-xf", archive], options);

  // npm ci verifies tarball integrity from the historical lockfile, including
  // transitive dependencies that resolve differently in the working draft.
  const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  execFileSync(process.execPath, [npmCli, "ci", "--offline", "--omit=dev", "--ignore-scripts",
    "--no-audit", "--no-fund", "--no-update-notifier", "--cache", join(process.env.LOCALAPPDATA, "npm-cache"),
    "--logs-dir", join(fixture, "npm-logs")], options);
  return project;
}
