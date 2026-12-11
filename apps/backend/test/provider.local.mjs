import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFile, copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import windowsProvider from "./windows-provider.json" with { type: "json" };

const host = "127.0.0.1";
const offlineOrigin = `http://${host}:0`;
const prefix = "klaxon-p1-provider-";
const source = fileURLToPath(new URL("../", import.meta.url));

function run(label, executable, args, options) {
  const result = spawnSync(executable, args, {
    windowsHide: true,
    timeout: 20_000,
    encoding: "utf8",
    ...options,
  });
  if (result.error || result.status !== 0) {
    // CLI diagnostics can include deployment credentials.
    throw new Error(`${label} failed (${result.error?.code ?? result.status ?? result.signal})`);
  }
  return result.stdout;
}

function listeners(env, apiPort) {
  const netstat = join(env.SystemRoot, "System32", "netstat.exe");
  const rows = run("Loopback listener check", netstat, ["-ano"], { env, timeout: 35_000 });
  return rows.split(/\r?\n/).flatMap(row => {
    const match = /^\s*TCP\s+(\S+):(\d+)\s+(?:0\.0\.0\.0|\[::\]):0\s+\S+\s+(\d+)\s*$/.exec(row);
    if (!match) return [];
    const port = Number(match[2]);
    return port === apiPort || port === apiPort + 1 ? [{ address: match[1], port, pid: Number(match[3]) }] : [];
  });
}

async function waitForBackend(env, child, pid, name, apiPort, url) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
      throw new Error("Convex fixture exited during startup");
    }
    const rows = listeners(env, apiPort);
    if (rows.some(row => row.address !== host || row.pid !== pid)) {
      throw new Error("Convex fixture ports must belong exclusively to its loopback process");
    }
    if ([apiPort, apiPort + 1].every(port => rows.some(row => row.port === port))) {
      const response = await fetch(`${url}/instance_name`, {
        redirect: "error",
        signal: AbortSignal.timeout(2_000),
      }).catch(() => undefined);
      if (response?.ok) {
        if (await response.text() !== name) throw new Error("Unexpected Convex instance on fixture port");
        return;
      }
    }
    await delay(150);
  }
  throw new Error("Convex fixture did not become ready");
}

async function removeFixture(fixture, tempRoot) {
  if (dirname(fixture) !== tempRoot || !basename(fixture).startsWith(prefix) ||
    await realpath(fixture) !== fixture) {
    throw new Error("Could not verify the Convex fixture directory for removal");
  }
  await rm(fixture, { recursive: true, maxRetries: 10, retryDelay: 100 });
}

