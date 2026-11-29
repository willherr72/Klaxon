import noteReference from './note-reference.cjs';

type Grant = Readonly<{ origin: string; workspacePublicId: string; secretName: string; allowStatusChanges: boolean; allowCapture: boolean }>;
type State = 'disconnected' | 'idle' | 'loading' | 'ready' | 'offline' | 'limited' | 'error' | 'denied' | 'missing';
type TaskRow = { label: string; publicId?: string; status?: string; revision?: number };
type Snapshot = { state: State; rows: TaskRow[]; day?: string; refreshedAt?: number; partial?: boolean };
type View = 'today' | 'upcoming' | `project:${string}`;
type Query = { snapshot: Snapshot; listeners: Map<() => void, () => boolean>; controller?: AbortController; pending?: Promise<void> };
type TaskRequest = { url: string; method: string; headers: Record<string, string>; body: string; signal: AbortSignal };
type TaskResponse = { status: number; readonly json?: unknown };
type StatusAction = 'complete' | 'reopen';
type Attempt = { view: View; action: StatusAction; body: string; row: TaskRow; workspace: string };
type Feedback = { kind: 'sending' | 'ambiguous' | 'success' | 'conflict' | 'rejected'; text: string };
type CaptureDraft = Readonly<{ title: string; vaultAlias: string; notePath: string }>;
type CaptureAttempt = { draft: CaptureDraft; publicId: string; body: string };
const maxPages = 4;
const pageSize = 50;

export async function browserRequest({ url, ...request }: TaskRequest): Promise<TaskResponse> {
  const response = await fetch(url, {
    ...request, mode: 'cors', redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
  });
  return { status: response.status, json: await response.json().catch(() => null) };
}

export function connection(rawOrigin: string, workspacePublicId: string, secretName: string, allowStatusChanges = false,
  allowCapture = false): Grant {
  const url = new URL(rawOrigin);
  if (url.protocol !== 'https:' || ![url.origin, url.origin + '/'].includes(rawOrigin) ||
      !workspacePublicId || workspacePublicId.length > 128 || /[\s\x00-\x1f\x7f]/u.test(workspacePublicId) || !secretName) {
    throw Error('Enter a bare HTTPS origin, workspace public ID and a Keychain entry.');
  }
  return Object.freeze({ origin: url.origin, workspacePublicId, secretName, allowStatusChanges: allowStatusChanges === true,
    allowCapture: allowCapture === true });
}

export function validCaptureDraft({ title, vaultAlias, notePath }: CaptureDraft) {
  return !!title.trim() && title.length <= 512 && !!noteReference.formatObsidianNote(vaultAlias, notePath);
}

function dateKey(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-');
}

function localDay(date: Date, offset: number) {
  return dateKey(new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset));
}

export function dayWindow(date: Date, view: 'today' | 'upcoming' = 'today') {
  const upcoming = view === 'upcoming';
  return { kind: 'planned', from: localDay(date, upcoming ? 1 : 0), until: localDay(date, upcoming ? 8 : 1) };
}

export function upcomingRange(date: Date) {
  return localDay(date, 1) + ' through ' + localDay(date, 7);
}

export function projectView(publicId: string): View {
  if (!publicId || publicId.length > 128 || /[\s\x00-\x1f\x7f]/u.test(publicId)) throw Error('Invalid project public ID');
  return `project:${publicId}`;
}

function errorCode(input: unknown) {
  if (input && typeof input === 'object' && 'error' in input && input.error && typeof input.error === 'object' &&
      'code' in input.error && typeof input.error.code === 'string') return input.error.code;
}

function taskPage(input: unknown, view: View) {
  if (!input || typeof input !== 'object' || !('items' in input) || !Array.isArray(input.items) ||
      input.items.length > pageSize || !('nextCursor' in input) ||
      !(input.nextCursor === null || typeof input.nextCursor === 'string' && input.nextCursor.length > 0 &&
        input.nextCursor.length <= 4096 && new TextEncoder().encode(input.nextCursor).length <= 4096)) {
    throw Error('Invalid page');
  }
  const rows = input.items.map((task: unknown) => {
    if (!task || typeof task !== 'object' || !('title' in task) || typeof task.title !== 'string' || task.title.length > 512) {
      throw Error('Invalid row');
    }
    const showDate = view === 'upcoming' && 'plannedDate' in task && typeof task.plannedDate === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(task.plannedDate);
    return { publicId: 'publicId' in task && typeof task.publicId === 'string' && task.publicId.length <= 128 &&
        !/[\s\x00-\x1f\x7f]/u.test(task.publicId) ? task.publicId : undefined,
      revision: 'revision' in task && typeof task.revision === 'number' && Number.isSafeInteger(task.revision) && task.revision > 0 ?
        task.revision : undefined,
      status: 'archivedAt' in task && task.archivedAt != null ? 'archived' :
        'status' in task && typeof task.status === 'string' ? task.status : undefined,
      label: showDate ? task.plannedDate + ' · ' + task.title : task.title };
  });
  return { rows, nextCursor: input.nextCursor };
}

