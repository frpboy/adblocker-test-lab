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

/**
 * One check at the start of a run. When it fails, the tests that depend on the lab's own site are not
 * started: they would each wait out the same stalled connection, add load to it, and end up unmeasured
 * anyway. Classification is unchanged: they are INCONCLUSIVE, never blocked, and left out of the score.
 */
export async function checkRunConnection({ signal, timeoutMs, verify = verifyNeutralSameOriginControl, fetchImpl } = {}) {
  const r = await verify('RUN-START', signal, timeoutMs, fetchImpl);
  return { ok: Boolean(r.ok), detail: r.detail, elapsedMs: r.elapsedMs ?? null, attempts: r.attempts ?? null };
}

/** Per-test control: reuses a failed start-of-run check instead of repeating the wait. */
export async function controlForTest(shared, verify) {
  if (shared && shared.ok === false) {
    return {
      ok: false,
      skipped: true,
      detail: `${shared.detail} This test was not run because the connection check at the start of the run failed, so it could not be measured. Run it again when the connection is stable.`
    };
  }
  return verify();
}
