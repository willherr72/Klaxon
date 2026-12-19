import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { hostedProviderConnections } from '../../spikes/p0/build-policy.mjs';
import { requireDeploymentOrigin } from '../web/build-config.mjs';
import { recordAssets, verifyAssets } from './asset-manifest.mjs';

if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('Build on x86_64 Linux.');
const origin = requireDeploymentOrigin(process.env.KLAXON_PLANNER_ORIGIN, 'KLAXON_PLANNER_ORIGIN');
const native = import.meta.dirname;
const web = resolve(native, '../web');
const target = join(native, 'src-tauri/target/linux-planner');
const dist = join(target, 'dist');
const manifest = join(target, 'asset-manifest.json');
const config = join(target, 'tauri.conf.json');
const env = { ...process.env, CARGO_TARGET_DIR: target, KLAXON_PLANNER_SIDE_BY_SIDE: '1',
  CARGO_PROFILE_RELEASE_STRIP: 'debuginfo' };
await mkdir(target, { recursive: true });
execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--mode', 'native-linux-owner',
  '--outDir', dist, '--emptyOutDir'], { cwd: web, env, stdio: 'inherit' });
await recordAssets(dist, manifest);
await writeFile(config, JSON.stringify({
  productName: 'Klaxon Planner', identifier: 'com.klaxon.planner',
  build: { beforeBuildCommand: null, frontendDist: 'target/linux-planner/dist' },
  app: {
    enableGTKAppId: true,
    windows: [{ label: 'main', url: '/index.html', title: 'Klaxon Planner', width: 1280, height: 800, minWidth: 360,
      minHeight: 480, decorations: false, preventOverflow: true, create: false, dragDropEnabled: false }],
    security: { csp: "default-src 'self'; base-uri 'none'; object-src 'none'; form-action 'none'; connect-src "
      + hostedProviderConnections(origin) },
  },
  bundle: { active: false },
}));
await verifyAssets(dist, manifest);
execFileSync(process.execPath, ['node_modules/@tauri-apps/cli/tauri.js', 'build', '--ci', '--no-bundle',
  '--config', config, '--features', 'linux-owner-session', '--', '--locked', '--offline'],
  { cwd: native, env, stdio: 'inherit' });