export class TodaySession {
  private grant?: Grant;
  private approvedKey?: Promise<string | null>;
  private readRetryAt = 0;
  private defaultState: State = 'disconnected';
  private views = new Map<View, Query>();
  private connectionListeners = new Set<() => void>();
  private writeListeners = new Set<() => void>();
  private attempt?: Attempt;
  private writeController?: AbortController;
  private writesAllowed = false;
  private captureAttempt?: CaptureAttempt;
  private captureController?: AbortController;
  private captureAllowed = false;
  captureFeedback?: Feedback;
  private superseded = new WeakSet<TaskRow>();
  writeFeedback?: Feedback;
  private readonly readSecret: (name: string) => string | null;
  private readonly request: (input: TaskRequest) => Promise<TaskResponse>;
  private readonly now: () => Date;

  constructor(readSecret: (name: string) => string | null, request: (input: TaskRequest) => Promise<TaskResponse>,
    now: () => Date = () => new Date()) {
    this.readSecret = readSecret;
    this.request = request;
    this.now = now;
  }

  get connected() { return this.grant !== undefined; }
  get snapshot() { return this.snapshotFor('today'); }
  get connectionState() { return this.defaultState; }
  get mountedViews() { return [...this.views].filter(([, query]) => query.listeners.size).map(([view]) => view); }
  get visibleViews() {
    return [...this.views].filter(([, query]) => [...query.listeners.values()].some(visible => visible())).map(([view]) => view);
  }

  private query(view: View): Query {
    let query = this.views.get(view);
    if (!query) {
      query = { snapshot: { state: this.defaultState, rows: [] }, listeners: new Map() };
      this.views.set(view, query);
    }
    return query;
  }

  snapshotFor(view: View) { return this.query(view).snapshot; }

  subscribeConnection(listener: () => void) {
    this.connectionListeners.add(listener);
    return () => { this.connectionListeners.delete(listener); };
  }

  subscribeWrites(listener: () => void) {
    this.writeListeners.add(listener);
    return () => { this.writeListeners.delete(listener); };
  }

  private notifyWrites() {
    for (const listener of this.writeListeners) listener();
  }

  subscribe(listener: () => void, view: View = 'today', isVisible = () => true) {
    const query = this.query(view);
    query.listeners.set(listener, isVisible);
    return () => {
      query.listeners.delete(listener);
      if (!query.listeners.size && this.views.get(view) === query) {
        query.controller?.abort();
        query.controller = undefined;
        this.views.delete(view);
      }
    };
  }

  private set(query: Query, snapshot: Snapshot) {
    let retired = false;
    if (this.writesAllowed && snapshot.state === 'ready') {
      const incoming = new Map(snapshot.rows.map(row => [row.publicId, row]));
      for (const current of this.views.values()) {
        for (const prior of current.snapshot.rows) {
          const next = incoming.get(prior.publicId);
          if (!prior.publicId || !prior.revision || !next?.revision || next.revision === prior.revision) continue;
          this.superseded.add(next.revision > prior.revision ? prior : next);
          retired = true;
        }
      }
    }
    query.snapshot = snapshot;
    for (const listener of query.listeners.keys()) listener();
    if (retired) this.notifyWrites();
  }

  private resetViews(state: State) {
    this.readRetryAt = 0;
    this.writeController?.abort();
    this.writeController = undefined;
    this.attempt = undefined;
    this.writeFeedback = undefined;
    this.writesAllowed = this.grant?.allowStatusChanges === true;
    this.captureController?.abort();
    this.captureController = undefined;
    this.captureAttempt = undefined;
    this.captureFeedback = undefined;
    this.captureAllowed = this.grant?.allowCapture === true;
    this.superseded = new WeakSet();
    this.defaultState = state;
    for (const [view, query] of this.views) {
      query.controller?.abort();
      query.controller = undefined;
      query.pending = undefined;
      this.set(query, { state, rows: [] });
      if (!query.listeners.size) this.views.delete(view);
    }
    for (const listener of this.connectionListeners) listener();
    this.notifyWrites();
  }

