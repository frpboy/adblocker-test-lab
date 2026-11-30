const pageVisibility = () =>
  typeof document !== 'undefined' && document.visibilityState ? document.visibilityState : 'unknown';

/**
 * Neutral same-origin request that must succeed before a first-party probe result can mean anything.
 * One failed attempt is retried once with the same limit the probes use, so a brief mobile interruption is
 * not evidence about filtering, while a control slower than the probes is still reported as unmeasured
 * instead of making slow-network probe results look comparable. Every outcome says how long it took, how many attempts
 * were made and whether the page was in the background, so an unmeasured test explains itself.
 */
export async function verifyNeutralSameOriginControl(testId, abortSignal, timeoutMs = 1800, fetchImpl) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { ok: false, detail: 'navigator.onLine === false (offline)' };
  }
  const doFetch = fetchImpl || ((url, init) => fetch(url, init));
  const limit = timeoutMs;
  const maxAttempts = 2;
  let hiddenSeen = pageVisibility() === 'hidden';
  let lastErrorName = '';
  let totalMs = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const started = Date.now();
    const controller = new AbortController();
    const onUserAbort = () => controller.abort();
    abortSignal?.addEventListener('abort', onUserAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), limit);
    try {
      const res = await doFetch(`/?adshield_neutral_ctrl=${encodeURIComponent(testId)}`, {
        method: 'GET',
        cache: 'no-store',
        signal: controller.signal
      });
      const elapsed = Date.now() - started;
      if (pageVisibility() === 'hidden') hiddenSeen = true;
      return {
        ok: true,
        elapsedMs: totalMs + elapsed,
        attempts: attempt,
        detail: `Neutral same-origin control resolved (HTTP ${res.status}) in ${elapsed} ms${attempt > 1 ? ` on attempt ${attempt}` : ''}.`
      };
    } catch (err) {
      if (abortSignal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      totalMs += Date.now() - started;
      lastErrorName = err?.name || 'NetworkError';
      if (pageVisibility() === 'hidden') hiddenSeen = true;
    } finally {
      clearTimeout(timer);
      abortSignal?.removeEventListener('abort', onUserAbort);
    }
  }
  return {
    ok: false,
    elapsedMs: totalMs,
    attempts: maxAttempts,
    detail: `Neutral same-origin control failed (${lastErrorName}) on ${maxAttempts} attempts over ${totalMs} ms (limit ${limit} ms each)${
      hiddenSeen ? '; the page was in the background during the check' : ''
    }; cannot attribute failure to adblocking.`
  };
}

// Test types that need the neutral same-origin request to work before their result means anything.
export const CONTROL_GATED_TYPES = new Set([
  'url_pattern_probe',
  'pixel_probe',
  'script_tag_probe',
  'xhr_pattern_probe',
  'monetag_isolated_block'
]);

export const runNeedsConnectionCheck = (tests = []) => tests.some((t) => CONTROL_GATED_TYPES.has(t.type));

export const CONNECTION_RECHECK_AFTER_MS = 4000;

/**
 * One shared connection check per run. It starts alongside the tests, so tests that do not depend on the
 * lab's own site are never held up by it. A gated test waits for it. If it failed, the test is not started
 * (it would wait out the same stalled connection, add load to it, and end up unmeasured anyway), unless the
 * failure is older than a few seconds: then one shared re-check runs first, so a connection that recovered
 * mid-run is not written off. Skipped tests are INCONCLUSIVE, never blocked, and stay out of the score.
 */
export function createConnectionGate({
  signal,
  timeoutMs,
  verify = verifyNeutralSameOriginControl,
  fetchImpl,
  now = Date.now,
  recheckAfterMs = CONNECTION_RECHECK_AFTER_MS
} = {}) {
  const state = { ok: null, detail: '', elapsedMs: null, attempts: null, checkedAt: 0, checks: 0, skipped: 0 };
  let inflight = null;
  const run = (id) => {
    inflight = (async () => {
      try {
        const r = await verify(id, signal, timeoutMs, fetchImpl);
        state.ok = Boolean(r.ok);
        state.detail = r.detail || '';
        state.elapsedMs = r.elapsedMs ?? null;
        state.attempts = r.attempts ?? null;
        state.checkedAt = now();
        state.checks += 1;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  };
  return {
    start() {
      const p = run('RUN-START');
      p.catch(() => {}); // a stopped run rejects; the gated tests see the same abort
      return p;
    },
    async control(verifyOwn) {
      if (inflight) await inflight;
      if (state.ok === null || state.ok) return verifyOwn();
      if (now() - state.checkedAt >= recheckAfterMs) {
        await (inflight || run('RUN-RECHECK'));
        if (state.ok) return verifyOwn();
      }
      state.skipped += 1;
      return {
        ok: false,
        skipped: true,
        detail: `${state.detail} This test was not run because the shared connection check for this run failed, so it could not be measured.`
      };
    },
    snapshot() {
      const { ok, elapsedMs, attempts, checks, skipped } = state;
      return { ok, elapsedMs, attempts, checks, skipped };
    }
  };
}