export async function withLocalProvider(action, apiPort = 3230,
  { restartable = false, outlookRecoveryFixture = false, deliveryConfigurationFixture = false, syntheticPush = false, githubRefreshFixture = false,
    linearRefreshFixture = false, linearAuthorizationFixture = false, outlookAuthorizationFixture = false,
    githubAuthorizationFixture = false, agentOAuthPublicKey, prepareUpgradeBaseline } = {}) {
  if (process.platform !== "win32" || !isAbsolute(process.env.SystemRoot ?? "") ||
    !isAbsolute(process.env.LOCALAPPDATA ?? "")) {
    throw new Error("The provider test requires Windows and the pinned local Convex binary");
  }
  const systemEnv = { SystemRoot: process.env.SystemRoot };
  if (!Number.isInteger(apiPort) || apiPort < 1024 || apiPort > 65534) throw new Error("Invalid fixture port pair");
  const sitePort = apiPort + 1;
  const url = `http://${host}:${apiPort}`;
  const siteUrl = `http://${host}:${sitePort}`;
  const authProviders = [
    ["linear", "Linear", linearAuthorizationFixture],
    ["outlook", "Outlook", outlookAuthorizationFixture],
    ["github", "Github", githubAuthorizationFixture],
  ].filter(([, , enabled]) => enabled);
  const authCallbacks = new Set(authProviders.map(([provider]) => join(source, "convex", "model", provider + "OAuthCallback.ts")));
  if (listeners(systemEnv, apiPort).length) throw new Error(`Provider fixture ports ${apiPort} or ${sitePort} are in use`);
  const binary = join(process.env.LOCALAPPDATA, "convex", "binaries", windowsProvider.version, "convex-local-backend.exe");
  const nodeModules = join(source, "node_modules");
  const cli = join(nodeModules, "convex", "bin", "main.js");
  if (!(await stat(binary).catch(() => undefined))?.isFile() || !(await stat(cli).catch(() => undefined))?.isFile()) {
    throw new Error("Install the pinned local Convex binary and run npm ci in apps/backend");
  }

  let tempRoot = await realpath(tmpdir());
  const dependencies = await realpath(nodeModules);
  // Convex resolves the junction before emitting relative component imports.
  // A Windows checkout and TEMP on different drives would produce "./D:/...".
  if (parse(tempRoot).root.toLowerCase() !== parse(dependencies).root.toLowerCase()) {
    const cache = join(dependencies, ".cache");
    await mkdir(cache, { recursive: true });
    tempRoot = await realpath(cache);
  }
  const fixture = await mkdtemp(join(tempRoot, prefix));
  let backend;
  let backendPid;
  let closed;
  const failures = [];
  try {
    const project = join(fixture, "project");
    const profile = join(fixture, "profile");
    const temp = join(fixture, "temp");
    const env = {
      ...systemEnv,
      CI: "1",
      HOME: profile,
      USERPROFILE: profile,
      LOCALAPPDATA: join(profile, "AppData", "Local"),
      APPDATA: join(profile, "AppData", "Roaming"),
      TEMP: temp,
      TMP: temp,
      CONVEX_PROVISION_HOST: offlineOrigin,
      CONVEX_VERSION_API_ORIGIN: offlineOrigin,
    };
    await Promise.all([project, env.LOCALAPPDATA, env.APPDATA, temp].map(dir => mkdir(dir, { recursive: true })));
    await Promise.all([
      cp(join(source, "convex"), join(project, "convex"), {
        recursive: true,
        filter: path => !basename(path).startsWith(".") && basename(path) !== "_generated" &&
          !(outlookRecoveryFixture && path === join(source, "convex", "outlookPoll.ts")) &&
          !(githubRefreshFixture && path === join(source, "convex", "model", "githubPrHttp.ts")) &&
          !(linearRefreshFixture && path === join(source, "convex", "model", "linearHttp.ts")) &&
          !(agentOAuthPublicKey && path === join(source, "convex", "model", "agentOAuth.ts")) && !authCallbacks.has(path),
      }),
      cp(join(source, "package.json"), join(project, "package.json")),
      symlink(nodeModules, join(project, "node_modules"), "junction"),
    ]);
    if (agentOAuthPublicKey) {
      // Only substitute the issuer's public-key transport in this disposable copy.
      const { kty, n, e } = agentOAuthPublicKey;
      if (kty !== "RSA" || !n || !e) throw new Error("Expected a synthetic RSA public key");
      const models = join(project, "convex", "model");
      await cp(join(source, "convex", "model", "agentOAuth.ts"), join(models, "agentOAuthOriginal.ts"));
      await writeFile(join(models, "agentOAuth.ts"), [
        'export * from "./agentOAuthOriginal";',
        'import { verifyOAuthToken as verify, type OAuthConfig } from "./agentOAuthOriginal";',
        'export const verifyOAuthToken = (token: string, config: OAuthConfig) => verify(token, config, async url => {',
        '  if (url !== "https://issuer.example.test/jwks") throw new Error("Unexpected fixture JWKS URL");',
        '  return Response.json({ keys: [' + JSON.stringify({ kty, n, e, kid: "loopback", use: "sig" }) + '] });',
        '});',
      ].join("\n"), { flag: "wx" });
    }
    if (githubRefreshFixture) {
      // Keep the registered Node action and HTTP reader. Replace only its network transport.
      const models = join(project, "convex", "model");
      await cp(join(source, "convex", "model", "githubPrHttp.ts"), join(models, "githubPrHttpOriginal.ts"),
        { force: false, errorOnExist: true });
      await cp(join(source, "test", "githubRefresh.fixture.ts"), join(models, "githubRefreshFixture.ts"),
        { force: false, errorOnExist: true });
      await cp(join(source, "test", "githubWake.fixture.ts"), join(project, "convex", "githubWakeFixture.ts"));
      await writeFile(join(models, "githubPrHttp.ts"), [
        'import { makeGithubPrBatchReader as batchReader, makeGithubPrReader as reader } from "./githubPrHttpOriginal";',
        'import { fixtureGithubFetch } from "./githubRefreshFixture";',
        'export const makeGithubPrReader = () => reader(fixtureGithubFetch);',
        'export const makeGithubPrBatchReader = () => batchReader(fixtureGithubFetch);',
      ].join("\n"), { flag: "wx" });
      const renewalTransport = githubAuthorizationFixture
        ? 'import { syntheticGithubAuthorization as fetch } from "./model/githubAuthorizationFixture";'
        : 'const fetch: typeof globalThis.fetch = async () => { throw new Error("Installation mint transport is disabled in this fixture"); };';
      await appendFile(join(project, "convex", "githubRefreshAction.ts"), '\n' + renewalTransport + '\n');
      await appendFile(join(project, "convex", "githubPrBatchAction.ts"), '\n' + renewalTransport + '\n');
    }
    if (linearRefreshFixture) {
      const models = join(project, "convex", "model");
      await cp(join(source, "convex", "model", "linearHttp.ts"), join(models, "linearHttpOriginal.ts"));
      await cp(join(source, "test", "linearRefresh.fixture.ts"), join(models, "linearRefreshFixture.ts"));
      await cp(join(source, "test", "linearWake.fixture.ts"), join(project, "convex", "linearWakeFixture.ts"));
      await writeFile(join(models, "linearHttp.ts"), [
        'import { linearHttpReader as reader } from "./linearHttpOriginal";',
        'export { linearRateLimit } from "./linearHttpOriginal";',
        'import { fixtureLinearFetch } from "./linearRefreshFixture";',
        'export const linearHttpReader = (_send?: typeof fixtureLinearFetch) => reader(fixtureLinearFetch);',
      ].join("\n"), { flag: "wx" });
      // The page adapter owns issue reads. OAuth requests have a separate in-memory responder.
      const authTransport = linearAuthorizationFixture
        ? 'import { syntheticLinearAuthorization as fetch } from "./model/linearAuthorizationFixture";'
        : 'const fetch: typeof globalThis.fetch = async () => { throw new Error("OAuth transport is disabled in this fixture"); };';
      await appendFile(join(project, "convex", "linearPoll.ts"), '\n' + authTransport + '\n');
    }
    for (const [provider, name] of authProviders) {
      const models = join(project, "convex", "model");
      await cp(join(source, "convex", "model", provider + "OAuthCallback.ts"), join(models, provider + "OAuthCallbackOriginal.ts"));
      await cp(join(source, "test", provider + "Authorization.fixture.ts"), join(models, provider + "AuthorizationFixture.ts"));
      await writeFile(join(models, provider + "OAuthCallback.ts"), [
        `import { define${name}OAuthCallback } from "./${provider}OAuthCallbackOriginal";`,
        `import { synthetic${name}Authorization } from "./${provider}AuthorizationFixture";`,
        `const callback = () => define${name}OAuthCallback(synthetic${name}Authorization);`,
        `export { callback as define${name}OAuthCallback };`,
      ].join("\n"), { flag: "wx" });
    }
    if (outlookRecoveryFixture) {
      // Owner-triggered jobs resolve the production action name inside this private copy.
      await cp(join(source, "test", "outlook.fixture.ts"), join(project, "convex", "outlookPoll.ts"),
        { force: false, errorOnExist: true });
    }
    if (deliveryConfigurationFixture) {
      await cp(join(source, "test", "deliveryConfiguration.fixture.ts"), join(project, "convex", "offlineDeliveryConfig.ts"),
        { force: false, errorOnExist: true });
    }
    if (syntheticPush) {
      // Keep the real claim, encryption and settlement. Only the disposable sender's fetch is in memory.
      await appendFile(join(project, "convex", "deliveryTransport.ts"), [
        "",
        "const fetch = async (url: string, options: RequestInit) => {",
        '  if (!/^https:\\/\\/fcm\\.googleapis\\.com\\/fcm\\/send\\/fixture-[0-9a-f-]+$/.test(url) ||',
        '      options.method !== "POST" || !(options.body instanceof Uint8Array) || !options.body.length) {',
        '    throw new Error("Unexpected synthetic push request");',
        "  }",
        "  return new Response(null, { status: 201 });",
        "};",
      ].join("\n"));
    }

    const name = `anonymous-klaxon-p1-${randomUUID()}`;
    const identity = ["--instance-name", name, "--instance-secret", randomBytes(32).toString("hex")];
    const options = { cwd: project, env, windowsHide: true };
    const adminKey = run("Convex fixture admin key generation", binary, ["keygen", "admin-key", ...identity], options).trim();
    if (!adminKey.startsWith(`${name}|`)) throw new Error("Invalid Convex fixture admin key");
    const args = [
      "--interface", host, "--port", String(apiPort), "--site-proxy-port", String(sitePort),
      "--convex-origin", url, "--convex-site", siteUrl, "--disable-beacon", "--control-plane-url", offlineOrigin,
      ...identity, "--local-storage", join(fixture, "storage"), join(fixture, "backend.sqlite3"),
    ];
    async function start() {
      if (backend) throw new Error("The fixture backend is already running");
      if (restartable) {
        const controller = fileURLToPath(new URL("./backend-console.py", import.meta.url));
        backend = spawn("python.exe", ["-I", "-B", controller], { ...options, stdio: ["pipe", "pipe", "ignore"] });
      } else {
        backend = spawn(binary, args, { ...options, stdio: "ignore" });
      }
      closed = new Promise(resolve => backend.once("close", resolve));
      backend.on("error", () => {});
      backendPid = backend.pid;
      if (restartable) {
        const output = createInterface({ input: backend.stdout });
        const lines = output[Symbol.asyncIterator]();
        try {
          backend.stdin.on("error", () => {});
          backend.stdin.write(JSON.stringify([binary, ...args]) + "\n");
          const line = await Promise.race([lines.next(), delay(10_000, null, { ref: false })]);
          if (!/^\d+$/.test(line?.value ?? "")) throw new Error("Private Convex console did not start (requires local Python 3)");
          backendPid = Number(line.value);
        } finally {
          output.close();
        }
      }
      await waitForBackend(systemEnv, backend, backendPid, name, apiPort, url);
    }
    async function stopGracefully() {
      if (!backend) throw new Error("The fixture backend has already stopped");
      backend.stdin.end();
      const code = await Promise.race([closed, delay(45_000, "timeout", { ref: false })]);
      if (code !== 0) throw new Error(`Private Convex console did not exit cleanly (${code})`);
      if (listeners(systemEnv, apiPort).length) throw new Error("Fixture ports still in use after shutdown");
      backend = undefined;
    }
    async function restart() {
      const previousPid = backendPid;
      await stopGracefully();
      await start();
      return { previousPid, pid: backendPid };
    }
    const baseline = prepareUpgradeBaseline && await prepareUpgradeBaseline(fixture, env);
    await start();

    async function deployProject(directory) {
      await waitForBackend(systemEnv, backend, backendPid, name, apiPort, url);
      const projectCli = join(directory, "node_modules", "convex", "bin", "main.js");
      run("Local Convex deploy", process.execPath, [projectCli, "deploy", "--yes", "--typecheck", "disable"], {
        ...options, cwd: directory,
        env: { ...env, CONVEX_SELF_HOSTED_URL: url, CONVEX_SELF_HOSTED_ADMIN_KEY: adminKey },
        stdio: "ignore",
        timeout: 120_000,
      });
    }
    await deployProject(baseline ?? project);
    async function snapshotCommand(command, args) {
      await waitForBackend(systemEnv, backend, backendPid, name, apiPort, url);
      run("Local Convex snapshot " + command, process.execPath,
        [join(project, "node_modules/convex/bin/main.js"), command, ...args], {
          ...options, env: { ...env, CONVEX_SELF_HOSTED_URL: url, CONVEX_SELF_HOSTED_ADMIN_KEY: adminKey },
          timeout: 90_000,
        });
    }
    try {
      await action({ url, siteUrl, adminKey, generated: join(project, "convex", "_generated"),
        async exportSnapshot() {
          const file = join(fixture, "deployment.zip");
          await snapshotCommand("export", ["--path", file]);
          return file;
        },
        async importSnapshot(file, expectedSha256) {
          const copy = join(fixture, "incoming.zip");
          await copyFile(file, copy);
          if (createHash("sha256").update(await readFile(copy)).digest("hex") !== expectedSha256) {
            throw new Error("Fixture snapshot checksum mismatch");
          }
          await snapshotCommand("import", [copy]);
        },
        ...(baseline && { upgradeToCurrent: () => deployProject(project) }),
        ...(restartable && { restart, stop: stopGracefully, start }) });
    } finally {
      if (restartable && backend && !backend.stdin.writableEnded) await stopGracefully().catch(error => failures.push(error));
    }
  } catch (error) {
    failures.push(error);
  } finally {
    if (backend) {
      if (backend.pid && backend.exitCode === null && backend.signalCode === null) {
        // The local backend launches a Node action executor that inherits its fixture directory.
        const stopped = spawnSync(join(systemEnv.SystemRoot, "System32", "taskkill.exe"),
          ["/PID", String(backend.pid), "/T", "/F"], { env: systemEnv, windowsHide: true, timeout: 10_000, stdio: "ignore" });
        if (stopped.status !== 0) {
          failures.push(new Error("Could not confirm shutdown of the Convex fixture process tree"));
          backend.kill();
        }
      }
      try {
        if (await Promise.race([closed, delay(10_000, "timeout", { ref: false })]) === "timeout") {
          throw new Error("Convex fixture process did not stop");
        }
        if (listeners(systemEnv, apiPort).some(row => row.pid === backendPid)) {
          throw new Error("Convex fixture retained a listener after cleanup");
        }
      } catch (error) {
        failures.push(error);
      }
    }
    await removeFixture(fixture, tempRoot).catch(error => failures.push(error));
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "Convex provider test and cleanup failed");
}