  private async selectedKey(name: string) {
    try {
      const secret = this.readSecret(name);
      if (!secret || !/^klx_[a-f0-9]{64}$/.test(secret)) return null;
      const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
      const fingerprint = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
      return { secret, fingerprint };
    } catch {
      return null;
    }
  }

  connect(grant: Grant) {
    if (this.attempt || this.captureAttempt) return false;
    this.grant = grant;
    this.approvedKey = this.selectedKey(grant.secretName).then(key => key?.fingerprint ?? null);
    this.resetViews('idle');
    return true;
  }

  disconnect(state: 'disconnected' | 'denied' = 'disconnected') {
    this.grant = undefined;
    this.approvedKey = undefined;
    this.resetViews(state);
  }

  statusAction(view: View, row: TaskRow): StatusAction | undefined {
    if (!this.writesAllowed || this.attempt || this.writeController || globalThis.navigator?.onLine === false ||
        !row?.publicId || !row.revision || this.superseded.has(row)) return;
    const snapshot = this.views.get(view)?.snapshot;
    const now = this.now();
    if (snapshot?.state !== 'ready' || snapshot.refreshedAt === undefined || now.getTime() - snapshot.refreshedAt >= 300_000 ||
        (!view.startsWith('project:') && snapshot.day !== dateKey(now)) || !snapshot.rows.includes(row)) return;
    if (row.status === 'done') return 'reopen';
    if (['inbox', 'ready', 'in_progress', 'waiting'].includes(row.status ?? '')) return 'complete';
  }

  async changeStatus(view: View, row: TaskRow) {
    const action = this.statusAction(view, row);
    if (!action || !this.grant) return;
    const workspace = this.grant.workspacePublicId;
    const body = JSON.stringify({ workspacePublicId: workspace, publicId: row.publicId, expectedRevision: row.revision,
      operationId: crypto.randomUUID(), reason: action === 'complete' ? 'Marked complete in Obsidian' : 'Reopened in Obsidian' });
    this.attempt = { view, row, action, body, workspace };
    await this.sendStatus(this.attempt);
  }

  get canRetryStatus() {
    return !!this.attempt && this.writesAllowed && this.writeFeedback?.kind === 'ambiguous' && globalThis.navigator?.onLine !== false;
  }

  offline() {
    if (!this.connected) return;
    this.writeController?.abort();
    this.captureController?.abort();
    for (const query of this.views.values()) {
      query.controller?.abort();
      query.pending = undefined;
      query.controller = undefined;
      this.set(query, { ...query.snapshot, state: 'offline' });
    }
    this.notifyWrites();
  }

  get canCapture() { return this.captureAllowed; }
  get pendingCapture() { return this.captureAttempt?.draft; }

  async captureSelection({ title, vaultAlias, notePath }: CaptureDraft) {
    const grant = this.grant;
    if (!grant || !this.captureAllowed || this.captureAttempt || globalThis.navigator?.onLine === false) return;
    const draft = Object.freeze({ title: title.trim(), vaultAlias: vaultAlias.trim(), notePath });
    if (!validCaptureDraft(draft)) return;
    const publicId = crypto.randomUUID();
    const body = JSON.stringify({ workspacePublicId: grant.workspacePublicId, publicId, operationId: crypto.randomUUID(), ...draft });
    this.captureAttempt = { draft, publicId, body };
    await this.sendCapture(grant, this.captureAttempt);
  }

  async retryCapture() {
    if (this.grant && this.captureAllowed && this.captureAttempt && this.captureFeedback?.kind === 'ambiguous' &&
        globalThis.navigator?.onLine !== false) await this.sendCapture(this.grant, this.captureAttempt);
  }

