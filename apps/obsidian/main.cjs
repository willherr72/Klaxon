const { MarkdownRenderChild, Modal, Notice, Plugin } = require('obsidian');
const { browserRequest, connection, TodaySession, dayWindow, projectView, upcomingRange, validCaptureDraft } = require('./today.ts');
const { registerNoteOpener, validNotePath } = require('./note-reference.cjs');

function element(tag, text) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  return el;
}

class ConnectModal extends Modal {
  onOpen() {
    this.titleEl.textContent = 'Connect Klaxon';
    const form = element('form');
    form.autocomplete = 'off';
    this.contentEl.append(element('p', 'Choose what to authorize for the current session in ' + this.app.vault.getName() + '.'), form);
    const field = (label, input) => {
      const container = element('label', label + ' ');
      input.required = true;
      container.append(input);
      const row = element('p');
      row.append(container);
      form.append(row);
      return input;
    };
    const origin = field('Klaxon HTTPS origin', element('input'));
    origin.type = 'url';
    origin.placeholder = 'https://your-deployment.convex.site';
    const workspace = field('Workspace public ID', element('input'));
    const selector = field('Keychain entry', element('select'));
    selector.append(new Option('Choose a Klaxon read credential', ''));
    const store = this.app.secretStorage;
    if (!store || typeof store.listSecrets !== 'function') {
      form.append(element('p', 'This version of Obsidian requires an update to use Keychain.'));
      return;
    }
    try {
      for (const name of store.listSecrets()) selector.append(new Option(name, name));
    } catch {
      form.append(element('p', 'Keychain is unavailable. Try opening it in Obsidian Settings.'));
      return;
    }
    const allowWrites = element('input');
    allowWrites.type = 'checkbox';
    const writeLabel = element('label');
    writeLabel.append(allowWrites, ' Allow Complete and Reopen this session');
    form.append(writeLabel);
    const allowCapture = element('input');
    allowCapture.type = 'checkbox';
    const captureLabel = element('label');
    captureLabel.append(allowCapture, ' Allow selected text capture this session');
    form.append(captureLabel);
    form.append(element('p', 'Choose the HTTPS origin that issued this credential. Klaxon will send the bearer to that origin.'));
    const submit = element('button', 'Connect for this session');
    submit.type = 'submit';
    const error = element('p');
    error.setAttribute('role', 'alert');
    form.append(submit, error);
    form.onsubmit = event => {
      event.preventDefault();
      let grant;
      try {
        grant = connection(origin.value.trim(), workspace.value.trim(), selector.value, allowWrites.checked, allowCapture.checked);
      } catch {
        error.textContent = 'Enter a bare HTTPS origin, workspace public ID and a Keychain entry.';
        return;
      }
      this.accept(grant);
      this.close();
    };
  }

  onClose() {
    this.contentEl.replaceChildren();
    this.closed();
  }
}

class CaptureModal extends Modal {
  constructor(app, session, draft, closed) {
    super(app);
    this.session = session;
    this.draft = draft;
    this.closed = closed;
  }

  onOpen() {
    this.titleEl.textContent = 'Capture selected text in Klaxon';
    const session = this.session;
    const title = element('textarea');
    title.value = this.draft.title;
    title.rows = 3;
    const titleLabel = element('label', 'Task title (1–512 characters) ');
    titleLabel.append(title);
    const alias = element('input');
    alias.value = this.draft.vaultAlias;
    alias.maxLength = 128;
    alias.autocomplete = 'off';
    const aliasLabel = element('label', 'Vault alias ');
    aliasLabel.append(alias);
    const path = element('p', 'Vault-relative note path ');
    path.append(element('code', this.draft.notePath));
    const status = element('p');
    status.setAttribute('role', 'status');
    const send = element('button');
    send.type = 'button';
    const cancel = element('button', 'Close');
    cancel.type = 'button';
    cancel.onclick = () => this.close();
    this.contentEl.append(titleLabel, aliasLabel, element('p', 'Enter the vault alias configured in Klaxon.'),
      path, send, cancel, status);
    const getDraft = () => ({ title: title.value.trim(), vaultAlias: alias.value.trim(), notePath: this.draft.notePath });
    let submitted = !!session.pendingCapture;
    const render = () => {
      const pending = session.pendingCapture;
      const feedback = submitted ? session.captureFeedback : undefined;
      const saved = feedback?.kind === 'success';
      const offline = navigator.onLine === false;
      title.disabled = alias.disabled = !!pending || saved || !session.canCapture;
      status.textContent = feedback?.text ?? (offline ? 'Offline. Reconnect to send this capture.' : '');
      if (offline && feedback?.kind === 'ambiguous') {
        status.textContent = 'Klaxon did not confirm the task. Reconnect to retry the original request.';
      }
      send.textContent = pending ? 'Retry same capture' : 'Send to Klaxon';
      send.disabled = !session.canCapture || saved || offline ||
        (pending ? feedback?.kind !== 'ambiguous' : !validCaptureDraft(getDraft()));
    };
    title.oninput = alias.oninput = render;
    send.onclick = async () => {
      if (send.disabled) return;
      submitted = true;
      if (session.pendingCapture) await session.retryCapture();
      else await session.captureSelection(getDraft());
      if (!this.unsubscribe && session.captureFeedback?.kind === 'success') new Notice('Task created in Klaxon.');
    };
    this.unsubscribe = session.subscribeWrites(render);
    this.render = render;
    render();
  }

