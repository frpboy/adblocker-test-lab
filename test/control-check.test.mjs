import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyNeutralSameOriginControl } from '../src/lab/control-check.js';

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
