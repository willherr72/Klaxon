import assert from 'node:assert/strict';
import test from 'node:test';
import { developmentOrigin } from '../build-config.mjs';
import plannerConfig from '../vite.config.mjs';
import { nativeTaskLink, parseNativeTaskLink } from '../src/native-task-link.ts';

test('side-by-side owner builds scope task links and local records to the pinned deployment', t => {
  const keys = ['KLAXON_PLANNER_ORIGIN', 'KLAXON_PLANNER_SIDE_BY_SIDE'];
  const previous = keys.map(key => process.env[key]);
  t.after(() => keys.forEach((key, index) => {
    if (previous[index] === undefined) delete process.env[key];
    else process.env[key] = previous[index];
  }));
  for (const platform of ['windows', 'linux', 'android']) {
    for (const slug of ['first-fixture', 'second-fixture']) {
      const origin = 'https://' + slug + '.convex.cloud';
      process.env.KLAXON_PLANNER_ORIGIN = origin;
      for (const stable of [true, false]) {
        process.env.KLAXON_PLANNER_SIDE_BY_SIDE = stable ? '1' : '0';
        const { define, build } = plannerConfig({ mode: 'native-' + platform + '-owner' });
        assert.equal(JSON.parse(define['import.meta.env.KLAXON_OWNER_PLATFORM']), platform);
        assert.equal(build.outDir, 'dist-' + platform + '-owner');
        const scheme = JSON.parse(define['import.meta.env.KLAXON_TASK_LINK_SCHEME']);
        assert.equal(scheme, (stable ? 'klaxon-planner-' : 'klaxon-v2-') + slug);
        assert.equal(JSON.parse(define['import.meta.env.KLAXON_NATIVE_STORAGE_SCOPE']), stable ? origin : null);
        assert.equal(JSON.parse(define['import.meta.env.KLAXON_CHANGES']).length > 0, stable);
        const link = nativeTaskLink('workspace', 'review/1', scheme);
        assert.deepEqual(parseNativeTaskLink(link, scheme), { workspaceId: 'workspace', taskId: 'review/1' });
        assert.equal(parseNativeTaskLink(link, scheme + '-other'), undefined);
      }
    }
  }
  process.env.KLAXON_PLANNER_SIDE_BY_SIDE = '1';
  const { define } = plannerConfig({ mode: 'native-development' });
  assert.equal(JSON.parse(define['import.meta.env.KLAXON_TASK_LINK_SCHEME']), 'klaxon-dev');
  assert.equal(JSON.parse(define['import.meta.env.KLAXON_NATIVE_STORAGE_SCOPE']), null);
});

test('local builds ignore the hosted origin from the environment', () => {
  assert.equal(developmentOrigin('production', 'https://example.convex.cloud'), undefined);
  assert.equal(developmentOrigin('offline', 'invalid'), undefined);
});

test('Development accepts a plain HTTPS Convex deployment origin', () => {
  const origin = 'https://klaxon-dev-123.convex.cloud';
  assert.equal(developmentOrigin('development', origin), origin);
  const longest = 'https://' + 'a'.repeat(63) + '.convex.cloud';
  assert.equal(developmentOrigin('development', longest), longest);
});

test('Development rejects missing or noncanonical origins without exposing their values', () => {
  const invalid = [
    undefined,
    '',
    'http://klaxon-dev.convex.cloud',
    'https://localhost',
    'https://one.two.convex.cloud',
    'https://' + 'a'.repeat(64) + '.convex.cloud',
    'https://dev.convex.cloud.attacker.example',
    'https://dev.convex.cloud:443',
    'https://dev.convex.cloud/',
    'https://dev.convex.cloud/path',
    'https://dev.convex.cloud?token=secret',
    'https://dev.convex.cloud#fragment',
    'https://secret@dev.convex.cloud',
    'https://dev.convex.cloud\n',
  ];

  for (const origin of invalid) {
    assert.throws(() => developmentOrigin('development', origin), {
      message: 'KLAXON_PUBLIC_DEV_ORIGIN must be a plain HTTPS Convex deployment origin',
    });
  }
});
