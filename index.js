import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { extractQuota } from './quota.js';

const EXEC_TIMEOUT_MS = 25_000;
// Successful snapshots are reused for this long, so several clients, a remount
// or a tab switch cannot turn into several CLI processes for the same minute.
const CACHE_MS = 30_000;
const MAX_OUTPUT = 256 * 1024;
const HOME_VAR = 'MINIMAX_QUOTA_PANEL_TEST_HOME';
const CLI_PACKAGE = 'mmx-cli';

/**
 * Host owned, read-only quota reader with a minimal authenticated RPC surface.
 * It keeps no timers: the visible panel decides when to ask, so a hidden
 * sidebar or a closed window costs no processes and no wake-ups.
 */
export default class MiniMaxQuotaPanel {
  static inject = ['connection'];
  static name = 'minimax-quota-panel';

  constructor(ctx, timeout = EXEC_TIMEOUT_MS, cacheMs = CACHE_MS) {
    this.ctx = ctx;
    this.timeout = timeout;
    this.cacheMs = cacheMs;
    this.pending = undefined;
    this.snapshot = { state: 'loading' };
    ctx.provide(this.name, this);
    // Use DSH's own authenticated, read-only /api transport. No CLI
    // credentials or raw command output are sent to the browser.
    const disposeRpc = ctx.connection.fetch.register({
      path: '/api/minimaxQuota/getQuota', methods: ['POST'], requestBody: 'buffered',
      fetch: async request => {
        let rpcId = '';
        try {
          const input = await request.json();
          rpcId = typeof input?.rpcId === 'string' ? input.rpcId : '';
          if (!input || input.type !== 'client-request' || input.method !== 'minimaxQuota/getQuota' ||
              typeof input.rpcId !== 'string' || !input.payload?.args || typeof input.payload.args !== 'object' || Array.isArray(input.payload.args)) {
            return Response.json({ type:'server-response', rpcId, result:{ ok:false, error:{ code:'invalid-request', message:'Invalid quota request', details:{} } } }, { status:400 });
          }
          const value = await this.read({ force: input.payload.args.force === true });
          return Response.json({ type:'server-response', rpcId:input.rpcId, result:{ ok:true, value } }, { headers:{ 'cache-control':'no-store' } });
        } catch {
          return Response.json({ type:'server-response', rpcId, result:{ ok:false, error:{ code:'quota-query-failed', message:'Quota query failed', details:{} } } }, { status:500 });
        }
      },
    });
    if (ctx.effect) ctx.effect(() => disposeRpc, 'minimax-quota-panel: read-only RPC');
  }

  async read(options) {
    if (this.pending) return this.pending;
    const force = Boolean(options?.force);
    const cached = this.snapshot;
    // Errors are never cached: the caller owns the retry schedule.
    if (!force && cached.state !== 'error' && Number.isFinite(cached.checkedAt) && Date.now() - cached.checkedAt < this.cacheMs) {
      return cached;
    }
    const request = this.query(process.platform, process.env[HOME_VAR] || homedir());
    this.pending = request;
    try {
      const result = await request;
      this.snapshot = result;
      return result;
    } finally {
      if (this.pending === request) this.pending = undefined;
    }
  }

  async query(platform, home) {
    const npm = join(platform === 'win32' ? process.env.APPDATA || join(home, 'AppData', 'Roaming') : join(home, '.npm-global'), 'npm', 'node_modules');
    const paths = {
      win32: [join(npm, CLI_PACKAGE, 'dist', 'mmx.mjs'), join(home, 'AppData', 'Roaming', 'npm', 'node_modules', CLI_PACKAGE, 'dist', 'mmx.mjs')],
      darwin: [join(npm, CLI_PACKAGE, 'dist', 'mmx.mjs'), join(home, '.nvm', 'current', 'lib', 'node_modules', CLI_PACKAGE, 'dist', 'mmx.mjs')],
    }[platform] ?? [join(home, '.npm-global', 'lib', 'node_modules', CLI_PACKAGE, 'dist', 'mmx.mjs'), join(home, '.local', 'lib', 'node_modules', CLI_PACKAGE, 'dist', 'mmx.mjs')];
    const candidates = [...new Set(paths)];
    const started = Date.now();
    // A child spawned from the DSH Desktop Host needs a complete Windows
    // environment; a narrow one makes the CLI exit without JSON on stdout.
    const childEnv = {
      PATH: process.env.PATH ?? process.env.Path ?? '',
      PATHEXT: process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM',
      SystemRoot: process.env.SystemRoot ?? '',
      WINDIR: process.env.WINDIR ?? process.env.SystemRoot ?? '',
      TEMP: process.env.TEMP ?? '',
      TMP: process.env.TMP ?? '',
      HOME: home,
      USERPROFILE: home,
      ELECTRON_RUN_AS_NODE: '1',
    };
    return new Promise(resolve => {
      const run = i => {
        if (i >= candidates.length) {
          return resolve({ state: 'error', reason: 'missing', checkedAt: started });
        }
        // Use the same process and I/O interface on both sides of the Electron
        // desktop boundary and in plain Node. Collect a capped stdout buffer
        // without ever forwarding stderr or diagnostics to the UI.
        const child = this.spawnQuery(process.execPath, [
          candidates[i], 'quota', 'show', '--output', 'json', '--non-interactive', '--quiet',
        ], {
          cwd: home,
          windowsHide: true,
          env: childEnv,
        }, Date.now());
        let output = '', bytes = 0, settled = false;
        const finish = result => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result);
        };
        const timer = setTimeout(() => { child.kill(); finish({ state: 'error', reason: 'query', checkedAt: started }); }, this.timeout);
        child.stdout.on('data', chunk => {
          bytes += chunk.length;
          if (bytes > MAX_OUTPUT) { child.kill(); finish({ state: 'error', reason: 'format', checkedAt: started }); return; }
          output += chunk.toString('utf8');
        });
        child.on('error', () => finish({ state: 'error', reason: 'missing', checkedAt: started }));
        child.on('close', (code, signal) => {
          if (code === 3) return finish({ state: 'error', reason: 'auth', checkedAt: started });
          if (code !== 0 || signal) return finish({ state: 'error', reason: 'query', checkedAt: started });
          try {
            const data = extractQuota(JSON.parse(output));
            finish({ state: 'ok', ...data, fedAt: started, checkedAt: Date.now() });
          } catch {
            finish({ state: 'error', reason: 'format', checkedAt: started });
          }
        });
      };
      run(0);
    });
  }

  /** Spawn the fixed CLI query; kept as a tiny seam for process-level tests. */
  spawnQuery(command, argv, options, _started) {
    return spawn(command, argv, { ...options, stdio: ['ignore', 'pipe', 'ignore'] });
  }

  /** The caller only sees display fields from the local CLI, never credentials. */
  async getQuota(options) {
    return this.read(options);
  }
}
