import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const { chromium } = createRequire(new URL('../web/package.json', import.meta.url))('playwright-core');
const host = 'https://vault.invalid';
const issuer = 'https://klaxon.invalid';
const title = 'Synthetic field review';
const secretName = 'fixture-reader';

// Only the Obsidian host services used by main.js are supplied. The bundle
// registers its own commands, builds its modal and renders its own block.
function installHost({ name, secret, notes, vaultName }) {
  const commands = new Map();
  const processors = new Map();
  const protocols = new Map();
  const files = new Map(Object.entries(notes).map(([path, body]) => [path, { path, body }]));
  const opened = [];
  const app = {
    vault: { getName: () => vaultName, getFileByPath: path => files.get(path) ?? null },
    workspace: { getLeaf: () => ({ openFile: async note => { opened.push(note); } }) },
    secretStorage: { listSecrets: () => [name], getSecret: key => key === name ? secret : null },
  };
  class Plugin {
    constructor() { this.app = app; }
    addCommand(command) { commands.set(command.id, command); }
    registerObsidianProtocolHandler(action, callback) { protocols.set(action, callback); }
    registerMarkdownCodeBlockProcessor(language, callback) { processors.set(language, callback); }
    registerInterval(id) { window.addEventListener('pagehide', () => clearInterval(id), { once: true }); }
    registerDomEvent(target, event, fn) { target.addEventListener(event, fn); }
  }
  class Modal {
    constructor(hostApp) {
      this.app = hostApp;
      this.titleEl = document.createElement('h1');
      this.contentEl = document.createElement('section');
    }
    open() { document.body.append(this.titleEl, this.contentEl); this.onOpen(); }
    close() { this.onClose(); this.titleEl.remove(); this.contentEl.remove(); }
  }
  class MarkdownRenderChild {
    constructor(container) { this.containerEl = container; this.cleanup = []; }
    register(cleanup) { this.cleanup.push(cleanup); }
  }
  class Notice {
    constructor(message) {
      const notice = document.createElement('output');
      notice.textContent = message;
      document.body.append(notice);
    }
  }
  window.module = { exports: {} };
  window.require = id => {
    if (id !== 'obsidian') throw Error('Unexpected plugin dependency');
    return { Plugin, Modal, MarkdownRenderChild, Notice };
  };
  window.fixture = {
    start(notes) {
      this.plugin = new window.module.exports();
      this.plugin.onload();
      this.blocks = [];
      for (const note of notes) this.mount(note);
    },
    mount(note, parent = document.querySelector('article')) {
      const [, language, source] = /^```([^\n]+)\n([\s\S]*?)```$/u.exec(note);
      const container = document.createElement('section');
      container.dataset.language = language;
      parent.append(container);
      processors.get(language)(source, container, { addChild: child => {
        this.blocks.push(child);
        child.onload();
      } });
    },
    unloadBlock(block) {
      block.cleanup.forEach(fn => fn());
      block.onunload();
      this.blocks.splice(this.blocks.indexOf(block), 1);
    },
    command(id) { return commands.get(id).callback(); },
    editorCommand(id, selection, path) {
      return commands.get(id).editorCallback({ getSelection: () => selection }, { file: files.get(path) });
    },
    rename(from, to) {
      const note = files.get(from);
      files.delete(from);
      files.set(to, { ...note, path: to });
    },
    async openLink(link) {
      const url = new URL(link);
      await protocols.get(url.hostname)(Object.fromEntries(url.searchParams));
      return opened;
    },
    unload() {
      for (const block of [...this.blocks]) this.unloadBlock(block);
      this.plugin.onunload();
    },
  };
}

export async function mountTaskBlocks(page, { name, secret, views = ['today'], notes = {}, vaultName = 'Synthetic vault' }) {
  const bundle = await readFile(new URL('dist/main.js', import.meta.url), 'utf8');
  await page.evaluate(installHost, { name, secret, notes, vaultName });
  await page.addScriptTag({ content: bundle });
  await page.evaluate(views => window.fixture.start(views.map(view => '```klaxon-' + view + '\n```')), views);
}

