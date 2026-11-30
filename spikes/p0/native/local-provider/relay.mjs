import { once } from "node:events";
import { createConnection, createServer } from "node:net";

const host = "127.0.0.1";

export function withSubscriptionRelay(action) {
  return withLoopbackRelay(3210, action);
}

// An explicit upstream port lets the relay tests use an isolated loopback server.
export async function withLoopbackRelay(upstreamPort, action, observeDownstream) {
  const pairs = new Set();
  let cut = false;
  let restored = false;
  let connectionsBeforeCut = 0;
  let connectionsAfterRestore = 0;
  let connectionsCut = 0;
  let refusedWhileCut = 0;
  let lostMutation;

  const server = createServer({ allowHalfOpen: true }, downstream => {
    if (cut) {
      refusedWhileCut++;
      downstream.destroy();
      return;
    }

    const upstream = createConnection({ host, port: upstreamPort, allowHalfOpen: true });
    const pair = {
      established: false,
      isLive: () => pair.established && !downstream.destroyed && !upstream.destroyed,
      destroy() {
        downstream.destroy();
        upstream.destroy();
      },
    };
    pairs.add(pair);
    pair.closed = Promise.all([downstream, upstream].map(socket => new Promise(resolve => {
      socket.on("error", pair.destroy);
      socket.once("close", () => {
        if (!socket.readableEnded || !socket.writableFinished) pair.destroy();
        resolve();
      });
    }))).then(() => pairs.delete(pair));

    upstream.once("connect", () => {
      if (downstream.destroyed || upstream.destroyed) return;
      pair.established = true;
      if (restored) connectionsAfterRestore++;
      else connectionsBeforeCut++;
    });
    observeDownstream?.(downstream);
    downstream.pipe(upstream);
    if (lostMutation && lostMutation.matches < 2) {
      // Only this disposable test observes the first bounded REST request on a new connection.
      // Discard its headers and body as soon as we identify the path. Keep counts only.
      const probe = lostMutation;
      let prefix = Buffer.alloc(0);
      let loseResponse = false;
      const inspect = chunk => {
        prefix = Buffer.concat([prefix, chunk.subarray(0, 8192 - prefix.length)]);
        const headers = prefix.indexOf("\r\n\r\n");
        const matched = headers >= 0 && prefix.subarray(headers + 4).includes(probe.path);
        if (matched) {
          loseResponse = ++probe.matches === 1;
          if (!loseResponse) probe.retryAfterMs = performance.now() - probe.lostAt;
        }
        if (matched || prefix.length === 8192 || (prefix.length >= 19 && !prefix.subarray(0, 19).equals(Buffer.from("POST /api/mutation ")))) {
          downstream.off("data", inspect);
          prefix = Buffer.alloc(0);
        }
      };
      downstream.on("data", inspect);
      upstream.once("data", chunk => {
        if (loseResponse) {
          probe.dropped = chunk.toString("ascii", 0, 12) === "HTTP/1.1 200";
          probe.lostAt = performance.now();
          // An explicit transient gateway result keeps an HTTP client's automatic socket retry
          // from standing in for the application's own pending-receipt retry.
          downstream.end("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
          upstream.resume();
        } else {
          downstream.write(chunk);
          upstream.pipe(downstream);
        }
      });
      upstream.once("end", () => downstream.end());
    } else upstream.pipe(downstream);
  });

  function disconnect() {
    if (cut) return;
    cut = true;
    let live = 0;
    for (const pair of pairs) {
      if (pair.isLive()) live++;
      pair.destroy();
    }
    connectionsCut += live;
    if (live === 0) throw new Error("Relay cut had no established connection");
  }

  function restore() {
    if (!cut) return;
    restored = true;
    cut = false;
  }

  function evidence() {
    return { connectionsBeforeCut, connectionsCut, refusedWhileCut, connectionsAfterRestore, cut };
  }

  server.listen({ host, port: 0, exclusive: true });
  await once(server, "listening");
  try {
    function loseFirstMutationResponse(path) {
      if (lostMutation) throw new Error("Response loss already armed");
      lostMutation = { path: Buffer.from(JSON.stringify(path)), matches: 0, dropped: false };
      return () => ({ matches: lostMutation.matches, dropped: lostMutation.dropped, retryAfterMs: lostMutation.retryAfterMs });
    }
    return await action({ port: server.address().port, disconnect, restore, evidence, loseFirstMutationResponse });
  } finally {
    const serverClosed = new Promise(resolve => server.close(resolve));
    for (const pair of pairs) pair.destroy();
    await Promise.all([serverClosed, ...Array.from(pairs, pair => pair.closed)]);
  }
}
