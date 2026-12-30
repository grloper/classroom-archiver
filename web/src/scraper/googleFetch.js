/**
 * Authorized fetch against Google's REST APIs.
 *
 * Follows Google's published error guidance: exponential backoff with jitter
 * for 429, 5xx and the 403 "rate limit" reasons, and a fresh token on 401.
 * It also covers what a browser adds on top: dropped connections (including
 * halfway through a file), and requests that hang without ever failing.
 * https://developers.google.com/workspace/drive/api/guides/handle-errors
 */

const RATE_REASONS = new Set([
  'rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded', 'sharingRateLimitExceeded',
  'RATE_LIMIT_EXCEEDED', 'RESOURCE_EXHAUSTED', 'backendError', 'internalError'
]);
const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const MAX_WAIT = 64_000;
const PART_SIZE = 8 * 1024 * 1024;

export class GoogleApiError extends Error {
  constructor(message, { status = 0, reason = '' } = {}) {
    super(message);
    this.name = 'GoogleApiError';
    this.status = status; // HTTP status; 0 means no answer arrived at all
    this.reason = reason; // Google's machine-readable reason
  }
}

export const isAbort = (err, signal) => Boolean(signal?.aborted) || err?.code === 'user-abort';

export function abortError() {
  const err = new Error('Stopped.');
  err.name = 'AbortError';
  err.code = 'user-abort';
  return err;
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const stop = () => { clearTimeout(timer); reject(abortError()); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });
}

/** Waiting for the person to sign in again must not outlive the Stop button. */
function orAbort(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const stop = () => reject(abortError());
    signal.addEventListener('abort', stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

// When Google says "slow down", every request of this sign-in waits, not just
// the one that was refused. Otherwise parallel downloads keep the quota spent.
const pausedUntil = new WeakMap();

const GOOGLE_HOST = /(^|\.)(googleapis\.com|google\.com|googleusercontent\.com)$/;

export async function googleFetch(session, url, options = {}) {
  const { protocol, hostname } = new URL(url);
  if (protocol !== 'https:' || !GOOGLE_HOST.test(hostname)) throw new GoogleApiError('Refused to send the sign-in to a non-Google address.');
  const { responseType = 'json', retries = 5, signal, headers = {}, method = 'GET', stallMs = 120_000, resume = true } = options;
  const wait = session.sleep || sleep;
  const received = { parts: [], size: 0 }; // survives retries, so a dropped download continues
  let attempt = 0;
  let renewals = 0;
  let farthest = 0;

  for (;;) {
    if (signal?.aborted) throw abortError();
    const pause = (pausedUntil.get(session) || 0) - Date.now();
    if (pause > 0) await wait(pause, signal);

    const token = await orAbort(session.getToken(), signal);
    const watch = stallWatch(signal, stallMs);
    let failure;
    try {
      const res = await fetch(url, {
        method,
        signal: watch.signal,
        headers: {
          Authorization: `Bearer ${token}`,
          ...headers,
          ...(received.size ? { Range: `bytes=${received.size}-` } : {})
        }
      });
      watch.touch();

      if (res.ok) {
        if (responseType === 'blob') return await readBlob(res, received, watch);
        return responseType === 'text' ? await res.text() : await res.json();
      }
      failure = await readError(res);
      if (res.status === 416 && received.size) {
        received.parts = [];
        received.size = 0;
        failure.retry = true;
      }
      const after = Number(res.headers.get('retry-after'));
      if (after > 0) failure.waitMs = after * 1000;
    } catch (err) {
      if (signal?.aborted) throw abortError();
      failure = new GoogleApiError(
        watch.stalled ? 'Google stopped answering.' : `The connection to Google dropped (${err.message}).`,
        { status: 0, reason: watch.stalled ? 'timeout' : 'network' }
      );
    } finally {
      watch.done();
    }

    // A slow line that keeps delivering is not a failure, however often it drops.
    if (!resume) Object.assign(received, { parts: [], size: 0 });
    if (received.size > farthest) {
      farthest = received.size; // Never lowered, so starting over is not mistaken for progress.
      attempt = 0;
    }

    if (failure.status === 401) {
      if (renewals >= 2) throw failure;
      renewals += 1;
      dropToken(session, token);
      continue;
    }

    const limited = failure.status === 429 || (failure.status === 403 && RATE_REASONS.has(failure.reason));
    const retryable = failure.retry || limited || failure.status === 0 || RETRY_STATUS.has(failure.status);
    // A spent quota refills within a minute or two, so it is worth waiting longer for.
    if (!retryable || attempt >= retries + (limited && retries ? 2 : 0)) throw failure;

    const backoff = Math.min(1000 * 2 ** attempt, MAX_WAIT) + Math.floor(Math.random() * 400);
    const delay = Math.min(Math.max(backoff, failure.waitMs || 0), MAX_WAIT * 2);
    attempt += 1;
    if (limited) pausedUntil.set(session, Date.now() + delay);
    session.onWait?.(delay, limited);
    await wait(delay, signal);
  }
}

function dropToken(session, token) {
  if (typeof session.dropToken === 'function') session.dropToken(token);
  else if (session.accessToken === token) {
    session.accessToken = null;
    session.expiresAt = 0;
  }
}

/** Aborts a request when nothing has arrived for `stallMs`; every byte resets the clock. */
export function stallWatch(outer, stallMs) {
  const controller = new AbortController();
  const forward = () => controller.abort();
  let timer;
  const watch = {
    signal: controller.signal,
    stalled: false,
    touch() {
      clearTimeout(timer);
      timer = setTimeout(() => { watch.stalled = true; controller.abort(); }, stallMs);
    },
    stop: forward,
    done() {
      clearTimeout(timer);
      outer?.removeEventListener('abort', forward);
    }
  };
  outer?.addEventListener('abort', forward, { once: true });
  watch.touch();
  return watch;
}

export async function readBlob(res, received, watch, onSize = () => {}) {
  if (received.size && res.status !== 206) { // The server sent the file from the start again.
    received.parts = [];
    received.size = 0;
  }
  const type = (res.headers.get('content-type') || '').split(';')[0].trim();
  let chunks = [];
  let pending = 0;
  // Finished parts become Blobs, which the browser can move out of memory.
  const flush = () => {
    if (!pending) return;
    received.parts.push(new Blob(chunks));
    received.size += pending;
    chunks = [];
    pending = 0;
  };
  if (res.body) {
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        watch.touch();
        chunks.push(value);
        pending += value.length;
        onSize(received.size + pending);
        watch.signal?.throwIfAborted();
        if (pending >= PART_SIZE) flush();
      }
    } catch (err) {
      reader.cancel().catch(() => {});
      throw err;
    } finally {
      flush();
    }
  }
  return new Blob(received.parts, { type });
}

async function readError(res) {
  const body = await res.json().catch(() => null);
  const error = body?.error;
  const reason =
    error?.errors?.[0]?.reason ||
    error?.details?.find?.((d) => d?.reason)?.reason ||
    error?.status ||
    '';
  const text = error?.message || body?.error_description || res.statusText || 'no details given';
  const failure = new GoogleApiError(`Google API error ${res.status}: ${text}`, { status: res.status, reason });
  // A refusal in Google's own format is final. A bare page saying 403 is its
  // front door being overloaded or suspicious, and passes.
  if (res.status === 403 && !error) Object.assign(failure, { retry: true, reason: 'no_answer' });
  return failure;
}