export async function connectToday(page, { origin, workspace, name, allowChanges = false, allowCapture = false }) {
  await page.evaluate(() => window.fixture.command('connect'));
  await page.getByLabel('Klaxon HTTPS origin').fill(origin);
  await page.getByLabel('Workspace public ID').fill(workspace);
  await page.getByLabel('Keychain entry').selectOption(name);
  if (allowChanges) await page.getByLabel('Allow Complete and Reopen this session', { exact: true }).check();
  if (allowCapture) await page.getByLabel('Allow selected text capture this session', { exact: true }).check();
  await page.getByRole('button', { name: 'Connect for this session' }).click();
}

async function openHost(t, secret, respond) {
  const browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC' });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.name));
  let unexpected = 0;
  await context.routeWebSocket('**/*', socket => { unexpected++; return socket.close(); });
  await context.route('**/*', async route => {
    const request = route.request();
    if (request.url() === host + '/' && request.method() === 'GET') {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><article></article>' });
    }
    const headers = { 'access-control-allow-origin': host, 'access-control-allow-methods': 'POST',
      'access-control-allow-headers': 'authorization, content-type' };
    if (request.url() === issuer + '/api/v1/tasks/list') {
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (request.method() === 'POST' && request.headers().authorization === 'Bearer ' + secret &&
          request.postDataJSON()?.workspacePublicId === 'fixture-workspace') {
        return respond(route, headers, request.postDataJSON().filter);
      }
    }
    unexpected++;
    return route.abort();
  });
  await page.goto(host);
  t.after(() => {
    assert.deepEqual(pageErrors, []);
    assert.equal(unexpected, 0);
  });
  return { page, context };
}

async function checkHostUi(t) {
  const secret = 'klx_' + randomBytes(32).toString('hex');
  let transport = 'ready';
  let requests = 0;
  const { page, context } = await openHost(t, secret, (route, headers) => {
    requests++;
    if (transport === 'offline') return route.abort('internetdisconnected');
    return route.fulfill({ status: transport === 'denied' ? 401 : 200, headers,
      json: transport === 'denied' ? {} : { items: [{ title }], nextCursor: null } });
  });
  await mountTaskBlocks(page, { name: secretName, secret });
  const block = page.locator('article');
  const refresh = block.getByRole('button', { name: 'Refresh' });
  const row = block.getByText(title, { exact: true });
  const status = block.getByRole('status');
  const connect = async () => {
    await connectToday(page, { origin: issuer, workspace: 'fixture-workspace', name: secretName });
    await row.waitFor();
  };
  assert.equal(await refresh.isDisabled(), true);
  await connect();
  transport = 'offline';
  await refresh.click();
  await status.filter({ hasText: /Showing stale results/ }).waitFor();
  assert.equal(await row.count(), 1);
  transport = 'denied';
  await refresh.click();
  await status.filter({ hasText: /Access ended/ }).waitFor();
  assert.equal(await row.count(), 0);
  assert.equal(await refresh.isDisabled(), true);
  transport = 'ready';
  await connect();
  await page.evaluate(() => window.fixture.command('disconnect'));
  await status.filter({ hasText: /Disconnected/ }).waitFor();
  assert.equal(await row.count(), 0);
  assert.equal(await refresh.isDisabled(), true);
  await page.evaluate(() => window.fixture.unload());
  assert.equal(await block.textContent(), '');
  assert.ok(!(await page.content()).includes(secret), 'Synthetic bearer appeared in DOM');
  assert.ok(!await page.evaluate(marker => JSON.stringify(sessionStorage).includes(marker), secret), 'Synthetic bearer persisted in session storage');
  assert.ok(!JSON.stringify(await context.storageState({ indexedDB: true })).includes(secret), 'Synthetic bearer persisted');
  assert.equal(requests, 4);
  await context.close();
}

