import assert from "node:assert/strict";

const paginationOpts = { numItems: 20, cursor: null };

export async function savedRows(control, workspaceId) {
  const query = name => control.query(name, { workspaceId, paginationOpts });
  const [captures, activity] = await Promise.all([query("captures:list"), query("activity:list")]);
  assert.ok(captures.isDone && activity.isDone, "Expected all rows in the disposable workspace");
  return { captures: captures.page, creates: activity.page.filter(event => event.action === "capture.create") };
}

export async function assertCommitted(control, scope, record) {
  const { captures, creates } = await savedRows(control, scope.workspaceId);
  assert.equal(captures.length, 1);
  assert.equal(creates.length, 1);
  assert.equal(captures[0].publicId, record.publicId);
  assert.equal(captures[0].body, record.body);
  assert.equal(captures[0].revision, 1);
  assert.equal(creates[0].targetPublicId, record.publicId);
  assert.equal(creates[0].targetKind, "capture");
  assert.equal(creates[0].revision, 1);
  return creates[0].eventId;
}

// All frames travel to the real loopback deployment. Keep the first successful
// capture acknowledgement from reaching the SDK until the app is stopped.
export async function withholdCaptureAck(page) {
  const ack = Promise.withResolvers();
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:3230\/api\/[\d.]+\/sync$/, socket => {
    const server = socket.connectToServer();
    let request;
    socket.onMessage(frame => {
      const message = JSON.parse(frame);
      if (message.type === "Mutation" && message.udfPath === "captures:apply") {
        request = { id: message.requestId, args: message.args[0] };
      }
      server.send(frame);
    });
    server.onMessage(frame => {
      const message = JSON.parse(frame);
      if (request && message.type === "MutationResponse" && message.requestId === request.id && message.success) {
        ack.resolve(request.args);
      } else {
        socket.send(frame);
      }
    });
  });
  return ack;
}