  private async sendCapture(grant: Grant, attempt: CaptureAttempt) {
    const retry = this.captureFeedback?.kind === 'ambiguous';
    const controller = new AbortController();
    this.captureController = controller;
    const timeout = setTimeout(() => controller.abort(), 30_000);
    this.captureFeedback = { kind: 'sending', text: 'Sending to Klaxon…' };
    this.notifyWrites();
    try {
      const [approvedKey, key] = await Promise.all([this.approvedKey, this.selectedKey(grant.secretName)]);
      if (this.captureAttempt !== attempt) return;
      if (!key || key.fingerprint !== approvedKey) { this.disconnect('denied'); return; }
      controller.signal.throwIfAborted();
      const response = await this.request({ url: grant.origin + '/api/v1/obsidian/capture', method: 'POST',
        headers: { Authorization: 'Bearer ' + key.secret, 'Content-Type': 'application/json' },
        body: attempt.body, signal: controller.signal });
      if (this.captureAttempt !== attempt) return;
      controller.signal.throwIfAborted();
      const data = response.json;
      const code = errorCode(data);
      if (response.status === 401 || response.status === 404 && code === 'NOT_FOUND') {
        this.disconnect('denied');
        return;
      }
      if ([200, 201].includes(response.status) && data && typeof data === 'object' &&
          'publicId' in data && data.publicId === attempt.publicId &&
          'workspacePublicId' in data && data.workspacePublicId === grant.workspacePublicId &&
          'revision' in data && data.revision === 1 && 'activityEventPublicId' in data &&
          typeof data.activityEventPublicId === 'string' && data.activityEventPublicId) {
        this.captureFeedback = { kind: 'success', text: 'Task created in Klaxon.' };
      } else if (!retry && response.status >= 400 && response.status < 500 && code) {
        if (response.status === 403 && code === 'FORBIDDEN') this.captureAllowed = false;
        this.captureFeedback = { kind: 'rejected', text: this.captureAllowed ?
          'Klaxon declined the capture. Review the details before trying again.' :
          'This credential cannot create tasks. Read access continues.' };
      } else {
        throw Error('Unconfirmed capture');
      }
      this.captureAttempt = undefined;
    } catch {
      if (this.captureAttempt !== attempt) return;
      this.captureFeedback = { kind: 'ambiguous', text: 'Klaxon did not confirm the task. Retry sends the original request.' };
    } finally {
      clearTimeout(timeout);
      if (this.captureController === controller) {
        this.captureController = undefined;
        this.notifyWrites();
      }
    }
  }

  async retryStatus() {
    if (this.canRetryStatus && this.attempt) await this.sendStatus(this.attempt);
  }

  private async refreshAfterStatus(view: View) {
    const reads: Promise<void>[] = [];
    const visible = new Set(this.visibleViews);
    for (const [key, query] of this.views) {
      query.controller?.abort();
      query.controller = undefined;
      query.pending = undefined;
      if (visible.has(key) || (key === view && !query.listeners.size)) reads.push(this.refresh(key));
      else if (query.listeners.size) this.set(query, { state: 'idle', rows: [] });
      else this.views.delete(key);
    }
    await Promise.all(reads);
  }

  private async sendStatus(attempt: Attempt) {
    const grant = this.grant;
    if (!grant || this.writeController) return;
    const retry = this.writeFeedback?.kind === 'ambiguous';
    const controller = new AbortController();
    this.writeController = controller;
    const timeout = setTimeout(() => controller.abort(), 30_000);
    this.writeFeedback = { kind: 'sending', text: 'Saving the change to “' + attempt.row.label + '”…' };
    this.notifyWrites();
    try {
      const [approvedKey, key] = await Promise.all([this.approvedKey, this.selectedKey(grant.secretName)]);
      if (this.attempt !== attempt) return;
      if (!key || key.fingerprint !== approvedKey) { this.disconnect('denied'); return; }
      const response = await this.request({ url: grant.origin + '/api/v1/tasks/' + attempt.action, method: 'POST',
        headers: { Authorization: 'Bearer ' + key.secret, 'Content-Type': 'application/json' },
        body: attempt.body, signal: controller.signal });
      if (this.attempt !== attempt) return;
      const data = response.json;
      const code = errorCode(data);
      if (response.status === 401 || (response.status === 404 && code !== 'NOT_FOUND')) {
        this.disconnect('denied');
        return;
      }
      if (response.status === 200 && data && typeof data === 'object' &&
          'workspacePublicId' in data && data.workspacePublicId === attempt.workspace &&
          'publicId' in data && data.publicId === attempt.row.publicId &&
          'revision' in data && data.revision === attempt.row.revision! + 1 &&
          'activityEventPublicId' in data && typeof data.activityEventPublicId === 'string' && data.activityEventPublicId) {
        this.writeFeedback = { kind: 'success', text: attempt.action === 'complete' ? 'Task completed.' : 'Task reopened.' };
      } else if (response.status === 409 && code === 'REVISION_CONFLICT') {
        this.writeFeedback = { kind: 'conflict', text: 'The task changed. Review the refreshed task before choosing another change.' };
      } else if (response.status === 403 && code === 'FORBIDDEN') {
        this.writesAllowed = false;
        if (retry) throw Error('Retry denied');
        this.writeFeedback = { kind: 'rejected', text: 'This credential cannot change task status. Read access continues.' };
      } else if (!retry && response.status === 403 && code?.startsWith('AUTONOMY_')) {
        this.writeFeedback = { kind: 'rejected', text: 'Workspace policy declined the task status change. Read access continues.' };
      } else if (!retry && response.status >= 400 && response.status < 500 && code) {
        this.writeFeedback = { kind: 'rejected', text: 'Klaxon declined the change. Review the task before trying again.' };
      } else {
        throw Error('Unconfirmed write');
      }
      this.attempt = undefined;
      await this.refreshAfterStatus(attempt.view);
    } catch {
      if (this.attempt !== attempt) return;
      this.writeFeedback = { kind: 'ambiguous', text: 'The change could not be confirmed for “' + attempt.row.label +
        '” (' + attempt.action + '). ' + (this.writesAllowed ? 'Retry sends the original request.' : 'This credential cannot retry it.') };
    } finally {
      clearTimeout(timeout);
      if (this.writeController === controller) {
        this.writeController = undefined;
        this.notifyWrites();
      }
    }
  }

