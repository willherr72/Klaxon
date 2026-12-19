import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { requireDeploymentOrigin } from '../../web/build-config.mjs';
import { fingerprint } from '../inspect-candidate-pair.mjs';
import { plannerLinuxPackages } from '../planner-prerelease-check.mjs';
import { verifyPlannerLinuxInputs } from '../planner-signing-inputs.mjs';

const target = resolve(import.meta.dirname, '../src-tauri/target/linux-planner');
const { version } = JSON.parse(await readFile(resolve(import.meta.dirname, '../package.json'), 'utf8'));
const origin = requireDeploymentOrigin(process.env.KLAXON_PLANNER_ORIGIN, 'KLAXON_PLANNER_ORIGIN');
const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
assert.equal(process.env.PLANNER_COMMIT, sourceCommit);
const folder = join(target, 'release/bundle');
const assets = await Promise.all(plannerLinuxPackages(version).map(({ file }) => fingerprint(join(folder, file))));
const receipt = { sourceCommit, version, origin, assets };
await writeFile(join(folder, 'linux.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
await verifyPlannerLinuxInputs(folder, receipt);
