import { ConvexClient, ConvexHttpClient, type ConnectionState } from 'convex/browser';
import { nativeDevelopment, nativeInvoke, nativeServerLabel, nativeSession } from './native-development';
import { api } from './contracts';

type Grant = { userId: string; accessToken: string; refreshToken: string; refreshTokenExpiresAt: number };
type Events = {
  connection: (state: ConnectionState) => void;
  authenticated: () => void;
  expired: (message: string) => void;
};

function hasFields<K extends string>(value: unknown, ...fields: K[]): value is Record<K, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === fields.length
    && fields.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

function nonblank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validGrant(value: unknown): value is Grant {
  return hasFields(value, 'userId', 'accessToken', 'refreshToken', 'refreshTokenExpiresAt')
    && nonblank(value.userId) && nonblank(value.accessToken) && nonblank(value.refreshToken)
    && typeof value.refreshTokenExpiresAt === 'number' && Number.isFinite(value.refreshTokenExpiresAt)
    && value.refreshTokenExpiresAt > 0;
}

export class SignInError extends Error {}

function clockErrorMessage(error: unknown) {
  const code = error instanceof Error ? error.message : error;
  if (nativeSession?.platform === 'linux' && code === 'clock-behind') {
    return 'Your computer’s clock is behind the sign-in server. Sync your system clock and try again.';
  }
  if (nativeSession?.platform === 'windows' && code === 'clock-behind') {
    return 'Your Windows clock is behind the sign-in server. Open Windows Settings → Time & language → Date & time, select Sync now, then try again.';
  }
}

export async function signIn(origin: string, username: string, password: string, events: Events) {
  const issuer = new ConvexHttpClient(origin, {
    logger: false,
    fetch: (input, options) => fetch(input, { ...options, signal: AbortSignal.timeout(15_000) }),
  });
  let result: unknown;
  try {
    result = await issuer.mutation(api.signIn, { username, password });
  } catch {
    throw new SignInError('Could not reach the sign-in service. Check your connection and try again.');
  }
  if (hasFields(result, 'status', 'userError') && result.status === 'error') {
    throw new SignInError('Sign-in failed. Check your username and password.');
  }
  // Auth 2.1 returns a grant inside the already-unwrapped mutation value.
  if (!hasFields(result, 'status', 'tokens') || result.status !== 'complete' || !validGrant(result.tokens)) {
    throw new SignInError('Sign-in could not be confirmed. Try again.');
  }
  let grant = result.tokens;
  return createSession(origin, grant.userId, events, async force => {
    if (!force) return grant.accessToken;
    const rotated = await issuer.mutation(api.refresh, { refreshToken: grant.refreshToken });
    if (hasFields(rotated, 'kind') && rotated.kind === 'noSession') return null;
    if (!hasFields(rotated, 'kind', 'tokens') || rotated.kind !== 'rotated' || !validGrant(rotated.tokens)
        || rotated.tokens.userId !== grant.userId || rotated.tokens.refreshToken === grant.refreshToken) {
      throw new Error('Invalid refresh response');
    }
    grant = rotated.tokens;
    return grant.accessToken;
  }, async () => {
    if (await issuer.mutation(api.signOut, { refreshToken: grant.refreshToken }) !== null) {
      throw new Error('Invalid sign-out acknowledgment');
    }
  });
}

