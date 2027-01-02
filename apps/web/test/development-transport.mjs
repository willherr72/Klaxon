import assert from 'node:assert/strict';

export const deployment = 'https://klaxon-browser-test.convex.cloud';
const issuedAt = Math.floor(Date.now() / 1_000);

function accessToken(generation) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  return [
    encode({ alg: 'HS256', typ: 'JWT' }),
    encode({ sub: generation, iat: issuedAt, exp: issuedAt + 3_600 }),
    Buffer.from('synthetic-signature').toString('base64url'),
  ].join('.');
}

const tokens = {
  userId: 'test-user',
  accessToken: accessToken('initial-session'),
  refreshToken: 'inert-browser-refresh',
  refreshTokenExpiresAt: 2200000000000,
};
const rotatedTokens = {
  ...tokens, accessToken: accessToken('rotated-session'), refreshToken: 'inert-rotated-refresh',
};
const workspace = {
  _id: 'personal-workspace', _creationTime: 1, publicId: 'personal-public', ownerId: tokens.userId,
  name: 'Personal', revision: 1, createdAt: 1, updatedAt: 1,
};
const otherTokens = {
  ...tokens, userId: 'other-user', accessToken: accessToken('other-session'), refreshToken: 'inert-other-refresh',
};
const otherWorkspace = {
  ...workspace, _id: 'other-personal-workspace', publicId: 'other-personal-public', ownerId: otherTokens.userId,
};

export function task(publicId, title, status = 'inbox', revision = 4) {
  return {
    _id: 'task-' + publicId, _creationTime: 1, workspaceId: workspace._id,
    publicId, title, status, revision, createdAt: 1, updatedAt: revision,
    rank: 1, priority: 'none', source: { kind: 'manual' },
  };
}

export function capture(publicId, body, source = { kind: 'manual' }) {
  return {
    _id: 'capture-' + publicId, _creationTime: 1, workspaceId: workspace._id,
    publicId, body, source, tags: [], revision: 1, createdAt: 1, updatedAt: 1,
  };
}

/**
 * A planner with a working week in it, in UTC, around Wednesday, December 2, 2026 at 10:40 in the morning: projects
 * with lanes and tasks, meetings, time blocks, an all-day entry, an overbooked Thursday and an empty Friday.
 */