  onClose() {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.contentEl.replaceChildren();
    this.closed();
  }
}

const statuses = {
  disconnected: 'Disconnected. Use the Klaxon connect command.',
  denied: 'Access ended. Check the Keychain entry, workspace, scope and expiry in Klaxon, then reconnect.',
  idle: 'Ready to refresh.',
  loading: 'Refreshing…',
  offline: 'Could not reach Klaxon. Check the connection and refresh.',
  limited: 'Request limit reached. Wait a minute before refreshing.',
  error: 'Klaxon could not return a complete task list. Refresh to retry.',
  missing: 'Project unavailable. Check the project public ID and try again.',
};

function needsRefresh(view, result) {
  return !result.refreshedAt || Date.now() - result.refreshedAt >= 5 * 60_000 ||
    (!view.startsWith('project:') && result.day !== dayWindow(new Date()).from);
}

class TaskBlock extends MarkdownRenderChild {
  constructor(container, plugin, kind) {
    super(container);
    this.plugin = plugin;
    this.kind = kind;
  }

  onload() {
    this.plugin.blocks++;
    const session = this.plugin.session;
    const project = this.kind === 'project';
    const heading = element('strong');
    const status = element('p');
    status.setAttribute('role', 'status');
    const list = element('ul');
    const button = element('button', 'Refresh');
    button.type = 'button';
    let view = project ? undefined : this.kind;
    let unsubscribe;
    const visible = () => {
      const container = this.containerEl;
      return !container.ownerDocument.hidden && (container.checkVisibility ?
        container.checkVisibility({ checkVisibilityCSS: true }) : container.getClientRects().length > 0);
    };
    const refreshIfStale = () => {
      if (!view || !session.connected || !visible()) return;
      const result = session.snapshotFor(view);
      if (result.state === 'offline' || needsRefresh(view, result)) void session.refresh(view);
    };
    button.onclick = () => { if (view) void session.refresh(view); };
    const writeMessage = element('p');
    writeMessage.setAttribute('aria-live', 'polite');
    writeMessage.tabIndex = -1;
    const retry = element('button', 'Retry same change');
    retry.type = 'button';
    const startChange = (control, change) => {
      const doc = control.ownerDocument;
      const wasFocused = doc.activeElement === control;
      void change();
      if (wasFocused && session.writeFeedback?.kind === 'sending' &&
          (doc.activeElement === control || doc.activeElement === doc.body)) writeMessage.focus({ preventScroll: true });
    };
    retry.onclick = () => startChange(retry, () => session.retryStatus());
    this.containerEl.replaceChildren(heading, status, list, button, writeMessage, retry);
    const form = element('form');
    const input = element('input');
    const select = element('button', 'Show project');
    const error = element('p');
    if (project) {
      const label = element('label', 'Project public ID ');
      label.append(input);
      input.required = true;
      input.maxLength = 128;
      input.autocomplete = 'off';
      select.type = 'submit';
      error.setAttribute('role', 'alert');
      form.append(label, select, error);
      heading.after(form);
    }
    const render = () => {
      const feedback = session.writeFeedback;
      writeMessage.hidden = !feedback;
      writeMessage.textContent = feedback?.text ?? '';
      retry.hidden = feedback?.kind !== 'ambiguous';
      retry.disabled = !session.canRetryStatus;
      heading.textContent = project ? (view ? 'Project ' + view.slice('project:'.length) : 'Project tasks') :
        this.kind === 'today' ? 'Planned today' : 'Upcoming · ' + upcomingRange(new Date());
      if (project) {
        input.disabled = select.disabled = !session.connected;
      }
      if (!view) {
        list.replaceChildren();
        button.disabled = true;
        status.textContent = session.connected ? 'Choose a project to see its tasks.' : statuses[session.connectionState];
        return;
      }
      const result = session.snapshotFor(view);
      const current = project || result.day === dayWindow(new Date()).from;
      const saved = current && result.refreshedAt !== undefined;
      const freshness = saved ? 'Last refreshed ' + new Date(result.refreshedAt).toLocaleString() + '.' : '';
      const empty = project ? 'No tasks in this project.' : this.kind === 'today' ? 'No tasks planned for today.' : 'No tasks planned in this period.';
      let summary = statuses[result.state] || (result.rows.length || result.partial ? '' : empty);
      if (saved && result.partial) summary += ' Some tasks are omitted after four pages.';
      if (saved && ['offline', 'error', 'limited'].includes(result.state)) summary += ' Showing stale results.';
      status.textContent = [summary, freshness].filter(Boolean).join(' ');
      list.replaceChildren(...(saved ? result.rows.map(row => {
        const item = element('li', row.label);
        const action = session.statusAction(view, row);
        if (action) {
          const change = element('button', action === 'complete' ? 'Complete' : 'Reopen');
          change.type = 'button';
          change.onclick = () => startChange(change, () => session.changeStatus(view, row));
          item.replaceChildren(element('span', row.label), ' ', change);
        }
        return item;
      }) : []));
      button.disabled = !session.connected || result.state === 'loading';
    };
    const mountView = next => {
      if (next !== view || !unsubscribe) {
        unsubscribe?.();
        view = next;
        unsubscribe = view ? session.subscribe(render, view, visible) : undefined;
      }
      render();
      refreshIfStale();
    };
    if (project) {
      form.onsubmit = event => {
        event.preventDefault();
        if (!session.connected) return;
        try {
          const selected = projectView(input.value.trim());
          error.textContent = '';
          mountView(selected);
        } catch {
          error.textContent = 'Enter a project public ID of up to 128 characters without spaces.';
        }
      };
      this.register(session.subscribeConnection(() => {
        input.value = '';
        error.textContent = '';
        mountView(undefined);
      }));
    }
    this.register(() => { unsubscribe?.(); this.plugin.blocks--; });
    this.register(session.subscribeWrites(render));
    mountView(view);
    let wasVisible = visible();
    const observer = new ResizeObserver(() => {
      const shown = visible();
      if (shown && !wasVisible) refreshIfStale();
      wasVisible = shown;
    });
    observer.observe(this.containerEl);
    this.register(() => observer.disconnect());
  }

