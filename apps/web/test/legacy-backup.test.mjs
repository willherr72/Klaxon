// Settings → Legacy import rehearsal in the native apps, where a Klaxon 1 backup is opened by the
// native side. These tests run the component as an app build in a browser with a stand-in for that native side,
// so they cover what the page sends and shows. The conversion itself is tested in apps/native/legacy-import.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { linuxLocation } from './linux-location.mjs';
import { legacyImportDivergentFixture, legacyImportFixture } from '../../backend/test/legacyImportFixture.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const entry = 'http://tauri.localhost/';
const origin = 'https://offline-proof-v2.convex.cloud';
const builds = new Map();
let browser;

before(async () => {
  const scratch = await mkdtemp(join(root, '.verification-legacy-backup-'));
  try {
    await Promise.all([
      writeFile(join(scratch, 'index.html'), '<div id="app"></div><script type="module" src="./main.js"></script>'),
      writeFile(join(scratch, 'main.js'), `import { mount } from 'svelte';
        import Fixture from './Fixture.svelte';
        mount(Fixture, { target: document.querySelector('#app') });`),
      writeFile(join(scratch, 'Fixture.svelte'), `<script>
        import { tick } from 'svelte';
        import { getFunctionName } from 'convex/server';
        import { ConvexError } from 'convex/values';
        import { createDraftRecovery } from '../src/draft-recovery';
        import LegacyRehearsal from '../src/settings/LegacyRehearsal.svelte';
        import '../src/settings/settings.css';
        let mounted = $state(true);
        let workspaceId = $state('source');
        let dirty = $state(false);
        const recovery = createDraftRecovery(() => '#/settings');
        const writes = [];
        let complete, fail;
        const client = { mutation(ref, args) {
          writes.push({ name: getFunctionName(ref), args });
          return new Promise((resolve, reject) => { complete = resolve; fail = reject; });
        }, onUpdate() { return () => {}; } };
        const saved = value => JSON.stringify(value, (_, item) => item instanceof Map ? [...item] : item);
        globalThis.fixture = { writes, complete: () => complete({ workspacePublicId: 'copy', runPublicId: 'run' }),
          fail: code => fail(new ConvexError(code)),
          workspace: () => workspaceId = 'other',
          draft: () => saved(recovery.capture()),
          recover: async () => {
            const snapshot = recovery.capture();
            mounted = false;
            await tick();
            recovery.restore(snapshot);
            mounted = true;
          },
        };
      </script>
      <div class="k-settings">
      {#if mounted}
        <LegacyRehearsal {client} {workspaceId} disabled={false} onUnauthenticated={() => {}}
          onDirtyChange={value => dirty = value} onWorkspaceLink={event => event.preventDefault()} />
      {/if}
      </div>
      <output aria-label="Draft">{dirty ? 'dirty' : 'clean'}</output>`),
    ]);
    // The owner marker, the origin and the platform are what make a build a native app.
    for (const platform of ['windows', 'linux', 'android']) {
      const result = await build({ root: scratch, base: './', configFile: false, plugins: [svelte(), platform === 'linux' && linuxLocation], logLevel: 'silent',
        define: { 'import.meta.env.KLAXON_PLANNER_ORIGIN': JSON.stringify(origin),
          'import.meta.env.KLAXON_OWNER_PLATFORM': JSON.stringify(platform), 'import.meta.env.KLAXON_NATIVE_ORIGIN': 'null' },
        build: { write: false, modulePreload: false } });
      builds.set(platform, new Map(result.output.map(file => [file.fileName, file.source ?? file.code])));
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  browser = await chromium.launch({ channel: process.env.KLAXON_BROWSER_CHANNEL });
});
after(() => browser?.close());

const shot = (page, name) => process.env.KLAXON_SCREENSHOT_DIR
  ? page.screenshot({ path: join(process.env.KLAXON_SCREENSHOT_DIR, name), fullPage: true }) : undefined;

// The native side of the three commands. `respond` decides what a conversion returns.
async function open(t, { platform = 'windows', viewport = { width: 900, height: 900 } } = {}) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport });
  t.after(() => context.close());
  const assets = builds.get(platform);
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    const path = url.pathname.slice(1) || 'index.html';
    const body = assets.get(path);
    if (url.origin + '/' !== entry || body === undefined) return route.abort();
    return route.fulfill({ body, contentType: path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'text/html' });
  });
  const native = { commands: [], conversions: [], staged: [], respond: () => ({ value: legacyImportFixture }) };
  await context.exposeFunction('nativeSide', async (command, args) => {
    native.commands.push(command);
    switch (command) {
      case 'legacy_backup_begin':
        native.staged = args.sizes.map(size => ({ size, pieces: [] }));
        return {};
      case 'legacy_backup_chunk': {
        assert.match(args.chunk, /^[A-Za-z0-9+/]+={0,2}$/);
        const piece = Buffer.from(args.chunk, 'base64');
        assert.ok(piece.length > 0 && piece.length <= 768 * 1024, 'a piece holds at most 768 KiB');
        native.staged[args.index].pieces.push(piece);
        return {};
      }
      case 'legacy_backup_convert': {
        const archives = native.staged.map(backup => Buffer.concat(backup.pieces));
        assert.deepEqual(archives.map(archive => archive.length), native.staged.map(backup => backup.size));
        native.staged = [];
        native.conversions.push({ archives, passphrases: args.passphrases });
        return native.respond(archives, args.passphrases);
      }
      default: return { error: 'unavailable' };
    }
  });
  await context.addInitScript(([markerOrigin, markerPlatform]) => {
    globalThis.__KLAXON_NATIVE_OWNER_SESSION__ = Object.freeze({ origin: markerOrigin, platform: markerPlatform });
    globalThis.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      // A rejected command carries the value the native side returned, as Tauri delivers it.
      invoke: async (command, args) => {
        const reply = await globalThis.nativeSide(command, args);
        if ('error' in reply) throw reply.error;
        return reply.value;
      },
    };
  }, [origin, platform]);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'runtime errors'));
  page.setDefaultTimeout(4000);
  await page.goto(entry);
  await page.getByRole('heading', { level: 2, name: 'Legacy import rehearsal' }).waitFor();
  return { page, native };
}