export function workingWeek() {
  const today = '2026-12-02';
  const at = (date, clock) => Date.parse(`${date}T${clock}:00Z`);
  const project = (name, area, fields = {}) => ({ _id: 'p-' + name.split(' ')[0].toLowerCase(), publicId: name.split(' ')[0].toLowerCase(),
    workspaceId: 'personal-workspace', name, area, rank: 0, revision: 2, ...fields });
  const projects = [project('Klaxon', 'Work'), project('Maintenance', 'Work'), project('Firmware release', 'Work'),
    project('House', 'Personal'), project('Taxes', 'Personal'), project('Old site', 'Work', { archivedAt: 10 })];
  const lanes = { 'p-klaxon': ['Now', 'Next', 'Later'].map((name, rank) => ({ _id: 'lane-' + name.toLowerCase(), publicId: name.toLowerCase(), name, rank })) };
  let sequence = 0;
  const row = (projectId, title, fields = {}) => ({ ...task('t' + ++sequence, title, 'ready', 3), projectId, ...fields });
  const tasks = [
    row('p-klaxon', 'Fix CSV export dropping time zones', { status: 'in_progress', plannedDate: today, laneId: 'lane-now', estimateMinutes: 90 }),
    row('p-klaxon', 'Ship Klaxon 2.0.11 release', { plannedDate: '2026-12-03', laneId: 'lane-now', estimateMinutes: 75 }),
    row('p-klaxon', 'Review PR: Refresh Outlook sync window daily', { plannedDate: today, laneId: 'lane-now', estimateMinutes: 45 }),
    row('p-klaxon', 'Write MergeLane migration notes', { laneId: 'lane-next', estimateMinutes: 45 }),
    row('p-klaxon', 'Document the busy-only calendar grant', { plannedDate: '2026-12-09', laneId: 'lane-next' }),
    row('p-klaxon', 'Retry Linear webhook delivery on 502', { laneId: 'lane-next', estimateMinutes: 60 }),
    row('p-klaxon', 'IT approval for Klaxon in Microsoft Entra', { status: 'waiting', waitingPerson: 'IT', laneId: 'lane-later' }),
    row('p-klaxon', 'Weekly digest from Dot every Friday', { status: 'inbox', laneId: 'lane-later' }),
    row('p-klaxon', 'Reply to beta feedback', { status: 'inbox' }),
    row('p-klaxon', 'Send weekly status', { status: 'done', laneId: 'lane-now' }),
    row('p-maintenance', 'Flaky Android login test', { plannedDate: today, estimateMinutes: 60 }),
    row('p-maintenance', 'Rotate the signing key'), row('p-maintenance', 'Check backup restore', { status: 'in_progress' }),
    row('p-firmware', 'Draft Q1 test plan for firmware release', { plannedDate: today, estimateMinutes: 60 }), row('p-firmware', 'Book the test bench'),
    ...['Renew parking permit', 'Fix the gate latch', 'Order furnace filters', 'Call the roofer'].map((title, index) =>
      row('p-house', title, index === 0 ? { plannedDate: today, estimateMinutes: 15 } : {})),
    row('p-taxes', 'File 2025 return', { status: 'done' }),
  ];
  const block = (id, date, start, end, taskRow, fields = {}) => ({ publicId: id, revision: 2, localDate: date, timezone: 'UTC', locked: false, origin: 'manual',
    startAt: at(date, start), endAt: at(date, end), taskPublicId: taskRow?.publicId, taskTitle: taskRow?.title, taskStatus: taskRow?.status, ...fields });
  const event = (id, date, start, end, title, fields = {}) => ({ publicId: id, revision: 1, localDate: date, timezone: 'UTC', provider: 'outlook',
    allDay: false, availability: 'busy', connectionState: 'active', startAt: at(date, start), endAt: at(date, end), title, ...fields });
  const find = title => tasks.find(item => item.title.startsWith(title));
  const blocks = [
    block('b1', today, '09:30', '11:00', find('Fix CSV')), block('b2', today, '13:00', '13:45', find('Review PR')),
    block('b3', today, '15:30', '16:30', find('Draft Q1'), { locked: true }),
    block('b4', '2026-12-01', '10:00', '11:30', find('Check backup')),
    // Thursday is overbooked: two meetings and two blocks share the morning.
    block('b5', '2026-12-03', '09:00', '10:15', find('Ship Klaxon')), block('b6', '2026-12-03', '09:30', '10:30', find('Rotate'), { origin: 'agent' }),
    block('b7', '2026-12-03', '13:00', '14:00', undefined, { title: 'Hold for the release' }),
  ];
  const events = [
    event('e1', today, '09:00', '09:15', 'Daily standup'), event('e2', today, '11:30', '12:00', '1:1 with Sam'), event('e3', today, '14:00', '15:00', undefined),
    event('e4', '2026-11-30', '10:00', '11:00', 'Sprint planning'), event('e5', '2026-12-01', '09:00', '09:15', 'Daily standup'),
    event('e6', '2026-12-01', '14:00', '15:00', 'Vendor call', { availability: 'tentative' }),
    event('e7', '2026-12-03', '09:00', '10:00', 'Release review'), event('e8', '2026-12-03', '09:15', '10:00', 'Design review'),
    event('e9', '2026-12-03', '12:00', '13:00', 'Lunch and learn', { availability: 'free' }),
    event('e10', today, '00:00', '00:00', 'Release freeze', { allDay: true, endAt: at('2026-12-03', '00:00'), availability: 'free' }),
    event('e11', '2026-12-03', '00:00', '00:00', 'Sam out of office', { allDay: true, endAt: at('2026-12-04', '00:00'), availability: 'out_of_office' }),
  ];
  const page = rows => ({ page: rows, isDone: true, continueCursor: 'end' });
  const open = item => item.status !== 'done' && item.status !== 'archived';
  return (path, args) => {
    switch (path) {
      case 'planning:getPreferences': return { publicId: 'prefs', revision: 1, timezone: 'UTC', workHours: [{ weekday: 2, startMinute: 540, endMinute: 1020 }],
        breaks: [], bufferMinutes: 10, discretionaryMinutes: 60, lockManuallyMovedBlocks: true };
      case 'projects:list': return page(projects);
      case 'organization:lanes': return { lanes: lanes[args.projectId] ?? [], partial: false };
      case 'tasks:list':
        if (args.filter.kind === 'project') return page(tasks.filter(item => item.projectId === args.filter.projectId));
        return page(tasks.filter(item => item.status === args.filter.status));
      case 'calendar:list': {
        const startAt = at(args.localDate, '00:00');
        const endAt = startAt + (args.view === 'day' ? 1 : 7) * 86_400_000;
        const inside = item => item.startAt < endAt && startAt < item.endAt;
        return { localDate: args.localDate, timezone: 'UTC', startAt, endAt, blocks: blocks.filter(inside), events: events.filter(inside) };
      }
      case 'agenda:board': return { from: args.from, columns: Array.from({ length: args.days }, (_, offset) => {
        const localDate = new Date(at(args.from, '00:00') + offset * 86_400_000).toISOString().slice(0, 10);
        return { localDate, partial: false, tasks: tasks.filter(item => open(item) && item.plannedDate === localDate)
          .map(item => ({ ...item, priority: 'normal', rank: 0 })) };
      }) };
    }
  };
}

function messages() {
  const queue = [];
  let receive;
  let count = 0;
  return {
    get count() { return count; },
    push(value) {
      count++;
      if (!receive) queue.push(value);
      else {
        const next = receive;
        receive = undefined;
        next(value);
      }
    },
    async next() {
      if (queue.length) return queue.shift();
      const { promise, resolve, reject } = Promise.withResolvers();
      receive = resolve;
      const timeout = setTimeout(() => reject(new Error('Missing Convex request')), 5_000);
      try {
        return await promise;
      } finally {
        clearTimeout(timeout);
        receive = undefined;
      }
    },
  };
}

