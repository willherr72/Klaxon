import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const here = import.meta.dirname;
const command = join(here, 'package.mjs');
const origin = 'https://offline-proof-v2.convex.cloud';
const env = { ...process.env, KLAXON_PLANNER_ORIGIN: origin };
const { version } = JSON.parse(await readFile(join(here, '../package.json'), 'utf8'));

test('rejects invalid package inputs before starting a container', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'klaxon-invalid-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const binary = join(work, 'stub');
  await writeFile(binary, 'not an ELF');
  function reject(args, expected, setting = origin) {
    const result = spawnSync(process.execPath, [command, '--binary', binary, ...args], {
      env: { ...env, PATH: '', KLAXON_PLANNER_ORIGIN: setting }, encoding: 'utf8',
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, expected);
  }
  reject(['--format', 'deb'], /Use --format/);
  reject([], /plain HTTPS Convex/, origin + '/injected');
  reject([], /plain HTTPS Convex/, '');
  reject([], /x86_64 Linux ELF/);
  const arm = Buffer.alloc(64);
  arm.write('\x7fELF\x02\x01\x01');
  arm.writeUInt16LE(3, 16);
  arm.writeUInt16LE(183, 18);
  arm.writeBigUInt64LE(4096n, 24);
  await writeFile(binary, arm);
  reject([], /x86_64 Linux ELF/);
});

test('builds both formats and forwards task links with a disposable ELF', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'klaxon-build-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const binary = join(work, 'stub executable');
  const output = join(work, 'test artifacts');
  const dockerfile = await readFile(join(here, 'Dockerfile'), 'utf8');
  const base = dockerfile.match(/^FROM (ubuntu:\S+@sha256:[a-f0-9]{64})$/m)[1];
  const run = ['run', '--rm', '--network=none', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--user', `${process.getuid()}:${process.getgid()}`, '--workdir', '/tmp'];
  // GNU echo makes the launcher's argument handling observable without a session or GUI.
  const stub = execFileSync('docker', [...run, base, 'cat', '/usr/bin/echo']);
  await writeFile(binary, stub);
  execFileSync(process.execPath, [command, '--binary', binary, '--out-dir', output], { env, stdio: 'inherit' });
  const arch = `klaxon-planner-${version}-1-x86_64.pkg.tar.zst`;
  const app = `Klaxon_Planner_${version}_amd64.AppImage`;
  assert.deepEqual((await readdir(output)).sort(), [app, arch]);
  const extract = (path) => execFileSync('tar', ['--zstd', '-xOf', join(output, arch), path]);
  const metadata = extract('.PKGINFO').toString().split('\n');
  for (const line of ['pkgname = klaxon-planner', `pkgver = ${version}-1`, 'arch = x86_64',
    'depend = webkit2gtk-4.1', 'depend = libayatana-appindicator', 'depend = libsecret',
    'depend = gtk-layer-shell', 'depend = libpulse', 'depend = xdg-utils', 'depend = polkit']) assert.ok(metadata.includes(line), line);
  assert.deepEqual(extract('usr/bin/klaxon-planner'), stub);
  assert.deepEqual(extract('usr/share/klaxon-planner/klaxon-omarchy'),
    await readFile(join(here, 'klaxon-omarchy')));
  const helper = execFileSync('tar', ['--zstd', '-tvf', join(output, arch), 'usr/bin/klaxon-omarchy'],
    { encoding: 'utf8' });
  assert.match(helper, /usr\/bin\/klaxon-omarchy -> \.\.\/share\/klaxon-planner\/klaxon-omarchy\s*$/);
  const id = 'com.klaxon.planner';
  assert.deepEqual(extract(`usr/share/icons/hicolor/512x512/apps/${id}.png`),
    await readFile(join(here, '../src-tauri/icons/icon.png')));
  assert.deepEqual(extract(`usr/share/icons/hicolor/scalable/apps/${id}.svg`),
    await readFile(join(here, '../src-tauri/icons/icon.svg')));
  const desktop = extract(`usr/share/applications/${id}.desktop`).toString();
  assert.match(desktop, /^Exec=klaxon-planner %u$/m);
  assert.match(desktop, /^StartupWMClass=klaxon-planner$/m);
  assert.match(desktop, /^Icon=com\.klaxon\.planner$/m);
  assert.match(desktop, /^MimeType=x-scheme-handler\/klaxon-planner-offline-proof-v2;$/m);

  const uri = 'klaxon-planner-offline-proof-v2://task/workspace/example%2Fid';
  const result = execFileSync('docker', [...run, '-v', `${output}:/artifacts:ro`, base, 'bash', '-euc', `
    image="/artifacts/$1"
    "$image" --appimage-extract >/dev/null
    cd squashfs-root
    test -s .DirIcon
    test -s com.klaxon.planner.png
    cat com.klaxon.planner.desktop
    test -x usr/bin/klaxon-planner
    for process in WebKitWebProcess WebKitNetworkProcess WebKitGPUProcess; do
      test -x "usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/$process"
    done
    for lib in libwebkit2gtk-4.1.so.0 libayatana-appindicator3.so.1 libsecret-1.so.0 libgtk-layer-shell.so.0; do
      test -s "usr/lib/$lib"
    done
    ./AppRun "$2"
    "$image" --appimage-extract-and-run --quick-capture
  `, 'smoke', app, uri], { encoding: 'utf8' });
  assert.equal(result, desktop + uri + '\n--quick-capture\n');
});
