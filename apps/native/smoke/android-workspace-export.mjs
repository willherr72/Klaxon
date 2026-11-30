import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { withAndroidFixture } from '../../../spikes/p0/native/android-install.mjs';
import { withLocalProvider } from '../../backend/test/provider.local.mjs';
import { appId, packageAndroidDevelopment } from '../package-android-development.mjs';
import { dismissFirstBootDialog, focus, tapNode, visibleNodes, withEmulator } from './android-emulator.mjs';
import { withForegroundPlanner, withPlannerRoute } from './android-planner-fixture.mjs';

const { ConvexHttpClient } = createRequire(new URL('../../web/package.json', import.meta.url))('convex/browser');

async function waitForPicker(adb) {
  const end = Date.now() + 20_000;
  while (Date.now() < end) {
    const window = focus(adb);
    if (window.includes('.documentsui/')) return window;
    dismissFirstBootDialog(adb, window);
    await delay(250);
  }
  throw new Error('Android document picker did not open. Foreground: ' + focus(adb));
}

async function saveDocument(adb) {
  await waitForPicker(adb);
  const end = Date.now() + 20_000;
  do {
    const window = focus(adb);
    if (!window.includes('.documentsui/')) break;
    const save = visibleNodes(adb).find(node => node.includes('enabled="true"') && /text="save"/i.test(node));
    if (tapNode(adb, save, window)) return;
    await delay(250);
  } while (Date.now() < end);
  throw new Error('Expected the Android file picker to offer Save');
}

async function cancelDocument(adb) {
  await waitForPicker(adb);
  // The first Back can dismiss the keyboard while leaving the file picker open.
  for (let i = 0; i < 2 && focus(adb).includes('.documentsui/'); i++) {
    adb('shell', 'input', 'keyevent', 'KEYCODE_BACK');
    await delay(700);
  }
}

async function openDocument(adb, filename) {
  const window = await waitForPicker(adb);
  const end = Date.now() + 25_000;
  let openedDrawer = false;
  do {
    const nodes = visibleNodes(adb);
    const file = nodes.find(node => node.includes('text="' + filename + '"') ||
      node.includes('content-desc="' + filename + '"'));
    if (tapNode(adb, file, window)) return;
    const downloads = nodes.find(node => node.includes('text="Downloads"') && node.includes('enabled="true"'));
    if (openedDrawer && downloads) {
      tapNode(adb, downloads, window);
    } else if (!openedDrawer) {
      const locations = nodes.find(node => /content-desc="(?:Show roots|Open navigation drawer)"/i.test(node));
      openedDrawer = tapNode(adb, locations, window);
    }
    await delay(350);
  } while (Date.now() < end);
  throw new Error('Could not select the saved file in Android DocumentsUI: ' + filename);
}

