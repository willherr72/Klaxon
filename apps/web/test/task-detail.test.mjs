import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { deployment, interceptDevelopment } from './development-transport.mjs';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const origin = 'https://task-detail.test';
const path = '/klaxon/';
const t3Environment = '12345678-1234-4abc-8abc-123456789abc';
const t3ChipPrefix = `t3-thread://v2/${t3Environment}/`;
const t3HostedPrefix = `https://app.t3.codes/threads/${t3Environment}/`;
const t3Thread = '76543210-abcd-4321-8765-0123456789ab';
const noteReference = (alias, file, command = 'open') =>
  'obsidian://' + command + '?vault=' + encodeURIComponent(alias) + '&file=' + encodeURIComponent(file);
const notePath = 'Planning/café 📋.md';
const nextNotePath = 'Planning/café #2 100%.md';
const task = {
  _id: 'task-record', publicId: 'task-public', title: 'Inspect pump', status: 'ready', revision: 4,
  rank: 2, priority: 'none', plannedDate: '2026-12-01',
  deadline: { kind: 'instant', at: Date.parse('2026-12-04T18:30:45.123Z'), timezone: 'America/Chicago' },
  source: { kind: 'legacy', source: 'Old planner', externalId: 'PUMP-1' },
};
const project = { _id: 'project-record', name: 'Maintenance' };
const steps = [
  { publicId: 'step-1', title: 'Read gauge', rank: 0, completed: false, revision: 2 },
  { publicId: 'step-2', title: 'Check log', rank: 1, completed: false, revision: 3 },
];
let browser;
let assets;

