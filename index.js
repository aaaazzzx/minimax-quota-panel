import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { extractQuota } from './quota.js';

const POLL_MS = 60_000;
const EXEC_TIMEOUT_MS = 25_000;
const MAX_OUTPUT = 256 * 1024;
const HOME_VAR = 'MINIMAX_QUOTA_PANEL_TEST_HOME';
const CLI_PACKAGE = 'mmx-cli';

function failureReason(code) {
  if (code === 3) return 'auth';
  if (code === 'CLI_MISSING' || code === 'ENOENT') return 'missing';
  if (['MMX_FORMAT', 'MMX_POOL', 'MMX_STATUS', 'MMX_PERCENT', 'MMX_RESET'].includes(code)) return 'format';
  return 'query';
}

/** Host owned, read-only quota poller and minimal authenticated RPC surface. */
export default class MiniMaxQuotaPanel {
  static inject = ['connection'];
  static name = 'minimax-quota-panel';

  constructor(ctx, timeout = EXEC_TIMEOUT_MS) {
    this.ctx = ctx;
    this.timeout = timeout;
    this.pending = undefined;
    this.snapshot = { state: 'loading' };
    this.expiryTimer = undefined;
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
    this.timer = undefined;
    if (ctx.effect) ctx.effect(() => {
      this.timer = setInterval(() => { void this.read(); }, POLL_MS);
      this.timer.unref?.();
      return () => {
        clearInterval(this.timer);
        this.timer = undefined;
        clearTimeout(this.expiryTimer);
      };
    }, 'minimax-quota-panel: poll');
  }

  async read(options) {
    if (this.pending) return this.pending;
    const force = Boolean(options?.force);
    if (!force && Number.isFinite(this.snapshot.checkedAt) && Date.now() - this.snapshot.checkedAt < 10_000) {
      return this.snapshot;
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
    // DSH Desktop's Host runs inside Electron. A child spawned from it must
    // explicitly use Node mode; passing our own narrow environment (below)
    // otherwise drops that flag and starts a second GUI with no JSON output.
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
            clearTimeout(this.expiryTimer);
            const upcoming = [data.hourly.resetAt, data.weekly.resetAt].filter(v => Number.isFinite(v) && v > Date.now());
            if (upcoming.length > 0) {
              this.expiryTimer = setTimeout(() => {
                if (this.snapshot?.checkedAt === started) void this.read({ force: true });
              }, Math.min(...upcoming) - Date.now() + 250);
              this.expiryTimer.unref?.();
            }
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