function timestamp(tick) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(tick));
  return bytes.toString('base64');
}

export async function interceptDevelopment(context, t, entry, origin = deployment) {
  const unexpected = [];
  const sockets = new Set();
  const queryAdded = messages();
  const taskRequested = messages();
  const writes = messages();
  const undoWrites = messages();
  const captureQueries = messages();
  const captureReads = messages();
  const captureWrites = messages();
  const agendaRequested = messages();
  const upcomingRequested = messages();
  const agentWrites = messages();
  const connectionReads = messages();
  const outlookCalendarReads = messages();
  const linearTeamReads = messages();
  const githubRepositoryReads = messages();
  const filterReads = messages();
  const discoveryReads = messages();
  const exportReads = messages();
  const restoreWrites = messages();
  const rehearsalWrites = messages();
  const connectionWrites = messages();
  const agentRows = new Map();
  let overviewReads;
  let currentTokens = tokens;
  let personalWorkspace = workspace;
  let ownerWorkspace = workspace;
  let rotationRequested = false;
  let tick = 0;
  const fixture = {
    nativeGrant: { userId: tokens.userId, accessToken: tokens.accessToken },
    sockets, queryAdded, taskRequested, writes, undoWrites, captureQueries, captureReads, captureWrites, agendaRequested, upcomingRequested, agentWrites,
    connectionReads, outlookCalendarReads, linearTeamReads, githubRepositoryReads, filterReads, discoveryReads, calendarFeeds: [], connectionWrites, exportReads, restoreWrites, rehearsalWrites,
    signOuts: 0, httpRequests: 0,
  };
  t.after(() => assert.deepEqual(unexpected, [], 'unexpected Convex traffic'));

  await context.route('**/*', async route => {
    const request = route.request();
    if (request.url().startsWith(entry)) return route.continue();
    if (request.url() !== origin + '/api/mutation' || request.method() !== 'POST') {
      unexpected.push('unexpected HTTP request');
      return route.abort();
    }
    fixture.httpRequests++;
    const body = request.postDataJSON();
    const [args] = body.args;
    assert.equal(body.format, 'convex_encoded_json');
    let value;
    switch (body.path) {
      case 'auth:signInWithUsernamePassword':
        assert.equal(request.headers().authorization, undefined);
        if (args.password === 'inert-password' && ['test-owner', 'test-other'].includes(args.username)) {
          currentTokens = args.username === 'test-owner' ? tokens : otherTokens;
          personalWorkspace = args.username === 'test-owner' ? ownerWorkspace : otherWorkspace;
          value = { status: 'complete', tokens: currentTokens };
        } else {
          value = { status: 'error', userError: { error: 'INVALID_CREDENTIALS' } };
        }
        break;
      case 'auth:refreshSession':
        assert.deepEqual(args, { refreshToken: currentTokens.refreshToken });
        if (rotationRequested) {
          rotationRequested = false;
          currentTokens = rotatedTokens;
          value = { kind: 'rotated', tokens: currentTokens };
        } else value = { kind: 'noSession' };
        break;
      case 'auth:signOut':
        assert.deepEqual(args, { refreshToken: currentTokens.refreshToken });
        fixture.signOuts++;
        value = null;
        break;
      default:
        unexpected.push('unexpected HTTP mutation');
        return route.abort();
    }
    await route.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: { status: 'success', value, logLines: [] },
    });
  });

  await context.routeWebSocket('**/*', socket => {
    if (socket.url() !== origin.replace(/^http/, 'ws') + '/api/1.51.0/sync') {
      unexpected.push('unexpected socket destination or SDK version');
      void socket.close();
      return;
    }
    // A refused socket closes as soon as it opens, before any sync, so the SDK keeps backing off.
    if (fixture.refuseSockets) {
      fixture.refusedSockets = (fixture.refusedSockets ?? 0) + 1;
      void socket.close();
      return;
    }
    let version = { querySet: 0, identity: 0, ts: timestamp(0) };
    let authenticated = false;
    const queries = new Set();
    const taskQueries = new Set();
    const observedQueries = new Map();
    const boardQueries = new Map();
    let selectedWorkspace;
    const captures = new Set();
    const agentQueries = new Set();
    let heldResponses;
    const send = message => {
      if (heldResponses) heldResponses.push(message);
      else socket.send(JSON.stringify(message));
    };
    function transition(modifications = [], changes = {}) {
      const startVersion = version;
      version = { ...version, ...changes, ts: timestamp(++tick) };
      send({ type: 'Transition', startVersion, endVersion: version, modifications });
    }
    function publish(subscribers, page, cursor, metadata) {
      transition(Array.from(subscribers, queryId => ({
        type: 'QueryUpdated', queryId, value: { ...metadata, page, isDone: cursor === undefined, continueCursor: cursor ?? 'end' },
        journal: null, logLines: [],
      })));
    }
    const connection = {
      queries, captures,
      holdResponses() {
        heldResponses = [];
        return () => {
          const responses = heldResponses;
          heldResponses = undefined;
          for (const response of responses) send(response);
        };
      },
      // Drop the transport without returning an auth error or resolving pending writes.
      disconnect() {
        sockets.delete(connection);
        return socket.close({ code: 1001, reason: 'Synthetic connection loss' });
      },
      ping: () => send({ type: 'Ping' }),
      publish: (page, cursor) => publish(queries, page, cursor),
      // Sends every open board the test's board again, after the test has changed what that returns.
      publishBoard: () => transition(Array.from(boardQueries, ([queryId, args]) => ({
        type: 'QueryUpdated', queryId, value: fixture.board(args), journal: null, logLines: [] }))),
      publishCaptures: (page, cursor) => publish(captures, page, cursor),
      failRead: code => transition(Array.from(queries, queryId => ({
        type: 'QueryFailed', queryId, errorMessage: 'Synthetic query failure', journal: null, logLines: [],
        ...(code ? { errorData: code } : {}),
      }))),
      expire: () => send({ type: 'AuthError', error: 'Expired', baseVersion: version.identity, authUpdateAttempted: false }),
    };
    sockets.add(connection);
    socket.onClose((code, reason) => {
      // A routed socket needs the close acknowledgment before the SDK can reconnect. A held close never gets one, as
      // on a connection that died without a word.
      if (fixture.holdClose) {
        fixture.heldCloses = (fixture.heldCloses ?? 0) + 1;
        return;
      }
      if (sockets.delete(connection)) void socket.close({ code, reason });
    });
    socket.onMessage(raw => {
      try {
        const personal = selectedWorkspace ?? personalWorkspace;
        const message = JSON.parse(raw);
        switch (message.type) {
          case 'Connect':
          case 'Event':
            break;
          case 'Authenticate':
            assert.equal(message.baseVersion, version.identity);
            assert.equal(message.tokenType, 'User');
            assert.equal(message.value, currentTokens.accessToken);
            authenticated = true;
            transition([], { identity: message.baseVersion + 1 });
            break;
          case 'ModifyQuerySet': {
            assert.ok(authenticated);
            assert.equal(message.baseVersion, version.querySet);
            const updates = [];
            for (const modification of message.modifications) {
              const { queryId } = modification;
              if (modification.type === 'Remove') {
                observedQueries.get(queryId)?.();
                boardQueries.delete(queryId);
                assert.ok(queries.delete(queryId) || taskQueries.delete(queryId) || captures.delete(queryId) || agentQueries.delete(queryId) || observedQueries.delete(queryId));
                updates.push({ type: 'QueryRemoved', queryId });
              } else if (fixture.answer?.(modification.udfPath, modification.args[0]) !== undefined) {
                // A test that scripts a whole workspace answers each read from it, whatever its arguments.
                assert.equal(modification.args[0].workspaceId, personal._id);
                taskQueries.add(queryId);
                updates.push({ type: 'QueryUpdated', queryId, journal: null, logLines: [],
                  value: fixture.answer(modification.udfPath, modification.args[0]) });
              } else if (overviewReads?.[modification.udfPath]) {
                const [args] = modification.args;
                assert.equal(args.workspaceId, personal._id);
                const removals = messages();
                observedQueries.set(queryId, () => removals.push(queryId));
                overviewReads[modification.udfPath].push({ args, removed: () => removals.next(),
                  respond: value => transition([{ type: 'QueryUpdated', queryId, journal: null, logLines: [], value }]),
                  fail: errorData => transition([{ type: 'QueryFailed', queryId, journal: null, logLines: [],
                    errorMessage: 'Synthetic overview failure', errorData }]),
                });
              } else if (modification.udfPath === 'workspaces:getOwned' && modification.args[0].publicId === 'another-copy') {
                assert.ok(authenticated);
                assert.equal(currentTokens.userId, workspace.ownerId);
                selectedWorkspace = { ...workspace, _id: 'another-workspace', publicId: 'another-copy', name: 'Prior copy' };
                taskQueries.add(queryId);
                updates.push({ type: 'QueryUpdated', queryId, journal: null, logLines: [],
                  value: selectedWorkspace });
              } else if (modification.udfPath === 'workspaces:list') {
                taskQueries.add(queryId);
                updates.push({ type: 'QueryUpdated', queryId, journal:null, logLines:[], value: {
                  page:[{ _id:'another-workspace', publicId:'another-copy', name:'Prior copy', role:'owner' }],
                  isDone:true, continueCursor:'end' } });
              } else if (modification.udfPath === 'backups:exportWorkspace') {
                assert.deepEqual(modification.args[0], { workspaceId: personal._id });
                const removals = messages();
                observedQueries.set(queryId, () => removals.push(queryId));
                exportReads.push({ removed: () => removals.next(),
                  respond: archive => transition([{ type: 'QueryUpdated', queryId, value: { archive }, journal: null, logLines: [] }]),
                  fail: errorData => transition([{ type: 'QueryFailed', queryId,
                  errorData, errorMessage: 'Synthetic export failure', journal: null, logLines: [] }]) });
              } else if (modification.udfPath === 'tasks:get' || modification.udfPath === 'captures:get') {
                taskQueries.add(queryId);
                (modification.udfPath === 'tasks:get' ? taskRequested : captureReads).push({
                  args: modification.args[0],
                  respond: value => transition([{ type: 'QueryUpdated', queryId, value, journal: null, logLines: [] }]),
                  fail: errorData => transition([{ type: 'QueryFailed', queryId, errorData,
                    errorMessage: 'Synthetic record read failure', journal: null, logLines: [] }]),
                });
              } else if (['captures:list', 'captures:search'].includes(modification.udfPath)) {
                const [args] = modification.args;
                assert.equal(args.workspaceId, personal._id);
                assert.equal(modification.udfPath === 'captures:search', typeof args.text === 'string');
                captures.add(queryId);
                captureQueries.push({ args });
              } else if (modification.udfPath === 'dispatch:canSend' && fixture.canSend) {
                taskQueries.add(queryId);
                const value = fixture.canSend(modification.args[0]);
                updates.push({ type: 'QueryUpdated', queryId, value, journal: null, logLines: [] });
              } else if (modification.udfPath === 'dispatch:queue' && fixture.assignmentQueue) {
                taskQueries.add(queryId);
                const publish = value => transition([{ type: 'QueryUpdated', queryId, value, journal: null, logLines: [] }]);
                const value = fixture.assignmentQueue(modification.args[0], publish);
                updates.push({ type: 'QueryUpdated', queryId, value, journal: null, logLines: [] });
              } else if (modification.udfPath === 'activity:list') {
                assert.equal(modification.args[0].workspaceId,personal._id);
                taskQueries.add(queryId);
                updates.push({type:'QueryUpdated',queryId,journal:null,logLines:[],value:{page:[{
                  eventId:'event-local',actor:'You',origin:'app',action:'task.update',createdAt:1700000000000,
                  targetKind:'task',targetPublicId:'primer-id',revision:2,undoEligible:true,
                }],isDone:true,continueCursor:'end'}});
              } else if (['agentPlans:pending', 'deadlineProposals:pending', 'autonomy:get'].includes(modification.udfPath)) {
                assert.deepEqual(modification.args, [{ workspaceId: personal._id }]);
                taskQueries.add(queryId);
                const value = modification.udfPath === 'autonomy:get' ? {
                  revision: 0, timezone: 'UTC', taskNames: [], projectNames: [],
                  policy: { planApplication:'automatic', scope:{kind:'all'}, excludedTaskPublicIds:[], excludedProjectPublicIds:[], schedule:[] },
                } : [];
                updates.push({ type:'QueryUpdated', queryId, journal:null, logLines:[], value });
              } else if (['connections:outlookCalendars', 'connections:linearTeams', 'connections:githubRepositories'].includes(modification.udfPath)) {
                assert.equal(modification.args[0].workspaceId, personal._id);
                const removals = messages();
                observedQueries.set(queryId, () => removals.push(queryId));
                const reads = { 'connections:linearTeams': linearTeamReads, 'connections:outlookCalendars': outlookCalendarReads,
                  'connections:githubRepositories': githubRepositoryReads }[modification.udfPath];
                reads.push({ args: modification.args[0], removed: () => removals.next(),
                  respond: value => transition([{ type: 'QueryUpdated', queryId, value, journal: null, logLines: [] }]) });
                updates.push({ type: 'QueryUpdated', queryId, value: [], journal: null, logLines: [] });
              } else if (modification.udfPath === 'linearStatusSync:get') {
                assert.equal(modification.args[0].workspaceId, personal._id);
                taskQueries.add(queryId);
                updates.push({ type: 'QueryUpdated', queryId, journal: null, logLines: [], value: {
                  publicId: modification.args[0].publicId, revision: 1, enabled: false, canWrite: false, pending: 0 } });
              } else if (modification.udfPath === 'connectionFilters:get') {
                // What a Linear connection imports: read when the connection is opened, and shared with its editor.
                assert.equal(modification.args[0].workspaceId, personal._id);
                taskQueries.add(queryId);
                filterReads.push({ name: modification.udfPath, args: modification.args[0],
                  respond: value => transition([{ type: 'QueryUpdated', queryId, value, journal: null, logLines: [] }]) });
              } else if (modification.udfPath === 'githubDiscovery:status') {
                // "Find my pull requests": on, with no result yet, until a test says otherwise.
                assert.equal(modification.args[0].workspaceId, personal._id);
                taskQueries.add(queryId);
                discoveryReads.push({ args: modification.args[0],
                  respond: value => transition([{ type: 'QueryUpdated', queryId, value, journal: null, logLines: [] }]) });
                updates.push({ type: 'QueryUpdated', queryId, journal: null, logLines: [], value: { enabled: true, repositories: [] } });
              } else if (modification.udfPath === 'calendarFeed:status') {
                assert.deepEqual(modification.args[0], { workspaceId: personal._id });
                taskQueries.add(queryId);
                updates.push({ type: 'QueryUpdated', queryId, journal: null, logLines: [], value: fixture.calendarFeeds });
              } else if (modification.udfPath === 'connections:consentDetails') {
                assert.equal(modification.args[0].workspaceId, personal._id);
                taskQueries.add(queryId);
                connectionReads.push({ name: modification.udfPath, args: modification.args[0],
                  respond: value => transition([{ type: 'QueryUpdated', queryId, value, journal: null, logLines: [] }]) });
              } else if (['connections:list', 'connections:checkpoints'].includes(modification.udfPath)) {
                assert.equal(modification.args[0].workspaceId, personal._id);
                taskQueries.add(queryId);
                connectionReads.push({ name: modification.udfPath, args: modification.args[0],
                  respond: (page, cursor, metadata) => publish([queryId], page, cursor, metadata) });
              } else if (modification.udfPath === 'agentCredentials:list') {
                assert.equal(modification.args[0].workspaceId, personal._id);
                agentQueries.add(queryId);
                updates.push({ type: 'QueryUpdated', queryId, journal: null, logLines: [],
                  value: { page: agentRows.get(personal._id) ?? [], isDone: true, continueCursor: 'end' } });
              } else if (modification.udfPath === 'organization:search') {
                const [args] = modification.args;
                assert.equal(args.workspaceId,personal._id);
                taskQueries.add(queryId);
                const tasks = args.text === 'primer' ? [task('primer-id','Review primer')] : [];
                updates.push({type:'QueryUpdated',queryId,journal:null,logLines:[],value:{tasks,notes:[],partial:false}});
              } else if (modification.udfPath === 'agenda:today') {
                const [args] = modification.args;
                assert.equal(args.workspaceId, personal._id);
                taskQueries.add(queryId);
                agendaRequested.push({
                  args,
                  respond(sections) {
                    const section = name => ({ items: sections[name] ?? [], partial: false });
                    transition([{
                      type: 'QueryUpdated', queryId, journal: null, logLines: [],
                      value: {
                        localDate: args.localDate, timezone: args.timezone, needsReplan: false, focus: section('focus'),
                        ...(sections.briefing && { briefing: sections.briefing }),
                        planned: section('planned'), overdue: section('overdue'), dueToday: section('dueToday'),
                        followUps: section('followUps'), unplanned: section('unplanned'),
                      },
                    }]);
                  },
                });
              } else if (modification.udfPath === 'agenda:board') {
                const [args] = modification.args;
                assert.equal(args.workspaceId, personal._id);
                taskQueries.add(queryId);
                boardQueries.set(queryId, args);
                const columns = Array.from({ length: args.days }, (_, offset) => ({
                  localDate: new Date(Date.parse(args.from + 'T00:00:00Z') + offset * 86_400_000).toISOString().slice(0, 10),
                  tasks: [], partial: false }));
                updates.push({ type: 'QueryUpdated', queryId, journal: null, logLines: [],
                  value: fixture.board?.(args) ?? { from: args.from, columns } });
              } else if (modification.udfPath === 'alertKeys:briefing') {
                assert.equal(modification.args[0].workspaceId, personal._id);
                taskQueries.add(queryId);
                updates.push({ type: 'QueryUpdated', queryId, journal: null, logLines: [], value: fixture.briefingWindow ?? null });
              } else if (['reminders:due', 'reminders:history', 'pullRequests:list'].includes(modification.udfPath)) {
                const [args] = modification.args;
                assert.equal(args.workspaceId, personal._id);
                taskQueries.add(queryId);
                // Empty unless a test names the reminders that are due and the times they were due before.
                const value = modification.udfPath === 'reminders:due' ? { items: fixture.dueReminders?.(args) ?? [], partial: false, deliveryEnabled: false }
                  : { page: modification.udfPath === 'reminders:history' ? fixture.reminderHistory?.(args) ?? [] : [], isDone: true, continueCursor: 'end' };
                updates.push({ type: 'QueryUpdated', queryId, journal: null, logLines: [], value });
              } else if (modification.udfPath === 'agenda:navCounts') {
                assert.equal(modification.args[0].workspaceId, personal._id);
                taskQueries.add(queryId);
                updates.push({ type: 'QueryUpdated', queryId, journal: null, logLines: [], value: fixture.navCounts ?? {
                  inbox: { count: 0, partial: false }, waiting: { count: 0, partial: false } } });
              } else if (modification.udfPath === 'agenda:upcomingPage') {
                const [args] = modification.args;
                assert.equal(args.workspaceId, personal._id);
                taskQueries.add(queryId);
                upcomingRequested.push({
                  args,
                  respond(items, nextCursor = null) {
                    const until = new Date(`${args.from}T00:00:00Z`);
                    until.setUTCDate(until.getUTCDate() + 7);
                    transition([{
                      type: 'QueryUpdated', queryId, journal: null, logLines: [],
                      value: { from: args.from, timezone: args.timezone, until: until.toISOString().slice(0, 10), items, nextCursor },
                    }]);
                  },
                });
              } else if (['projects:list', 'steps:list', 'links:list', 'links:tracked', 'links:work', 'calendar:list', 'planning:getPreferences','planning:getDayPlan', 'reminders:list', 'reminders:get', 'delivery:status',
                // Read by the Tasks and Notes pages and the phone Projects page; empty unless a test scripts them.
                'agenda:unplannedCommitments', 'agenda:nextUp', 'dayNotes:get', 'organization:lanes',
                // Read by the phone Settings list for its Workspaces row.
                'workspaces:getStartupPreference',
                // The workspace's tags, read by Settings, the Board, task details and the phone Tasks page; none unless a test adds them.
                'tags:list', 'tags:tagged'].includes(modification.udfPath)
                  || (fixture.calendarTray && modification.udfPath === 'tasks:list')) {
                const [args] = modification.args;
                assert.equal(args.workspaceId, personal._id);
                taskQueries.add(queryId);
                const emptyPages = {
                  'calendar:list': {localDate:args.localDate,timezone:'UTC',startAt:Date.parse(args.localDate+'T00:00Z'),
                    endAt:Date.parse(args.localDate+'T00:00Z') + 86_400_000,blocks:[],events:[]},
                  'planning:getPreferences': {timezone:'UTC',revision:0,workHours:[],breaks:[],bufferMinutes:0,
                    discretionaryMinutes:0,lockManuallyMovedBlocks:true},
                  'planning:getDayPlan': args.envelope ? { plan: null } : null,
                  // One reminder read by its ID; a test names the reminders that exist.
                  'reminders:get': fixture.reminder?.(args) ?? null,
                  'delivery:status': { available: false, enabled: false, grantRevision: 0, device: null },
                  'agenda:unplannedCommitments': { items: [], nextCursor: null },
                  'links:work': fixture.work?.(args) ?? {},
                  'agenda:nextUp': { localDate: args.localDate, timezone: 'UTC', partial: false,
                    eligibleCount: 1, heldCount: 0, holds: [],
                    recommendations: [{ ...task('bench/probe', 'Calibrate the probe', 'ready'), reasons: ['Ready'] }] },
                  'dayNotes:get': { note: null },
                  'organization:lanes': { lanes: [], partial: false },
                  'workspaces:getStartupPreference': { revision: 0, isStartup: false, isPersonal: true },
                  'tags:list': fixture.tags ?? [],
                  'tags:tagged': { inbox: [], waiting: [], partial: false },
                };
                if (modification.udfPath === 'calendar:list' && fixture.schedule) {
                  Object.assign(emptyPages['calendar:list'], fixture.schedule(args));
                }
                const value = Object.hasOwn(emptyPages,modification.udfPath) ? emptyPages[modification.udfPath]
                  : { page: fixture.detailPages?.[modification.udfPath] ?? [], isDone: true, continueCursor: 'end' };
                updates.push({ type: 'QueryUpdated', queryId, value, journal: null, logLines: [] });
              } else {
                assert.equal(modification.udfPath, 'tasks:list');
                queries.add(queryId);
                queryAdded.push({ args: modification.args[0] });
              }
            }
            assert.ok(queries.size <= 1, 'only one page should remain subscribed');
            assert.ok(captures.size <= 1, 'only one capture page should remain subscribed');
            transition(updates, { querySet: message.newVersion });
            break;
          }
          case 'Mutation': {
            assert.ok(authenticated);
            const common = { type: 'MutationResponse', requestId: message.requestId, logLines: [] };
            function succeed(result) {
              send({ ...common, success: true, result, ts: timestamp(tick + 1) });
            }
            const [args] = message.args;
            if (message.udfPath === 'activity:undo' && args.eventId !== 'event-local') {
              // The undo of a change a test made itself: the test decides how it ends.
              assert.equal(args.workspaceId, personal._id);
              undoWrites.push({
                args,
                fail(errorData) { send({ ...common, success: false, result: 'Synthetic undo failure', errorData }); },
                succeed() {
                  succeed({ workspacePublicId: personal.publicId, revision: args.expectedRevision + 1, activityEventId: 'undo-event' });
                  transition();
                },
              });
            } else if (message.udfPath === 'activity:undo') {
              assert.equal(args.eventId,'event-local');
              assert.equal(args.expectedRevision,2);
              send({type:'MutationResponse',requestId:message.requestId,success:false,
                result:'Task changed',errorData:{code:'REVISION_CONFLICT',currentRevision:3},logLines:[]});
            } else if (message.udfPath === 'workspaces:ensurePersonal') {
              assert.deepEqual(args, args.openStartup === true ? { openStartup: true } : {});
              succeed(personal);
              transition();
            } else if (message.udfPath === 'alertKeys:issue' && fixture.androidOwner) {
              assert.deepEqual(message.args, [{ workspaceId: personal._id }]);
              // This deployment has no HTTP actions site for background alert checks.
              succeed(null);
              transition();
            } else if (message.udfPath === 'backups:restoreWorkspace') {
              restoreWrites.push({ args, fail() { send({ ...common, success: false, result: 'Unconfirmed restore' }); }, succeed() {
                succeed({ workspaceId: 'fresh-workspace', workspacePublicId: 'fresh-public' });
                transition();
              } });
            } else if (message.udfPath === 'imports:rehearse') {
              rehearsalWrites.push({
                args,
                fail() { send({ ...common, success: false, result: 'Unconfirmed rehearsal' }); },
                succeed() {
                  succeed({ workspacePublicId: 'rehearsal-public', runPublicId: 'run-public' });
                  transition();
                },
              });
            } else if (message.udfPath.startsWith('connections:') || ['connectionFilters:update', 'githubDiscovery:setEnabled'].includes(message.udfPath)) {
              assert.equal(args.workspaceId, personal._id);
              connectionWrites.push({ name: message.udfPath, args,
                fail(errorData) { send({ ...common, success: false, result: 'Synthetic response failure', errorData }); },
                succeed() {
                  if (message.udfPath === 'connections:consent') {
                    succeed({ workspacePublicId: personal.publicId, targetPublicId: 'connection-consent-local', revision: 1,
                      activityEventId: 'consent-event-local' });
                    transition();
                    return;
                  }
                  const streamChange = ['githubDiscovery:setEnabled', 'connections:refreshOutlook', 'connections:cancelOutlookWindow',
                    'connections:setOutlookCadence', 'connections:refreshLinearTeam', 'connections:setLinearCadence', 'connections:setGithubCadence'].includes(message.udfPath);
                  const revision = streamChange ? args.expectedRevision : args.expectedRevision + 1;
                  succeed({ targetPublicId: args.publicId, revision }); transition();
                } });
            } else if (['dispatch:claim', 'dispatch:confirm', 'captainReplies:claim', 'captainReplies:finish'].includes(message.udfPath) && fixture.dispatch) {
              succeed(fixture.dispatch(message.udfPath, args));
              transition();
            } else if (message.udfPath === 'links:observe' && fixture.onObservation) {
              fixture.onObservation(args);
              succeed(null);
              transition();
            } else if (message.udfPath === 'pullRequests:refreshNow') {
              // Opening Pull requests asks GitHub for updates; the fixture has no GitHub repositories.
              assert.deepEqual(args, { workspaceId: personal._id });
              succeed({ queued: 0, repositories: 0, recent: 0, off: 0 });
            } else if (['agentCredentials:issue', 'agentCredentials:revoke', 'agentCredentials:bindOAuth'].includes(message.udfPath)) {
              assert.equal(args.workspaceId, personal._id);
              agentWrites.push({
                name: message.udfPath, args,
                fail() {
                  send({ ...common, success: false, result: 'Synthetic response failure' });
                },
                succeed(row) {
                  const previous = agentRows.get(args.workspaceId) ?? [];
                  const rows = [...previous.filter(item => row.publicId !== item.publicId), row];
                  agentRows.set(args.workspaceId, rows);
                  succeed(message.udfPath === 'agentCredentials:bindOAuth'
                    ? { publicId: row.publicId, oauthBound: true } : row);
                  publish(agentQueries, rows);
                },
              });
            } else {
              const isCapture = message.udfPath === 'captures:apply';
              if (!isCapture) assert.ok(['tasks:apply', 'planning:updatePreferences', 'reminders:create', 'reminders:snooze'].includes(message.udfPath));
              assert.equal(args.workspaceId, personal._id);
              const queue = isCapture ? captureWrites : writes;
              queue.push({
                name: message.udfPath,
                requestId: message.requestId,
                args,
                fail(errorData) {
                  send({ ...common, success: false, result: 'Synthetic mutation failure', errorData });
                },
                // `receipt` overrides what the server reports back, such as the change's activity event.
                succeed(page = [], receipt = {}) {
                  const publicId = args.command?.publicId ?? args.publicId;
                  succeed({
                    workspacePublicId: personal.publicId, targetPublicId: publicId,
                    revision: page.find(row => row.publicId === publicId)?.revision ?? 1,
                    activityEventId: 'activity-event', ...receipt,
                  });
                  publish(isCapture ? captures : queries, page);
                },
              });
            }
            break;
          }
          default:
            throw new Error('unexpected socket message type: ' + message.type);
        }
      } catch (error) {
        unexpected.push(error.message);
        void socket.close();
      }
    });
  });

  return Object.assign(fixture, {
    controlOverviewReads(paths = ['planning:getPreferences', 'agenda:today', 'calendar:list', 'agenda:upcomingPage', 'agenda:unplannedCommitments', 'tasks:list']) {
      overviewReads = Object.fromEntries(paths.map(path => [path, messages()]));
      return overviewReads;
    },
    activeQueries: () => Array.from(sockets).reduce((sum, socket) => sum + socket.queries.size, 0),
    publish: (...args) => { for (const socket of sockets) socket.publish(...args); },
    publishBoard: () => { for (const socket of sockets) socket.publishBoard(); },
    publishCaptures: (...args) => { for (const socket of sockets) socket.publishCaptures(...args); },
    failRead: code => { for (const socket of sockets) socket.failRead(code); },
    changeOwnerWorkspace: () => {
      ownerWorkspace = { ...workspace, _id: 'replacement-workspace', publicId: 'replacement-public' };
    },
    restoreOwnerWorkspace: () => { ownerWorkspace = workspace; },
    rotateNativeAccess() {
      currentTokens = rotatedTokens;
      return currentTokens.accessToken;
    },
    rotate: () => {
      rotationRequested = true;
      for (const socket of sockets) socket.expire();
    },
    expire: () => { for (const socket of sockets) socket.expire(); },
  });
}
