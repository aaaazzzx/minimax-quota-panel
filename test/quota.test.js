import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { extractQuota } from '../quota.js';
import MiniMaxQuotaPanel from '../index.js';

const hourAt = (h, m = 0) => new Date(2026, 11, 20, h, m).getTime();
const payload = () => ({
  base_resp: { status_code: 0, status_msg: 'success' },
  model_remains: [
    { model_name: 'general', current_interval_remaining_percent: 54, current_weekly_remaining_percent: 35,
      end_time: hourAt(5), weekly_end_time: hourAt(24), current_interval_status: 1, current_weekly_status: 1 },
    { model_name: 'video', current_interval_remaining_percent: 0, current_weekly_remaining_percent: 100 },
  ],
});

test('returns only normalized language quota fields and drops other pools', () => {
  const data = extractQuota(payload());
  assert.deepEqual(data, {
    hourly: { remaining: 54, resetAt: hourAt(5), status: 'active' },
    weekly: { remaining: 35, resetAt: hourAt(24), status: 'active' },
  });
  assert.equal('model_remains' in data, false);
  assert.equal('current_interval_total_count' in data, false);
});

test('invalid counts, reset times, status, and pools fail explicitly', () => {
  for (const field of ['current_interval_remaining_percent', 'current_weekly_remaining_percent']) {
    for (const value of [undefined, '50', NaN, -1, 101]) {
      const sample = payload(); sample.model_remains[0][field] = value;
      assert.throws(() => extractQuota(sample));
    }
  }
  for (const timestamp of [0, undefined, '123', 5]) {
    const sample = payload(); sample.model_remains[0].end_time = timestamp;
    assert.throws(() => extractQuota(sample));
  }
  const failed = payload(); failed.base_resp.status_code = 1003;
  assert.throws(() => extractQuota(failed));
  const missing = payload(); missing.model_remains.shift();
  assert.throws(() => extractQuota(missing));
});

test('zero remaining is still distinct from an absent window limit', () => {
  const sample = payload();
  sample.model_remains[0].current_interval_remaining_percent = 0;
  assert.equal(extractQuota(sample).hourly.status, 'exhausted');
  sample.model_remains[0].current_interval_status = 3;
  assert.equal(extractQuota(sample).hourly.status, 'unlimited');
});

function fakeHost(handler, timeout = undefined) {
  const scope = { calls: [], cleanups: [], dispose() { while (this.cleanups.length) this.cleanups.pop()(); } };
  const ctx = {
    connection: { fetch: { register: () => () => {} } },
    provide() {},
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') scope.cleanups.push(cleanup); },
  };
  const host = new MiniMaxQuotaPanel(ctx, timeout);
  host.spawnQuery = (command, argv, options) => {
    scope.calls.push({ command, argv, options });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => { child.killed = true; };
    queueMicrotask(() => handler(child, command, argv, options));
    return child;
  };
  const home = '/fake-minimax-home';
  process.env.MINIMAX_QUOTA_PANEL_TEST_HOME = home;
  return { host, home, scope };
}

test('uses only the fixed read-only command, coalesces calls, and honors forced refresh', async t => {
  const { host, home, scope } = fakeHost((child, command, argv, options) => {
    assert.equal(command, process.execPath);
    assert.deepEqual(argv.slice(-6), ['quota', 'show', '--output', 'json', '--non-interactive', '--quiet']);
    assert.equal(options.env.HOME, home);
    assert.equal(options.env.USERPROFILE, home);
    assert.equal(options.env.ELECTRON_RUN_AS_NODE, '1');
    assert.deepEqual(Object.keys(options.env).sort(), ['ELECTRON_RUN_AS_NODE', 'HOME', 'PATH', 'PATHEXT', 'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE', 'WINDIR']);
    assert.equal(options.cwd, home);
    assert.equal(options.windowsHide, true);
    child.stdout.write(JSON.stringify(payload()));
    child.emit('close', 0, null);
  });
  t.after(() => scope.dispose());
  const pending = host.read();
  const a = await pending;
  assert.equal(scope.calls.length, 1);
  assert.equal(a.hourly.remaining, 54);
  const cached = await host.read();
  assert.equal(cached, a);
  assert.equal(scope.calls.length, 1);
  const forced = await host.getQuota({ force: true });
  assert.notEqual(forced, a);
  assert.equal(scope.calls.length, 2);
  assert.equal(forced.hourly.remaining, 54);
});

test('optimized Host keeps no timers and caches successful reads only', async t => {
  const { host, scope } = fakeHost(child => {
    child.stdout.write(JSON.stringify(payload()));
    child.emit('close', 0, null);
  });
  t.after(() => scope.dispose());
  // No setInterval / expiry timer: the visible panel owns all scheduling.
  assert.equal(host.timer, undefined);
  assert.equal(host.expiryTimer, undefined);
  const first = await host.read();
  const second = await host.read();
  assert.equal(second, first);
  assert.equal(scope.calls.length, 1);
  const forced = await host.read({ force: true });
  assert.notEqual(forced, first);
  assert.equal(scope.calls.length, 2);
});

test('errors are never cached so the caller controls retry backoff', async t => {
  const { host, scope } = fakeHost(child => child.emit('error', new Error('offline')));
  t.after(() => scope.dispose());
  const first = await host.read();
  assert.equal(first.reason, 'missing');
  const second = await host.read();
  assert.equal(second.reason, 'missing');
  assert.equal(scope.calls.length, 2);
});

test('missing Node runtime returns a missing error', async t => {
  const { host, scope } = fakeHost(child => child.emit('error', Object.assign(new Error('not found'), { code: 'ENOENT' })));
  t.after(() => scope.dispose());
  const value = await host.read();
  assert.deepEqual({ ...value, checkedAt: 0 }, { state: 'error', reason: 'missing', checkedAt: 0 });
});

test('authentication and malformed responses do not leak raw CLI output', async t => {
  for (const [expected, exit, output] of [['auth', 3, 'raw private diagnostics'], ['format', 0, 'not JSON'], ['query', 1, 'raw-error']]) {
    const { host, scope } = fakeHost(child => {
      child.stdout.write(output);
      child.stderr.write('secret-bearing diagnostic');
      child.emit('close', exit, null);
    });
    t.after(() => scope.dispose());
    const value = await host.read();
    assert.deepEqual({ ...value, checkedAt: 0 }, { state: 'error', reason: expected, checkedAt: 0 });
    assert.deepEqual(Object.keys(value).sort(), ['checkedAt', 'reason', 'state']);
  }
});

test('a hung child is killed and a late response cannot replace the error', async t => {
  let hung;
  const { host, scope } = fakeHost(child => { hung = child; }, 5);
  t.after(() => scope.dispose());
  const value = await host.read();
  assert.equal(hung.killed, true);
  assert.equal(value.reason, 'query');
  hung.stdout.write(JSON.stringify(payload()));
  hung.emit('close', 0, null);
  // Errors are not cached: a retry starts a fresh query. The late stdout
  // from the killed child must still not change the stored snapshot.
  const before = host.snapshot;
  assert.equal(before, value);
  const retry = await host.read();
  assert.equal(retry.reason, 'query');
  assert.notEqual(retry, value);
});

test('bounded output rejects an oversized buffer', async t => {
  const { host, scope } = fakeHost(child => {
    child.stdout.write(Buffer.alloc(262145));
    child.emit('close', 0, null);
  });
  t.after(() => scope.dispose());
  const value = await host.read();
  assert.equal(value.reason, 'format');
});