  refresh(view: View = 'today'): Promise<void> {
    if (!this.grant) return Promise.resolve();
    const query = this.query(view);
    if (query.pending) return query.pending;
    const controller = new AbortController();
    query.controller = controller;
    const timeout = setTimeout(() => controller.abort(), 30_000);
    const run = this.load(this.grant, view, query, controller).finally(() => {
      clearTimeout(timeout);
      if (query.controller === controller) {
        query.pending = undefined;
        query.controller = undefined;
      }
    });
    if (query.controller === controller) query.pending = run;
    return run;
  }

  private async load(grant: Grant, view: View, query: Query, controller: AbortController) {
    const started = this.now();
    const day = dateKey(started);
    const project = view !== 'today' && view !== 'upcoming';
    const filter = project ? { kind: 'project', projectPublicId: view.slice('project:'.length) } : dayWindow(started, view);
    const previous = project || query.snapshot.day === day ? query.snapshot : { rows: [], day };
    if (started.getTime() >= this.readRetryAt) this.set(query, { ...previous, state: 'loading' });
    const rows: TaskRow[] = [];
    const taskIds = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    try {
      const approvedKey = await this.approvedKey;
      do {
        if (query.controller !== controller) return;
        const key = await this.selectedKey(grant.secretName);
        if (query.controller !== controller) return;
        if (!key || key.fingerprint !== approvedKey) {
          this.disconnect('denied');
          return;
        }
        if (this.now().getTime() < this.readRetryAt) {
          this.set(query, { ...previous, state: 'limited' });
          return;
        }
        let response: TaskResponse;
        try {
          response = await this.request({
            url: grant.origin + '/api/v1/tasks/list', method: 'POST', signal: controller.signal,
            headers: { Authorization: 'Bearer ' + key.secret, 'Content-Type': 'application/json' },
            body: JSON.stringify({ workspacePublicId: grant.workspacePublicId, filter, limit: pageSize, cursor: cursor ?? undefined }),
          });
        } catch {
          if (query.controller === controller) this.set(query, { ...previous, state: 'offline' });
          return;
        }
        if (query.controller !== controller) return;
        if (response.status === 404 && project && errorCode(response.json) === 'NOT_FOUND') {
          this.set(query, { state: 'missing', rows: [] });
          return;
        }
        if ([401, 403, 404].includes(response.status)) {
          this.disconnect('denied');
          return;
        }
        if (response.status === 429) {
          this.readRetryAt = this.now().getTime() + 60_000;
          this.set(query, { ...previous, state: 'limited' });
          return;
        }
        if (response.status !== 200) throw Error('Request rejected');
        const page = taskPage(response.json, view);
        pages++;
        for (const row of page.rows) {
          if (row.publicId && taskIds.has(row.publicId)) continue;
          if (row.publicId) taskIds.add(row.publicId);
          rows.push(row);
        }
        cursor = page.nextCursor;
        if (cursor) {
          if (cursors.has(cursor)) throw Error('Repeated cursor');
          cursors.add(cursor);
        }
      } while (cursor && pages < maxPages);
      const finished = this.now();
      if (!project && dateKey(finished) !== day) {
        this.set(query, { state: 'idle', rows: [] });
        return;
      }
      this.set(query, { state: 'ready', rows, day, refreshedAt: finished.getTime(), partial: cursor !== null });
    } catch {
      if (query.controller === controller) this.set(query, { ...previous, state: 'error' });
    }
  }
}