export async function openNativeSession(events: Events, resume: boolean, credentials?: { username: string; password: string }) {
  if (!nativeSession) return undefined;
  if (!resume && !credentials && !nativeDevelopment) {
    throw new SignInError('Enter your username and password to sign in.');
  }
  let owner: unknown = nativeSession.userId;
  try {
    if (!resume && credentials) {
      try {
        await nativeInvoke(`${nativeSession.platform}_sign_in`, credentials);
      } catch (error) {
        const clockMessage = clockErrorMessage(error);
        if (clockMessage) throw new SignInError(clockMessage);
        if (failureCode(error) === 'offline') {
          throw new SignInError('Could not reach the sign-in service. Check your connection and try again.');
        }
        throw new SignInError('Sign-in failed. Check your username and password, then try again.');
      }
    } else {
      try {
        if (await retryTransient(() => nativeInvoke('local_resume')) === 'signed-out') throw 'signed-out';
      } catch (error) {
        if (error !== 'signed-out') throw error;
        if (resume) return undefined;
        await nativeInvoke('local_sign_in');
      }
    }
    if (owner === undefined && nativeSession.interactiveSignIn) {
      owner = await nativeInvoke(`${nativeSession.platform}_session_owner`);
    }
    if (!nonblank(owner)) throw new SignInError('Could not confirm the signed-in account. Try signing in again.');
  } catch (error) {
    if (error instanceof SignInError) throw error;
    const clockMessage = clockErrorMessage(error);
    if (clockMessage) throw new SignInError(clockMessage);
    throw new SignInError(`Could not open the native session. Check the connection to ${nativeServerLabel} and try again.`);
  }
  return createSession(nativeSession.origin, owner, events,
    forceRefresh => nativeInvoke<string>('local_access', { forceRefresh }),
    async () => { await nativeInvoke('local_revoke'); },
    // A failed native refresh drops its in-process binding. Resume re-reads the protected grant.
    async () => await nativeInvoke('local_resume') !== 'signed-out',
  );
}

// A refresh can fail transiently, for example while a phone reconnects after leaving the background
// or when a reply is lost. Each attempt may present the saved refresh token once more. Convex Auth
// revokes a session after three issued successors go unredeemed, so retry at most twice.
const transientRetryDelaysMs = [500, 2_000];
// 'offline' means the native call never reached the server: no connection, so no token was
// presented. A phone that has just woken can take a while to rejoin its network. Wait for it,
// about a minute in all, without spending the budget above. The browser's 'online' event ends a wait early.
const offlineRetryDelaysMs = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];

function failureCode(error: unknown) {
  return error instanceof Error ? error.message : error;
}

function transientFailure(error: unknown) {
  const code = failureCode(error);
  return code === 'retry-required' || code === 'unavailable';
}

/** The delay before trying again after each failure, or undefined once retrying must stop. */
function retryBudget() {
  let transient = 0;
  let offline = 0;
  return (error: unknown): { delay: number; online: boolean } | undefined => {
    if (failureCode(error) === 'offline') {
      return offline < offlineRetryDelaysMs.length ? { delay: offlineRetryDelaysMs[offline++], online: true } : undefined;
    }
    if (transientFailure(error) && transient < transientRetryDelaysMs.length) {
      return { delay: transientRetryDelaysMs[transient++], online: false };
    }
  };
}

function pause(ms: number, wake?: (resume: () => void) => void, untilOnline = false) {
  return new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer);
      if (untilOnline) window.removeEventListener('online', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (untilOnline) window.addEventListener('online', done);
    wake?.(done);
  });
}

async function retryTransient<T>(operation: () => Promise<T>) {
  const next = retryBudget();
  for (;;) {
    try {
      return await operation();
    } catch (error) {
      const retry = next(error);
      if (!retry) throw error;
      await pause(retry.delay, undefined, retry.online);
    }
  }
}