before(async () => {
  const scratch = await mkdtemp(join(webRoot, '.verification-task-detail-'));
  try {
    await Promise.all([
      writeFile(join(scratch, 'index.html'), '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Task detail</title></head><body><div id="app"></div><script type="module" src="./main.js"></script></body></html>'),
      writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
        import Fixture from './Fixture.svelte';
        const target = document.querySelector('#app');
        if (location.search === '?mode=planner') import('../src/Development.svelte').then(({ default: Development }) =>
          mount(Development, { target, props: { origin: '${deployment}' } }));
        else mount(Fixture, { target });`),
      writeFile(join(scratch, 'Fixture.svelte'), `<script>
        import { getFunctionName } from 'convex/server';
        import { ConvexError } from 'convex/values';
        import { createDraftRecovery } from '../src/draft-recovery';
        import TaskDetail from '../src/task-detail/TaskDetail.svelte';
        let task = ${JSON.stringify(task)};
        let steps = ${JSON.stringify(steps)};
        let links = [
          { publicId: 'managed', revision: 2, relationship: 'managed_mirror', provider: 'github',
            canonicalUrl: 'https://github.example/issues/1', label: 'Managed issue' },
          { publicId: 'legacy', revision: 3, relationship: 'reference', provider: 'obsidian',
            canonicalUrl: 'obsidian://vault/note', label: 'Legacy note' },
        ];
        const project = ${JSON.stringify(project)};
        const mode = new URLSearchParams(location.search).get('mode');
        if (mode === 'manual-live') links = [];
        if (mode === 'repeat-advanced') task = { ...task, status: 'done', repeat: 'weekly', repeatSuccessorPublicId: 'next-inspection' };
        if (mode === 'repeat-managed') task = { ...task, source: { kind: 'integration' } };
        const workspaceId = new URLSearchParams(location.search).get('workspace') ?? 'workspace-record';
        if (mode === 'obsidian' || mode === 'obsidian-conflict') links = [
          { publicId: 'first', revision: 1, relationship: 'reference', provider: 'obsidian', editable: true,
            canonicalUrl: '${noteReference('Shop planning', notePath)}', label: 'Work note' },
          { publicId: 'second', revision: 1, relationship: 'reference', provider: 'obsidian', editable: true,
            canonicalUrl: '${noteReference('Home planning', notePath)}', label: 'Home note' },
          { publicId: 'malformed', revision: 1, relationship: 'reference', provider: 'obsidian',
            canonicalUrl: '${noteReference('Shop planning', '../unrelated.md')}', label: 'Invalid note' },
        ];
        if (mode === 'tracking') {
          task = { ...task, description: '[Performance test](' + '${t3ChipPrefix}${t3Thread}' + ')' };
          links = [];
        }
        if (mode === 't3') links = [
          { publicId: 'invalid-session', revision: 1, relationship: 'reference', provider: 't3',
            canonicalUrl: 't3-thread://v1/legacy', label: 'Imported session' },
          { publicId: 'legacy-chip', revision: 1, relationship: 'reference', provider: 't3',
            canonicalUrl: '${t3ChipPrefix}thread:delegated-task:command%3Afixture', label: 'Stored chip' },
          { publicId: 'invalid-hosted', revision: 1, relationship: 'reference', provider: 't3',
            canonicalUrl: '${t3HostedPrefix}${t3Thread}?extra=1', label: 'Invalid hosted session' },
          { publicId: 'web', revision: 1, relationship: 'reference', provider: 'url',
            canonicalUrl: 'https://external.example/discussion', label: 'Discussion' },
        ];
        if (mode === 'linear') links = [
          { publicId: 'lin', revision: 2, relationship: 'managed_mirror', provider: 'linear', label: 'LIN-40',
            canonicalUrl: 'https://linear.app/fixture/issue/LIN-40',
            linearIssue: { title: 'Source title', status: 'Closed', priority: 'High', deadlineDate: '2026-12-01',
              connectionState: 'paused', refreshedAt: Date.UTC(2026,10,26,18) } },
        ];
        if (mode === 'pull-request' || mode === 'pr-refresh-retry') links = [
          { publicId: 'merged', revision: 3, relationship: 'reference', provider: 'url', editable: true,
            canonicalUrl: 'https://github.com/test-org/demo/pull/34/files#diff-example', label: 'Pump fix',
            pullRequest: { state: 'merged', review: 'approved', checks: 'passed', followUp: 'merged' } },
          { publicId: 'basic', revision: 1, relationship: 'reference', provider: 'url', editable: true,
            canonicalUrl: 'https://github.com/test-org/demo/pull/35', label: 'Test adjustments',
            pullRequest: { state: 'open', followUp: null } },
          { publicId: 'uncached', revision: 4, relationship: 'reference', provider: 'url', editable: true,
            canonicalUrl: 'https://github.com/test-org/demo/pull/36', label: 'Valve fix',
            githubRefresh: { connectionPublicId: 'accepted-grant', connectionRevision: 7, state: 'ready' } },
        ];
        const writes = [];
        const reads = [];
        const watchers = new Set();
        const linkWatchers = new Set();
        function linkPage({cursor}) {
          if ((mode === 'manual-live' || mode === 'pr-refresh-retry') && !cursor && links.length > 1) {
            return { page: links.slice(0, 1), isDone: false, continueCursor: links[0].publicId };
          }
          return { page: cursor ? links.slice(links.findIndex(link => link.publicId === cursor) + 1) : links,
            isDone: true, continueCursor: '' };
        }
        function publishLinks() {
          for (const watcher of [...linkWatchers]) watcher.receive(linkPage(watcher.options));
        }
        const stepWatchers = new Set();
        let requiredSplits = 0;
        function stepPage({ cursor }) {
          if (requiredSplits > 0 && !cursor) {
            requiredSplits--;
            return { page: [], isDone: false, continueCursor: 'old-range', pageStatus: 'SplitRequired', splitCursor: 'mid' };
          }
          const ordered = [...steps].sort((a, b) => a.rank - b.rank);
          if (mode === 'shifting') {
            if (!cursor) return { page: ordered.slice(0, 1), isDone: ordered.length <= 1, continueCursor: ordered[0]?.publicId ?? '' };
            return { page: ordered.slice(ordered.findIndex(step => step.publicId === cursor) + 1), isDone: true, continueCursor: '' };
          }
          if (mode === 'paged' && !cursor) return { page: ordered.slice(0, 1), isDone: false, continueCursor: 'steps-next' };
          return { page: mode === 'paged' ? ordered.slice(1) : ordered, isDone: true, continueCursor: '' };
        }
        function publishSteps() {
          for (const watcher of [...stepWatchers]) watcher.receive(stepPage(watcher.options));
        }
        let open = $state(true);
        let dirty = $state(false);
        let disabled = $state(false);
        let mountId = $state(0);
        // While held, writes are received but not answered, as on a slow connection.
        let gate;
        let expireDraft;
        const pendingWrites = [];
        const recovery = createDraftRecovery(() => 'task-detail');
        function publish() {
          for (const callback of watchers) callback(task);
        }
        const client = {
          connectionState: () => ({ connectionCount: 1 }),
          onUpdate(ref, args, callback, fail) {
            reads.push([getFunctionName(ref), args]);
            if (getFunctionName(ref) === 'planning:getPreferences') {
              let live = true;
              queueMicrotask(() => { if (live) callback({ timezone: 'America/Chicago', revision: 1 }); });
              return () => { live = false; };
            }
            if (getFunctionName(ref) === 'tags:list') {
              let live = true;
              queueMicrotask(() => { if (live) callback([{ publicId: 'tag-code', name: 'code', color: 'blue', rank: 0, revision: 1 },
                { publicId: 'tag-hw', name: 'hw', color: 'red', rank: 1, revision: 1 }]); });
              return () => { live = false; };
            }
            if (getFunctionName(ref) === 'steps:list') {
              if (args.workspaceId !== workspaceId || args.taskId !== task._id) throw new Error('Wrong step scope');
              const watcher = { options: args.paginationOpts, receive: callback, fail };
              stepWatchers.add(watcher);
              queueMicrotask(() => { if (stepWatchers.has(watcher)) callback(stepPage(watcher.options)); });
              return () => stepWatchers.delete(watcher);
            }
            if (getFunctionName(ref) === 'links:list') {
              if (args.workspaceId !== workspaceId || args.taskId !== task._id) throw new Error('Wrong link scope');
              const watcher = { options: args.paginationOpts, receive: callback, fail };
              linkWatchers.add(watcher);
              queueMicrotask(() => { if (linkWatchers.has(watcher)) callback(linkPage(watcher.options)); });
              return () => linkWatchers.delete(watcher);
            }
            watchers.add(callback);
            queueMicrotask(() => { if (watchers.has(callback)) callback(task); });
            return () => watchers.delete(callback);
          },
          async query(ref, args) {
            const name = getFunctionName(ref);
            reads.push([name, args]);
            if (name === 'tasks:get') return task;
            if (name === 'projects:list') return { page: [project], isDone: true, continueCursor: '' };
            if (name === 'links:list') {
              if (args.taskId !== task._id) throw new Error('Incorrect link task ID');
              return linkPage(args.paginationOpts);
            }
            if (name === 'steps:list') {
              return stepPage(args.paginationOpts);
            }
            throw new Error('Unexpected query ' + name);
          },
          async mutation(ref, args) {
            const name = getFunctionName(ref);
            if (name === 'githubRefresh:request') {
              writes.push(args);
              changeRefresh({ state: 'queued', retryAt: Date.now() + 120_000 });
              if (mode === 'pr-refresh-retry' && writes.length === 1) throw new Error('Lost refresh acknowledgement');
              return { status: writes.length === 1 ? 'queued' : 'coalesced' };
            }
            if (name !== 'tasks:apply' && name !== 'links:apply') throw new Error('Unexpected mutation');
            writes.push(args);
            const { command, operationId } = args;
            if (gate) await gate.opened;
            if (mode === 'pending-denial' && ['step.update', 'task.update', 'link.add'].includes(command.kind)) {
              return new Promise((_resolve, reject) => { pendingWrites.push(reject); });
            }
            let revision;
            if (name === 'links:apply') {
              if (args.taskId !== task._id) throw new Error('Incorrect link task ID');
              const existing = links.find(link => link.publicId === command.publicId);
              if (command.kind === 'link.add' && !existing) {
                revision = 1;
                const provider = ['tracking', 't3'].includes(mode) ? 't3' : command.url.startsWith('obsidian://open?') ? 'obsidian' : 'url';
                links = [...links, { publicId: command.publicId, revision, relationship: 'reference', provider, editable: true,
                  canTrack: mode === 'tracking', canonicalUrl: ['tracking', 't3'].includes(mode) ? '${t3HostedPrefix}${t3Thread}' : new URL(command.url).href, label: command.label }];
                if (mode === 'link-retry') { publishLinks(); throw new Error('Lost response after storing link'); }
              } else if (command.kind === 'link.add') {
                if (writes[0].operationId !== operationId) throw new Error('Link operation ID changed');
                revision = existing.revision;
              } else {
                if (!existing) throw new ConvexError({ code: 'NOT_FOUND' });
                if (command.expectedRevision !== existing.revision) throw new ConvexError({ code: 'REVISION_CONFLICT', currentRevision: existing.revision });
                if (mode === 'link-conflict' && command.kind === 'link.edit' && existing.revision === 1) {
                  links = links.map(link => link === existing
                    ? { ...link, revision: 2, canonicalUrl: 'https://external.example/latest' }
                    : link);
                  publishLinks();
                  throw new ConvexError({ code: 'REVISION_CONFLICT', currentRevision: 2 });
                }
                if (mode === 'obsidian-conflict' && command.kind === 'link.edit' && existing.revision === 1) {
                  links = links.map(link => link === existing
                    ? { ...link, revision: 2, canonicalUrl: '${noteReference('Home planning', notePath)}' }
                    : link);
                  publishLinks();
                  throw new ConvexError({ code: 'REVISION_CONFLICT', currentRevision: 2 });
                }
                revision = existing.revision + 1;
                links = links.flatMap(link => link === existing
                  ? command.kind === 'link.tracking' ? [{ ...link, revision, work: command.enabled ? {} : undefined }]
                    : command.kind === 'link.remove' ? [] : [{ ...link, revision, canonicalUrl: new URL(command.url).href, label: command.label }]
                  : [link]);
              }
            } else if (command.kind === 'task.update') {
              if (mode === 'plan-review-limit') throw new ConvexError({ code: 'TASK_PLAN_REVIEW_LIMIT' });
              if (mode === 'reject-done' && command.patch.status === 'done') throw new ConvexError({ code: 'INVALID_STATE' });
              if (mode === 'conflict' && writes.length === 1) {
                task = { ...task, title: 'Inspect repaired pump', priority: 'high', revision: 5 };
                publish();
                throw new ConvexError({ code: 'REVISION_CONFLICT', currentRevision: 5 });
              }
              if (mode === 'repeat-conflict' && writes.length === 1) {
                task = { ...task, revision: 5, status: 'done', repeat: 'daily', repeatSuccessorPublicId: 'next-inspection' };
                publish();
                throw new ConvexError({ code: 'REVISION_CONFLICT', currentRevision: 5 });
              }
              if (mode === 'retry' && writes.length === 2) {
                if (operationId !== writes[0].operationId) throw new Error('Operation ID changed');
                revision = task.revision;
              } else {
                // Like the workspace, refuse a change made against a copy that is no longer the latest.
                if (command.expectedRevision !== task.revision) throw new ConvexError({ code: 'REVISION_CONFLICT', currentRevision: task.revision });
                task = { ...task, ...command.patch, revision: task.revision + 1 };
                publish();
                revision = task.revision;
                if (mode === 'retry' && writes.length === 1) throw new Error('Lost response after commit');
                // Another device renames the task after this save is stored and before it is acknowledged.
                if (mode === 'rename-before-ack' && writes.length === 1) remoteUpdate({ title: 'Call Alice' });
              }
            } else if (command.kind.startsWith('task.')) {
              if (command.expectedRevision !== task.revision) throw new ConvexError({ code: 'REVISION_CONFLICT', currentRevision: task.revision });
              const status = command.kind === 'task.archive' ? 'archived'
                : command.kind === 'task.reopen' ? 'ready' : task.archivedFromStatus;
              task = { ...task, status, archivedFromStatus: task.status, revision: task.revision + 1 };
              publish();
              revision = task.revision;
            } else if (command.kind === 'step.create') {
              revision = 1;
              steps = [...steps, { publicId: command.publicId, title: command.title, revision,
                rank: Math.max(...steps.map(step => step.rank)) + 1, completed: false }];
            } else if (command.kind === 'step.move') {
              if (mode === 'step-order-change' && writes.length === 1) {
                steps = [...steps, { publicId: 'inspection', title: 'Inspect connection', revision: 1, rank: 0.5, completed: false }];
                publishSteps();
                throw new ConvexError({ code: 'ORDER_CHANGED' });
              }
              const target = steps.find(step => step.publicId === command.publicId);
              const neighbor = steps.find(step => step.publicId === command.neighborPublicId);
              if (mode === 'step-order-change' && writes.length === 3 && operationId === writes[1].operationId) {
                revision = target.revision;
              } else {
                if (command.taskId !== task._id || target.revision !== command.expectedRevision ||
                    neighbor.revision !== command.expectedNeighborRevision) throw new Error('Incorrect step move');
                revision = target.revision + 1;
                steps = steps.map(step => step === target ? { ...step, revision,
                  rank: neighbor.rank + (command.direction === 'up' ? -0.25 : 0.25) } : step);
                if (mode === 'step-order-change') {
                  publishSteps();
                  throw new Error('Lost move reply');
                }
              }
            } else if (command.kind === 'step.update' || command.kind === 'step.delete') {
              steps = steps.flatMap(step => {
                if (step.publicId !== command.publicId) return [step];
                if (step.revision !== command.expectedRevision) throw new ConvexError({ code: 'REVISION_CONFLICT', currentRevision: step.revision });
                revision = step.revision + 1;
                return command.kind === 'step.delete' ? [] : [{ ...step, ...command.patch, revision }];
              });
            } else {
              throw new Error('Unexpected command ' + command.kind);
            }
            if (command.kind.startsWith('step.')) publishSteps();
            if (command.kind.startsWith('link.')) publishLinks();
            return { workspacePublicId: 'workspace-public', targetPublicId: command.publicId,
              revision, activityEventId: 'activity-event' };
          },
        };
        function remoteUpdate(patch) {
          task = { ...task, ...patch, revision: task.revision + 1 };
          publish();
        }
        function changeRefresh(patch, metadata = undefined) {
          links = links.map(link => link.publicId !== 'uncached' ? link :
            { ...link, ...(metadata ? { pullRequest: metadata } : {}), githubRefresh: { ...link.githubRefresh, ...patch } });
          publishLinks();
        }
        globalThis.fixture = {
          writes, reads, changeRefresh, remoteUpdate, stepWatcherCount: () => stepWatchers.size,
          setDisabled(value) { disabled = value; },
          hold() { let open; gate = { opened: new Promise(resolve => { open = resolve; }), open }; },
          release() { const held = gate; gate = undefined; held?.open(); },
          linkWatcherCount: () => linkWatchers.size,
          replaceLinks(next) { links = next; publishLinks(); },
          failLinks(code) { for (const watcher of [...linkWatchers]) watcher.fail(new ConvexError({ code })); },
          replaceSteps(next) { steps = next; publishSteps(); },
          failSteps(code) { for (const watcher of [...stepWatchers]) watcher.fail(new ConvexError({ code })); },
          requireSplits(times) { requiredSplits = times; publishSteps(); },
          loseReply(index) { pendingWrites[index](new Error('Unconfirmed write')); },
          restoreExpired() { recovery.restore(expireDraft); open = true; },
          remount() {
            recovery.restore(recovery.capture());
            mountId++;
          },
          disconnectLinear() {
            links = [{ publicId:'lin',revision:3,relationship:'managed_mirror',provider:'linear' }];
            publishLinks();
          },
          disconnectGithub() {
            links = links.map(link => ({ ...link, pullRequest: undefined, githubRefresh: undefined }));
            publishLinks();
          },
        };
      </script>
      <output aria-label="Draft state">{dirty ? 'Dirty' : 'Clean'}</output>
      {#if open}
        {#key mountId}
          <TaskDetail {client} {workspaceId} publicId="task-public" connectionCount={1} {disabled}
            onUnauthenticated={() => { expireDraft = recovery.capture(); open = false; }}
            onClose={() => open = false} onDirtyChange={value => dirty = value} />
        {/key}
      {/if}`),
    ]);
    const result = await build({
      root: scratch, mode: 'native-development', configFile: join(webRoot, 'vite.config.mjs'), logLevel: 'silent',
      build: { write: false, modulePreload: false },
    });
    assets = new Map(result.output.map(file => [posix.join(path, file.fileName), file.source ?? file.code]));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
});

after(() => browser?.close());

async function openFixture(t, mode, nativeDevice, options = {}) {
  const fixtureOrigin = nativeDevice ? 'http://tauri.localhost' : origin;
  const context = await browser.newContext({ viewport: options.viewport ?? { width: 320, height: 720 },
    timezoneId: options.timezoneId ?? 'America/Chicago', serviceWorkers: 'block' });
  t.after(() => context.close());
  // These tests work in the fields and links behind More options, so they start with it open, as a returning user can.
  if (!options.moreClosed) await context.addInitScript(() => globalThis.localStorage.setItem('klaxon.task.more', 'open'));
  if (nativeDevice) await context.addInitScript(device => {
    globalThis.__KLAXON_NATIVE_DEVELOPMENT__ = { origin: 'http://127.0.0.1:3230', userId: 'fixture', platform: device, androidLoopback: device === 'android' };
    globalThis.noteInvocations = [];
    globalThis.__TAURI_INTERNALS__ = { async invoke(command, args) {
      globalThis.noteInvocations.push({ command, args });
      if (globalThis.noteInvocations.length === 1) throw new Error('fixture handler unavailable');
    } };
  }, nativeDevice);
  const transport = mode === 'planner' && await interceptDevelopment(context, t, origin + path);
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (transport && url.origin !== origin) return route.fallback();
    const asset = url.pathname === path ? `${path}index.html` : url.pathname;
    const body = assets.get(asset);
    if (url.origin !== fixtureOrigin || body === undefined) return route.abort();
    const contentType = asset.endsWith('.css') ? 'text/css' : asset.endsWith('.js') ? 'text/javascript' : 'text/html';
    await route.fulfill({ body, contentType });
  });
  const page = await context.newPage();
  if (options.now) await page.clock.setFixedTime(new Date(options.now));
  await page.goto(`${fixtureOrigin}${path}?mode=${mode}${transport ? options.hash ?? '#/inbox' : ''}`);
  return { page, transport };
}

async function open(t, mode = '') {
  const { page } = await openFixture(t, mode);
  await page.getByRole('textbox', { name: 'Title', exact: true }).waitFor();
  return page;
}

const writes = page => page.evaluate(() => globalThis.fixture.writes);
const draftState = (page, state) => page.getByRole('status', { name: 'Draft state' }).filter({ hasText: state }).waitFor();
const panelClosed = page => page.getByRole('heading', { name: 'Task details' }).waitFor({ state: 'detached' });
/** Longer than the pause before an edit saves, so a save that was going to be sent has been. */
const pastAutosave = 1_500;

/** A step's move, edit and delete actions sit behind its own button. */
async function stepActions(scope, title) {
  const group = scope.getByRole('group', { name: 'Actions for ' + title });
  if (!await group.count()) await scope.getByRole('button', { name: 'More for ' + title, exact: true }).click();
  return group;
}

async function checkNativeNote(t, device) {
  const { page } = await openFixture(t, 'obsidian', device);
  const row = page.getByRole('listitem').filter({ hasText: 'Work note' });
  const vault = 'Local café & work';
  await row.getByRole('button', { name: 'Map vault on this device' }).click();
  await row.getByLabel('Local vault name or ID').fill(vault);
  await row.getByRole('button', { name: 'Save vault mapping' }).click();
  const openNote = row.getByText('Open in Obsidian', { exact: true });
  const location = page.url();
  // Keep the old plain-anchor implementation from reaching the host's URI association.
  await page.evaluate(() => globalThis.document.addEventListener('click', event => {
    if (event.target.closest('a[href^="obsidian:"]')) event.preventDefault();
  }, true));
  assert.deepEqual(await page.evaluate(() => globalThis.noteInvocations), []);
  await openNote.press('Enter');
  await page.getByRole('alert').filter({ hasText: 'Could not open Obsidian' }).waitFor({ timeout: 5_000 });
  await openNote.click();
  await page.waitForFunction(() => globalThis.noteInvocations.length === 2);
  assert.equal(await page.getByRole('alert').filter({ hasText: 'Could not open Obsidian' }).count(), 0);
  const expected = { command: device + '_open_obsidian_note', args: { vault, notePath } };
  assert.deepEqual(await page.evaluate(() => globalThis.noteInvocations), [expected, expected]);
  assert.equal(page.url(), location);
  assert.deepEqual(await writes(page), []);
}
for (const device of ['android', 'windows']) {
  test(device + ' shows when Obsidian cannot open, and the owner can retry the same mapped note', t => checkNativeNote(t, device));
}

test('a native note launch pending at access loss cannot lock or fail a recovered link', async t => {
  const { page } = await openFixture(t, 'obsidian', 'windows');
  const row = page.getByRole('listitem').filter({ hasText: 'Work note' });
  await row.getByRole('button', { name: 'Map vault on this device' }).click();
  await row.getByLabel('Local vault name or ID').fill('Synthetic fixture vault');
  await row.getByRole('button', { name: 'Save vault mapping' }).click();
  await page.evaluate(() => {
    globalThis.pendingNotes = [];
    globalThis.__TAURI_INTERNALS__.invoke = () => new Promise((resolve, reject) => {
      globalThis.pendingNotes.push({ resolve, reject });
    });
  });
  const openNote = row.getByRole('button', { name: 'Open in Obsidian' });
  await openNote.click();
  await page.waitForFunction(() => globalThis.pendingNotes.length === 1);
  await page.evaluate(() => globalThis.fixture.failLinks('FORBIDDEN'));
  await row.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Retry loading links' }).click();
  await openNote.waitFor();
  assert.ok(await openNote.isEnabled(), 'A recovered link must allow a new launch');
  await openNote.click();
  await page.waitForFunction(() => globalThis.pendingNotes.length === 2);
  await page.evaluate(() => globalThis.pendingNotes[0].reject(new Error('Old launch declined')));
  assert.ok(await openNote.isDisabled(), 'The newer launch is still pending');
  assert.equal(await row.getByRole('alert').count(), 0);
  await page.evaluate(() => globalThis.pendingNotes[1].resolve());
  await openNote.and(page.locator(':enabled')).waitFor();
  assert.equal(await row.getByRole('alert').count(), 0);
});

test('Task Detail can close a pending read, reopen an unchanged task and retry a missing task', async t => {
  const { page, transport } = await openFixture(t, 'planner');
  await page.getByLabel('Username').fill('test-owner');
  await page.getByLabel('Password').fill('inert-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await transport.queryAdded.next();
  const original = { ...task, status: 'inbox' };
  transport.detailPages = { 'steps:list': [], 'links:list': [] };
  transport.publish([original]);
  const link = page.getByRole('link', { name: original.title, exact: true });
  const detail = page.getByRole('region', { name: 'Task details' });
  const close = detail.getByRole('button', { name: 'Close task', exact: true });
  const title = detail.getByLabel('Title', { exact: true });
  await link.click();
  await transport.taskRequested.next();
  await detail.getByText('Loading task…', { exact: true }).waitFor();
  await close.click();
  await detail.waitFor({ state: 'detached' });
  await link.click();
  (await transport.taskRequested.next()).respond(original);
  await title.and(page.locator(':enabled')).waitFor();
  await close.click();
  await link.click();
  const reopened = await transport.taskRequested.next();
  reopened.respond(original);
  await title.and(page.locator(':enabled')).waitFor();
  assert.equal(await title.inputValue(), original.title);
  reopened.fail('TEMPORARY_READ_FAILURE');
  await detail.getByRole('alert').waitFor();
  assert.ok(await title.isDisabled());
  await detail.getByRole('button', { name: 'Retry loading task' }).click();
  (await transport.taskRequested.next()).respond(null);
  await detail.getByText('This task is no longer available.', { exact: true }).waitFor();
  assert.equal(await title.count(), 0);
  await close.click();
  await link.click();
  (await transport.taskRequested.next()).respond(null);
  await detail.getByText('This task is no longer available.', { exact: true }).waitFor();
  assert.equal(await title.count(), 0);
  await close.click();
  await detail.waitFor({ state: 'detached' });
});

test('an open task stays readable through reconnect and clears on access loss', async t => {
  const { page, transport } = await openFixture(t, 'planner');
  page.setDefaultTimeout(5_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'task detail runtime errors'));
  transport.detailPages = {
    'steps:list': steps,
    'links:list': [{ publicId: 'lin', revision: 1, relationship: 'managed_mirror', provider: 'linear',
      label: 'Pump issue', linearIssue: { title: 'Replace pump seal', connectionState: 'active' } },
      { publicId: 'pump-pr', revision: 1, relationship: 'reference', provider: 'url', editable: true,
        canonicalUrl: 'https://github.com/test-org/demo/pull/36', label: 'Pump PR',
        githubRefresh: { connectionPublicId: 'owner-connection', connectionRevision: 3, state: 'ready' } }],
  };
  await page.getByLabel('Username').fill('test-owner');
  await page.getByLabel('Password').fill('inert-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await transport.queryAdded.next();
  const original = { ...task, status: 'inbox' };
  transport.publish([original]);
  await page.getByRole('link', { name: original.title }).click();
  const first = await transport.taskRequested.next();
  first.respond(original);
  const detail = page.getByRole('region', { name: 'Task details' });
  const title = detail.getByLabel('Title', { exact: true });
  const complete = detail.getByRole('button', { name: 'Complete task' });
  const freshness = detail.getByRole('status').filter({ hasText: 'Task last confirmed' }).locator('time');
  const step = detail.getByRole('checkbox', { name: 'Read gauge' });
  const linkedIssue = detail.getByText('Replace pump seal', { exact: true });
  const refresh = detail.getByRole('button', { name: 'Refresh pull request for Pump PR' });
  assert.equal(await title.inputValue(), original.title);
  await linkedIssue.waitFor();
  assert.ok(await refresh.isEnabled());
  assert.ok(await complete.isEnabled());
  const confirmed = await freshness.getAttribute('datetime');
  assert.ok(Number.isFinite(Date.parse(confirmed)));

  const context = page.context();
  await context.setOffline(true);
  await page.getByText('Offline. Task changes are paused.').waitFor();
  assert.equal(await title.inputValue(), original.title);
  assert.equal(await freshness.getAttribute('datetime'), confirmed);
  assert.ok(await complete.isDisabled() && await step.isDisabled() && await refresh.isDisabled());
  await detail.press('Control+Enter');
  await [...transport.sockets][0].disconnect();
  await context.setOffline(false);
  const next = await transport.taskRequested.next();
  assert.deepEqual(next.args, first.args);
  await page.getByText('Offline. Task changes are paused.').waitFor({ state: 'hidden' });
  assert.equal(await title.inputValue(), original.title);
  assert.ok(await linkedIssue.isVisible());
  for (const control of [title, complete, step, refresh, detail.getByLabel('New step'), detail.getByLabel(/URL/)]) {
    assert.ok(await control.isDisabled());
  }
  assert.equal(await freshness.getAttribute('datetime'), confirmed);

  await detail.press('Control+Enter');
  const updated = { ...original, title: 'Pump inspected', revision: 5 };
  next.respond(updated);
  await detail.getByRole('button', { name: 'Complete task', disabled: false }).waitFor();
  assert.equal(await title.inputValue(), 'Pump inspected');
  const updatedAt = await freshness.getAttribute('datetime');
  assert.notEqual(updatedAt, confirmed);
  assert.equal(transport.writes.count, 0);
  assert.ok(await complete.isEnabled());
  await title.fill('Unsent edit');
  await [...transport.sockets][0].disconnect();
  const unchanged = await transport.taskRequested.next();
  assert.deepEqual(unchanged.args, first.args);
  assert.equal(await title.inputValue(), 'Unsent edit');
  // The edit waits, locked, until the task is confirmed again.
  assert.ok(await title.isDisabled());
  unchanged.respond(updated);
  await detail.getByRole('textbox', { name: 'Title', exact: true, disabled: false }).waitFor();
  assert.equal(await title.inputValue(), 'Unsent edit');
  assert.notEqual(await freshness.getAttribute('datetime'), updatedAt);
  unchanged.fail('WORKSPACE_UNAVAILABLE');
  await detail.getByRole('alert').waitFor();
  assert.equal(await title.count(), 0);
  assert.equal(await freshness.count(), 0);
  assert.equal(await step.count(), 0);
  assert.equal(await detail.getByRole('region', { name: 'External links' }).count(), 0);
  assert.equal(await detail.getByText(/Old planner/).count(), 0);
});

test('maps Obsidian vaults locally, opens mapped references, repairs renamed notes and removes references', async t => {
  const page = await open(t, 'obsidian');
  const section = page.getByRole('region', { name: 'External links' });
  const row = label => section.getByRole('listitem').filter({ hasText: label });
  const shop = row('Work note');
  const home = row('Home note');
  await shop.getByText(notePath, { exact: true }).waitFor();
  await shop.getByText('Shop planning', { exact: true }).waitFor();
  assert.equal(await section.getByRole('link').count(), 0);
  await row('Invalid note').getByText('Invalid note', { exact: true }).waitFor();
  assert.equal(await row('Invalid note').getByRole('button').count(), 0);

  async function mapVault(note, localVault) {
    await note.getByRole('button', { name: 'Map vault on this device' }).click();
    await section.getByRole('textbox', { name: 'Local vault name or ID' }).fill(localVault);
    await section.getByRole('button', { name: 'Save vault mapping' }).click();
  }

  await shop.getByRole('button', { name: 'Map vault on this device' }).click();
  await section.getByRole('textbox', { name: 'Local vault name or ID' }).fill('C:/private/vault');
  await section.getByRole('button', { name: 'Save vault mapping' }).click();
  await section.getByText('Enter the exact Obsidian vault name or ID, without a folder path.').waitFor();
  assert.equal(await section.getByRole('link').count(), 0);
  await section.getByRole('button', { name: 'Cancel vault mapping' }).click();

  await mapVault(shop, 'Maintenance local & café');
  const shopLink = shop.getByRole('link', { name: 'Open in Obsidian' });
  const shopUri = noteReference('Maintenance local & café', notePath, 'klaxon-open');
  assert.equal(await shopLink.getAttribute('href'), shopUri);
  assert.equal(await home.getByRole('link').count(), 0);
  await mapVault(home, 'Personal local');
  assert.equal(await home.getByRole('link').getAttribute('href'), noteReference('Personal local', notePath, 'klaxon-open'));
  assert.equal(await row('Invalid note').getByRole('link').count(), 0);
  assert.deepEqual(await writes(page), []);
  assert.equal(await page.getByLabel('Draft state').textContent(), 'Clean');

  // Capture explicit activation before the browser dispatches to the OS.
  await page.evaluate(() => globalThis.document.addEventListener('click', event => {
    globalThis.activatedLink = event.target.closest('a')?.getAttribute('href');
    event.preventDefault();
  }, { once: true }));
  await shopLink.press('Enter');
  assert.equal(await page.evaluate(() => globalThis.activatedLink), shopUri);

  await shop.getByRole('button', { name: 'Edit link Work note' }).click();
  const alias = section.getByRole('textbox', { name: 'Vault alias', exact: true });
  const file = section.getByRole('textbox', { name: 'Note path', exact: true });
  assert.equal(await alias.inputValue(), 'Shop planning');
  assert.equal(await file.inputValue(), notePath);
  for (const unsafe of ['../outside.md', 'C:/outside.md', 'Planning/settings.json']) {
    await file.fill(unsafe);
    await section.getByRole('button', { name: 'Save link' }).click();
    await section.getByRole('alert').waitFor();
    assert.deepEqual(await writes(page), []);
  }
  const repaired = noteReference('Home planning', nextNotePath);
  await alias.fill('Home planning');
  await file.fill(nextNotePath);
  await section.getByRole('button', { name: 'Save link' }).click();
  await shop.getByText(nextNotePath, { exact: true }).waitFor();
  assert.equal(await shopLink.getAttribute('href'), noteReference('Personal local', nextNotePath, 'klaxon-open'));
  assert.deepEqual((await writes(page))[0].command, {
    kind: 'link.edit', publicId: 'first', expectedRevision: 1, url: repaired, label: 'Work note',
  });
  page.once('dialog', dialog => dialog.accept());
  await shop.getByRole('button', { name: 'Remove link Work note' }).click();
  await shop.waitFor({ state: 'detached' });
  assert.deepEqual((await writes(page))[1].command, { kind: 'link.remove', publicId: 'first', expectedRevision: 2 });
  assert.equal(await page.getByRole('textbox', { name: 'Title', exact: true }).inputValue(), task.title);

  const missingPath = 'Planning/Missing note.md';
  const missingReference = noteReference('Home planning', missingPath);
  const url = section.getByRole('textbox', { name: /URL/ });
  for (const malformed of [missingReference + '&vault=other', missingReference + '&path=elsewhere']) {
    await url.fill(malformed);
    await section.getByRole('button', { name: 'Add link' }).click();
    await section.getByRole('alert').waitFor();
    assert.equal((await writes(page)).length, 2);
  }
  await url.fill(missingReference);
  await section.getByLabel('Label (optional)').fill('Missing note');
  await section.getByRole('button', { name: 'Add link' }).click();
  const missingLink = row('Missing note').getByRole('link', { name: 'Open in Obsidian' });
  assert.equal(await missingLink.getAttribute('href'), noteReference('Personal local', missingPath, 'klaxon-open'));
  await page.evaluate(() => globalThis.document.addEventListener('click', event => event.preventDefault(), { once: true }));
  await missingLink.click();
  assert.equal((await writes(page)).length, 3);
  assert.equal(await page.getByRole('textbox', { name: 'Title', exact: true }).inputValue(), task.title);

  await page.reload();
  assert.equal(await home.getByRole('link').getAttribute('href'), noteReference('Personal local', notePath, 'klaxon-open'));
  await page.goto(origin + path + '?mode=obsidian&workspace=another-workspace');
  await home.getByText(notePath, { exact: true }).waitFor();
  assert.equal(await section.getByRole('link').count(), 0);
});

test('recovers an Obsidian rename draft and rebases it on the updated alias after conflict', async t => {
  const page = await open(t, 'obsidian-conflict');
  const section = page.getByRole('region', { name: 'External links' });
  await section.getByRole('button', { name: 'Edit link Work note' }).click();
  const file = section.getByRole('textbox', { name: 'Note path', exact: true });
  const alias = section.getByRole('textbox', { name: 'Vault alias', exact: true });
  await file.fill(nextNotePath);
  await page.evaluate(() => globalThis.fixture.remount());
  assert.equal(await file.inputValue(), nextNotePath);
  assert.equal(await alias.inputValue(), 'Shop planning');
  await section.getByRole('button', { name: 'Save link' }).click();
  await section.getByRole('button', { name: 'Review latest link' }).click();
  await section.getByRole('button', { name: 'Keep my link edits' }).click();
  assert.equal(await file.inputValue(), nextNotePath);
  assert.equal(await alias.inputValue(), 'Home planning');
  await section.getByRole('button', { name: 'Save link' }).click();
  await section.getByText(nextNotePath, { exact: true }).waitFor();
  assert.deepEqual((await writes(page))[1].command, {
    kind: 'link.edit', publicId: 'first', expectedRevision: 2,
    url: noteReference('Home planning', nextNotePath), label: 'Work note',
  });
});

test('adds, opens by keyboard, edits and removes a manual T3 session', async t => {
  const page = await open(t, 't3');
  const section = page.getByRole('region', { name: 'External links' });
  const address = section.getByRole('textbox', { name: /URL/ });
  const firstUrl = t3ChipPrefix + t3Thread;
  const firstHosted = t3HostedPrefix + t3Thread;
  const nextUrl = t3HostedPrefix + 'thread%3Adelegated-task%3Acommand%253Afixture-2';
  await section.getByText('Imported session', { exact: true }).waitFor();
  assert.equal(await section.getByRole('link', { name: /Imported session/ }).count(), 0);
  assert.equal(await section.getByRole('link', { name: /Invalid hosted session/ }).count(), 0);
  assert.equal(await section.getByRole('link', { name: /Open T3 session.*Stored chip/ }).getAttribute('href'),
    t3HostedPrefix + 'thread%3Adelegated-task%3Acommand%253Afixture');
  assert.equal(await section.getByRole('link', { name: 'Discussion', exact: true }).getAttribute('href'),
    'https://external.example/discussion');
  for (const invalid of ['t3-thread://v1/legacy', firstHosted + '?extra=1']) {
    await address.fill(invalid);
    await address.press('Enter');
    await section.getByRole('alert').waitFor();
    assert.deepEqual(await writes(page), []);
  }
  await address.fill(' ' + firstUrl + ' ');
  await address.press('Enter');
  const link = section.getByRole('link', { name: 'Open T3 session', exact: true });
  assert.equal(await link.getAttribute('href'), firstHosted);
  // Observe keyboard activation without navigating away from the synthetic origin.
  await page.evaluate(() => globalThis.document.addEventListener('click', event => {
    globalThis.activatedLink = event.target.closest('a')?.getAttribute('href');
    event.preventDefault();
  }, { once: true }));
  await link.press('Enter');
  assert.equal(await page.evaluate(() => globalThis.activatedLink), firstHosted);
  await section.getByRole('button', { name: /Edit link/ }).press('Enter');
  assert.equal(await address.inputValue(), firstHosted);
  await address.fill(nextUrl);
  await section.getByLabel('Label (optional)').fill('Repair session');
  await section.getByRole('button', { name: 'Save link' }).press('Enter');
  const edited = section.getByRole('link', { name: /Open T3 session.*Repair session/ });
  assert.equal(await edited.getAttribute('href'), nextUrl);
  page.once('dialog', dialog => dialog.accept());
  await section.getByRole('button', { name: 'Remove link Repair session' }).press('Enter');
  await edited.waitFor({ state: 'detached' });
  const [add, edit, remove] = await writes(page);
  assert.equal(add.taskId, 'task-record');
  assert.deepEqual(add.command, { kind: 'link.add', publicId: add.command.publicId, url: firstUrl });
  assert.deepEqual(edit.command, { kind: 'link.edit', publicId: add.command.publicId,
    expectedRevision: 1, url: nextUrl, label: 'Repair session' });
  assert.deepEqual(remove.command, { kind: 'link.remove', publicId: add.command.publicId, expectedRevision: 2 });
});

test('shows cached Linear source fields separately from task state and clears them when disconnected', async t => {
  const page = await open(t, 'linear');
  const section = page.getByRole('region', {name:'External links'});
  await section.getByText('Sync paused', {exact:true}).waitFor({timeout:3000});
  for (const copy of ['Source title','Closed','High','2026-12-01','Imported details updated']) {
    assert.equal(await section.getByText(copy, {exact:true}).count(), 1);
  }
  assert.equal(await section.locator('time').getAttribute('datetime'), '2026-11-26T18:00:00.000Z');
  assert.equal(await page.getByRole('textbox',{name:'Title',exact:true}).inputValue(),'Inspect pump');
  assert.equal(await page.getByRole('combobox',{name:'Status',exact:true}).inputValue(),'ready');
  await page.evaluate(()=>globalThis.fixture.disconnectLinear());
  await section.getByText('Source title',{exact:true}).waitFor({state:'detached',timeout:3000});
  assert.equal(await section.getByRole('link',{name:'LIN-40'}).count(),0);
  assert.deepEqual(await writes(page),[]);
});

test('shows permitted PR metadata and follow-up beside the manual task link', async t => {
  const page = await open(t, 'pull-request');
  const section = page.getByRole('region', { name: 'External links' });
  const merged = section.getByRole('listitem').filter({has: page.getByRole('link', {name: 'Pump fix'})});
  const basic = section.getByRole('listitem').filter({has: page.getByRole('link', {name: 'Test adjustments'})});
  assert.equal(await merged.getByRole('link', {name: 'Pump fix'}).getAttribute('href'),
    'https://github.com/test-org/demo/pull/34/files#diff-example');
  await merged.getByText('Merged', {exact:true}).waitFor({timeout:3000});
  for (const label of ['Approved','Passed','Review the task after merge.']) {
    assert.equal(await merged.getByText(label, {exact:true}).count(), 1);
  }
  assert.equal(await merged.getByRole('button', {name:'Edit link Pump fix'}).isEnabled(), true);
  assert.equal(await basic.getByText('Open', {exact:true}).count(), 1);
  for (const label of ['Review','Checks','Follow-up']) {
    assert.equal(await basic.getByText(label, {exact:true}).count(), 0);
  }
  await page.evaluate(() => globalThis.fixture.disconnectGithub());
  await merged.getByText('Merged', {exact:true}).waitFor({state:'detached',timeout:3000});
  assert.equal(await merged.getByRole('button', {name:'Edit link Pump fix'}).isEnabled(), true);
  assert.equal(await page.getByRole('combobox', { name: 'Status', exact: true }).inputValue(), 'ready');
  assert.deepEqual(await writes(page), []);
});

test('pull request refresh uses only the authorized row and observes queue and retry availability', async t => {
  const page = await open(t, 'pull-request');
  page.setDefaultTimeout(3500);
  const section = page.getByRole('region', { name: 'External links' });
  const button = section.getByRole('button', { name: 'Refresh pull request for Valve fix', exact: true });
  await button.waitFor();
  assert.equal(await section.getByRole('button', { name: /^Refresh pull request for/ }).count(), 1);
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await title.fill('Unsaved title');
  assert.equal(await button.isDisabled(), true);
  await title.fill(task.title);
  await button.focus();
  await button.press('Enter');
  await section.getByText('Refresh queued.', { exact: true }).waitFor();
  assert.equal(await button.isDisabled(), true);
  const [request] = await writes(page);
  assert.match(request.operationId, /^[0-9a-f-]{36}$/i);
  assert.deepEqual(request, { workspaceId: 'workspace-record', taskId: 'task-record', linkPublicId: 'uncached',
    expectedRevision: 4, connectionPublicId: 'accepted-grant', expectedConnectionRevision: 7, operationId: request.operationId });
  await page.clock.install();
  await page.evaluate(() => globalThis.fixture.changeRefresh({ state: 'cooldown', retryAt: Date.now() + 60_000 }));
  await section.getByText(/Refresh available after/).waitFor();
  assert.equal(await button.isDisabled(), true);
  await page.clock.fastForward(60_001);
  await page.waitForFunction(() => !globalThis.document.querySelector('[aria-label="Refresh pull request for Valve fix"]').disabled);
  await button.click();
  await section.getByText('Refresh queued.', { exact: true }).waitFor();
  const attempts = await writes(page);
  assert.equal(attempts.length, 2);
  assert.notEqual(attempts[1].operationId, request.operationId);
  for (const state of ['queued', 'exhausted']) {
    await page.evaluate(next => globalThis.fixture.changeRefresh({ state: next, retryAt: Date.now() + 3_600_000,
      automaticRetriesStopped: next === 'exhausted' }), state);
    assert.equal(await button.isDisabled(), true);
    if (state === 'exhausted') await section.getByText(/Refresh retries exhausted/).waitFor();
    await page.clock.fastForward(3_600_001);
    await page.waitForFunction(() => !globalThis.document.querySelector('[aria-label="Refresh pull request for Valve fix"]').disabled);
    if (state === 'exhausted') await section.getByText('Automatic retries stopped. Choose Refresh pull request to try again.').waitFor({ timeout: 3000 });
    await button.click();
  }
  await page.evaluate(() => globalThis.fixture.disconnectGithub());
  await button.waitFor({ state: 'detached' });
  assert.equal(await section.getByRole('link', { name: 'Valve fix' }).count(), 1);
  const all = await writes(page);
  assert.equal(all.length, 4);
  assert.equal(new Set(all.map(attempt => attempt.operationId)).size, 4);
});

test('pull request refresh reports confirmation separately from source changes and keeps the last known details on failure', async t => {
  const page = await open(t, 'pull-request');
  page.setDefaultTimeout(3500);
  const row = page.getByRole('listitem').filter({ has: page.getByRole('link', { name: 'Valve fix' }) });
  const button = row.getByRole('button', { name: 'Refresh pull request for Valve fix' });
  await button.click();
  const sourceDate = '2026-11-20T15:00:00.000Z';
  const confirmed = '2026-11-27T15:00:00.000Z';
  await page.evaluate(([updated, at]) => globalThis.fixture.changeRefresh({
    state: 'ready', lastResult: 'confirmed', lastResultAt: Date.parse(at),
  }, { state: 'open', followUp: null, sourceUpdatedAt: Date.parse(updated) }), [sourceDate, confirmed]);
  await row.getByText('Last confirmed', { exact: true }).waitFor();
  assert.equal(await row.locator('time[datetime="' + sourceDate + '"]').count(), 1);
  assert.equal(await row.locator('time[datetime="' + confirmed + '"]').count(), 1);
  const refreshed = '2026-11-27T16:15:00.000Z';
  await button.click();
  await page.evaluate(at => globalThis.fixture.changeRefresh({
    state: 'ready', lastResult: 'confirmed', lastResultAt: Date.parse(at),
  }), refreshed);
  await row.locator('time[datetime="' + refreshed + '"]').waitFor();
  assert.equal(await row.locator('time[datetime="' + sourceDate + '"]').count(), 1);
  for (const [result, message] of [
    ['unavailable', 'GitHub could not confirm this pull request.'],
    ['transient', 'GitHub is temporarily unavailable.'],
    ['rate_limited', 'GitHub rate limited this refresh.'],
  ]) {
    await page.evaluate(lastResult => globalThis.fixture.changeRefresh({
      state: 'cooldown', retryAt: Date.now() + 60_000, lastResult, lastResultAt: Date.now(),
    }), result);
    await row.getByText(message, { exact: true }).waitFor();
    assert.equal(await row.getByText('Showing the last known pull request details.', { exact: true }).count(), 1);
    assert.equal(await row.getByText('Open', { exact: true }).count(), 1);
    assert.equal(await row.locator('time[datetime="' + sourceDate + '"]').count(), 1);
    assert.equal(await row.getByText('Last confirmed', { exact: true }).count(), 0);
  }
  await page.evaluate(() => globalThis.fixture.disconnectGithub());
  await row.getByText('GitHub rate limited this refresh.', { exact: true }).waitFor({ state: 'detached' });
  assert.equal(await row.getByRole('link', { name: 'Valve fix' }).count(), 1);
});

test('an unconfirmed second-page pull request refresh replays the original request after remount', async t => {
  const page = await open(t, 'pr-refresh-retry');
  page.setDefaultTimeout(3500);
  const button = page.getByRole('button', { name: 'Refresh pull request for Valve fix', exact: true });
  const retry = page.getByRole('button', { name: 'Retry pull request refresh', exact: true });
  const more = page.getByRole('button', { name: 'Load more links' });
  await more.click();
  await button.click();
  await retry.waitFor();
  assert.equal(await page.getByLabel('Draft state').innerText(), 'Dirty');
  await page.evaluate(() => globalThis.fixture.remount());
  await more.waitFor();
  assert.equal(await retry.count(), 0);
  assert.ok(await more.isEnabled(), 'The owner must be able to read the page holding the unconfirmed grant');
  await more.click();
  assert.equal((await writes(page)).length, 1);
  await retry.click();
  const requests = await writes(page);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], requests[0]);
  await retry.waitFor({ state: 'detached' });
  assert.equal(await page.getByLabel('Draft state').innerText(), 'Clean');
  assert.equal(await button.isDisabled(), true);
});

test('an unconfirmed pull request refresh cannot switch to a replacement grant', async t => {
  const page = await open(t, 'pr-refresh-retry');
  page.setDefaultTimeout(3500);
  const refresh = page.getByRole('button', { name: 'Refresh pull request for Valve fix', exact: true });
  const retry = page.getByRole('button', { name: 'Retry pull request refresh', exact: true });
  await page.getByRole('button', { name: 'Load more links' }).click();
  await refresh.click();
  await retry.waitFor();
  await page.evaluate(() => globalThis.fixture.changeRefresh({
    connectionPublicId: 'replacement-grant', connectionRevision: 1, state: 'ready',
  }));
  await retry.waitFor({ state: 'detached' });
  assert.equal(await refresh.isDisabled(), true);
  await page.getByRole('button', { name: 'Dismiss refresh notice' }).click();
  assert.equal((await writes(page)).length, 1);
  await refresh.click();
  const [first, second] = await writes(page);
  assert.notEqual(second.operationId, first.operationId);
  assert.equal(second.connectionPublicId, 'replacement-grant');
  assert.equal(second.expectedConnectionRevision, 1);
});

test('saves edited task fields and preserves the exact instant on unrelated edits', async t => {
  const page = await open(t);
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 320);
  assert.match(await page.getByText('Old planner', { exact: false }).textContent(), /PUMP-1/);
  await page.getByRole('textbox', { name: 'Title', exact: true }).fill('Check pump');
  await page.getByLabel('Description / notes').fill('Bring the calibration kit');
  // The chip's select is invisible, but the list the system opens from it must show every option's text.
  for (const name of ['Priority', 'Estimate']) {
    const colors = await page.getByLabel(name).evaluate(select => [...select.options].map(option => {
      const style = globalThis.getComputedStyle(option);
      return [style.color, style.backgroundColor];
    }));
    for (const [color, background] of colors) {
      assert.notEqual(color, 'rgba(0, 0, 0, 0)', `${name} option text is transparent`);
      assert.notEqual(color, background, `${name} option text matches its background`);
    }
  }
  await page.getByLabel('Priority').selectOption('urgent');
  await page.getByLabel('Planned date').fill('2026-12-02');
  await page.getByLabel('Estimate').selectOption('15');
  // The follow-up fields appear once the task is waiting on someone.
  await page.getByLabel('Waiting for').fill('Casey');
  await page.getByLabel('Waiting reason').fill('Permit');
  await page.getByLabel('Follow-up date').fill('2026-12-03');
  await page.getByLabel('Project', { exact: true }).selectOption('project-record');
  // No Save button: a pause after the last edit sends them all as one change.
  assert.equal(await page.getByRole('button', { name: /^Save task|Discard task edits/ }).count(), 0);
  await page.getByText('Saved', { exact: true }).waitFor();
  const [first] = await writes(page);
  assert.deepEqual(first.command, {
    kind: 'task.update', publicId: 'task-public', expectedRevision: 4,
    patch: { title: 'Check pump', description: 'Bring the calibration kit', priority: 'urgent',
      plannedDate: '2026-12-02', estimateMinutes: 15, waitingPerson: 'Casey', waitingReason: 'Permit',
      followUpDate: '2026-12-03', projectId: 'project-record' },
  });
  await page.getByLabel('Deadline type').selectOption('date');
  await page.getByLabel('Deadline date').fill('2026-12-06');
  await page.waitForFunction(() => globalThis.fixture.writes.length === 2);
  assert.deepEqual((await writes(page))[1].command, {
    kind: 'task.update', publicId: 'task-public', expectedRevision: 5,
    patch: { deadline: { kind: 'date', date: '2026-12-06' } },
  });
  await page.getByLabel('Deadline type').selectOption('instant');
  // Typed in the device's time (Chicago here); the device's zone is saved with it.
  await page.getByLabel('Deadline time').fill('2026-12-07T06:34');
  await page.getByLabel('Planned date').fill('');
  await page.getByLabel('Estimate').selectOption('');
  await page.waitForFunction(() => globalThis.fixture.writes.length === 3);
  assert.deepEqual((await writes(page))[2].command, {
    kind: 'task.update', publicId: 'task-public', expectedRevision: 6,
    patch: { plannedDate: null, estimateMinutes: null,
      deadline: { kind: 'instant', at: Date.parse('2026-12-07T12:34:00.000Z'), timezone: 'America/Chicago' } },
  });
});

test('tags are switched on from the workspace list or typed new, and save like any other field', async t => {
  const page = await open(t);
  const chip = page.getByRole('button', { name: 'Tags: none' });
  await chip.click();
  assert.equal(await chip.getAttribute('aria-expanded'), 'true');
  const choices = page.getByRole('group', { name: 'Tags', exact: true });
  assert.deepEqual(await choices.locator('.task-detail-tag-option').allTextContents(), ['code', 'hw']);
  await choices.getByRole('button', { name: 'hw' }).click();
  assert.equal(await choices.getByRole('button', { name: 'hw' }).getAttribute('aria-pressed'), 'true');
  await page.waitForFunction(() => globalThis.fixture.writes.length === 1);
  assert.deepEqual((await writes(page))[0].command.patch, { tags: ['hw'] });

  // A new name is added to the task as typed; the server adds it to the list. A listed name takes the list's spelling.
  await choices.getByRole('textbox', { name: 'New tag' }).fill('  Lab   report ');
  await choices.getByRole('textbox', { name: 'New tag' }).press('Enter');
  await choices.getByRole('textbox', { name: 'New tag' }).fill('CODE');
  await choices.getByRole('button', { name: 'Add', exact: true }).click();
  await page.getByRole('button', { name: 'Tags: hw, Lab report, code' }).waitFor();
  if (process.env.KLAXON_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.KLAXON_SCREENSHOT_DIR}/task-tags-phone.png` });
  await page.waitForFunction(() => globalThis.fixture.writes.length === 2);
  assert.deepEqual((await writes(page))[1].command.patch, { tags: ['hw', 'Lab report', 'code'] });

  // Switching every tag off clears the field.
  for (const name of ['hw', 'Lab report', 'code']) await choices.getByRole('button', { name, exact: true }).click();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 3);
  assert.deepEqual((await writes(page))[2].command.patch, { tags: null });
  await page.getByRole('button', { name: 'Tags: none' }).waitFor();
});

test('a deadline is shown and typed in its saved zone, saves once, then the task can be completed and closed', async t => {
  const page = await open(t);
  const time = page.getByLabel('Deadline time');
  // The saved 18:30:45 UTC deadline shows as 12:30 in Chicago, and there is no separate time zone field.
  assert.equal(await time.inputValue(), '2026-12-04T12:30');
  assert.equal(await page.getByLabel(/time zone/i).count(), 0);
  await time.fill('2026-12-07T12:34');
  await page.getByText('Saved', { exact: true }).waitFor();
  await draftState(page, 'Clean');
  await page.waitForTimeout(pastAutosave);
  assert.equal(await time.inputValue(), '2026-12-07T12:34');
  const at = Date.parse('2026-12-07T18:34:00.000Z');
  assert.deepEqual((await writes(page)).map(write => write.command), [
    { kind: 'task.update', publicId: 'task-public', expectedRevision: 4,
      patch: { deadline: { kind: 'instant', at, timezone: 'America/Chicago' } } },
  ]);
  await page.getByRole('button', { name: 'Complete task' }).click();
  await page.getByRole('button', { name: 'Reopen task' }).waitFor();
  await page.getByRole('button', { name: 'Close task' }).click();
  await panelClosed(page);
  const all = await writes(page);
  assert.equal(all.length, 2);
  assert.deepEqual(all[1].command.patch, { status: 'done' });
});

const tokyo = { timezoneId: 'Asia/Tokyo', now: '2027-02-25T05:30:00Z' };
const chicagoDeadline = { kind: 'instant', at: Date.parse('2027-03-15T03:30:45.123Z'), timezone: 'America/Chicago' };

test('task details use the workspace day and show the saved due time alongside the Tokyo equivalent', async t => {
  const { page } = await openFixture(t, '', undefined, tokyo);
  page.setDefaultTimeout(5_000);
  await page.getByLabel('Deadline time').waitFor();
  await page.evaluate(deadline => globalThis.fixture.remoteUpdate({ plannedDate: '2027-02-24', deadline }), chicagoDeadline);
  await page.getByText('Planned today', { exact: true }).waitFor();
  await page.getByText('Due Mar 14, 10:30 PM CDT', { exact: true }).waitFor();
  await page.getByText('America/Chicago · On this device Mar 15, 12:30 PM GMT+9', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('Deadline time').inputValue(), '2027-03-14T22:30');
  await page.getByRole('button', { name: 'Close task' }).click();
  await panelClosed(page);
  assert.deepEqual(await writes(page), []);
});

test('task details preserve date-only days, resolve unzoned times in Chicago and reject the DST gap', async t => {
  const { page } = await openFixture(t, '', undefined, tokyo);
  page.setDefaultTimeout(5_000);
  const time = page.getByLabel('Deadline time');
  await time.waitFor();
  await page.evaluate(() => globalThis.fixture.remoteUpdate({ deadline: { kind: 'date', date: '2027-02-25' } }));
  await page.getByText('Due tomorrow', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('Due date', { exact: true }).inputValue(), '2027-02-25');
  await page.evaluate(at => globalThis.fixture.remoteUpdate({ deadline: { kind: 'instant', at } }), chicagoDeadline.at);
  await page.getByText('Due Mar 14, 10:30 PM CDT', { exact: true }).waitFor();
  await time.fill('2027-03-14T02:30');
  await page.getByRole('alert').filter({ hasText: 'Enter a valid deadline time.' }).waitFor();
  assert.deepEqual(await writes(page), []);
  await time.fill('2027-03-14T01:30');
  await page.getByText('Due Mar 14, 1:30 AM CST', { exact: true }).waitFor();
  await page.getByText('Saved', { exact: true }).waitFor();
  assert.deepEqual((await writes(page)).map(write => write.command.patch),
    [{ deadline: { ...chicagoDeadline, at: Date.parse('2027-03-14T07:30Z') } }]);
});

test('a saved zone overrides Chicago and opening the second occurrence of 1:30 preserves it', async t => {
  const { page } = await openFixture(t, '', undefined, tokyo);
  page.setDefaultTimeout(5_000);
  const time = page.getByLabel('Deadline time');
  await time.waitFor();
  await page.evaluate(() => globalThis.fixture.remoteUpdate({ deadline: {
    kind: 'instant', at: Date.parse('2027-11-07T09:30:25Z'), timezone: 'America/Los_Angeles',
  } }));
  await page.getByText('Due Nov 7, 1:30 AM PST', { exact: true }).waitFor();
  assert.equal(await time.inputValue(), '2027-11-07T01:30');
  await page.getByLabel('Planned date').fill('2027-11-05');
  await page.getByText('Saved', { exact: true }).waitFor();
  await time.fill('2027-11-07T01:15');
  await page.getByText('Due Nov 7, 1:15 AM PST', { exact: true }).waitFor();
  await page.waitForFunction(() => globalThis.fixture.writes.length === 2);
  assert.deepEqual((await writes(page)).map(write => write.command.patch), [
    { plannedDate: '2027-11-05' },
    { deadline: { kind: 'instant', at: Date.parse('2027-11-07T09:15Z'), timezone: 'America/Los_Angeles' } },
  ]);
});

test('Board and Quick edit show saved zones in Tokyo and move due times using the Chicago workspace day', { timeout: 30_000 }, async t => {
  const { page, transport } = await openFixture(t, 'planner', undefined,
    { ...tokyo, viewport: { width: 1440, height: 900 }, hash: '#/board' });
  page.setDefaultTimeout(5_000);
  const item = { ...task, plannedDate: '2027-02-24', deadline: chicagoDeadline };
  transport.answer = path => path === 'planning:getPreferences' ? { timezone: 'America/Chicago', revision: 1 } : undefined;
  transport.board = args => ({ from: args.from, columns: [{ localDate: args.from, partial: false, tasks: [
    item, { ...item, publicId: 'other', title: 'Other zone', deadline: { ...chicagoDeadline, timezone: 'America/Los_Angeles' } },
  ] }] });
  await page.getByLabel('Username').fill('test-owner');
  await page.getByLabel('Password').fill('inert-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const card = page.locator('[data-task="task-public"]').first();
  await card.getByText('Due Mar 14, 10:30 PM CDT', { exact: true }).waitFor();
  await page.locator('[data-task="other"]').first().getByText('Due Mar 14, 8:30 PM PDT', { exact: true }).waitFor();
  await card.getByRole('button', { name: item.title, exact: true }).click({ button: 'right' });
  (await transport.taskRequested.next()).respond(item);
  const quick = page.getByRole('dialog', { name: 'Quick edit' });
  const button = name => quick.getByRole('button', { name });
  await quick.getByText('Mar 14, 10:30 PM CDT', { exact: true }).waitFor();
  await quick.getByText('On this device Mar 15, 12:30 PM GMT+9').waitFor();
  await button(/^Today.*Feb 24/).waitFor();
  await button(/^Tomorrow.*Feb 25/).waitFor();
  await button('Pick date & time').click();
  assert.equal(await quick.getByLabel('Due time').inputValue(), '22:30');
  assert.equal(await button('March 14, 2027').getAttribute('aria-pressed'), 'true');
  await button('Set date').click();
  await button(/^Today/).click();
  const sent = await transport.writes.next();
  assert.deepEqual(sent.args.command.patch, { deadline: { ...chicagoDeadline, at: Date.parse('2027-02-25T04:30Z') } });
  sent.succeed([], { revision: 5, activityEventId: 'date-change' });
});

test('a draft the workspace refused can be kept or discarded when closing', async t => {
  const page = await open(t, 'plan-review-limit');
  const priority = page.getByLabel('Priority');
  const refusal = page.getByRole('alert').filter({ hasText: 'Your task and plans were preserved.' });
  const close = page.getByRole('button', { name: 'Close task' });
  const dialog = page.getByRole('dialog', { name: 'Close task details?' });
  await priority.selectOption('urgent');
  await refusal.waitFor();
  await close.click();
  await dialog.getByText('Closing discards the edits that could not be saved.', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await priority.inputValue(), 'urgent');
  // Putting the field back leaves nothing refused, so the message goes and the task closes without asking.
  await priority.selectOption('none');
  await refusal.waitFor({ state: 'detached' });
  await draftState(page, 'Clean');
  await priority.selectOption('high');
  await refusal.waitFor();
  await close.click();
  await dialog.getByRole('button', { name: 'Discard and close' }).click();
  await panelClosed(page);
  // Each refused draft was sent once: closing never sent it again.
  assert.deepEqual((await writes(page)).map(write => write.command.patch), [{ priority: 'urgent' }, { priority: 'high' }]);
});

test('closing while an edit cannot be sent asks first, and staying saves it when the planner is back', async t => {
  const page = await open(t);
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  const close = page.getByRole('button', { name: 'Close task' });
  const dialog = page.getByRole('dialog', { name: 'Close task details?' });
  const offline = value => page.evaluate(disabled => globalThis.fixture.setDisabled(disabled), value);
  await title.fill('Check pump offline');
  await offline(true);
  await close.click();
  await dialog.getByText('Your last edit is not saved yet because the planner is offline or busy.', { exact: false }).waitFor();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await page.waitForTimeout(pastAutosave);
  assert.deepEqual(await writes(page), []);
  assert.equal(await title.inputValue(), 'Check pump offline');
  await offline(false);
  await page.getByText('Saved', { exact: true }).waitFor();
  assert.deepEqual((await writes(page))[0].command.patch, { title: 'Check pump offline' });
  await title.fill('Dropped edit');
  await offline(true);
  await close.click();
  await dialog.getByRole('button', { name: 'Discard and close' }).click();
  await panelClosed(page);
  assert.equal((await writes(page)).length, 1);
});

for (const [button, last] of [
  ['Complete task', { kind: 'task.update', publicId: 'task-public', expectedRevision: 5, patch: { status: 'done' } }],
  ['Archive task', { kind: 'task.archive', publicId: 'task-public', expectedRevision: 5 }],
]) {
  test(`Close pressed after ${button} saves the edit, finishes that action, then closes`, async t => {
    const page = await open(t);
    await page.evaluate(() => globalThis.fixture.hold());
    await page.getByRole('textbox', { name: 'Title', exact: true }).fill('Check pump');
    await page.getByRole('button', { name: button }).click();
    await page.getByText('Saving…', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Close task' }).click();
    // Close waits its turn. Nothing is dropped and the panel is still open while the edit is on its way.
    assert.equal((await writes(page)).length, 1);
    assert.equal(await page.getByRole('heading', { name: 'Task details' }).count(), 1);
    await page.evaluate(() => globalThis.fixture.release());
    await panelClosed(page);
    assert.deepEqual((await writes(page)).map(write => write.command), [
      { kind: 'task.update', publicId: 'task-public', expectedRevision: 4, patch: { title: 'Check pump' } }, last,
    ]);
  });
}

test('an edit made just before a link save is saved when the link save ends', async t => {
  const page = await open(t);
  const section = page.getByRole('region', { name: 'External links' });
  await section.getByLabel('HTTPS URL').fill('https://external.example/manual');
  await page.evaluate(() => globalThis.fixture.hold());
  await page.getByRole('textbox', { name: 'Title', exact: true }).fill('Check pump');
  await section.getByRole('button', { name: 'Add link' }).click();
  await section.getByText('Saving link…', { exact: true }).waitFor();
  // The pause before saving runs out while the link is still being saved.
  await page.waitForTimeout(pastAutosave);
  assert.deepEqual((await writes(page)).map(write => write.command.kind), ['link.add']);
  await draftState(page, 'Dirty');
  await page.evaluate(() => globalThis.fixture.release());
  await page.waitForFunction(() => globalThis.fixture.writes.length === 2);
  await page.getByText('Saved', { exact: true }).waitFor();
  assert.deepEqual((await writes(page))[1].command, {
    kind: 'task.update', publicId: 'task-public', expectedRevision: 4, patch: { title: 'Check pump' },
  });
  await draftState(page, 'Clean');
});

test('a title typed with a trailing space keeps it and never undoes a rename made elsewhere', async t => {
  const page = await open(t);
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  const remote = patch => page.evaluate(change => globalThis.fixture.remoteUpdate(change), patch);
  await title.fill('Call Bob ');
  await page.getByText('Saved', { exact: true }).waitFor();
  await draftState(page, 'Clean');
  assert.deepEqual((await writes(page))[0].command.patch, { title: 'Call Bob' });
  // The space is still there for the next word, also after another field changes elsewhere.
  assert.equal(await title.inputValue(), 'Call Bob ');
  await remote({ priority: 'high' });
  await page.waitForFunction(() => globalThis.document.querySelector('select[aria-label="Priority"]').value === 'high');
  assert.equal(await title.inputValue(), 'Call Bob ');
  await remote({ title: 'Call Alice' });
  await page.waitForFunction(() => globalThis.document.querySelector('.task-detail-title textarea').value === 'Call Alice');
  await page.waitForTimeout(pastAutosave);
  assert.equal(await title.inputValue(), 'Call Alice');
  assert.equal((await writes(page)).length, 1);
  await draftState(page, 'Clean');
});

test('a rename made elsewhere between a save and its acknowledgement is kept', async t => {
  const page = await open(t, 'rename-before-ack');
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await title.fill('Call Bob');
  await page.waitForFunction(() => globalThis.document.querySelector('.task-detail-title textarea').value === 'Call Alice');
  await page.waitForTimeout(pastAutosave);
  assert.equal(await title.inputValue(), 'Call Alice');
  assert.deepEqual((await writes(page)).map(write => write.command.patch), [{ title: 'Call Bob' }]);
  await draftState(page, 'Clean');
});

test('text typed while a save is on its way is saved by a second write', async t => {
  const page = await open(t);
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await page.evaluate(() => globalThis.fixture.hold());
  await title.fill('Check pump');
  await page.getByLabel('Priority').selectOption('high');
  await page.getByText('Saving…', { exact: true }).waitFor();
  // The fields stay open during the save.
  await title.pressSequentially(' today');
  await page.getByLabel('Description / notes').fill('Bring the kit');
  await page.evaluate(() => globalThis.fixture.release());
  await page.waitForFunction(() => globalThis.fixture.writes.length === 2);
  await page.getByText('Saved', { exact: true }).waitFor();
  await draftState(page, 'Clean');
  assert.deepEqual((await writes(page)).map(write => write.command), [
    { kind: 'task.update', publicId: 'task-public', expectedRevision: 4, patch: { title: 'Check pump', priority: 'high' } },
    { kind: 'task.update', publicId: 'task-public', expectedRevision: 5,
      patch: { title: 'Check pump today', description: 'Bring the kit' } },
  ]);
  assert.equal(await title.inputValue(), 'Check pump today');
  assert.equal(await page.getByLabel('Priority').inputValue(), 'high');
  await page.waitForTimeout(pastAutosave);
  assert.equal((await writes(page)).length, 2);
});

test('switching away from the app sends a waiting edit at once', async t => {
  const page = await open(t);
  await page.getByRole('textbox', { name: 'Title', exact: true }).fill('Check pump');
  // The phone is locked, or another app comes to the front, before the pause has run out.
  await page.evaluate(() => {
    Object.defineProperty(globalThis.document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    globalThis.document.dispatchEvent(new Event('visibilitychange'));
  });
  assert.deepEqual((await writes(page)).map(write => write.command), [
    { kind: 'task.update', publicId: 'task-public', expectedRevision: 4, patch: { title: 'Check pump' } }]);
  await page.getByText('Saved', { exact: true }).waitFor();
  // Coming back sends nothing more.
  await page.evaluate(() => {
    Object.defineProperty(globalThis.document, 'visibilityState', { configurable: true, get: () => 'visible' });
    globalThis.document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(pastAutosave);
  assert.equal((await writes(page)).length, 1);
});

test('a change made elsewhere to another field during an edit is kept along with the edit', async t => {
  const page = await open(t);
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await title.fill('Check pump');
  await page.evaluate(() => globalThis.fixture.remoteUpdate({ priority: 'high', description: 'From the other device' }));
  // The workspace refuses a save made against the older copy, so the edit waits for a review instead of overwriting.
  await page.getByRole('alert').filter({ hasText: 'This item changed elsewhere.' }).filter({ hasText: 'Your draft is still here.' }).waitFor();
  assert.equal(await title.inputValue(), 'Check pump');
  await page.getByRole('button', { name: 'Review latest' }).click();
  await page.getByRole('button', { name: 'Keep my edits' }).click();
  await page.getByText('Saved', { exact: true }).waitFor();
  await draftState(page, 'Clean');
  assert.deepEqual((await writes(page)).map(write => write.command), [
    { kind: 'task.update', publicId: 'task-public', expectedRevision: 4, patch: { title: 'Check pump' } },
    { kind: 'task.update', publicId: 'task-public', expectedRevision: 5, patch: { title: 'Check pump' } },
  ]);
  assert.equal(await title.inputValue(), 'Check pump');
  assert.equal(await page.getByLabel('Priority').inputValue(), 'high');
  assert.equal(await page.getByLabel('Description / notes').inputValue(), 'From the other device');
});

test('a refused Complete does not hold back a later edit, and a queued Close stays open on it', async t => {
  const page = await open(t, 'reject-done');
  const priority = page.getByLabel('Priority');
  const refusal = page.getByRole('alert').filter({ hasText: 'The workspace rejected this change.' });
  await priority.selectOption('high');
  await page.getByText('Saved', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Complete task' }).click();
  await refusal.waitFor();
  // Another device puts the priority back; choosing it again here makes the same draft that was saved before.
  await page.evaluate(() => globalThis.fixture.remoteUpdate({ priority: 'none' }));
  await page.waitForFunction(() => globalThis.document.querySelector('select[aria-label="Priority"]').value === 'none');
  await priority.selectOption('high');
  await page.waitForFunction(() => globalThis.fixture.writes.length === 3);
  await page.getByText('Saved', { exact: true }).waitFor();
  assert.deepEqual((await writes(page))[2].command, {
    kind: 'task.update', publicId: 'task-public', expectedRevision: 6, patch: { priority: 'high' },
  });
  // Complete then Close with an edit still to save: the edit is saved, Complete is refused, and the panel stays open to say so.
  await page.evaluate(() => globalThis.fixture.hold());
  await page.getByRole('textbox', { name: 'Title', exact: true }).fill('Check pump');
  await page.getByRole('button', { name: 'Complete task' }).click();
  await page.getByRole('button', { name: 'Close task' }).click();
  await page.evaluate(() => globalThis.fixture.release());
  await refusal.waitFor();
  await page.waitForTimeout(pastAutosave);
  assert.equal(await page.getByRole('heading', { name: 'Task details' }).count(), 1);
  assert.deepEqual((await writes(page)).slice(3).map(write => write.command.patch), [{ title: 'Check pump' }, { status: 'done' }]);
});

test('an unfinished deadline is not reported as a mistake, and a field message goes away with its cause', async t => {
  const page = await open(t);
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  const fieldAlert = text => page.getByRole('alert').filter({ hasText: text });
  // Date only was just chosen: there is no date to check yet.
  await page.getByLabel('Deadline type').selectOption('date');
  await page.waitForTimeout(pastAutosave);
  assert.equal(await fieldAlert(/deadline/i).count(), 0);
  assert.deepEqual(await writes(page), []);
  // Another edit that the missing date holds back is explained.
  await title.fill('Check pump');
  await fieldAlert('Enter a deadline date.').waitFor();
  assert.deepEqual(await writes(page), []);
  await page.getByLabel('Deadline date').fill('2026-12-06');
  await page.getByText('Saved', { exact: true }).waitFor();
  assert.equal(await fieldAlert(/deadline/i).count(), 0);
  assert.deepEqual((await writes(page))[0].command.patch, { title: 'Check pump', deadline: { kind: 'date', date: '2026-12-06' } });
  // A field emptied and then put back as it was saved has nothing wrong and nothing to save.
  await title.fill('');
  await fieldAlert('Enter a task title.').waitFor();
  await title.fill('Check pump');
  await fieldAlert('Enter a task title.').waitFor({ state: 'detached' });
  await draftState(page, 'Clean');
  await page.waitForTimeout(pastAutosave);
  assert.equal((await writes(page)).length, 1);
});

test('the wrapping title field keeps one line of text and Enter saves only an edited task', async t => {
  const page = await open(t);
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await title.press('Enter');
  assert.equal(await page.evaluate(() => globalThis.fixture.writes.length), 0);
  const long = 'Ask the insurer whether the detached workshop, solar inverter and backup battery are covered';
  await title.fill(long + '\nunder the renewed policy');
  assert.equal(await title.inputValue(), long + ' under the renewed policy');
  // A long title wraps inside the 320px panel instead of scrolling sideways.
  assert.ok(await title.evaluate(element => element.scrollWidth <= element.clientWidth && element.clientHeight > 50));
  await title.press('Enter');
  await page.getByText('Saved', { exact: true }).waitFor();
  assert.deepEqual((await writes(page))[0].command.patch, { title: long + ' under the renewed policy' });
});

test('retries an ambiguous save with the exact operation while guarding the draft', async t => {
  const page = await open(t, 'retry');
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await title.fill('Check pump after calibration');
  await page.getByLabel('Repeat', { exact: true }).selectOption('daily');
  await page.getByText(/Could not confirm/).waitFor();
  assert.equal(await title.inputValue(), 'Check pump after calibration');
  assert.equal(await page.getByRole('status', { name: 'Draft state' }).textContent(), 'Dirty');
  await page.getByRole('button', { name: 'Retry change' }).press('Enter');
  await page.getByText('Saved', { exact: true }).waitFor();
  const [first, retry] = await writes(page);
  assert.equal(first.command.patch.repeat, 'daily');
  assert.deepEqual(retry, first);
  assert.equal(await page.getByRole('status', { name: 'Draft state' }).textContent(), 'Clean');
});

test('a conflicting edit retains the draft until it is reviewed, then saves it', async t => {
  const page = await open(t, 'conflict');
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await title.fill('My pump title');
  await page.getByLabel('Repeat', { exact: true }).selectOption('weekly');
  await page.getByRole('button', { name: 'Review latest' }).click();
  await page.getByText('Inspect repaired pump', { exact: true }).waitFor();
  assert.equal(await title.inputValue(), 'My pump title');
  await page.getByRole('button', { name: 'Keep my edits' }).click();
  assert.equal((await writes(page)).length, 1);
  assert.equal(await title.inputValue(), 'My pump title');
  assert.equal(await page.getByLabel('Priority').inputValue(), 'high');
  await page.getByText('Saved', { exact: true }).waitFor();
  const [first, reviewed] = await writes(page);
  assert.notEqual(reviewed.operationId, first.operationId);
  assert.deepEqual(reviewed.command, {
    kind: 'task.update', publicId: 'task-public', expectedRevision: 5, patch: { title: 'My pump title', repeat: 'weekly' },
  });
});

test('open task follows remote step changes across loaded pages and keeps the revision being edited', async t => {
  const page = await open(t, 'shifting');
  page.setDefaultTimeout(4_000);
  const list = page.getByRole('list', { name: 'Task steps' });
  const stepTitle = page.getByLabel('Step title', { exact: true });
  const watchers = () => page.evaluate(() => globalThis.fixture.stepWatcherCount());
  await list.getByRole('checkbox', { name: 'Read gauge' }).waitFor();
  assert.equal(await list.getByRole('listitem').count(), 1);
  await page.getByRole('button', { name: 'Load more steps' }).click();
  await (await stepActions(list, 'Check log')).getByRole('button', { name: 'Edit step' }).click();
  await stepTitle.fill('My log entry');
  const remote = [
    { ...steps[1], title: 'Log checked remotely', rank: -1, completed: true, revision: 4 },
    { ...steps[0], publicId: 'step-3', title: 'Inspect valve', revision: 1 },
  ];
  await page.evaluate(next => globalThis.fixture.replaceSteps(next), remote);
  await list.getByRole('checkbox', { name: 'Inspect valve' }).waitFor();
  assert.deepEqual(await list.getByRole('checkbox').evaluateAll(boxes => boxes.map(box => [box.labels[0].innerText, box.checked])),
    [['Log checked remotely', true], ['Inspect valve', false]]);
  assert.equal(await watchers(), 2);
  assert.equal(await stepTitle.inputValue(), 'My log entry');
  assert.deepEqual(await writes(page), []);
  await page.getByRole('button', { name: 'Save step' }).click();
  await page.getByText(/This item changed elsewhere/).waitFor();
  assert.equal((await writes(page))[0].command.expectedRevision, 3);
  await page.getByRole('button', { name: 'Review latest' }).click();
  await page.getByText(/Latest step.*Log checked remotely/).waitFor();
  await page.evaluate(next => globalThis.fixture.replaceSteps(next), [
    { ...remote[0], title: 'Second remote change', revision: 5 }, remote[1],
  ]);
  await list.getByRole('checkbox', { name: 'Second remote change' }).waitFor();
  await page.getByRole('button', { name: 'Keep my edits' }).click();
  assert.equal((await writes(page)).length, 1);
  await page.getByRole('button', { name: 'Save step' }).click();
  await page.getByText(/This item changed elsewhere/).waitFor();
  assert.equal((await writes(page))[1].command.expectedRevision, 4);
  await page.getByRole('button', { name: 'Review latest' }).click();
  await page.getByText(/Latest step.*Second remote change/).waitFor();
  await page.getByRole('button', { name: 'Keep my edits' }).click();
  await page.getByRole('button', { name: 'Save step' }).click();
  await list.getByRole('checkbox', { name: 'My log entry' }).waitFor();
  assert.equal((await writes(page))[2].command.expectedRevision, 5);
  const reads = await page.evaluate(() => globalThis.fixture.reads.filter(([name]) => name === 'steps:list'));
  assert.deepEqual(reads.map(([, args]) => [args.paginationOpts.cursor, args.paginationOpts.numItems]),
    [[null, 25], ['step-1', 25], ['step-2', 25]]);
  // Nothing is left unsaved, so the panel closes without asking.
  await page.getByRole('button', { name: 'Close task' }).click();
  await list.waitFor({ state: 'detached' });
  assert.equal(await watchers(), 0);
});

test('a denied step page clears all loaded steps and locks edits until retry', async t => {
  const page = await open(t, 'paged');
  page.setDefaultTimeout(4_000);
  await page.getByRole('button', { name: 'Load more steps' }).click();
  await (await stepActions(page, 'Check log')).getByRole('button', { name: 'Edit step' }).click();
  const edit = page.getByLabel('Step title', { exact: true });
  await edit.fill('Private step draft');
  await page.evaluate(() => globalThis.fixture.failSteps('TEMPORARY_READ_FAILURE'));
  await page.getByText('Could not load steps.').waitFor();
  assert.equal(await edit.inputValue(), 'Private step draft');
  assert.ok(await edit.isDisabled());
  await page.getByRole('button', { name: 'Retry loading steps' }).click();
  await edit.and(page.locator(':enabled')).waitFor();
  await page.evaluate(() => globalThis.fixture.failSteps('FORBIDDEN'));
  await page.getByText('Could not load steps.').waitFor();
  assert.equal(await edit.count(), 0);
  assert.equal(await page.getByRole('list', { name: 'Task steps' }).count(), 0);
  assert.ok(await page.getByLabel('New step').isDisabled());
  await page.getByRole('button', { name: 'Retry loading steps' }).click();
  await page.getByRole('checkbox', { name: 'Check log' }).waitFor();
  assert.ok(await page.getByLabel('New step').isEnabled());
});

test('an oversized step range gets one automatic reread before offering manual retry', async t => {
  const page = await open(t, 'paged');
  page.setDefaultTimeout(4_000);
  await page.getByRole('button', { name: 'Load more steps' }).click();
  await page.getByRole('checkbox', { name: 'Check log' }).waitFor();
  await page.evaluate(() => globalThis.fixture.requireSplits(2));
  await page.getByRole('button', { name: 'Retry loading steps' }).waitFor();
  const reads = await page.evaluate(() => globalThis.fixture.reads.filter(([name]) => name === 'steps:list'));
  assert.equal(reads.length, 3);
  assert.equal(await page.evaluate(() => globalThis.fixture.stepWatcherCount()), 0);
  await page.getByRole('button', { name: 'Retry loading steps' }).click();
  await page.getByRole('checkbox', { name: 'Check log' }).waitFor();
  assert.equal(await page.evaluate(() => globalThis.fixture.stepWatcherCount()), 2);
});

test('session expiry suspends the unsaved step for the returning owner', async t => {
  const page = await open(t);
  page.setDefaultTimeout(4_000);
  const edit = page.getByLabel('Step title', { exact: true });
  await (await stepActions(page, 'Check log')).getByRole('button', { name: 'Edit step' }).click();
  await edit.fill('Recover this draft');
  await page.evaluate(() => globalThis.fixture.failSteps('UNAUTHENTICATED'));
  await page.getByRole('heading', { name: 'Task details' }).waitFor({ state: 'detached' });
  await page.evaluate(() => globalThis.fixture.restoreExpired());
  assert.equal(await edit.inputValue(), 'Recover this draft');
  assert.deepEqual(await writes(page), []);
});

test('a denied step write cannot reappear as a retry when its response is lost', async t => {
  const page = await open(t, 'pending-denial');
  page.setDefaultTimeout(4_000);
  const edit = page.getByLabel('Step title', { exact: true });
  await (await stepActions(page, 'Check log')).getByRole('button', { name: 'Edit step' }).click();
  await edit.fill('No longer authorized');
  await page.getByRole('button', { name: 'Save step' }).click();
  await page.getByText('Saving…', { exact: true }).waitFor();
  await page.evaluate(() => globalThis.fixture.failSteps('WORKSPACE_UNAVAILABLE'));
  await page.getByText('Could not load steps.').waitFor();
  await page.getByLabel('Draft state').getByText('Clean').waitFor();
  assert.equal(await edit.count(), 0);
  await page.getByRole('button', { name: 'Retry loading steps' }).click();
  await (await stepActions(page, 'Check log')).getByRole('button', { name: 'Edit step' }).click();
  await edit.fill('New authorized draft');
  await page.getByRole('button', { name: 'Save step' }).click();
  await page.getByText('Saving…', { exact: true }).waitFor();
  await page.evaluate(() => globalThis.fixture.loseReply(0));
  assert.equal(await page.getByText('Saving…', { exact: true }).count(), 1);
  await page.evaluate(() => globalThis.fixture.loseReply(1));
  await page.getByRole('button', { name: 'Retry change' }).waitFor();
  assert.equal(await edit.inputValue(), 'New authorized draft');
  assert.equal((await writes(page)).length, 2);
});

test('a denied step read keeps an independent task mutation pending', async t => {
  const page = await open(t, 'pending-denial');
  page.setDefaultTimeout(4_000);
  await page.getByLabel('Title', { exact: true }).fill('My task edit');
  await page.getByText('Saving…', { exact: true }).waitFor();
  await page.evaluate(() => globalThis.fixture.failSteps('FORBIDDEN'));
  assert.equal(await page.getByText('Saving…', { exact: true }).count(), 1);
  await page.evaluate(() => globalThis.fixture.loseReply(0));
  await page.getByRole('button', { name: 'Retry change' }).waitFor();
});

test('a denied pending link write releases the editor while the original reply is outstanding', async t => {
  const page = await open(t, 'pending-denial');
  page.setDefaultTimeout(4_000);
  const section = page.getByRole('region', { name: 'External links' });
  const address = section.getByLabel('HTTPS URL');
  await address.fill('https://external.example/old');
  await section.getByRole('button', { name: 'Add link' }).click();
  await section.getByText('Saving link…', { exact: true }).waitFor();
  await page.evaluate(() => globalThis.fixture.failLinks('FORBIDDEN'));
  await page.getByRole('button', { name: 'Close task', disabled: false }).waitFor();
  await section.getByRole('button', { name: 'Retry loading links' }).click();
  await address.fill('https://external.example/new');
  await section.getByRole('button', { name: 'Add link' }).click();
  await section.getByText('Saving link…', { exact: true }).waitFor();
  await page.evaluate(() => globalThis.fixture.loseReply(0));
  assert.ok(await page.getByRole('button', { name: 'Close task' }).isDisabled());
  await page.evaluate(() => globalThis.fixture.loseReply(1));
  await section.getByRole('button', { name: 'Retry link change' }).waitFor();
  assert.equal(await address.inputValue(), 'https://external.example/new');
});

test('step ordering and edits use provider IDs and revisions and permanent deletion requires confirmation', async t => {
  const page = await open(t, 'paged');
  await page.getByRole('button', { name: 'Load more steps' }).click();
  const row = title => page.getByRole('listitem').filter({ hasText: title });
  await stepActions(page, 'Check log');
  await row('Check log').getByRole('button', { name: 'Move up' }).focus();
  await page.keyboard.press('Enter');
  await page.getByText('Step moved.', { exact: true }).waitFor();
  assert.match((await page.getByRole('list', { name: 'Task steps' }).getByRole('listitem').allTextContents())[0], /Check log/);
  assert.equal(await row('Check log').getByRole('button', { name: 'Move down' })
    .evaluate(button => button === globalThis.document.activeElement), true);
  await row('Check log').getByRole('button', { name: 'Edit step' }).click();
  await page.getByLabel('Step title', { exact: true }).fill('Review log');
  await page.getByRole('button', { name: 'Save step' }).click();
  await row('Review log').getByRole('checkbox').check();
  await page.getByText('Step completed.', { exact: true }).waitFor();
  await page.getByLabel('New step').fill('Sign report');
  await page.getByRole('button', { name: 'Add step' }).click();
  await stepActions(page, 'Sign report');
  await row('Sign report').getByRole('button', { name: 'Delete step' }).click();
  const confirmation = page.getByRole('dialog', { name: 'Delete step?' });
  assert.equal(await confirmation.getByRole('button', { name: 'Cancel' }).evaluate(el => el === globalThis.document.activeElement), true);
  await page.keyboard.press('Escape');
  assert.equal((await writes(page)).length, 4);
  await row('Sign report').getByRole('button', { name: 'Delete step' }).click();
  await confirmation.getByRole('button', { name: 'Delete permanently' }).click();
  await page.getByText('Step deleted.', { exact: true }).waitFor();
  assert.equal(await row('Sign report').count(), 0);
  const [move, edit, complete, add, remove] = await writes(page);
  assert.deepEqual(move.command, { kind: 'step.move', taskId: 'task-record', publicId: 'step-2', expectedRevision: 3,
    direction: 'up', neighborPublicId: 'step-1', expectedNeighborRevision: 2 });
  assert.deepEqual(edit.command, { kind: 'step.update', publicId: 'step-2', expectedRevision: 4, patch: { title: 'Review log' } });
  assert.deepEqual(complete.command, { kind: 'step.update', publicId: 'step-2', expectedRevision: 5, patch: { completed: true } });
  assert.equal(add.command.taskId, 'task-record');
  assert.deepEqual(remove.command, { kind: 'step.delete', publicId: add.command.publicId, expectedRevision: 1 });
  const reads = await page.evaluate(() => globalThis.fixture.reads);
  assert.ok(reads.some(([name, args]) => name === 'steps:list' && args.paginationOpts.cursor === 'steps-next'));
  assert.ok(reads.filter(([, args]) => args.paginationOpts).every(([, args]) =>
    args.workspaceId === 'workspace-record' && args.paginationOpts.numItems <= 50));
});

test('a stale step move reloads the order and an unconfirmed move retries the reviewed neighbor', async t => {
  const page = await open(t, 'step-order-change');
  const list = page.getByRole('list', { name: 'Task steps' });
  const moveUp = (await stepActions(list, 'Check log')).getByRole('button', { name: 'Move up' });
  await moveUp.click();
  await page.getByText('Step order changed. Review the steps before moving again.').waitFor();
  await list.getByRole('checkbox', { name: 'Inspect connection' }).waitFor();
  assert.equal((await writes(page)).length, 1);
  await moveUp.click();
  const retry = page.getByRole('button', { name: 'Retry change' });
  await retry.click();
  await page.getByText('Step moved.', { exact: true }).waitFor();
  const [stale, reviewed, replay] = await writes(page);
  assert.notEqual(stale.operationId, reviewed.operationId);
  assert.equal(reviewed.command.neighborPublicId, 'inspection');
  assert.deepEqual(replay, reviewed);
  assert.deepEqual(await list.getByRole('checkbox').evaluateAll(boxes => boxes.map(box => box.labels[0].textContent.trim())),
    ['Read gauge', 'Check log', 'Inspect connection']);
});

test('a plan review limit keeps the unsaved priority visible in Task Detail', async t => {
  const page = await open(t, 'plan-review-limit');
  await page.getByLabel('Priority').selectOption('urgent');
  await page.getByText('This change exceeds the number of scheduled records Klaxon can check at once. Your task and plans were preserved.').waitFor();
  assert.equal(await page.getByLabel('Priority').inputValue(), 'urgent');
  // The rejected draft is not sent again until it changes.
  await page.waitForTimeout(1_500);
  assert.equal((await writes(page)).length, 1);
});

test('repeat settings require a planned date and save only the edited task fields', async t => {
  const page = await open(t);
  const repeat = page.getByLabel('Repeat', { exact: true });
  const planned = page.getByLabel('Planned date');
  assert.equal(await repeat.inputValue(), '');
  assert.deepEqual(await repeat.locator('option').allTextContents(), ['No repeat', 'Daily', 'Weekly']);
  await planned.fill('');
  await repeat.selectOption('daily');
  await page.getByText(/one day after its planned date.*keeps its deadline and reminders/).waitFor();
  // Nothing is sent while the repeat has no planned date to count from.
  await page.getByRole('alert').filter({ hasText: 'A repeating task needs a planned date.' }).waitFor();
  assert.ok(await planned.evaluate(el => el.validity.valueMissing));
  assert.deepEqual(await writes(page), []);
  await planned.fill('2028-02-29');
  await page.getByText('Saved', { exact: true }).waitFor();
  await repeat.selectOption('weekly');
  await page.waitForFunction(() => globalThis.fixture.writes.length === 2);
  await page.getByRole('status', { name: 'Draft state' }).filter({ hasText: 'Clean' }).waitFor();
  await repeat.selectOption('');
  await planned.fill('');
  await page.waitForFunction(() => globalThis.fixture.writes.length === 3);
  await page.getByRole('status', { name: 'Draft state' }).filter({ hasText: 'Clean' }).waitFor();
  assert.deepEqual((await writes(page)).map(write => write.command.patch), [
    { repeat: 'daily', plannedDate: '2028-02-29' }, { repeat: 'weekly' }, { repeat: null, plannedDate: null },
  ]);
});

test('an advanced repeat stays read-only after reopen and managed tasks have no repeat editor', async t => {
  const page = await open(t, 'repeat-advanced');
  const repeat = page.getByLabel('Repeat', { exact: true });
  assert.equal(await repeat.inputValue(), 'weekly');
  assert.ok(await repeat.isDisabled());
  await page.getByText(/The next occurrence has already been created/).waitFor();
  assert.equal(await page.getByRole('link', { name: 'Open next occurrence' }).getAttribute('href'), '#/tasks/next-inspection');
  await page.getByRole('button', { name: 'Reopen task' }).click();
  await page.getByText('Task reopened.', { exact: true }).waitFor();
  assert.ok(await repeat.isDisabled());
  assert.equal(await repeat.inputValue(), 'weekly');
  const managed = await open(t, 'repeat-managed');
  await managed.getByRole('button', { name: 'Complete task' }).waitFor();
  assert.equal(await managed.getByLabel('Repeat', { exact: true }).count(), 0);
});

test('conflict review preserves other edits if completion made the repeat setting read-only', async t => {
  const page = await open(t, 'repeat-conflict');
  const repeat = page.getByLabel('Repeat', { exact: true });
  await repeat.selectOption('weekly');
  await page.getByLabel('Title', { exact: true }).fill('Review completed inspection');
  await page.getByRole('button', { name: 'Review latest' }).click();
  await page.getByText('Repeat is now read-only for this occurrence.', { exact: true }).waitFor({ timeout: 3000 });
  await page.getByRole('button', { name: 'Keep other edits' }).click();
  assert.ok(await repeat.isDisabled());
  assert.equal(await repeat.inputValue(), 'daily');
  await page.getByText('Saved', { exact: true }).waitFor();
  assert.deepEqual((await writes(page))[1].command, { kind: 'task.update', publicId: 'task-public', expectedRevision: 5,
    patch: { title: 'Review completed inspection' } });
});

test('complete, reopen, archive and restore use the provider lifecycle', async t => {
  const page = await open(t);
  await page.getByRole('button', { name: 'Complete task' }).click();
  await page.getByRole('button', { name: 'Reopen task' }).click();
  await page.getByRole('button', { name: 'Archive task' }).click();
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await page.getByRole('button', { name: 'Restore task' }).waitFor();
  assert.equal(await title.isDisabled(), true);
  await page.getByRole('button', { name: 'Restore task' }).click();
  await page.getByRole('button', { name: 'Complete task' }).waitFor();
  assert.equal(await title.isEnabled(), true);
  assert.deepEqual((await writes(page)).map(({ command }) => command), [
    { kind: 'task.update', publicId: 'task-public', expectedRevision: 4, patch: { status: 'done' } },
    { kind: 'task.reopen', publicId: 'task-public', expectedRevision: 5 },
    { kind: 'task.archive', publicId: 'task-public', expectedRevision: 6 },
    { kind: 'task.restore', publicId: 'task-public', expectedRevision: 7 },
  ]);
});

test('an empty open reference list follows remote additions, edits and removals across requested pages', async t => {
  const page = await open(t, 'manual-live');
  page.setDefaultTimeout(4_000);
  const section = page.getByRole('region', { name: 'External links' });
  const replace = next => page.evaluate(rows => globalThis.fixture.replaceLinks(rows), next);
  const watcherCount = () => page.evaluate(() => globalThis.fixture.linkWatcherCount());
  const link = { publicId: 'first', revision: 1, relationship: 'reference', provider: 'url', editable: true,
    canonicalUrl: 'https://external.example/manual', label: 'Manual' };
  const next = { ...link, publicId: 'second', label: 'Inspection', canonicalUrl: 'https://external.example/inspect' };
  const url = section.getByLabel('HTTPS URL');
  const label = section.getByLabel('Label (optional)');
  await section.getByText('No links yet.').waitFor();
  await replace([link, next]);
  await section.getByRole('link', { name: 'Manual' }).waitFor();
  assert.equal(await section.getByRole('link').count(), 1);
  await section.getByRole('button', { name: 'Load more links' }).click();
  await section.getByRole('button', { name: 'Edit link Inspection' }).click();
  await label.fill('My inspection');
  const latest = { ...next, revision: 2, canonicalUrl: 'https://external.example/updated', label: 'Remote edit' };
  await replace([latest]);
  await section.getByRole('link', { name: 'Remote edit' }).waitFor();
  assert.equal(await section.getByRole('link').count(), 1);
  assert.equal(await watcherCount(), 1);
  assert.equal(await url.inputValue(), next.canonicalUrl);
  assert.equal(await label.inputValue(), 'My inspection');
  await section.getByRole('button', { name: 'Save link' }).click();
  await section.getByRole('button', { name: 'Review latest link' }).click();
  await section.getByText(latest.canonicalUrl, { exact: true }).waitFor();
  const third = { ...latest, revision: 3, canonicalUrl: 'https://external.example/newest' };
  await replace([third]);
  await section.getByRole('button', { name: 'Keep my link edits' }).click();
  assert.equal(await url.inputValue(), latest.canonicalUrl);
  await section.getByRole('button', { name: 'Save link' }).click();
  await section.getByRole('button', { name: 'Review latest link' }).click();
  await section.getByRole('button', { name: 'Keep my link edits' }).click();
  assert.equal(await url.inputValue(), third.canonicalUrl);
  await section.getByRole('button', { name: 'Save link' }).click();
  await section.getByRole('link', { name: 'My inspection' }).waitFor();
  assert.deepEqual((await writes(page)).map(write => write.command.expectedRevision), [1, 2, 3]);
  await replace([]);
  await section.getByText('No links yet.').waitFor();
  assert.deepEqual(await page.evaluate(() => globalThis.fixture.reads.filter(([name]) => name === 'links:list')
    .map(([,args]) => [args.paginationOpts.cursor, args.paginationOpts.numItems])), [[null, 25], ['first', 25]]);
  await page.getByRole('button', { name: 'Close task' }).click();
  await section.waitFor({ state: 'detached' });
  assert.equal(await watcherCount(), 0);
});

test('link access denial clears private source fields and an open link editor', async t => {
  const page = await open(t, 'pull-request');
  page.setDefaultTimeout(4_000);
  const section = page.getByRole('region', { name: 'External links' });
  await section.getByRole('button', { name: 'Edit link Pump fix' }).click();
  await section.getByLabel('Label (optional)').fill('My draft label');
  await page.evaluate(() => globalThis.fixture.failLinks('UNAUTHENTICATED'));
  await section.waitFor({ state: 'detached' });
  await page.evaluate(() => globalThis.fixture.restoreExpired());
  await section.getByRole('button', { name: 'Save link', disabled: false }).waitFor();
  assert.equal(await section.getByLabel('Label (optional)').inputValue(), 'My draft label');
  await page.evaluate(() => globalThis.fixture.failLinks('TEMPORARY_READ_FAILURE'));
  await section.getByText('Could not load external links.').waitFor();
  assert.equal(await section.getByRole('listitem').count(), 0);
  assert.equal(await section.getByLabel('Label (optional)').inputValue(), 'My draft label');
  await section.getByRole('button', { name: 'Retry loading links' }).click();
  await section.getByRole('button', { name: 'Save link', disabled: false }).waitFor();
  await page.evaluate(() => globalThis.fixture.failLinks('FORBIDDEN'));
  await section.getByText('Could not load external links.').waitFor();
  assert.equal(await section.getByRole('listitem').count(), 0);
  assert.equal(await section.getByRole('button', { name: 'Save link' }).count(), 0);
  assert.equal(await section.getByLabel('HTTPS URL').inputValue(), '');
  assert.equal(await section.getByLabel('Label (optional)').inputValue(), '');
  assert.ok(await section.getByLabel('HTTPS URL').isDisabled());
  assert.equal(await page.evaluate(() => globalThis.fixture.linkWatcherCount()), 0);
  await section.getByRole('button', { name: 'Retry loading links' }).click();
  await section.getByRole('link', { name: 'Pump fix' }).waitFor();
});

test('renders external links safely and saves, retries, edits and removes a manual link', async t => {
  const page = await open(t, 'link-retry');
  const section = page.getByRole('region', { name: 'External links' });
  const managed = section.getByRole('link', { name: 'Managed issue' });
  await managed.waitFor();
  assert.equal(await managed.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(await section.getByRole('link', { name: 'Legacy note' }).count(), 0);
  await section.getByText('obsidian://vault/note', { exact: true }).waitFor();
  assert.equal(await section.getByRole('button', { name: /Edit link/ }).count(), 0);
  const address = section.getByLabel('HTTPS URL');
  await address.fill('http://unsafe.example');
  await section.getByRole('button', { name: 'Add link' }).click();
  await section.getByRole('alert').waitFor();
  assert.equal((await writes(page)).length, 0);
  const signed = 'https://external.example/manual?X-Amz-Signature=fixture';
  await address.fill(signed);
  await section.getByRole('button', { name: 'Add link' }).click();
  assert.equal((await writes(page)).length, 0, 'A signed link should stay in the editor');
  await section.getByText('Paste a shareable link without an access token or signature.', { exact: true }).waitFor();
  assert.equal(await address.inputValue(), signed);
  await address.fill('https://external.example/manual');
  await section.getByLabel('Label (optional)').fill('Manual');
  await section.getByRole('button', { name: 'Add link' }).click();
  await section.getByRole('button', { name: 'Retry link change' }).waitFor();
  await page.getByRole('button', { name: 'Close task' }).click();
  assert.match(await page.getByRole('dialog', { name: 'Close task details?' }).textContent(), /may already have been saved/);
  await page.keyboard.press('Escape');
  await section.getByRole('button', { name: 'Retry link change' }).click();
  assert.equal(await section.getByRole('link', { name: 'Manual', exact: true }).getAttribute('href'), 'https://external.example/manual');
  await section.getByRole('button', { name: 'Edit link Manual' }).click();
  await address.fill('https://external.example/manual#access_token=fixture');
  await section.getByRole('button', { name: 'Save link' }).click();
  await section.getByText('Paste a shareable link without an access token or signature.', { exact: true }).waitFor();
  assert.equal((await writes(page)).length, 2);
  const revisedUrl = 'https://external.example/manual?page=3#torque';
  await address.fill(revisedUrl);
  await section.getByLabel('Label (optional)').fill('Service manual');
  await section.getByRole('button', { name: 'Save link' }).click();
  await section.getByRole('link', { name: 'Service manual' }).waitFor();
  page.once('dialog', dialog => dialog.accept());
  await section.getByRole('button', { name: 'Remove link Service manual' }).click();
  await section.getByRole('link', { name: 'Service manual' }).waitFor({ state: 'detached' });
  const [first, retry, edit, remove] = await writes(page);
  assert.deepEqual(retry, first);
  assert.equal(first.taskId, 'task-record');
  assert.deepEqual(edit.command, {
    kind: 'link.edit', publicId: first.command.publicId, expectedRevision: 1,
    url: revisedUrl, label: 'Service manual',
  });
  assert.deepEqual(remove.command, { kind: 'link.remove', publicId: first.command.publicId, expectedRevision: 2 });
});

test('reviewing a conflicting link edit preserves the latest URL and the draft label', async t => {
  const page = await open(t, 'link-conflict');
  const section = page.getByRole('region', { name: 'External links' });
  await section.getByLabel('HTTPS URL').fill('https://external.example/original');
  await section.getByLabel('Label (optional)').fill('Manual');
  await section.getByRole('button', { name: 'Add link' }).click();
  await section.getByRole('button', { name: 'Edit link Manual' }).click();
  await section.getByLabel('Label (optional)').fill('My label');
  await section.getByRole('button', { name: 'Save link' }).click();
  await section.getByRole('button', { name: 'Review latest link' }).click();
  await section.getByText('https://external.example/latest', { exact: true }).waitFor();
  await section.getByRole('button', { name: 'Keep my link edits' }).click();
  assert.equal((await writes(page)).length, 2);
  assert.equal(await section.getByLabel('Label (optional)').inputValue(), 'My label');
  assert.equal(await section.getByLabel('HTTPS URL').inputValue(), 'https://external.example/latest');
  await section.getByRole('button', { name: 'Save link' }).click();
  await section.getByRole('link', { name: 'My label' }).waitFor();
  assert.deepEqual((await writes(page))[2].command, {
    kind: 'link.edit', publicId: (await writes(page))[0].command.publicId, expectedRevision: 2,
    url: 'https://external.example/latest', label: 'My label',
  });
});

test('a session in saved notes can be attached and tracked explicitly without touching the task', async t => {
  const page = await open(t, 'tracking');
  const section = page.getByRole('region', { name: 'External links' });
  const suggestion = section.getByRole('button', { name: /Add T3 link from notes/ });
  await suggestion.click({ timeout: 2500 });
  assert.equal(await suggestion.count(), 0);
  await section.getByRole('button', { name: 'Track work' }).click();
  await section.getByText(/Waiting for the desktop/).waitFor();
  await section.getByRole('button', { name: 'Stop tracking' }).click();
  await section.getByRole('button', { name: 'Track work' }).waitFor();
  const [add, start, stop] = await writes(page);
  assert.equal(add.command.url, t3HostedPrefix + t3Thread);
  assert.deepEqual(start.command, { kind: 'link.tracking', publicId: add.command.publicId, expectedRevision: 1, enabled: true });
  assert.deepEqual(stop.command, { ...start.command, expectedRevision: 2, enabled: false });
});