const button = (page, name) => page.getByRole('button', { name, exact: true });
const backupPicker = (page, number = '') => page.getByLabel('Klaxon 1 backup' + number, { exact: true });
const passphrase = (page, number = '') => page.getByLabel('Backup passphrase' + number, { exact: true });
const alert = page => page.getByRole('alert');
const writes = page => page.evaluate(() => globalThis.fixture.writes);
const focused = locator => locator.evaluate(element => element === element.ownerDocument.activeElement);
const backupFile = (name, buffer) => ({ name, mimeType: 'application/octet-stream', buffer });
const sha256 = text => createHash('sha256').update(text).digest('hex');
const phrase = 'correct horse battery staple';

test('a backup and its passphrase become a reviewed rehearsal, and only Create rehearsal sends anything', async t => {
  const { page, native } = await open(t);
  // Two whole pieces and a partial one.
  const archive = randomBytes(2 * 768 * 1024 + 4321);
  assert.equal(await backupPicker(page).getAttribute('accept'), '.klaxonbak');
  assert.equal(await passphrase(page).getAttribute('type'), 'password');
  assert.equal(await page.getByLabel('Legacy export files').count(), 0);
  await shot(page, 'legacy-backup-empty.png');
  await backupPicker(page).setInputFiles(backupFile('desktop.klaxonbak', archive));
  await passphrase(page).fill(phrase);
  await page.getByLabel('Rehearsal timezone').fill('America/Chicago');
  await page.getByText('dirty').waitFor();
  assert.deepEqual(native.commands, [], 'choosing a file sends nothing to the app');
  await button(page, 'Review rehearsal').click();

  const heading = page.getByRole('heading', { level: 3, name: 'Review legacy import' });
  await heading.waitFor();
  assert.ok(await focused(heading));
  assert.deepEqual(native.commands, ['legacy_backup_begin', 'legacy_backup_chunk', 'legacy_backup_chunk', 'legacy_backup_chunk',
    'legacy_backup_convert']);
  assert.equal(native.conversions.length, 1);
  assert.ok(native.conversions[0].archives[0].equals(archive), 'the app receives the file byte for byte');
  assert.deepEqual(native.conversions[0].passphrases, [phrase]);
  await page.getByText('desktop.klaxonbak', { exact: true }).waitFor();
  await page.getByText(sha256(legacyImportFixture.manifest), { exact: true }).waitFor();
  const bytes = Object.values(legacyImportFixture).reduce((total, text) => total + Buffer.byteLength(text), 0);
  await page.getByText(bytes.toLocaleString('en-US') + ' bytes', { exact: true }).waitFor();
  await page.getByText('America/Chicago', { exact: true }).waitFor();
  await page.getByText(/passphrase and the device identity inside it stay on this device/).waitFor();
  assert.equal(await page.getByText('manifest.json').count(), 0);
  assert.equal(await page.locator('input[type=password]').count(), 0);
  assert.deepEqual(await writes(page), []);
  await shot(page, 'legacy-backup-review.png');

  // A recovered draft keeps the converted import and never the passphrase.
  assert.ok(!(await page.evaluate(() => globalThis.fixture.draft())).includes(phrase));
  await page.evaluate(() => globalThis.fixture.recover());
  await page.getByText('desktop.klaxonbak', { exact: true }).waitFor();
  assert.deepEqual(native.conversions.length, 1);

  await button(page, 'Create rehearsal').click();
  const [attempt] = await writes(page);
  assert.equal(attempt.name, 'imports:rehearse');
  assert.deepEqual(attempt.args, { workspaceId: 'source', operationId: attempt.args.operationId, timezone: 'America/Chicago',
    ...legacyImportFixture });
  assert.ok(!JSON.stringify(attempt.args).includes(phrase));
  await page.evaluate(() => globalThis.fixture.complete());
  await page.getByRole('link', { name: 'Open the imported copy' }).waitFor();
  await page.getByText('clean').waitFor();
  assert.equal(await passphrase(page).inputValue(), '');
});

