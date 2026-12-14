import { getContext, onDestroy, setContext } from 'svelte';
import { SvelteSet } from 'svelte/reactivity';

type Check = () => boolean;
const context = Symbol('settings install guard');

// Some fields survive switching Settings sections but aren't part of the planner's recoverable drafts.
// Ask their owners only whether there is work to lose, without collecting any field values.
export function createInstallGuard() {
  const checks = new SvelteSet<Check>();
  setContext(context, checks);
  return () => Array.from(checks).some(check => check());
}

export function blockInstallWhile(check: Check) {
  const checks = getContext<SvelteSet<Check> | undefined>(context);
  if (!checks) return;
  checks.add(check);
  onDestroy(() => checks.delete(check));
}