async function checkVisibleReads(t) {
  const secret = 'klx_' + randomBytes(32).toString('hex');
  const reads = { today: 0, upcoming: 0, project: 0 };
  const { page } = await openHost(t, secret, (route, headers, filter) => {
    let view;
    if (filter.kind === 'planned' && filter.from === '2026-11-03' && filter.until === '2026-11-04') view = 'today';
    if (filter.kind === 'planned' && filter.from === '2026-11-04' && filter.until === '2026-11-11') view = 'upcoming';
    if (filter.kind === 'project' && filter.projectPublicId === 'fixture-project') view = 'project';
    assert.ok(view, 'Unexpected list filter');
    const title = view + ' read ' + ++reads[view];
    return route.fulfill({ headers, json: { items: [{ title }], nextCursor: null } });
  });
  await page.clock.install({ time: new Date('2026-11-03T12:00:00Z') });
  await mountTaskBlocks(page, { name: secretName, secret, views: ['today', 'today', 'project'] });
  const connect = () => connectToday(page, { origin: issuer, workspace: 'fixture-workspace', name: secretName });
  const today = page.locator('[data-language="klaxon-today"]');
  const upcoming = page.locator('[data-language="klaxon-upcoming"]');
  const project = page.locator('[data-language="klaxon-project"]');
  const readCounts = async (expected, message) => {
    // Include inaccessible status elements so reads in a hidden pane finish before counting.
    await page.waitForFunction(() => [...document.querySelectorAll('[role="status"]')]
      .every(status => !status.textContent.includes('Refreshing')));
    assert.deepEqual(reads, expected, message);
  };
  await connect();
  await today.nth(0).getByText('today read 1').waitFor();
  await today.nth(1).getByText('today read 1').waitFor();
  await project.getByLabel('Project public ID').fill('fixture-project');
  await project.getByRole('button', { name: 'Show project' }).click();
  await project.getByText('project read 1').waitFor();

  await page.evaluate(() => {
    const backgroundPane = document.createElement('div');
    backgroundPane.id = 'background-pane';
    backgroundPane.style.display = 'none';
    document.querySelector('article').append(backgroundPane);
    backgroundPane.append(document.querySelector('[data-language="klaxon-project"]'));
    window.fixture.mount('```klaxon-upcoming\n```', backgroundPane);
  });
  await readCounts({ today: 1, upcoming: 0, project: 1 }, 'Mounting Upcoming inside a hidden pane should defer its first read');
  await page.clock.fastForward(6 * 60_000);
  await today.first().getByText('today read 2').waitFor();
  await readCounts({ today: 2, upcoming: 0, project: 1 }, 'The stale timer should read once for both visible Today blocks');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await today.first().getByText('today read 3').waitFor();
  await readCounts({ today: 3, upcoming: 0, project: 1 }, 'Returning to the document should only refresh visible blocks');
  await page.evaluate(() => {
    window.dispatchEvent(new Event('offline'));
    window.dispatchEvent(new Event('online'));
  });
  await today.first().getByText('today read 4').waitFor();
  await readCounts({ today: 4, upcoming: 0, project: 1 }, 'Reconnecting should only refresh visible blocks');

  await page.locator('#background-pane').evaluate(pane => { pane.style.display = ''; });
  await upcoming.getByText('upcoming read 1').waitFor();
  await project.getByText('project read 2').waitFor();
  await readCounts({ today: 4, upcoming: 1, project: 2 }, 'Revealed panes should receive their first or stale results');

  await page.evaluate(() => {
    for (const block of [...window.fixture.blocks]) {
      if (block.containerEl.closest('#background-pane')) window.fixture.unloadBlock(block);
    }
    window.dispatchEvent(new Event('online'));
  });
  await today.nth(1).getByText('today read 5').waitFor();
  await readCounts({ today: 5, upcoming: 1, project: 2 }, 'Unloaded blocks should no longer trigger reads');

  await page.evaluate(() => {
    window.fixture.command('disconnect');
    const pane = document.querySelector('#background-pane');
    pane.style.display = 'none';
    window.fixture.mount('```klaxon-upcoming\n```', pane);
  });
  await connect();
  await today.first().getByText('today read 6').waitFor();
  await readCounts({ today: 6, upcoming: 1, project: 2 }, 'A new session should defer reads for mounted hidden blocks');
  await page.evaluate(() => window.fixture.unload());
}

if (import.meta.main) {
  if (process.argv.includes('--integration')) {
    const backendRequire = createRequire(new URL('../backend/package.json', import.meta.url));
    const { startVitest } = await import(pathToFileURL(backendRequire.resolve('vitest/node')).href);
    const run = await startVitest('test', [], {
      root: fileURLToPath(new URL('../backend/', import.meta.url)), config: false, run: true,
      include: ['test/obsidian.integration.test.mjs'],
    });
    await run.close();
  } else {
    test('packaged commands connect a reading-view block, mark offline results stale, and clear them on lost access', checkHostUi);
    test('packaged automatic reads follow visible note blocks through mount, reveal and unload', checkVisibleReads);
  }
}
