import type { ConvexClient } from 'convex/browser';
import { canSend, claim, confirm, createDispatcher, queue, type Queue, type Route, type Target } from './automatic-assignment';
import { nativeInvoke } from './native-development';
import { t3ThreadUrl } from './task-detail/t3-thread';

type Settings = { route: Route; enabled: boolean };

function saved(key: string): Settings | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null');
    const route = value?.route;
    if (typeof route?.url === 'string' && t3ThreadUrl(route.url) === route.url &&
      typeof route.projectId === 'string' && typeof route.guidance === 'string' &&
      typeof route.target?.binding === 'string' && typeof route.target.title === 'string' &&
      typeof route.target.runtimeMode === 'string' &&
      (route.captainQuestions === undefined || (route.target.captain === true && typeof route.captainQuestions === 'boolean')) &&
      (route.target.captain === undefined || typeof route.target.captain === 'boolean') && typeof value.enabled === 'boolean') return value;
  } catch { /* Missing or damaged settings never enable a worker. */ }
}

export class AssignmentDesk {
  settings = $state.raw<Settings>();
  current = $state.raw<Queue>();
  notice = $state('');
  error = $state('');
  private key: string;
  private client: ConvexClient;
  private workspaceId: string;

  constructor(client: ConvexClient, workspaceId: string, scope: string) {
    this.client = client;
    this.workspaceId = workspaceId;
    this.key = 'klaxon.assignment.v1.' + scope;
    this.settings = saved(this.key);
  }

  save(route: Route, enabled: boolean) {
    const settings = { route, enabled };
    this.error = '';
    try {
      localStorage.setItem(this.key, JSON.stringify(settings));
      this.settings = settings;
    } catch {
      if (!enabled) {
        this.settings = settings;
        try { localStorage.removeItem(this.key); } catch { /* Storage unavailable. */ }
      }
      this.error = enabled ? 'Could not save the route. Assignment is off.'
        : 'Paused for this session. Check this setting after restarting Klaxon.';
    }
  }

  async preview(projectId: string, url: string, guidance: string) {
    const target = await nativeInvoke<Target>('t3_assignment_target', { url });
    const result = await this.client.query(queue, { workspaceId: this.workspaceId, projectId, url, tick: Date.now() });
    return { route: { projectId, url, guidance, target }, result };
  }

  // Owned by the desktop session. Navigating away from Dot or closing the
  // window to the tray keeps the same worker and query alive.
  connect() {
    const settings = this.settings;
    if (!settings?.enabled) return;
    const { client, workspaceId } = this;
    const { route } = settings;
    const { projectId, url } = route;
    const scope = { workspaceId, projectId, url };
    const worker = createDispatcher(route, {
      inspect: () => nativeInvoke('t3_assignment_target', { url }),
      claim: key => client.mutation(claim, { ...scope, key, operationId: crypto.randomUUID() }),
      canSend: (publicId, key) => client.query(canSend, { ...scope, publicId, key }),
      send: message => nativeInvoke('t3_assign', { url, binding: route.target.binding, message }),
      confirm: (publicId, runKey) => client.mutation(confirm, { workspaceId, publicId, runKey,
        ...(route.target.captain && route.captainQuestions && { captainQuestions: true as const }) }),
      notice: text => { this.notice = text; },
    });
    let unsubscribe: (() => void) | undefined;
    let boundary: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const subscribe = () => {
      unsubscribe?.();
      unsubscribe = client.onUpdate(queue, { ...scope, tick: Date.now() }, value => {
        if (stopped) return;
        this.current = value;
        clearTimeout(boundary);
        if (value.wakeAt) boundary = setTimeout(subscribe, Math.max(60_000, value.wakeAt - Date.now() + 1000));
        void worker.update(value);
      }, () => {
        if (stopped) return;
        worker.stop();
        clearTimeout(boundary);
        this.notice = 'Queue unavailable. Pause and preview again to reconnect.';
      });
    };
    subscribe();
    return () => {
      stopped = true;
      worker.stop();
      unsubscribe?.();
      clearTimeout(boundary);
      this.current = undefined;
      this.notice = '';
    };
  }
}