test('Linux opens a .klaxonbak through the native conversion commands', async t => {
  const { page, native } = await open(t, { platform: 'linux' });
  const archive = randomBytes(4096);
  assert.equal(await backupPicker(page).getAttribute('accept'), '.klaxonbak');
  await backupPicker(page).setInputFiles(backupFile('linux.klaxonbak', archive));
  await passphrase(page).fill(phrase);
  await page.getByLabel('Rehearsal timezone').fill('America/Chicago');
  await button(page, 'Review rehearsal').click();
  await page.getByRole('heading', { level: 3, name: 'Review legacy import' }).waitFor();
  assert.deepEqual(native.commands, ['legacy_backup_begin', 'legacy_backup_chunk', 'legacy_backup_convert']);
  assert.deepEqual(native.conversions, [{ archives: [archive], passphrases: [phrase] }]);
  assert.deepEqual(await writes(page), []);
});

test('a wrong passphrase, an unsupported file and a damaged file each say what to do and keep the chosen file', async t => {
  const { page, native } = await open(t);
  await backupPicker(page).setInputFiles(backupFile('phone.klaxonbak', randomBytes(4096)));
  const failures = [
    [{ code: 'wrong_passphrase', backup: 0 }, /did not open with that passphrase\. Check the passphrase and try again/],
    [{ code: 'unsupported_schema', backup: 0 }, /version of Klaxon 1 that this import cannot read\. Update Klaxon 1 to 0\.10\.3 or later/],
    [{ code: 'unsupported_container', backup: 0 }, /cannot read/],
    [{ code: 'unsupported_key_derivation', backup: 0 }, /cannot read/],
    [{ code: 'not_a_backup', backup: 0 }, /is not a Klaxon 1 backup\. Choose the \.klaxonbak file/],
    [{ code: 'damaged_database', backup: 0 }, /damaged or incomplete\. Save a new backup in Klaxon 1/],
    [{ code: 'not_sqlite', backup: 0 }, /damaged or incomplete/],
    [{ code: 'damaged_payload', backup: 0 }, /damaged or incomplete/],
    [{ code: 'incomplete_schema_history', backup: 0 }, /damaged or incomplete/],
    [{ code: 'key_derivation_failed', backup: 0 }, /ran out of memory/],
    [{ code: 'over_limit', bytes: 1_300_000 }, /1,300,000 bytes of import data\. The rehearsal limit is 1 MiB \(1,048,576 bytes\)\. A backup this size cannot be imported yet/],
    ['unavailable', /could not read the backup\. Choose the file and try again/],
  ];
  for (const [error, message] of failures) {
    native.respond = () => ({ error });
    await passphrase(page).fill('a guess');
    await button(page, 'Review rehearsal').click();
    await alert(page).filter({ hasText: message }).waitFor();
    // Nothing from inside the backup or about the native side is shown.
    assert.doesNotMatch(await alert(page).innerText(), /sqlite|argon|schema|code|undefined|backup-1/i);
    assert.equal(await page.getByRole('heading', { level: 3 }).count(), 0);
    assert.ok(await button(page, 'Review rehearsal').isEnabled());
    if (error.code === 'wrong_passphrase') assert.ok(await focused(passphrase(page)));
  }
  assert.equal(native.conversions.length, failures.length);
  assert.ok(native.conversions.every(conversion => conversion.archives[0].length === 4096), 'every attempt sends the file again');
  await shot(page, 'legacy-backup-error.png');
  assert.deepEqual(await writes(page), []);

  // The same file with the right passphrase goes through. Enter in the passphrase field is the Review button.
  native.respond = (_, [given]) => given === phrase ? { value: legacyImportFixture } : { error: { code: 'wrong_passphrase', backup: 0 } };
  await passphrase(page).fill(phrase);
  await passphrase(page).press('Enter');
  await page.getByRole('heading', { level: 3, name: 'Review legacy import' }).waitFor();
  assert.equal(await alert(page).count(), 0);
});

