/**
 * Phone Settings is a short list that opens one page at a time.
 * Another screen (Dot's "What Dot may do on its own") asks for a page here; Settings opens it once it is on screen.
 */
export type SettingsPage = 'connections' | 'autonomy' | 'agents' | 'workspaces' | 'backup' | 'import' | 'alerts' | 'tags';

export const settingsPage = $state<{ request?: SettingsPage }>({});
