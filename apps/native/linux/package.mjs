import { execFileSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { requireDeploymentOrigin } from '../../web/build-config.mjs';

// Package directories and desktop files must be readable by every user on the target.
process.umask(0o022);
const here = import.meta.dirname;
const release = resolve(here, '../src-tauri/target/linux-planner/release');
const icons = resolve(here, '../src-tauri/icons');
const archImage = 'archlinux:base-devel@sha256:3dde0fca7dc76d464db92f9efeeb5a2d0559719c94b7dbb646b52f73fc1bff5e';
const { version } = JSON.parse(await readFile(join(here, '../package.json'), 'utf8'));
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Expected a numeric native release version.');

const { values: { binary, format, 'out-dir': output } } = parseArgs({ options: {
  binary: { type: 'string', default: join(release, 'klaxon-v2') },
  format: { type: 'string', default: 'both' },
  'out-dir': { type: 'string', default: join(release, 'bundle') },
} });
if (!['arch', 'appimage', 'both'].includes(format)) throw new Error('Use --format arch, appimage or both.');
const origin = requireDeploymentOrigin(process.env.KLAXON_PLANNER_ORIGIN, 'KLAXON_PLANNER_ORIGIN');
const deployment = new URL(origin).hostname.split('.')[0];

async function checkBinary(path) {
  const file = await open(path);
  try {
    const header = Buffer.alloc(64);
    const { bytesRead } = await file.read(header);
    if (bytesRead !== 64 || !header.subarray(0, 7).equals(Buffer.from('\x7fELF\x02\x01\x01'))
        || ![2, 3].includes(header.readUInt16LE(16)) || header.readUInt16LE(18) !== 62
        || header.readBigUInt64LE(24) === 0n) {
      throw new Error('Expected an x86_64 Linux ELF executable.');
    }
  } finally {
    await file.close();
  }
}

async function stage(input) {
  const id = 'com.klaxon.planner';
  const files = [
    [binary, 'usr/bin/klaxon-planner', 0o755],
    [join(here, 'klaxon-omarchy'), 'usr/share/klaxon-planner/klaxon-omarchy', 0o755],
    [join(icons, 'icon.png'), `usr/share/icons/hicolor/512x512/apps/${id}.png`],
    [join(icons, 'icon.svg'), `usr/share/icons/hicolor/scalable/apps/${id}.svg`],
    [join(here, '../../../LICENSE'), 'usr/share/licenses/klaxon-planner/LICENSE'],
  ];
  for (const [source, destination, mode = 0o644] of files) {
    const path = join(input, destination);
    await mkdir(dirname(path), { recursive: true });
    await copyFile(source, path);
    await chmod(path, mode);
  }
  await checkBinary(join(input, 'usr/bin/klaxon-planner'));
  const desktop = await readFile(join(here, id + '.desktop'), 'utf8');
  await mkdir(join(input, 'usr/share/applications'));
  await writeFile(join(input, 'usr/share/applications', id + '.desktop'), desktop.replace('@DEPLOYMENT@', deployment));
  for (const file of ['PKGBUILD', 'arch.sh', 'appimage.sh']) {
    await copyFile(join(here, file), join(input, file));
  }
}

const temp = await mkdtemp(join(tmpdir(), 'klaxon-package-'));
const input = join(temp, 'input');
const artifacts = join(temp, 'artifacts');
function build(image, script) {
  execFileSync('docker', ['run', '--rm', '--network=none', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--user', `${process.getuid()}:${process.getgid()}`, '--workdir', '/tmp', '-e', 'HOME=/tmp',
    '-e', `KLAXON_VERSION=${version}`, '-v', `${input}:/input:ro`, '-v', `${artifacts}:/output`,
    image, 'bash', '/input/' + script], { stdio: 'inherit' });
}

try {
  await stage(input);
  await mkdir(artifacts);
  const names = [];
  if (format !== 'appimage') {
    build(archImage, 'arch.sh');
    names.push(`klaxon-planner-${version}-1-x86_64.pkg.tar.zst`);
  }
  if (format !== 'arch') {
    const image = execFileSync('docker', ['build', '--quiet', '-'], {
      input: await readFile(join(here, 'Dockerfile')), encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'],
    }).trim();
    build(image, 'appimage.sh');
    names.push(`Klaxon_Planner_${version}_amd64.AppImage`);
  }
  await mkdir(output, { recursive: true });
  for (const name of names) {
    await copyFile(join(artifacts, name), join(output, name));
    console.log(resolve(output, name));
  }
} finally {
  await rm(temp, { recursive: true, force: true });
}
