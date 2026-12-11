/**
 * Settings is a list of sections; a phone opens one page at a time.
 * Another screen (Dot's "What Dot may do on its own") asks for a page here; Settings opens it once it is on screen.
 */
export type SettingsPage = 'general' | 'connections' | 'agents' | 'workspaces' | 'backup' | 'alerts' | 'tags';

export const settingsPage = $state<{ request?: SettingsPage }>({});
