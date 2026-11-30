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

test('control gives a slow connection more time than a short probe limit', async () => {
  let aborted = false;
  const slow = (url, { signal }) =>
    new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        aborted = true;
        const e = new Error('a');
        e.name = 'AbortError';
        reject(e);
      });
      setTimeout(() => resolve({ status: 200 }), 2200);
    });
  const r = await verifyNeutralSameOriginControl('TPA-05', undefined, 1800, slow);
  assert.equal(r.ok, true);
  assert.equal(aborted, false);
});

test('user abort propagates', async () => {
  const ac = new AbortController();
  const f = (url, { signal }) =>
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('a'), { name: 'AbortError' }))));
  const p = verifyNeutralSameOriginControl('X', ac.signal, 1800, f);
  ac.abort();
  await assert.rejects(p, { name: 'AbortError' });
});
