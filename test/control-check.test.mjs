import test from 'node:test';
import assert from 'node:assert/strict';
import {
  verifyNeutralSameOriginControl,
  createConnectionGate,
  runNeedsConnectionCheck,
  CONTROL_GATED_TYPES
} from '../src/lab/control-check.js';

const ok = async () => ({ status: 200 });
const fail = (name) => async () => {
  const e = new Error('x');
  e.name = name;
  throw e;
};

test('control that resolves reports status, time and one attempt', async () => {
  const r = await verifyNeutralSameOriginControl('TPA-01', undefined, 1800, ok);
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 1);
  assert.match(r.detail, /HTTP 200/);
  assert.match(r.detail, /ms/);
});

test('one transient failure is retried and the control passes', async () => {
  let n = 0;
  const flaky = async () => {
    n += 1;
    if (n === 1) return fail('TypeError')();
    return { status: 200 };
  };
  const r = await verifyNeutralSameOriginControl('TPA-01', undefined, 1800, flaky);
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 2);
  assert.match(r.detail, /attempt 2/);
});

test('two failures stay unmeasured, name the error and never claim blocking', async () => {
  const r = await verifyNeutralSameOriginControl('TPA-01', undefined, 1800, fail('TypeError'));
  assert.equal(r.ok, false);
  assert.equal(r.attempts, 2);
  assert.match(r.detail, /TypeError/);
  assert.match(r.detail, /2 attempts/);
  assert.match(r.detail, /cannot attribute failure to adblocking/);
});

test('control slower than the limit is NOT widened: it stays unmeasured with the elapsed time', async () => {
  const slow = (url, { signal }) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => resolve({ status: 200 }), 400);
      signal.addEventListener('abort', () => {
        clearTimeout(t);
        reject(Object.assign(new Error('a'), { name: 'AbortError' }));
      });
    });
  const r = await verifyNeutralSameOriginControl('TPA-05', undefined, 40, slow);
  assert.equal(r.ok, false);
  assert.equal(r.attempts, 2);
  assert.match(r.detail, /AbortError/);
  assert.match(r.detail, /limit 40 ms each/);
  assert.ok(r.elapsedMs >= 70 && r.elapsedMs < 300, `elapsed ${r.elapsedMs}`);
});

