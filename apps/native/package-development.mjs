import { spawnSync } from "node:child_process";
import { requireCachedNsis } from "./cached-nsis.mjs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { recordAssets, verifyAssets } from "./asset-manifest.mjs";
import { hostedProviderConnections } from "../../spikes/p0/build-policy.mjs";

const loopback = "http://127.0.0.1:3230";
const args = process.argv.slice(2);
const installer = args[0] === "--installer";
if (installer) args.shift();
const pinned = args.length === 2 && args[0] === "--pinned-origin";
if (args.length && !pinned) throw new Error("Expected [--installer] [--pinned-origin <origin>]");
if (process.platform !== "win32") throw new Error("Build Windows Development on Windows");
const origin = pinned ? args[1] : process.env.KLAXON_NATIVE_FIXTURE_ORIGIN ?? (installer ? loopback : undefined);
if (!pinned && origin !== loopback) {
  throw new Error("Windows fixture builds require KLAXON_NATIVE_FIXTURE_ORIGIN=http://127.0.0.1:3230");
}
const connections = pinned ? hostedProviderConnections(origin) : `ipc: http://ipc.localhost ${loopback} ws://127.0.0.1:3230`;
const slug = pinned && new URL(origin).hostname.split(".")[0];
if (pinned && slug.length > 63) throw new Error("Expected a DNS deployment label of at most 63 characters");
// Prefix a reserved Windows device name so canonical labels such as "con" still build.
const folder = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(slug) ? "_" + slug : slug;
const flavor = pinned ? `windows-development-pinned/${folder}` : "windows-development";
const identifier = pinned ? `dev.klaxon.v2.development.${slug}` : "dev.klaxon.v2.development";
// NSIS keys its install directory, uninstall entry and shortcuts on productName.
// Its process checks use the executable name separately.
const pinnedInstaller = installer && pinned;
const productName = pinnedInstaller ? `Klaxon v2 Development - ${slug}` : "Klaxon v2 Development";
const mainBinaryName = pinnedInstaller ? `klaxon-v2-development-${slug}` : "klaxon-v2-development";
const env = { ...process.env, KLAXON_WINDOWS_DEVELOPMENT_ORIGIN: origin, CARGO_NET_OFFLINE: "true", npm_config_offline: "true" };

const native = fileURLToPath(new URL("./", import.meta.url));
const web = fileURLToPath(new URL("../web/", import.meta.url));
const output = join(native, "src-tauri", "target", flavor);
const dist = join(output, "dist");
const manifest = join(output, "asset-manifest.json");
const config = join(output, pinnedInstaller ? "tauri.installer.conf.json" : "tauri.conf.json");

function run(args, cwd, env = process.env) {
  const result = spawnSync(process.execPath, args, { cwd, env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Windows Development build failed");
}

if (installer) await requireCachedNsis();
await mkdir(output, { recursive: true });
run(["node_modules/vite/bin/vite.js", "build", "--mode", pinned ? "native-development-pinned" : "native-development",
  "--outDir", dist, "--emptyOutDir"], web, env);
await recordAssets(dist, manifest);
await verifyAssets(dist, manifest);
await writeFile(config, JSON.stringify({
  productName,
  mainBinaryName,
  identifier,
  ...(installer && !pinned && { plugins: { "deep-link": { desktop: { schemes: ["klaxon-dev"] } } } }),
  ...(installer && {
    bundle: {
      active: true, targets: ["nsis"], createUpdaterArtifacts: false,
      windows: {
        webviewInstallMode: { type: "skip" },
        nsis: {
          installMode: "currentUser",
          ...(pinned && { installerHooks: "../windows-pinned-installer.nsh" }),
        },
      },
    },
  }),
  build: { beforeBuildCommand: null, frontendDist: `target/${flavor}/dist` },
  app: {
    windows: [{ title: productName, width: 720, height: 640, create: false }],
    security: {
      csp: "default-src 'self'; base-uri 'none'; object-src 'none'; form-action 'none'; "
        + `connect-src ${connections}`,
    },
  },
}));
const bundleArgs = installer ? ["--bundles", "nsis", "--no-sign"] : ["--no-bundle"];
run([process.env.npm_execpath, "run", "tauri", "--", "build", "--ci", "--debug", ...bundleArgs,
  "--config", config, "--features", pinned ? "p0-hosted-provider" : "p0-local-provider", "--", "--locked", "--offline"],
native, { ...env, CARGO_TARGET_DIR: join(output, "cargo") });
