export type NativePlatform = 'windows' | 'linux' | 'android';
type Settings = { origin: string; platform: NativePlatform; userId?: string; androidLoopback: boolean; interactiveSignIn?: boolean };
type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

const nativeWindow = window as Window & {
  __KLAXON_NATIVE_DEVELOPMENT__?: Settings;
  __KLAXON_WAYBAR__?: boolean;
  __KLAXON_NATIVE_OWNER_SESSION__?: { origin: string; platform: string };
  __TAURI_INTERNALS__?: {
    invoke: Invoke;
    metadata?: { currentWindow?: { label: string }; currentWebview?: { label: string } };
  };
};

const expectedOrigin = import.meta.env.KLAXON_NATIVE_ORIGIN as string | null;
const settings = nativeWindow.__KLAXON_NATIVE_DEVELOPMENT__;
const pinnedPlatform = import.meta.env.MODE === 'native-development-pinned' ? 'windows'
  : import.meta.env.MODE === 'native-android-development-pinned' ? 'android' : undefined;
export const nativeDevelopment = expectedOrigin && settings
  && location.origin === 'http://tauri.localhost'
  && settings.origin === expectedOrigin
  && (settings.platform === 'windows' || settings.platform === 'android')
  && (pinnedPlatform
    ? settings.platform === pinnedPlatform && settings.androidLoopback === false && settings.interactiveSignIn === true && settings.userId === undefined
    : settings.androidLoopback === (settings.platform === 'android'))
  && typeof nativeWindow.__TAURI_INTERNALS__?.invoke === 'function'
  ? Object.freeze({ ...settings, origin: expectedOrigin })
  : undefined;

const ownerMarker = nativeWindow.__KLAXON_NATIVE_OWNER_SESSION__;
const ownerOrigin = import.meta.env.KLAXON_PLANNER_ORIGIN as string | null;
const ownerPlatform = import.meta.env.KLAXON_OWNER_PLATFORM as NativePlatform | null;
const internals = nativeWindow.__TAURI_INTERNALS__;
// WebKit can report a null origin for tauri://. Check the packaged URL itself, including any port and credentials.
export function packagedPage(url = new URL(location.href)) {
  if (url.username || url.password || (url.pathname !== '/' && url.pathname !== '/index.html')) return false;
  return ownerPlatform === 'linux'
    ? url.protocol === 'tauri:' && url.host === 'localhost'
    : url.protocol === 'http:' && url.host === 'tauri.localhost';
}

export const nativeOwner = ownerPlatform && ownerOrigin
  && window.top === window && packagedPage()
  && ownerMarker?.origin === ownerOrigin && ownerMarker.platform === ownerPlatform
  && Object.isFrozen(ownerMarker) && Reflect.ownKeys(ownerMarker).length === 2
  && Object.hasOwn(ownerMarker, 'origin') && Object.hasOwn(ownerMarker, 'platform')
  && typeof internals?.invoke === 'function' && internals.metadata?.currentWindow?.label === 'main'
  && internals.metadata.currentWebview?.label === 'main'
  ? Object.freeze({ origin: ownerOrigin, platform: ownerPlatform, androidLoopback: false, interactiveSignIn: true })
  : undefined;
export const nativeSession: Settings | undefined = nativeOwner ?? nativeDevelopment;
export const nativeServerLabel = nativeOwner?.origin ?? (pinnedPlatform ? expectedOrigin : 'the local Klaxon server');

export const waybarEnabled = nativeOwner?.platform === 'linux' && nativeWindow.__KLAXON_WAYBAR__ === true;
export const plannerUpdates = nativeOwner && import.meta.env.KLAXON_NATIVE_STORAGE_SCOPE === nativeOwner.origin
  ? nativeOwner.platform : undefined;

const ownerCommands = nativeOwner
  ? [`${ownerPlatform}_sign_in`, `${ownerPlatform}_session_owner`, 'local_resume', 'local_access', 'local_revoke',
    `${ownerPlatform}_open_obsidian_note`,
    `${ownerPlatform}_pending_capture_read`, `${ownerPlatform}_pending_capture_save`, `${ownerPlatform}_pending_capture_clear`,
    'legacy_backup_begin', 'legacy_backup_chunk', 'legacy_backup_convert',
    // Outside https:// links open in the system browser (src/external-links.ts).
    'open_external'] : [];
if (nativeOwner?.platform === 'windows' || nativeOwner?.platform === 'linux') {
  ownerCommands.push('t3_thread_status', 't3_resumed', 't3_captains', 't3_assignment_target', 't3_assign', 't3_answer_captain', `${ownerPlatform}_capture_ready`, `${ownerPlatform}_take_task_link`, `${ownerPlatform}_window`);
}
if (waybarEnabled) ownerCommands.push('linux_waybar');
if (nativeOwner?.platform === 'android') ownerCommands.push('take_android_share', 'take_android_task_link', 'android_save_workspace_document');
if (plannerUpdates) ownerCommands.push('planner_check_update', 'planner_download_update', 'planner_install_update');
if (plannerUpdates === 'linux') ownerCommands.push('linux_show_download');
// Reminder alerts: the planner's side of the native schedule (src/alerts).
if (nativeOwner) ownerCommands.push(`${ownerPlatform}_alerts`);

export function nativeInvoke<T>(command: string, args?: Record<string, unknown>) {
  if (!internals || !(nativeDevelopment || (nativeOwner && ownerCommands.includes(command)))) {
    throw new Error('Native session unavailable');
  }
  return internals.invoke<T>(command, args);
}
