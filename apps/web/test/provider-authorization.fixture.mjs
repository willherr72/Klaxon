import assert from 'node:assert/strict';

export async function configureProviderFixture(url, adminKey, variables) {
  assert.equal(new URL(url).hostname, '127.0.0.1');
  const changes = Object.entries(variables).map(([name, value]) => ({ name, value }));
  const response = await fetch(url + '/api/update_environment_variables', { method: 'POST', redirect: 'error',
    headers: { Authorization: 'Convex ' + adminKey, 'Content-Type': 'application/json' }, body: JSON.stringify({ changes }) });
  assert.ok(response.ok, 'configure disposable provider fixture');
}

/** Saves consent from the Connections list, then opens the new connection's page, where its sign-in controls are. */
export async function saveProviderConsent(panel, provider, accountId, resourceLabel, resourceId) {
  await panel.getByRole('button', { name: 'Connect another way', exact: true }).click();
  const form = panel.getByRole('region', { name: 'Connection consent', exact: true });
  await form.getByLabel('Provider', { exact: true }).selectOption(provider);
  await form.getByLabel('Account ID', { exact: true }).fill(accountId);
  await form.getByLabel(resourceLabel, { exact: true }).fill(resourceId);
  await form.getByRole('button', { name: 'Review consent', exact: true }).click();
  await panel.getByRole('button', { name: 'Save consent', exact: true }).click();
  return openPendingConnection(panel, provider);
}

/** Opens the connection that is waiting for its provider sign-in and returns the panel showing it. */
export async function openPendingConnection(panel, provider) {
  await panel.locator(`ul:not([aria-label="Disconnected"]) [data-connection="${provider}"]`).filter({ hasText: 'Needs you to sign in' }).click();
  await panel.locator('.conn-head .ks-pill').filter({ hasText: /^Needs you to sign in$/ }).waitFor();
  return panel;
}

export async function openProviderConsent(page, row, buttonName) {
  const launch = row.getByRole('button', { name: buttonName, exact: true });
  await launch.waitFor();
  const [provider] = await Promise.all([page.context().waitForEvent('page', { timeout: 10_000 }), launch.click()]);
  provider.setDefaultTimeout(10_000);
  const approve = provider.getByRole('button', { name: 'Approve synthetic read' });
  await approve.waitFor();
  return { saved: row, provider, approve };
}

export async function recordCallbacks(context, redirect, providerName) {
  assert.equal(new URL(redirect).hostname, '127.0.0.1');
  const responses = [];
  await context.route(redirect + '?*', async route => {
    const result = await fetch(route.request().url(), { redirect: 'error', signal: AbortSignal.timeout(10_000) });
    const body = await result.text();
    responses.push({ status: result.status, fromCallback: body.startsWith(providerName + ' sign-in ') });
    await route.fulfill({ status: result.status, headers: Object.fromEntries(result.headers), body });
  });
  return responses;
}