test('user abort during the first attempt propagates without a retry', async () => {
  const ac = new AbortController();
  let calls = 0;
  const f = (url, { signal }) => {
    calls += 1;
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('a'), { name: 'AbortError' }))));
  };
  const p = verifyNeutralSameOriginControl('X', ac.signal, 1800, f);
  ac.abort();
  await assert.rejects(p, { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('user abort between attempts propagates and makes no third request', async () => {
  const ac = new AbortController();
  let calls = 0;
  const f = async () => {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error('x'), { name: 'TypeError' });
    ac.abort();
    throw Object.assign(new Error('a'), { name: 'AbortError' });
  };
  await assert.rejects(verifyNeutralSameOriginControl('X', ac.signal, 1800, f), { name: 'AbortError' });
  assert.equal(calls, 2);
});

test('a hidden page is named in the failure detail', async () => {
  const prev = globalThis.document;
  globalThis.document = { visibilityState: 'hidden' };
  try {
    const r = await verifyNeutralSameOriginControl('X', undefined, 1800, fail('TypeError'));
    assert.equal(r.ok, false);
    assert.match(r.detail, /page was in the background/);
  } finally {
    if (prev === undefined) delete globalThis.document;
    else globalThis.document = prev;
  }
});

test('a visible page is not blamed', async () => {
  const prev = globalThis.document;
  globalThis.document = { visibilityState: 'visible' };
  try {
    const r = await verifyNeutralSameOriginControl('X', undefined, 1800, fail('TypeError'));
    assert.doesNotMatch(r.detail, /background/);
  } finally {
    if (prev === undefined) delete globalThis.document;
    else globalThis.document = prev;
  }
});

test('only tests that depend on the lab site trigger the start-of-run check', () => {
  assert.equal(runNeedsConnectionCheck([{ type: 'cosmetic_dom' }, { type: 'external_domain_probe' }]), false);
  assert.equal(runNeedsConnectionCheck([{ type: 'cosmetic_dom' }, { type: 'url_pattern_probe' }]), true);
  for (const t of ['url_pattern_probe', 'pixel_probe', 'script_tag_probe', 'xhr_pattern_probe', 'monetag_isolated_block'])
    assert.ok(CONTROL_GATED_TYPES.has(t), t);
  assert.equal(runNeedsConnectionCheck([]), false);
});

const bad = (id, sig, t) => verifyNeutralSameOriginControl(id, sig, t, fail('AbortError'));
const good = (id, sig, t) => verifyNeutralSameOriginControl(id, sig, t, ok);

test('a failed shared check skips fresh gated tests without any request and says why', async () => {
  let own = 0;
  const gate = createConnectionGate({ timeoutMs: 40, verify: bad });
  await gate.start();
  const r = await gate.control(async () => { own += 1; return { ok: true, detail: 'x' }; });
  assert.equal(r.ok, false);
  assert.equal(r.skipped, true);
  assert.equal(own, 0);
  assert.match(r.detail, /AbortError/);
  assert.match(r.detail, /not run because the shared connection check/);
  assert.deepEqual(gate.snapshot(), { ok: false, elapsedMs: gate.snapshot().elapsedMs, attempts: 2, checks: 1, skipped: 1 });
});

test('a passing or never-started shared check leaves the per-test control exactly as before', async () => {
  let own = 0;
  const own1 = async () => { own += 1; return { ok: true, detail: 'per-test' }; };
  const gate = createConnectionGate({ timeoutMs: 40, verify: good });
  await gate.start();
  assert.equal((await gate.control(own1)).detail, 'per-test');
  assert.equal((await createConnectionGate({ verify: bad }).control(own1)).detail, 'per-test');
  assert.equal(own, 2);
  assert.equal(gate.snapshot().skipped, 0);
});

test('a stale failure is re-checked once, shared by concurrent tests, so a recovered connection is not written off', async () => {
  let t = 0;
  let calls = 0;
  const verify = async (id) => {
    calls += 1;
    return calls === 1 ? { ok: false, detail: 'down', attempts: 2, elapsedMs: 5000 } : { ok: true, detail: 'up' };
  };
  const gate = createConnectionGate({ verify, now: () => t, recheckAfterMs: 4000 });
  await gate.start();
  t = 1000;
  assert.equal((await gate.control(async () => ({ ok: true, detail: 'own' }))).skipped, true);
  t = 6000;
  const [a, b] = await Promise.all([
    gate.control(async () => ({ ok: true, detail: 'own-a' })),
    gate.control(async () => ({ ok: true, detail: 'own-b' }))
  ]);
  assert.equal(a.detail, 'own-a');
  assert.equal(b.detail, 'own-b');
  assert.equal(calls, 2);
  assert.equal(gate.snapshot().ok, true);
  assert.equal(gate.snapshot().skipped, 1);
});

test('a stale failure that is still failing keeps skipping and rechecks only once per window', async () => {
  let t = 0;
  let calls = 0;
  const verify = async () => { calls += 1; return { ok: false, detail: 'down', attempts: 2, elapsedMs: 5000 }; };
  const gate = createConnectionGate({ verify, now: () => t, recheckAfterMs: 4000 });
  await gate.start();
  t = 5000;
  const rs = await Promise.all([1, 2, 3].map(() => gate.control(async () => ({ ok: true }))));
  assert.ok(rs.every((r) => r.skipped));
  assert.equal(calls, 2);
  assert.equal(gate.snapshot().skipped, 3);
});

test('a stopped run rejects the same way the per-test control does', async () => {
  const ctl = new AbortController();
  ctl.abort();
  const gate = createConnectionGate({ signal: ctl.signal, timeoutMs: 40, verify: bad });
  await assert.rejects(gate.start(), /Abort/);
});