function createSession(
  origin: string, userId: string, events: Events,
  access: (forceRefresh: boolean) => Promise<string | null>, revoke: () => Promise<void>,
  recover?: () => Promise<boolean>,
) {
  let active = true;
  let refreshing: Promise<string | null> | undefined;
  let signingOut = false;
  let unsubscribe: (() => void) | undefined;
  let wakeRecovery: (() => void) | undefined;
  const client = new ConvexClient(origin, { logger: false, expectAuth: true, initialAuthTokenReuse: true });

  function dispose() {
    if (!active) return;
    active = false;
    wakeRecovery?.();
    unsubscribe?.();
    void client.close();
  }

  async function refreshAccess() {
    const next = retryBudget();
    try {
      return await access(true);
    } catch (error) {
      if (!recover) throw error;
      let failure = error;
      for (let retry = next(failure); retry; retry = next(failure)) {
        await pause(retry.delay, wake => { wakeRecovery = wake; }, retry.online);
        wakeRecovery = undefined;
        if (!active || signingOut) return null;
        try {
          // A definitive signed-out resume ends the session; null expires it below.
          if (!await recover()) return null;
          return active && !signingOut ? await access(false) : null;
        } catch (retryError) {
          failure = retryError;
        }
      }
      throw failure;
    }
  }

  function expire(message = 'Session expired. Sign in again.') {
    // Revocation also invalidates live queries. Its acknowledgment owns the UI transition.
    if (!active || signingOut) return;
    dispose();
    events.expired(message);
  }

  async function fetchToken({ forceRefreshToken }: { forceRefreshToken: boolean }) {
    if (signingOut || !active) return null;
    try {
      if (!forceRefreshToken) return await access(false);
      refreshing ??= refreshAccess().finally(() => { refreshing = undefined; });
      const token = await refreshing;
      if (!token && !signingOut) expire();
      return active ? token : null;
    } catch (error) {
      if (!signingOut) expire(clockErrorMessage(error) ?? 'Session refresh could not be confirmed. Reconnect and sign in again.');
      return null;
    }
  }

  function authenticate() {
    client.setAuth(fetchToken, authenticated => {
      if (signingOut || !active) return;
      if (authenticated) events.authenticated();
      else expire();
    });
  }

  return {
    client,
    userId,
    async readCurrentOwnedWorkspace(publicId: string) {
      if (!active || signingOut) throw new Error('Session unavailable');
      // Offline capture recovery must verify current membership. A websocket
      // subscription can replay its cached workspace while reconnecting.
      const token = await access(false);
      if (!token || !active || signingOut) throw new Error('Session unavailable');
      const reader = new ConvexHttpClient(origin, {
        logger: false,
        fetch: (input, options) => fetch(input, { ...options, cache: 'no-store', signal: AbortSignal.timeout(10_000) }),
      });
      reader.setAuth(token);
      return reader.query(api.getOwned, { publicId });
    },
    start() {
      unsubscribe = client.subscribeToConnectionState(state => {
        if (active) events.connection(state);
      });
      events.connection(client.connectionState());
      authenticate();
    },
    expire,
    dispose,
    /**
     * Retry a dropped socket now instead of after the client's backoff. Convex does this itself on the browser's online
     * event, but not when the app returns from the background with the network up. The method is internal to the
     * client (convex 1.51), so a missing one leaves the backoff and the stalled-connection reopen to recover.
     */
    reconnectNow() {
      if (!active || signingOut) return;
      try {
        const manager = (client.client as unknown as { webSocketManager?: { tryReconnectImmediately?: () => void } })
          .webSocketManager;
        manager?.tryReconnectImmediately?.();
      } catch {
        // A closed client has nothing to reconnect.
      }
    },
    /**
     * A new connection on the same sign-in, for a socket that stopped recovering by itself: the effect of reopening the
     * app, without asking the provider to resume. Start the new session and dispose of this one.
     */
    reconnect: () => createSession(origin, userId, events, access, revoke, recover),
    async signOut(clearDelivery: () => Promise<boolean>) {
      signingOut = true;
      wakeRecovery?.();
      try {
        const cleared = await clearDelivery();
        // Revoke the current refresh token even if rotation was already in flight.
        await refreshing;
        if (active) await revoke();
        dispose();
        return cleared;
      } catch {
        signingOut = false;
        if (nativeSession?.interactiveSignIn && !nativeSession.userId) {
          // A protected sign-out can be pending. Explicit resume checks the native journal.
          expire();
        } else if (active) authenticate();
        throw new Error('Sign-out could not be confirmed. Reconnect and try again.');
      }
    },
  };
}

export type Session = Awaited<ReturnType<typeof signIn>>;