test('the page checks for a file, a passphrase, a time zone and a plausible size before calling the app', async t => {
  const { page, native } = await open(t);
  await button(page, 'Review rehearsal').click();
  await alert(page).filter({ hasText: 'Choose the .klaxonbak file for backup.' }).waitFor();
  assert.ok(await focused(backupPicker(page)));
  await backupPicker(page).setInputFiles(backupFile('desktop.klaxonbak', randomBytes(4096)));
  assert.equal(await alert(page).count(), 0);
  await button(page, 'Review rehearsal').click();
  await alert(page).filter({ hasText: 'Enter the passphrase for backup.' }).waitFor();
  assert.ok(await focused(passphrase(page)));
  await passphrase(page).fill(phrase);
  await page.getByLabel('Rehearsal timezone').fill('Mars/West');
  await button(page, 'Review rehearsal').click();
  await alert(page).filter({ hasText: 'Enter a valid IANA timezone' }).waitFor();
  await page.getByLabel('Rehearsal timezone').fill('UTC');
  await backupPicker(page).setInputFiles(backupFile('notes.txt', Buffer.from('not a backup')));
  await button(page, 'Review rehearsal').click();
  await alert(page).filter({ hasText: 'The backup is not a Klaxon 1 backup.' }).waitFor();
  assert.deepEqual(native.commands, []);

  // An import with too many rows is refused here, with the count, before anything can be created.
  const report = JSON.parse(legacyImportFixture.report);
  report.issues.push(...Array(2000).fill({ code: 'unknown_settings', count: 1, origin: 'alpha', severity: 'review' }));
  const large = { ...legacyImportFixture, report: JSON.stringify(report) };
  const manifest = JSON.parse(large.manifest);
  manifest.artifacts['report.json'] = sha256(large.report);
  large.manifest = JSON.stringify(manifest);
  native.respond = () => ({ value: large });
  await backupPicker(page).setInputFiles(backupFile('desktop.klaxonbak', randomBytes(4096)));
  await button(page, 'Review rehearsal').click();
  await alert(page).filter({ hasText: /holds 2,0\d\d rows and review entries\. The rehearsal limit is 2,000\. A backup this size cannot be imported yet/ }).waitFor();
  assert.equal(await page.getByRole('heading', { level: 3 }).count(), 0);

  // A result whose hashes do not agree is never offered for review.
  native.respond = () => ({ value: { ...legacyImportFixture, report: legacyImportFixture.report + ' ' } });
  await passphrase(page).fill(phrase);
  await button(page, 'Review rehearsal').click();
  await alert(page).filter({ hasText: 'The app could not prepare the backup for import.' }).waitFor();
  assert.deepEqual(await writes(page), []);

  await button(page, 'Cancel rehearsal').click();
  await page.getByText('clean').waitFor();
  assert.equal(await passphrase(page).inputValue(), '');
  assert.ok(await focused(backupPicker(page)));
});

