import assert from 'node:assert/strict';
import test from 'node:test';
import { webcrypto } from 'node:crypto';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { TodaySession, connection } from './today.ts';

const bearer = 'klx_' + 'd'.repeat(64);
const bind = (capture = false) => connection('https://example.invalid', 'workspace', 'entry', false, capture);
const draft = { title: 'Review the launch checklist', vaultAlias: 'Work', notePath: 'Projects/Launch.md' };
const success = request => {
  const { publicId, workspacePublicId } = JSON.parse(request.body);
  return { status: 201, json: { publicId, workspacePublicId, revision: 1, activityEventPublicId: 'event' } };
};

test('capture has its own opt-in and sends only the explicitly reviewed fields', async () => {
  const requests = [];
  const session = new TodaySession(() => bearer, async request => {
    requests.push(request);
    return success(request);
  });
  session.connect(connection('https://example.invalid', 'workspace', 'entry', true));
  await session.captureSelection(draft);
  assert.equal(requests.length, 0);
  session.connect(bind(true));
  for (const invalid of [{ title: ' ' }, { title: 'a'.repeat(513) }, { vaultAlias: '' }, { notePath: '../Private.md' },
    { notePath: ('備'.repeat(65) + '/').repeat(7) + 'note.md' }]) {
    await session.captureSelection({ ...draft, ...invalid });
  }
  assert.equal(requests.length, 0);
  await session.captureSelection({ ...draft, body: 'Unrelated note body' });
  const [request] = requests;
  assert.equal(request.url, 'https://example.invalid/api/v1/obsidian/capture');
  assert.equal(request.method, 'POST');
  assert.equal(request.headers.Authorization, 'Bearer ' + bearer);
  const payload = JSON.parse(request.body);
  assert.match(payload.publicId, /^[a-f0-9-]{36}$/);
  assert.match(payload.operationId, /^[a-f0-9-]{36}$/);
  assert.notEqual(payload.publicId, payload.operationId);
  assert.deepEqual(payload, { ...draft, workspacePublicId: 'workspace', publicId: payload.publicId,
    operationId: payload.operationId });
  assert.equal(session.captureFeedback.kind, 'success');
});

test('ambiguous capture blocks new submissions and can resend only the original request', async () => {
  const requests = [];
  const session = new TodaySession(() => bearer, async request => {
    requests.push(request);
    if (requests.length === 1) throw Error('Lost response');
    return success(request);
  });
  session.connect(bind(true));
  await session.captureSelection(draft);
  assert.equal(session.captureFeedback.kind, 'ambiguous');
  assert.equal(session.pendingCapture.title, draft.title);
  assert.equal(session.connect(bind(true)), false);
  await session.captureSelection({ ...draft, title: 'Another task' });
  await Promise.all([session.retryCapture(), session.retryCapture()]);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].body, requests[1].body);
  assert.equal(session.captureFeedback.kind, 'success');
  assert.equal(session.pendingCapture, undefined);
});

test('disconnect aborts capture and ignores a late receipt after reconnect', async () => {
  let received;
  const started = new Promise(resolve => { received = resolve; });
  let deliver;
  const session = new TodaySession(() => bearer, request => new Promise(resolve => {
    deliver = () => resolve(success(request));
    received(request);
  }));
  session.connect(bind(true));
  const pending = session.captureSelection(draft);
  const request = await started;
  session.disconnect();
  assert.equal(request.signal.aborted, true);
  session.connect(bind());
  deliver();
  await pending;
  assert.equal(session.pendingCapture, undefined);
  assert.equal(session.captureFeedback, undefined);
});

test('an invalid receipt remains unresolved and a replaced Keychain entry cannot retry it', async () => {
  let secret = bearer;
  let requests = 0;
  const session = new TodaySession(() => secret, async request => {
    requests++;
    const result = success(request);
    return { ...result, json: { ...result.json, publicId: 'wrong-task' } };
  });
  session.connect(bind(true));
  await session.captureSelection(draft);
  assert.equal(requests, 1);
  assert.equal(session.captureFeedback.kind, 'ambiguous');
  secret = 'klx_' + 'a'.repeat(64);
  await session.retryCapture();
  assert.equal(requests, 1);
  assert.equal(session.connectionState, 'denied');
  assert.equal(session.pendingCapture, undefined);
});

