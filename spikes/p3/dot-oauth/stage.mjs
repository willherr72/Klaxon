import { execFileSync } from "node:child_process";
import { lstat, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { isAbsolute, basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = resolve(here, "../../..");
const baseline = "acb475fc1aade22909c119af5c6b0793d2254170";
const manifests = ["package.json", "package-lock.json", "tsconfig.json", ".gitignore"];

function gitObject(args, input) {
  // No replacement refs or on-demand promisor fetches during a local stage.
  return execFileSync("git", ["--no-replace-objects", "--no-lazy-fetch", "-c", "protocol.allow=never",
    "-C", root, ...args], { input, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], maxBuffer: 8 * 1024 * 1024 });
}

export function checkDependencySnapshot(expected, installed) {
  const fail = () => { throw new Error("Cached modules do not match the pinned dependency lock"); };
  if (expected?.lockfileVersion !== 3 || installed?.lockfileVersion !== 3 || !expected.packages || !installed.packages) fail();
  for (const [path, pkg] of Object.entries(installed.packages)) {
    const pin = expected.packages[path];
    if (!pin?.integrity || pin.version !== pkg.version || pin.integrity !== pkg.integrity) fail();
  }
  for (const [path, pin] of Object.entries(expected.packages)) {
    if (path && !pin.optional && !Object.hasOwn(installed.packages, path)) fail();
  }
}

export async function linkCachedDependencies(project, modules) {
  const [expected, installed] = await Promise.all([readFile(join(project, "package-lock.json"), "utf8"),
    readFile(join(modules, ".package-lock.json"), "utf8")]);
  checkDependencySnapshot(JSON.parse(expected), JSON.parse(installed));
  await symlink(modules, join(project, "node_modules"), process.platform === "win32" ? "junction" : "dir");
}

async function copyPinnedSource(target) {
  const entries = gitObject(["ls-tree", "-rz", baseline + ":apps/backend", "--", ...manifests, "convex"])
    .toString("utf8").split("\0").filter(Boolean);
  const files = entries.map(entry => {
    const match = /^100644 blob ([a-f0-9]{40})\t([^\t\r\n]+)$/u.exec(entry);
    if (!match) throw new Error("Expected a regular file in the pinned backend");
    const [, object, path] = match;
    if (!manifests.includes(path) && !/^convex\/(?:[A-Za-z0-9_-]+\/)*(?:[A-Za-z0-9_-]+\.)+(?:ts|js)$/u.test(path)) {
      throw new Error("Unexpected path in the pinned backend");
    }
    return { object, path };
  });
  // Git's batch response contains one size-prefixed blob per requested object, in order.
  const blobs = gitObject(["cat-file", "--batch"], files.map(file => file.object).join("\n") + "\n");
  let offset = 0;
  for (const { object, path } of files) {
    const headerEnd = blobs.indexOf(10, offset);
    const header = blobs.toString("ascii", offset, headerEnd).split(" ");
    if (headerEnd < 0 || header[0] !== object || header[1] !== "blob" || !/^\d+$/u.test(header[2])) {
      throw new Error("Unexpected pinned Git blob");
    }
    const start = headerEnd + 1, end = start + Number(header[2]);
    if (blobs[end] !== 10) throw new Error("Incomplete pinned Git blob");
    const dest = join(target, path);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, blobs.subarray(start, end), { flag: "wx" });
    offset = end + 1;
  }
}

async function copyFixture(target) {
  // Only the consent route has an approved local change on top of the pinned fixture.
  for (const path of ["dotOAuth.ts", "dotOAuth/config.ts", "dotOAuth/protocol.ts", "dotOAuth/operationGate.ts",
    "dotOAuth/tables.ts", "dotOAuth/routes.ts"]) {
    let content;
    if (path === "dotOAuth/routes.ts") {
      const source = join(here, "fixture", path);
      if (!(await lstat(source)).isFile() || await realpath(source) !== source) throw new Error("Unexpected fixture overlay path");
      content = await readFile(source);
    } else {
      content = gitObject(["cat-file", "blob", baseline + ":spikes/p3/dot-oauth/fixture/" + path]);
    }
    const dest = join(target, path);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, content, { flag: "wx" });
  }
}

