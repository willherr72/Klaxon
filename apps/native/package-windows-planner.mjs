import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { hostedProviderConnections } from '../../spikes/p0/build-policy.mjs';
import { requireDeploymentOrigin } from '../web/build-config.mjs';
import { recordAssets, verifyAssets } from './asset-manifest.mjs';
import { requireCachedNsis } from './cached-nsis.mjs';

if (process.platform !== 'win32') throw new Error('Build the Windows planner on Windows.');
const { values: { installer, 'allow-nsis-download': allowNsisDownload, 'side-by-side': sideBySide } } = parseArgs({ options: {
  installer: { type: 'boolean', default: false }, 'allow-nsis-download': { type: 'boolean', default: false },
  'side-by-side': { type: 'boolean', default: false },
} });
if (allowNsisDownload && !installer) throw new Error('--allow-nsis-download requires --installer.');
const origin = requireDeploymentOrigin(process.env.KLAXON_PLANNER_ORIGIN, 'KLAXON_PLANNER_ORIGIN');
const slug = new URL(origin).hostname.split('.')[0];
const native = fileURLToPath(new URL('./', import.meta.url));
const web = fileURLToPath(new URL('../web/', import.meta.url));
const flavor = (sideBySide ? 'windows-side-by-side' : 'windows-owner-session') + '/for-' + slug;
const output = join(native, 'src-tauri', 'target', flavor);
const rendererDirectory = installer ? 'installer-dist' : 'dist';
const dist = join(output, rendererDirectory);
const manifest = join(output, installer ? 'installer-asset-manifest.json' : 'asset-manifest.json');
const config = join(output, installer ? 'tauri.installer.conf.json' : 'tauri.conf.json');

function run(cwd, args) {
  const result = spawnSync(process.execPath, args, { cwd, stdio: 'inherit',
    env: { ...process.env, CARGO_NET_OFFLINE: 'true', npm_config_offline: 'true',
      KLAXON_PLANNER_SIDE_BY_SIDE: sideBySide ? '1' : '0',
      CARGO_TARGET_DIR: join(output, 'cargo') } });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Windows planner build failed.');
}

if (installer && !allowNsisDownload) await requireCachedNsis();
await mkdir(output, { recursive: true });
run(web, ['node_modules/vite/bin/vite.js', 'build', '--mode', 'native-windows-owner', '--outDir', dist, '--emptyOutDir']);
await recordAssets(dist, manifest);
await verifyAssets(dist, manifest);
const installerHooks = sideBySide ? 'target/' + flavor + '/installer-hooks.nsh' : '../windows-pinned-installer.nsh';
if (sideBySide && installer) {
  const commonHook = join(native, 'windows-pinned-installer.nsh');
  await writeFile(join(output, 'installer-hooks.nsh'),
    '!define KLAXON_PLANNER_PIN "' + origin + '"\n!include "' + commonHook + '"\n', 'utf8');
}
await writeFile(config, JSON.stringify({
  productName: sideBySide ? 'Klaxon Planner' : installer ? 'Klaxon Planner Candidate - ' + slug : 'Klaxon Planner Candidate',
  mainBinaryName: sideBySide ? 'klaxon-planner' : installer ? 'klaxon-planner-candidate-' + slug : 'klaxon-planner-candidate',
  identifier: sideBySide ? 'com.klaxon.planner' : 'dev.klaxon.v2.candidate.' + slug,
  ...(installer && { plugins: { 'deep-link': { desktop: { schemes: [(sideBySide ? 'klaxon-planner-' : 'klaxon-v2-') + slug] } } } }),
  build: { beforeBuildCommand: null, frontendDist: 'target/' + flavor + '/' + rendererDirectory },
  app: {
    // No title bar: the planner's own top bar is the place to drag the window by and holds minimize, maximize and
    // close (apps/web/src/ui/WindowFrame.svelte). The window keeps its shadow and its resizable edges. It opens
    // centred and no larger than the screen, so those buttons are never off its edge.
    // dragDropEnabled: Tauri's own file-drop handler swallows WebView2's HTML drag events on Windows, which would stop
    // cards being dragged between days and onto the calendar. The planner accepts no dropped files.
    windows: [{ label: 'main', title: sideBySide ? 'Klaxon Planner' : 'Klaxon', width: 1280, height: 800,
      minWidth: 360, minHeight: 480, decorations: false, center: true, preventOverflow: true, create: false, dragDropEnabled: false,
      ...(sideBySide && { dataDirectory: 'for-' + slug }) }],
    security: { csp: "default-src 'self'; base-uri 'none'; object-src 'none'; form-action 'none'; connect-src "
      + hostedProviderConnections(origin) },
  },
  bundle: installer ? {
    active: true, targets: ['nsis'], createUpdaterArtifacts: false,
    windows: {
      allowDowngrades: false,
      webviewInstallMode: { type: 'skip' },
      nsis: { installMode: 'currentUser', installerHooks },
    },
  } : { active: false },
}));
const bundleArgs = installer ? ['--bundles', 'nsis', '--no-sign'] : ['--no-bundle'];
run(native, ['node_modules/@tauri-apps/cli/tauri.js', 'build', '--ci', ...bundleArgs,
  '--config', config, '--features', 'windows-owner-session', '--', '--locked', '--offline']);
if (allowNsisDownload) await requireCachedNsis();