test('backups from two devices go to the app in order, each with its own passphrase', async t => {
  const { page, native } = await open(t);
  const [desktop, phone] = [randomBytes(1024 * 1024 + 7), randomBytes(9000)];
  await button(page, 'Add another backup').click();
  assert.ok(await focused(backupPicker(page, ' 2')));
  await backupPicker(page, ' 1').setInputFiles(backupFile('desktop.klaxonbak', desktop));
  await backupPicker(page, ' 2').setInputFiles(backupFile('phone.klaxonbak', phone));
  await passphrase(page, ' 1').fill('desktop phrase');
  await button(page, 'Review rehearsal').click();
  await alert(page).filter({ hasText: 'Enter the passphrase for backup 2.' }).waitFor();
  assert.ok(await focused(passphrase(page, ' 2')));
  await passphrase(page, ' 2').fill('phone phrase');
  await shot(page, 'legacy-backup-two.png');

  native.respond = () => ({ error: { code: 'wrong_passphrase', backup: 1 } });
  await button(page, 'Review rehearsal').click();
  await alert(page).filter({ hasText: '“phone.klaxonbak” did not open with that passphrase.' }).waitFor();
  assert.ok(await focused(passphrase(page, ' 2')));
  native.respond = () => ({ error: { code: 'damaged_database', backup: 0 } });
  await button(page, 'Review rehearsal').click();
  await alert(page).filter({ hasText: '“desktop.klaxonbak” is damaged or incomplete.' }).waitFor();
  assert.ok(await focused(backupPicker(page, ' 1')));

  native.respond = () => ({ value: legacyImportDivergentFixture });
  await button(page, 'Review rehearsal').click();
  await page.getByRole('heading', { level: 3, name: 'Review legacy import' }).waitFor();
  const last = native.conversions.at(-1);
  assert.ok(last.archives[0].equals(desktop) && last.archives[1].equals(phone));
  assert.deepEqual(last.passphrases, ['desktop phrase', 'phone phrase']);
  assert.deepEqual(await page.getByRole('listitem').allInnerTexts(), ['desktop.klaxonbak', 'phone.klaxonbak']);
  await page.getByText(/from these backups to your connected Klaxon service/).waitFor();
  await button(page, 'Create rehearsal').click();
  assert.deepEqual((await writes(page))[0].args.manifest, legacyImportDivergentFixture.manifest);

  // A refusal from the service returns to the backup form with a message about the backup, not about files to select.
  await page.evaluate(() => globalThis.fixture.fail('LEGACY_IMPORT_LIMIT'));
  await alert(page).filter({ hasText: 'The service found that the backup exceeds a rehearsal limit. A backup this size cannot be imported yet.' }).waitFor();
  assert.doesNotMatch(await alert(page).innerText(), /files/);
  assert.equal(await page.getByRole('group').count(), 1);
  assert.ok(await focused(backupPicker(page)));
});

test('a backup can be removed, up to eight can be added, and the exported files remain a second way in', async t => {
  const { page, native } = await open(t);
  for (let count = 2; count <= 8; count++) await button(page, 'Add another backup').click();
  assert.equal(await page.getByRole('group').count(), 8);
  assert.equal(await button(page, 'Add another backup').count(), 0);
  await backupPicker(page, ' 3').setInputFiles(backupFile('third.klaxonbak', randomBytes(128)));
  await passphrase(page, ' 3').fill('third phrase');
  await button(page, 'Remove backup 2').click();
  assert.equal(await page.getByRole('group').count(), 7);
  // The third backup moved up with its file and passphrase.
  assert.equal(await passphrase(page, ' 2').inputValue(), 'third phrase');
  for (let count = 7; count > 2; count--) await button(page, 'Remove backup ' + count).click();
  await button(page, 'Remove backup 1').click();
  assert.equal(await page.getByRole('group').count(), 1);
  assert.equal(await passphrase(page).inputValue(), 'third phrase');
  assert.equal(await button(page, 'Remove backup').count(), 0);

  await button(page, 'Use exported files instead').click();
  const files = Object.entries(legacyImportFixture).map(([key, text]) => ({ name: key + '.json', mimeType: 'application/json', buffer: Buffer.from(text) }));
  const picker = page.getByLabel('Legacy export files');
  assert.ok(await focused(picker));
  assert.equal(await page.locator('input[type=password]').count(), 0);
  await picker.setInputFiles(files);
  await page.getByText('Selected manifest.json, projection.json and report.json.').waitFor();
  await page.getByLabel('Rehearsal timezone').fill('UTC');
  await button(page, 'Review rehearsal').click();
  await page.getByText('manifest.json', { exact: true }).waitFor();
  await button(page, 'Cancel rehearsal').click();
  await button(page, 'Use a Klaxon 1 backup instead').click();
  assert.ok(await focused(backupPicker(page)));
  assert.equal(await passphrase(page).inputValue(), '');
  assert.deepEqual(native.commands, []);
  assert.deepEqual(await writes(page), []);
});

