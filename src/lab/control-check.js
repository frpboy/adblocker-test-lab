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