  onunload() { this.containerEl.replaceChildren(); }
}

module.exports = class KlaxonPlugin extends Plugin {
  onload() {
    this.blocks = 0;
    this.session = new TodaySession(name => this.app.secretStorage?.getSecret(name) ?? null, browserRequest);
    registerNoteOpener(this);
    this.registerDomEvent(window, 'online', () => this.captureModal?.render());
    this.session.subscribeConnection(() => this.captureModal?.close());
    this.addCommand({ id: 'connect', name: 'Connect to a workspace', callback: () => {
      if (this.modal) return;
      const modal = new ConnectModal(this.app);
      this.modal = modal;
      modal.accept = async grant => {
        if (!this.session.connect(grant)) {
          new Notice('Resolve the current task change or disconnect before starting a new session.');
          return;
        }
        const visible = this.session.visibleViews;
        if (visible.length) await Promise.all(visible.map(view => this.session.refresh(view)));
        else if (!this.blocks) {
          await this.session.refresh();
          const state = this.session.snapshot.state;
          if (state !== 'disconnected') new Notice(state === 'ready' ? 'Connected to Klaxon.' : statuses[state]);
        }
      };
      modal.closed = () => { this.modal = undefined; };
      modal.open();
    } });
    this.addCommand({ id: 'disconnect', name: 'Disconnect from workspace', callback: () => this.session.disconnect() });
    this.addCommand({ id: 'capture-selection', name: 'Capture selected text as a task', editorCallback: (editor, view) => {
      if (this.captureModal || this.modal) return;
      if (!this.session.canCapture) {
        new Notice('Connect with Allow selected text capture this session enabled.');
        return;
      }
      let draft = this.session.pendingCapture;
      if (!draft) {
        const notePath = view.file?.path;
        if (!validNotePath(notePath)) {
          new Notice('Open a Markdown note to capture selected text.');
          return;
        }
        const title = editor.getSelection();
        if (!title.trim()) {
          new Notice('Select the text to capture as a task.');
          return;
        }
        draft = { title, vaultAlias: '', notePath };
      }
      this.captureModal = new CaptureModal(this.app, this.session, draft, () => { this.captureModal = undefined; });
      this.captureModal.open();
    } });
    for (const kind of ['today', 'upcoming', 'project']) {
      const language = 'klaxon-' + kind;
      this.registerMarkdownCodeBlockProcessor(language, (source, container, context) => {
        if (source.trim()) {
          container.replaceChildren(element('p', 'Use an empty ' + language + ' block.'));
          return;
        }
        context.addChild(new TaskBlock(container, this, kind));
      });
    }
    const refreshVisible = staleOnly => {
      if (!this.session.connected) return;
      for (const view of this.session.visibleViews) {
        if (!staleOnly || needsRefresh(view, this.session.snapshotFor(view))) void this.session.refresh(view);
      }
    };
    this.registerInterval(window.setInterval(() => refreshVisible(true), 60_000));
    this.registerDomEvent(document, 'visibilitychange', () => refreshVisible(false));
    this.registerDomEvent(window, 'offline', () => this.session.offline());
    this.registerDomEvent(window, 'online', () => refreshVisible(false));
  }

  onunload() {
    this.modal?.close();
    this.captureModal?.close();
    this.session.disconnect();
  }
};
