import type { ConvexClient } from 'convex/browser';
import { localDate, queries } from '../overview/queries';
import { watchQuery } from '../watch-query';

/** Keep open editors on the workspace day, including after the device wakes. */
export function workspaceDates(scope: () => { client: ConvexClient; workspaceId: string }) {
  let timezone = $state('');
  let now = $state(Date.now());
  let failed = $state(false);
  let attempt = $state(0);
  const today = $derived(timezone ? localDate(now, timezone) : '');

  $effect(() => {
    const { client, workspaceId } = scope();
    void attempt;
    timezone = '';
    failed = false;
    return watchQuery(client, queries.preferences, { workspaceId }, value => {
      timezone = value.timezone;
      failed = false;
    }, () => {
      timezone = '';
      failed = true;
    }, { showCached: true });
  });

  $effect(() => {
    const refresh = () => { now = Date.now(); };
    const timer = setInterval(refresh, 30_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  });

  return {
    get timezone() { return timezone; },
    get today() { return today; },
    get failed() { return failed; },
    retry() { attempt++; },
  };
}