export async function stage(destination) {
  if (typeof destination !== "string" || !isAbsolute(destination)) throw new Error("Use an absolute new staging directory");
  const absolute = resolve(destination);
  const target = join(await realpath(dirname(absolute)), basename(absolute));
  const inside = relative(await realpath(root), target);
  if (!inside || (!inside.startsWith(`..${sep}`) && inside !== ".." && !isAbsolute(inside))) {
    throw new Error("Stage outside the repository");
  }
  await mkdir(target);
  await copyPinnedSource(target);
  const convex = join(target, "convex");
  await copyFixture(convex);
  const schemaPath = join(convex, "schema.ts");
  const routesPath = join(convex, "http.ts");
  const dispatchPath = join(convex, "model", "agentHttp.ts");
  const mcpPath = join(convex, "model", "agentMcp.ts");
  const schema = await readFile(schemaPath, "utf8");
  const routes = await readFile(routesPath, "utf8");
  const dispatch = await readFile(dispatchPath, "utf8");
  const mcp = await readFile(mcpPath, "utf8");
  const dispatchStart = "  const grant = mcpGrant ?? await ctx.runMutation(charge, {";
  const dispatchQuery = '  if (endpoint.kind === "query") return ctx.runQuery(makeFunctionReference<"query">(endpoint.handler), args);';
  const openMcp = "    const grant = await ctx.runMutation(open, proof);";
  const beginMcp = "  const oauth = oauthConfig();";
  const filter = "if (!grant.scopes.includes(tool.scope)) continue;";
  if (!schema.includes("export default defineSchema({") || !routes.includes("export default http;") ||
      !routes.includes("oauthMetadataPath, oauthMetadataResponse") ||
      !routes.includes("httpAction(async () => oauthMetadataResponse())") || !dispatch.includes(dispatchStart) ||
      !dispatch.includes(dispatchQuery) ||
      !mcp.includes(openMcp) || !mcp.includes(beginMcp) || !mcp.includes(filter)) {
    throw new Error("Backend schema, HTTP entrypoint, or agent dispatch changed");
  }
  await writeFile(schemaPath, 'import { dotOAuthTables } from "./dotOAuth/tables";\n' +
    schema.replace("export default defineSchema({", "export default defineSchema({\n  ...dotOAuthTables,"));
  await writeFile(routesPath, 'import { dotResourceMetadata, registerDotOAuth } from "./dotOAuth/routes";\n' +
    routes.replace("oauthMetadataPath, oauthMetadataResponse", "oauthMetadataPath")
      .replace("httpAction(async () => oauthMetadataResponse())", "dotResourceMetadata")
      .replace("export default http;", "registerDotOAuth(http);\n\nexport default http;"));
  await writeFile(dispatchPath, 'import { fixtureTaskList, requireFixtureOperation } from "../dotOAuth/operationGate";\n' +
    dispatch.replace(dispatchStart, '  const fixture = requireFixtureOperation(endpoint.name, body, proof, mcpGrant);\n' + dispatchStart)
      .replace(dispatchQuery, '  if (endpoint.kind === "query") {\n' +
        '    const result = await ctx.runQuery(makeFunctionReference<"query">(endpoint.handler), args);\n' +
        '    return endpoint.name === "list_tasks" ? fixtureTaskList(result, fixture.taskId) : result;\n  }'));
  await writeFile(mcpPath, 'import { fixtureTools, requireFixtureSession } from "../dotOAuth/operationGate";\n' +
    'import { setupMcpResponse } from "../dotOAuth/routes";\n' +
    mcp.replace(beginMcp, '  const setup = setupMcpResponse(request);\n  if (setup) return setup;\n' + beginMcp)
      .replace(openMcp, '    requireFixtureSession(proof);\n' + openMcp)
      .replace(filter, "if (!fixtureTools.has(tool.name) || !grant.scopes.includes(tool.scope)) continue;"));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 3) throw new Error("Usage: node stage.mjs <absolute new staging directory>");
  await stage(process.argv[2]);
}