test('Android saves and restores a workspace through Settings and the system file picker', { timeout: 900_000 }, async () => {
  const sdk = join(process.env.LOCALAPPDATA, 'Android/Sdk');
  const root = await mkdtemp(join(tmpdir(), 'klaxon-android-workspace-export-'));
  try {
    const apk = process.argv[2] ?? await packageAndroidDevelopment(root, undefined, sdk, process.env.KLAXON_ANDROID_FIXTURE_JAVA);
    await withLocalProvider(async ({ url, adminKey }) => {
      assert.equal(url, 'http://127.0.0.1:3230');
      const admin = new ConvexHttpClient(url, { logger: false });
      admin.setAdminAuth(adminKey);
      const credentials = { username: 'export-' + randomUUID(), password: randomBytes(24).toString('base64url') };
      await admin.function('auth:enrollWithUsernamePassword', undefined, credentials);
      const client = new ConvexHttpClient(url, { logger: false });
      const auth = await client.mutation('auth:signInWithUsernamePassword', credentials);
      client.setAuth(auth.tokens.accessToken);
      const workspace = await client.mutation('workspaces:ensurePersonal', {});
      const workspaceId = workspace._id;
      await client.mutation('tasks:apply', { workspaceId, operationId: randomUUID(), command: {
        kind: 'task.create', publicId: randomUUID(), title: 'Révision du site 🧭', description: '現場'.repeat(16_384),
      } });
      const { archive } = await client.query('backups:exportWorkspace', { workspaceId });
      await withEmulator(root, sdk, async (adb, raw) => withPlannerRoute(adb, () =>
        withAndroidFixture(adb, apk, appId, async () => {
          adb('shell', 'input', 'keyevent', 'KEYCODE_WAKEUP');
          adb('shell', 'wm', 'dismiss-keyguard');
          await withForegroundPlanner(adb, async page => {
            dismissFirstBootDialog(adb);
            await page.getByLabel('Username', { exact: true }).fill(credentials.username);
            await page.getByLabel('Password', { exact: true }).fill(credentials.password);
            await page.getByRole('button', { name: 'Sign in', exact: true }).click();
            await page.getByRole('heading', { name: 'Today', exact: true }).waitFor();
            const settings = page.getByRole('link', { name: 'Settings', exact: true });
            if (!await settings.isVisible()) await page.getByRole("button", { name: "More", exact: true }).click();
            await settings.click();
            const section = page.getByRole('region', { name: 'Workspace backup' });
            const button = name => section.getByRole('button', { name, exact: true });
            await section.waitFor();
            const invalidNameRejected = await page.evaluate(async () => {
              try {
                await window.__TAURI_INTERNALS__.invoke('android_save_workspace_document',
                  { filename: 'planning.txt', contents: '{}' });
                return false;
              } catch {
                return true;
              }
            });
            assert.equal(invalidNameRejected, true);
            await button('Export workspace').click();
            try {
              await waitForPicker(adb);
            } catch (error) {
              const status = await section.getByRole('status').allTextContents();
              const downloads = adb('shell', 'ls', '/sdcard/Download').split(/\s+/).filter(name => name.startsWith('klaxon-workspace-'));
              throw new Error(`${error.message}; Settings status ${status.join(' ')}; workspace downloads ${downloads.length}`);
            }
            await cancelDocument(adb);
            await section.getByText('Save canceled.', { exact: true }).waitFor();
            assert.equal(adb('shell', 'ls', '/sdcard/Download').includes('klaxon-workspace-'), false);
            await button('Export workspace').click();
            await saveDocument(adb);
            await section.getByText('Workspace backup saved.', { exact: true }).waitFor();
            await section.getByText('Download details', { exact: true }).click();
            const filename = await section.getByText('Suggested filename', { exact: true }).locator('+ dd').innerText();
            assert.match(filename, /^klaxon-workspace-[\dTZ.-]+\.json$/);
            await button('Save download details').click();
            await cancelDocument(adb);
            await section.getByText('Save canceled.', { exact: true }).waitFor();
            assert.equal(adb('shell', 'ls', '/sdcard/Download').includes('.details.json'), false);
            await button('Save download details').click();
            await saveDocument(adb);
            await section.getByText('Download details saved.', { exact: true }).waitFor();
            const bytes = raw(['exec-out', 'cat', '/sdcard/Download/' + filename]);
            assert.ok(bytes.equals(Buffer.from(archive)), 'Saved file must match the authorized archive byte for byte');
            const details = JSON.parse(raw(['exec-out', 'cat', '/sdcard/Download/' + filename.replace(/\.json$/, '.details.json')]));
            assert.equal(details.format, 'klaxon-workspace-download');
            assert.equal(details.version, 1);
            assert.equal(filename, 'klaxon-workspace-' + details.requestedAt.replaceAll(':', '-') + '.json');
            assert.equal(details.workspacePublicId, workspace.publicId);
            assert.equal(details.filename, filename);
            assert.equal(details.sha256, createHash('sha256').update(bytes).digest('hex'));

            const fileInput = section.getByLabel('Workspace backup file');
            await fileInput.click();
            await cancelDocument(adb);
            assert.equal(await button('Restore as new workspace').count(), 0);
            await fileInput.click();
            await openDocument(adb, filename);
            await button('Restore as new workspace').waitFor();
            // Refresh the independent observer after the emulator's cold boot.
            client.clearAuth();
            const renewed = await client.mutation('auth:refreshSession', { refreshToken: auth.tokens.refreshToken });
            assert.equal(renewed.kind, 'rotated');
            client.setAuth(renewed.tokens.accessToken);
            const owned = () => client.query('workspaces:list', { paginationOpts: { numItems: 10, cursor: null } });
            assert.deepEqual((await owned()).page.map(row => row.publicId), [workspace.publicId]);
            await button('Restore as new workspace').click();
            const openCopy = section.getByRole('link', { name: 'Open restored workspace' });
            await openCopy.waitFor();
            const copyPublicId = new URL(await openCopy.getAttribute('href'), page.url()).searchParams.get('workspace');
            assert.ok(copyPublicId && copyPublicId !== workspace.publicId);
            const copy = await client.query('workspaces:getOwned', { publicId: copyPublicId });
            assert.notEqual(copy._id, workspaceId);
            assert.equal((await owned()).page.length, 2);
            for (const id of [workspaceId, copy._id]) {
              const checked = await client.query('backups:exportWorkspace', { workspaceId: id });
              assert.ok(checked.archive === archive, 'Both original and restored workspaces must match the saved bytes');
            }
            await openCopy.click();
            const restoredTask = page.getByRole('link', { name: 'Révision du site 🧭', exact: true });
            await restoredTask.waitFor();
            assert.equal(new URL(page.url()).searchParams.get('workspace'), copyPublicId);
            await restoredTask.click();
            const description = page.getByRole('region', { name: 'Task details' }).getByLabel('Description / notes');
            assert.ok(await description.inputValue() === '現場'.repeat(16_384), 'Restored task should display the complete saved description');
          });
        })));
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
