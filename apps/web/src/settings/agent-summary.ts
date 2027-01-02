import { makeFunctionReference } from 'convex/server';

export const scopeLabels = {
  'tasks:read': 'Read tasks',
  'tasks:write': 'Write tasks',
  'planning:read': 'Read planning',
  'planning:preview': 'Preview plans',
  'planning:apply': 'Apply plans',
  'reminders:write': 'Write reminders',
  'deadlines:write': 'Change deadlines directly',
  'captures:read': 'Read captures',
  'captures:write': 'Create captures',
  'activity:read': 'Read activity',
  'captains:reply': 'Read and answer Captain questions (requires Read planning)',
  'activity:undo': 'Undo agent task changes',
} as const;
export type Scope = keyof typeof scopeLabels;
export type OAuthPrincipal = { issuer: string; subject: string; clientId: string };
export type Credential = {
  publicId: string;
  label: string;
  scopes: Scope[];
  expiresAt: number;
  revokedAt?: number;
  oauthBindingAvailable?: boolean;
  oauthBound?: boolean;
  oauthCandidate?: OAuthPrincipal;
  lastUsedAt?: number;
  // Present when the grant came from Klaxon's own OAuth sign-in page.
  oauthGrant?: { clientName: string; redirectHost: string; refreshedAt?: number };
};
// Present when Klaxon's built-in OAuth sign-in is enabled on the deployment.
type Pairing = { mcpUrl: string; armedUntil?: number };
export type CredentialPage = { page: Credential[]; isDone: boolean; continueCursor: string; oauthPairing?: Pairing };
export const credentialList = makeFunctionReference<'query',
  { workspaceId: string; paginationOpts: { cursor: string | null; numItems: number } }, CredentialPage>(
  'agentCredentials:list',
);

const timestamp = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
export function lastUsed(at?: number) {
  return at === undefined ? 'Never used' : `Last used ${timestamp.format(at)}`;
}

export function connectionHint(pairing?: Pairing, previous?: Credential) {
  if (previous?.oauthGrant && !pairing) return 'App sign-in is unavailable. Ask your administrator to enable OAuth to reconnect.';
  const setup = pairing && (!previous || previous.oauthGrant) ? 'Connect an app' : 'Create a token';
  return `Under Add an agent, choose ${setup}.`;
}

type Policy = { planApplication: 'automatic' | 'review'; schedule: unknown[] };
type Summary = { text: string; hint?: string };

function planningAccess(scopes: Scope[], policy?: Policy): Summary {
  const read = scopes.includes('planning:read');
  const preview = scopes.includes('planning:preview');
  const apply = scopes.includes('planning:apply');
  if (!read) {
    const text = preview || apply ? 'No planning context' : 'No planning access';
    return { text, hint: 'To let Dot check your day, reconnect with Read planning.' };
  }
  if (!preview) {
    const text = apply ? 'No plan previews' : scopes.every(scope => scope.endsWith(':read')) ? 'Read only' : 'Read-only planning';
    return { text, hint: 'Ask Dot to check your day. For plan proposals, reconnect with Preview plans.' };
  }
  if (!policy) return { text: 'Can preview plans', hint: 'Check the planning policy before applying plans.' };
  if (policy.planApplication === 'review') return { text: 'Plans need approval', hint: 'Ask for a preview and review it in Dot.' };
  if (!apply) return { text: 'Can preview plans', hint: 'Require owner approval to review previews, or grant Apply plans for automatic changes.' };
  return { text: policy.schedule.length ? 'Can apply plans in allowed hours' : 'Can apply plans any time',
    hint: 'Ask Dot to plan your day, then check the day plan.' };
}

/** Summarize only live grants. Permissions on separate credentials never combine. */
export function agentSummary(credentials: CredentialPage | undefined, policy: Policy | undefined, now: number): Summary | undefined {
  if (!credentials) return undefined;
  if (!credentials.isDone) return { text: 'More agents to check', hint: 'Check each connection under Agents with access.' };
  const current = credentials.page.filter(row => row.revokedAt === undefined);
  const live = current.filter(row => row.expiresAt > now);
  if (!live.length) {
    return { text: current.length ? 'Access expired · Reconnect' : 'No agents connected',
      hint: connectionHint(credentials.oauthPairing, current.length === 1 ? current[0] : undefined) };
  }
  const access = live.map(row => planningAccess(row.scopes, policy));
  const same = access.every(item => item.text === access[0].text);
  const { text, hint } = same ? access[0] : { text: 'Permissions vary', hint: 'Check each connection under Agents with access.' };
  const uses = live.flatMap(row => row.lastUsedAt === undefined ? [] : [row.lastUsedAt]);
  const latest = uses.length ? Math.max(...uses) : undefined;
  return { text: `${live.length} ${live.length === 1 ? 'agent' : 'agents'} · ${text} · ${lastUsed(latest)}`, hint };
}