test('a conversion that finishes after a workspace switch is dropped, and a half-sent backup is discarded', async t => {
  const { page, native } = await open(t);
  let finish;
  native.respond = () => new Promise(resolve => { finish = () => resolve({ value: legacyImportFixture }); });
  await backupPicker(page).setInputFiles(backupFile('desktop.klaxonbak', randomBytes(4096)));
  await passphrase(page).fill(phrase);
  await button(page, 'Review rehearsal').click();
  await page.getByRole('status').filter({ hasText: 'Opening the backup…' }).waitFor();
  assert.ok(await backupPicker(page).isDisabled() && await passphrase(page).isDisabled() && await button(page, 'Review rehearsal').isDisabled());
  await t.waitFor(() => assert.ok(finish));
  await page.evaluate(() => globalThis.fixture.workspace());
  await page.getByText('clean').waitFor();
  finish();
  await page.evaluate(() => new Promise(resolve => globalThis.requestAnimationFrame(resolve)));
  assert.equal(await page.getByRole('heading', { level: 3 }).count(), 0);
  assert.equal(await passphrase(page).inputValue(), '');

  // The app refuses a piece: the page asks it to drop what it holds.
  native.commands.length = 0;
  native.respond = () => ({ value: legacyImportFixture });
  await backupPicker(page).setInputFiles(backupFile('desktop.klaxonbak', randomBytes(3 * 1024 * 1024)));
  await passphrase(page).fill(phrase);
  await page.evaluate(() => {
    const invoke = globalThis.__TAURI_INTERNALS__.invoke;
    let pieces = 0;
    globalThis.__TAURI_INTERNALS__.invoke = (command, args) =>
      command === 'legacy_backup_chunk' && ++pieces === 2 ? Promise.reject('unavailable') : invoke(command, args);
  });
  await button(page, 'Review rehearsal').click();
  await alert(page).filter({ hasText: 'The app could not read the backup.' }).waitFor();
  await t.waitFor(() => assert.deepEqual(native.commands, ['legacy_backup_begin', 'legacy_backup_chunk', 'legacy_backup_begin']));
  assert.deepEqual(native.staged, []);
  assert.deepEqual(await writes(page), []);
});

test('the Android app offers the same backup import at phone width and lets its picker show every file', async t => {
  const { page, native } = await open(t, { platform: 'android', viewport: { width: 390, height: 844 } });
  // Android's file chooser fails on an extension without a media type, so the picker is not filtered there.
  assert.equal(await backupPicker(page).getAttribute('accept'), null);
  await backupPicker(page).setInputFiles(backupFile('klaxon-backup.klaxonbak', randomBytes(70_000)));
  await passphrase(page).fill(phrase);
  await shot(page, 'legacy-backup-phone.png');
  assert.equal(await page.evaluate(() => globalThis.document.scrollingElement.scrollWidth > globalThis.innerWidth), false);
  await button(page, 'Review rehearsal').click();
  await page.getByRole('heading', { level: 3, name: 'Review legacy import' }).waitFor();
  assert.deepEqual(native.commands, ['legacy_backup_begin', 'legacy_backup_chunk', 'legacy_backup_convert']);
  assert.deepEqual(native.conversions[0].passphrases, [phrase]);
  await shot(page, 'legacy-backup-phone-review.png');
});
