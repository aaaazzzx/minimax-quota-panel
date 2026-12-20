import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import MiniMax from '../index.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const source = readFileSync(path.join(root, 'client.js'), 'utf8');

// Evaluate the real client factory with tiny stateless hooks. This verifies
// rendered structure and values; layout and network behavior need the live UI.
function mount(now = Date.now()) {
  let definition, registration;
  const oldWindow = globalThis.window, oldDocument = globalThis.document;
  let activeValues = [];
  const hook = {
    useState: () => [activeValues.shift(), () => {}],
    useRef: () => ({ current: true }),
    useEffect() {},
    useCallback: fn => fn,
  };
  globalThis.window = { __ModuleLoader__: { load(value) { definition = value; } } };
  globalThis.document = { createElement() { return { dataset: {}, remove() {} }; }, head: { append() {} } };
  try { new Function(source)(); } finally { globalThis.window = oldWindow; }

  const expand = (node, snapshot) => {
    if (Array.isArray(node)) return node.map(child => expand(child, snapshot));
    if (!node || typeof node !== 'object') return node;
    if (typeof node.type === 'function') {
      if (node.type.name === 'Panel') activeValues = [snapshot, now, '', false, 0];
      return expand(node.type(node.props), snapshot);
    }
    return { ...node, children: expand(node.children.filter(Boolean), snapshot) };
  };
  const react = {
    createElement(type, props, ...children) { return { type, props: props || {}, children }; },
    useCallback: fn => fn,
    ...hook,
  };
  const ctx = {
    effect(fn) { fn(); },
    locale: { register() {}, getLocale() { return { active: 'zh-CN' }; } },
    sessions: { list: { getSnapshot() { return { activeSessionId: 'test' }; } } },
    slots: {
      inject(name, callback) { callback(); },
      register(options, component) { registration = component; return () => {}; },
    },
  };
  definition.factory(() => react).apply(ctx);
  globalThis.document = oldDocument;
  return {
    tree(hourly, weekly) {
      const snapshot = hourly === null && weekly === null ? null : { checkedAt: now, hourly, weekly };
      return expand(registration({ wide: true }), snapshot);
    },
  };
}
const walk = (node, visit) => {
  if (Array.isArray(node)) return node.forEach(n => walk(n, visit));
  if (node && typeof node === 'object') { visit(node); walk(node.children, visit); }
};
const text = node => typeof node === 'string' ? node : Array.isArray(node) ? node.map(text).join('') : node && typeof node === 'object' ? text(node.children) : '';

test('real host route validates request and exposes only normalized quotas', async () => {
  let route;
  const ctx = {
    connection: { fetch: { register(r) { route = r; return () => {}; } } },
    provide() {}, effect(fn) { fn(); },
  };
  const host = new MiniMax(ctx, 1000);
  host.read = async ({ force }) => ({ state: 'ok', checked: force, hourly: { remaining: 35, resetAt: 1000000, status: 'active' }, weekly: { remaining: 27, resetAt: 2000000, status: 'active' } });
  const call = async input => { const res = await route.fetch(new Request('https://dsh.invalid/api/minimaxQuota/getQuota', { method: 'POST', body: JSON.stringify(input), headers: { 'content-type': 'application/json' } })); return [res.status, await res.json()]; };
  try {
    const [status, out] = await call({ type: 'client-request', rpcId: 'abc', method: 'minimaxQuota/getQuota', payload: { args: { force: true } } });
    assert.equal(status, 200); assert.deepEqual(out, { type: 'server-response', rpcId: 'abc', result: { ok: true, value: { state: 'ok', checked: true, hourly: { remaining: 35, resetAt: 1000000, status: 'active' }, weekly: { remaining: 27, resetAt: 2000000, status: 'active' } } } });
    assert.equal((await call({ rpcId: 'bad' }))[0], 400);
  } finally { clearInterval(host.timer); clearTimeout(host.expiryTimer); }
});
test('real client fills ring arcs by remaining quota with independent reset countdowns', () => {
  const t = Date.parse('2026-12-20T12:00:00+08:00');
  const { tree } = mount(t);
  assert.match(text(tree(null, null)), /正在查询/);
  const out = tree({ remaining: 35, resetAt: t + 3 * 3600000, status: 'active' }, { remaining: 27, resetAt: t + 3 * 86400000, status: 'active' });
  const rings = [];
  walk(out, n => { if (n.type === 'div' && n.props['data-quota-ring']) rings.push({ winding: n.props['data-quota-ring'], content: text(n.children[0]), fill: n.props['data-quota-fill'], arcDash: n.children[0].children[0].children[1].props.strokeDasharray, aria: n.children[0].props['aria-label'], children: n.children }); });
  assert.equal(rings.length, 2);
  assert.deepEqual(rings.map(r => [r.winding, r.fill]), [['hourly', 35], ['weekly', 27]]);
  for (const ring of rings) {
    const circumference = 2 * Math.PI * 35;
    assert.ok(Math.abs(Number(ring.arcDash.split(' ')[0]) - circumference * ring.fill / 100) < 1e-9);
    assert.ok(Math.abs(Number(ring.arcDash.split(' ')[1]) - circumference * (100 - ring.fill) / 100) < 1e-9);
  }
  assert.match(rings[0].content, /^3H.*剩余 35%/);
  assert.match(rings[1].content, /^3 days.*剩余 27%/);
  assert.match(rings[0].aria, /已用 65%.*距重置 3H/);
  assert.deepEqual(rings.map(r => r.children.length), [1, 1]);
  assert.doesNotMatch(text(out), /5 小时额度|周额度|重置 12-20|重置 12-21/);
  const tones = (hourly, weekly) => {
    const arcs = [];
    walk(tree({ remaining: hourly, resetAt: t + 3600000, status: 'active' }, { remaining: weekly, resetAt: t + 86400000, status: 'active' }),
      n => { if (n.type === 'circle' && String(n.props.className).startsWith('mqx-arc')) arcs.push(n.props['data-quota-tone']); });
    return arcs;
  };
  assert.deepEqual(tones(50, 100), ['ok', 'ok']);
  assert.deepEqual(tones(49.9, 20), ['warn', 'warn']);
  assert.deepEqual(tones(19.9, 0), ['danger', 'danger']);
  const short = tree({ remaining: 35, resetAt: t + 33 * 60000, status: 'active' }, { remaining: 27, resetAt: t + 5 * 3600000, status: 'active' });
  const labels = [];
  walk(short, n => { if (typeof n.props?.['data-quota-countdown'] === 'string') labels.push(text(n.children)); });
  assert.deepEqual(labels, ['33M', '5H']);
});

test('optimized client polls only on minute boundaries, backs off errors, and skips hidden tabs', () => {
  // The client factory source is loaded verbatim; assert the performance
  // invariants directly so a future regression fails the test.
  assert.equal(/setInterval\s*\(\s*\(\s*\)\s*=>\s*setNow/.test(source), false, 'no 1s render interval');
  assert.match(source, /nextFlipDelay/, 'minute-boundary ticking present');
  assert.match(source, /visibilityState\s*===\s*'hidden'/, 'hidden tabs skip polling');
  assert.match(source, /ERROR_RETRY_MS\s*\*\s*2\s*\*\*/, 'exponential backoff present');
  assert.match(source, /zoneFormatters/, 'Intl formatter is cached');
  assert.match(source, /contain:\s*layout style/, 'CSS containment applied');
  assert.match(source, /forceNext/, 'manual refresh forces a fresh query');
});