test('the registered editor command previews only the selection and retries the same capture after closing', async t => {
  const bundle = await build({ entryPoints: ['apps/obsidian/main.cjs'], bundle: true, write: false, platform: 'browser',
    format: 'cjs', external: ['obsidian'] });
  const { window } = new JSDOM('', { url: 'https://vault.invalid', runScripts: 'outside-only' });
  t.after(() => window.close());
  Object.defineProperty(window, 'crypto', { value: webcrypto });
  window.TextEncoder = TextEncoder;
  const commands = new Map();
  const requests = [];
  const notices = [];
  const app = {
    vault: { getName: () => 'Private vault name', read: () => assert.fail('Capture read a note') },
    secretStorage: { listSecrets: () => ['entry'], getSecret: () => bearer },
  };
  class Plugin {
    app = app;
    addCommand(command) { commands.set(command.id, command); }
    registerMarkdownCodeBlockProcessor() {}
    registerInterval(id) { window.clearInterval(id); }
    registerDomEvent(target, name, callback) { target.addEventListener(name, callback); }
  }
  class Modal {
    constructor(hostApp) {
      this.app = hostApp;
      this.titleEl = window.document.createElement('h1');
      this.contentEl = window.document.createElement('section');
    }
    open() { window.document.body.append(this.titleEl, this.contentEl); this.onOpen(); }
    close() { this.onClose(); this.titleEl.remove(); this.contentEl.remove(); }
  }
  window.module = { exports: {} };
  window.require = () => ({ Plugin, Modal, MarkdownRenderChild: class {}, Notice: class {
    constructor(message) { notices.push(message); }
  } });
  window.fetch = async (url, options) => {
    if (url.endsWith('/api/v1/tasks/list')) return { status: 200, json: async () => ({ items: [], nextCursor: null }) };
    requests.push({ url, options });
    if (requests.length === 1) throw Error('Lost response');
    const result = success(options);
    return { status: result.status, json: async () => result.json };
  };
  window.eval(bundle.outputFiles[0].text);
  const plugin = new window.module.exports();
  plugin.onload();
  t.after(() => plugin.onunload());
  const editor = {
    getSelection: () => 'Selected title',
    getValue: () => assert.fail('Capture read the whole editor'),
  };
  const view = { file: { path: 'Projects/Launch.md' } };
  const invoke = () => commands.get('capture-selection').editorCallback(editor, view);
  invoke();
  assert.match(notices.at(-1), /Allow selected text capture/);
  commands.get('connect').callback();
  const doc = window.document;
  doc.querySelector('input[type=url]').value = 'https://example.invalid';
  doc.querySelector('input:not([type])').value = 'workspace';
  doc.querySelector('select').value = 'entry';
  const optIn = [...doc.querySelectorAll('label')].find(label => label.textContent.includes('Allow selected text capture'));
  assert.equal(optIn.firstChild.checked, false);
  optIn.firstChild.checked = true;
  doc.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  invoke();
  const button = label => [...doc.querySelectorAll('button')].find(button => button.textContent === label);
  const alias = doc.querySelector('input');
  const title = doc.querySelector('textarea');
  assert.equal(title.value, 'Selected title');
  assert.equal(doc.querySelector('code').textContent, 'Projects/Launch.md');
  assert.equal(alias.value, '');
  assert.equal(button('Send to Klaxon').disabled, true);
  title.value = 'Edited title';
  alias.value = 'Work';
  alias.dispatchEvent(new window.Event('input'));
  const setOnline = online => {
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: online });
    window.dispatchEvent(new window.Event(online ? 'online' : 'offline'));
  };
  setOnline(false);
  assert.equal(button('Send to Klaxon').disabled, true);
  assert.equal(doc.querySelector('[role=status]').textContent, 'Offline. Reconnect to send this capture.');
  setOnline(true);
  assert.equal(button('Send to Klaxon').disabled, false);
  assert.equal(doc.querySelector('[role=status]').textContent, '');
  assert.equal(title.value, 'Edited title');
  assert.equal(alias.value, 'Work');
  assert.equal(requests.length, 0);
  await button('Send to Klaxon').onclick();
  assert.equal(requests.length, 1);
  setOnline(false);
  assert.equal(button('Retry same capture').disabled, true);
  assert.match(doc.querySelector('[role=status]').textContent, /did not confirm.*Reconnect to retry/);
  setOnline(true);
  assert.equal(button('Retry same capture').disabled, false);
  assert.equal(requests.length, 1);
  button('Close').click();
  commands.get('capture-selection').editorCallback({ getSelection: () => assert.fail('Retry read a new selection') }, view);
  assert.equal(doc.querySelector('textarea').value, 'Edited title');
  assert.equal(doc.querySelector('textarea').disabled, true);
  await button('Retry same capture').onclick();
  assert.equal(requests.length, 2);
  assert.equal(requests[0].options.body, requests[1].options.body);
  assert.equal(requests[0].url, 'https://example.invalid/api/v1/obsidian/capture');
  assert.equal(requests[0].options.redirect, 'error');
  assert.equal(requests[0].options.credentials, 'omit');
  assert.equal(requests[0].options.referrerPolicy, 'no-referrer');
  assert.equal(doc.querySelector('[role=status]').textContent, 'Task created in Klaxon.');
});
