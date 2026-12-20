window.__ModuleLoader__.load({
  id: 'minimax-quota-panel',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NS = 'minimax-quota-panel';
    const { useState, useEffect, useRef } = React;

    const MINUTE = 60_000;
    const POLL_MS = 60_000;
    const ERROR_RETRY_MS = 30_000;
    const MAX_ERROR_RETRY_MS = 5 * MINUTE;
    const TICK_EPSILON_MS = 20;

    const copy = {
      zh: {
        hourly: '5 小时额度', weekly: '周额度', left: '剩余', used: '已用',
        updated: '更新 {time}', reset: '重置 {time}',
        waiting: '正在查询…', refresh: '刷新', checking: '正在刷新…',
        noReset: '不限期', missing: '未找到 MiniMax CLI。请先在终端运行 mmx quota 检查登录。',
        auth: 'MiniMax CLI 登录失效，请在终端重新登录后刷新。',
        format: '返回的额度格式无法识别，暂时无法显示。', query: '额度查询失败，请检查网络后重试。',
        title: '{label}：已用 {used}，剩余 {left}，距重置 {countdown}，{reset}。',
        strip: '{countdown} · 已用 {used} · 剩余 {left}', due: '即将更新',
      },
      en: {
        hourly: '5-hour quota', weekly: 'Weekly quota', left: 'left', used: 'Used',
        updated: 'Updated {time}', reset: 'Resets {time}',
        waiting: 'Checking quota…', refresh: 'Refresh', checking: 'Checking…',
        noReset: 'No reset limit', missing: 'MiniMax CLI was not found. Check its sign-in with mmx quota.',
        auth: 'MiniMax CLI sign-in expired. Sign in again in a terminal, then refresh.',
        format: 'The quota response is not in a supported format.',
        query: 'Quota query failed. Check the network and try again.',
        title: '{label}: {used} used, {left} left, {countdown} until reset. {reset}.',
        strip: '{countdown} · {used} used · {left} left', due: 'Due now',
      },
    };
    const pad = n => String(n).padStart(2, '0');
    const clock = time => `${pad(time.getHours())}:${pad(time.getMinutes())}`;
    const when = time => `${pad(time.getMonth() + 1)}-${pad(time.getDate())} ${clock(time)}`;
    const lang = id => String(id ?? '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
    // Match the existing dsh-minimax-usage plugin's remaining-percent bands
    // and semantic color tokens, including the same fallbacks for older themes.
    const toneOf = percent => !Number.isFinite(percent) ? 'muted' : percent < 20 ? 'danger' : percent < 50 ? 'warn' : 'ok';
    // Consecutive failures back off 30s, 60s, 120s ... up to 5 minutes.
    const backoff = failures => Math.min(MAX_ERROR_RETRY_MS, ERROR_RETRY_MS * 2 ** Math.max(0, failures - 1));
    // The ring text only ever shows whole minutes (or whole hours/days), so it
    // changes exactly when the remaining time crosses a minute boundary. Arming
    // one timeout per boundary replaces a 1s interval: ~60x fewer renders.
    const nextFlipDelay = (now, resets) => {
      let delay = MINUTE;
      for (const at of resets) {
        if (!Number.isFinite(at)) continue;
        const into = (((at - now) % MINUTE) + MINUTE) % MINUTE;
        delay = Math.min(delay, into > 0 ? into : MINUTE);
      }
      return delay;
    };
    // Building an Intl.DateTimeFormat dominates formatToParts; keep one per locale.
    const zoneFormatters = new Map();
    const zoneName = (localeId, at) => {
      let formatter = zoneFormatters.get(localeId);
      if (!formatter) {
        formatter = new Intl.DateTimeFormat(localeId, { timeZoneName: 'short' });
        zoneFormatters.set(localeId, formatter);
      }
      return formatter.formatToParts(at).find(part => part.type === 'timeZoneName')?.value;
    };

    function QuotaGauge({ winding, data, now, t }) {
      const present = Number.isFinite(data?.remaining) && Number.isFinite(data?.resetAt);
      const unlimited = present && data.status === 'unlimited';
      const left = present ? Math.max(0, Math.min(100, data.remaining)) : 0;
      const used = present && !unlimited ? 100 - left : 0;
      const radius = 35;
      const circumference = 2 * Math.PI * radius;
      const remainingMs = Math.max(0, data?.resetAt - now);
      const minutes = Math.ceil(remainingMs / 60_000);
      const hours = Math.ceil(remainingMs / 3_600_000);
      const days = Math.ceil(remainingMs / 86_400_000);
      const countdown = !present || unlimited ? '—'
        : winding === 'hourly' ? (hours > 5 ? '5H' : remainingMs >= 3_600_000 ? `${hours}H` : `${minutes}M`)
        : days > 7 ? '7 days' : remainingMs >= 86_400_000 ? `${days}${days === 1 ? ' day' : ' days'}`
        : remainingMs >= 3_600_000 ? `${hours}H` : `${minutes}M`;
      const usedPercent = present ? `${Math.round(used)}%` : '—';
      const leftPercent = present ? `${Math.round(left)}%` : '—';
      const tone = !present || unlimited ? 'muted' : toneOf(left);
      const filled = present && !unlimited ? left : 0;
      const resetAt = new Date(data.resetAt);
      const reset = t.reset.replace('{time}', now >= data.resetAt ? t.due : when(resetAt));
      const label = t[winding];
      const aria = t.title.replace('{label}', label).replace('{used}', usedPercent)
        .replace('{left}', leftPercent).replace('{countdown}', countdown).replace('{reset}', reset);
      const title = `${t.strip.replace('{countdown}', countdown).replace('{used}', usedPercent).replace('{left}', leftPercent)} · ${reset}`;
      const exclamation = winding === 'hourly' && present && left < 20 && left > 0 && data.status !== 'exhausted';
      return h('div', { className: `mqx-gauge mqx-${winding}`, 'data-quota-ring': winding, 'data-quota-used': used, 'data-quota-fill': filled },
        h('div', { className: 'mqx-dial', role: 'img', title, 'aria-label': aria },
          h('svg', { viewBox: '0 0 80 80', width: 80, height: 80, 'aria-hidden': 'true' },
            h('circle', { cx:40, cy:40, r:radius, fill:'none', stroke:'var(--dsw-alias-border-l2, rgba(128,128,128,.28))', strokeWidth:6 }),
            h('circle', {
              className: `mqx-arc mqx-${tone}`, 'data-quota-tone':tone, cx:40, cy:40, r:radius, fill:'none',
              strokeWidth:6, strokeDasharray:`${circumference * filled / 100} ${circumference * (1 - filled / 100)}`,
              transform:'rotate(-90 40 40)',
            })),
          h('span', { className:'mqx-dialText' },
            h('strong', { 'data-quota-countdown':winding }, exclamation ? `${countdown}!` : countdown),
            h('small', { 'data-quota-left':winding }, `${t.left} ${unlimited ? t.noReset : present ? `${left}%` : '—'}`)),
        ),
      );
    }

    function Panel({ t, localeId }) {
      const [snapshot, setSnapshot] = useState(null);
      const [now, setNow] = useState(() => Date.now());
      const [error, setError] = useState('');
      const [requested, setRequested] = useState(false);
      const [revision, setRevision] = useState(0);
      const forceNext = useRef(false);

      useEffect(() => {
        let disposed = false, timer, controller, failures = 0;
        const firstForce = forceNext.current;
        forceNext.current = false;
        const hidden = () => document.visibilityState === 'hidden';
        const arm = (delay, force) => {
          if (disposed) return;
          timer = setTimeout(() => { if (hidden()) arm(POLL_MS, false); else void run(force); }, delay);
        };
        const run = async force => {
          clearTimeout(timer);
          controller?.abort();
          controller = new AbortController();
          let retry = POLL_MS, forceAfter = false;
          try {
            const rpcId = crypto.randomUUID();
            const response = await fetch('api/minimaxQuota/getQuota', {
              method:'POST', credentials:'same-origin', signal:controller.signal,
              headers:{ 'content-type':'application/json' },
              body:JSON.stringify({ type:'client-request', rpcId, method:'minimaxQuota/getQuota', payload:{ args:{ force:Boolean(force) } } }),
            });
            if (!response.ok) throw Error('HTTP');
            const envelope = await response.json();
            if (envelope?.type !== 'server-response' || envelope.rpcId !== rpcId || !envelope.result?.ok) throw Error('query');
            const result = envelope.result.value;
            if (!result || typeof result !== 'object') throw Error('format');
            if (disposed) return;
            setNow(Date.now());
            if (result.state !== 'error' && ['hourly', 'weekly'].every(k => Number.isFinite(result[k]?.remaining) && Number.isFinite(result[k]?.resetAt))) {
              failures = 0;
              setSnapshot(result);
              setError('');
              const due = Math.min(...[result.hourly.resetAt, result.weekly.resetAt].filter(at => at > Date.now()));
              if (Number.isFinite(due)) {
                retry = Math.max(300, Math.min(POLL_MS, due - Date.now() + 500));
                forceAfter = true;
              }
            } else {
              failures += 1;
              setSnapshot(null);
              setError(result.state === 'error' && ['auth', 'missing', 'format', 'query'].includes(result.reason) ? result.reason : 'format');
              retry = backoff(failures);
            }
          } catch {
            if (disposed) return;
            failures += 1;
            setSnapshot(null);
            setError('query');
            retry = backoff(failures);
          } finally {
            if (!disposed) setRequested(false);
          }
          arm(retry, forceAfter);
        };
        const onVisibility = () => { if (!hidden()) void run(false); };
        document.addEventListener('visibilitychange', onVisibility);
        void run(firstForce);
        return () => {
          disposed = true;
          clearTimeout(timer);
          controller?.abort();
          document.removeEventListener('visibilitychange', onVisibility);
        };
      }, [revision]);

      // Re-render only when a displayed value can actually change.
      useEffect(() => {
        if (!snapshot) return undefined;
        let timer;
        const arm = () => {
          const delay = Math.max(50, nextFlipDelay(Date.now(), [snapshot.hourly.resetAt, snapshot.weekly.resetAt]) + TICK_EPSILON_MS);
          timer = setTimeout(() => { setNow(Date.now()); arm(); }, delay);
        };
        arm();
        return () => clearTimeout(timer);
      }, [snapshot]);

      const available = !!snapshot && snapshot.state !== 'error' && ['hourly', 'weekly'].every(k => Number.isFinite(snapshot[k]?.resetAt));
      const failure = error || snapshot?.reason;
      const message = { auth: t.auth, missing: t.missing, format: t.format }[failure] || t.query;
      return h('section', { className:'mqx-panel', 'data-minimax-quota':NS, 'data-local-time': zoneName(localeId, now), 'aria-busy': requested ? 'true' : undefined },
        h('div', { className:'mqx-top' },
          h('span', { className:'mqx-updated' }, available ? t.updated.replace('{time}', clock(new Date(snapshot.checkedAt))) : requested ? t.checking : t.waiting),
          h('button', { className:'mqx-refresh', type:'button', onClick:() => { forceNext.current = true; setRequested(true); setRevision(value => value + 1); }, disabled:requested, title:t.refresh, 'aria-label':t.refresh }, '↻')
        ),
        available ? h('div', { className:'mqx-gauges' },
          h(QuotaGauge, { winding:'hourly', data:snapshot.hourly, now, t }),
          h(QuotaGauge, { winding:'weekly', data:snapshot.weekly, now, t })) : h('div', { className:'mqx-holder' }, failure ? t.refresh : t.waiting),
        failure && h('p', { className:'mqx-error', role:'alert' }, message),
      );
    }

    const css = `
      .mqx-panel {box-sizing:border-box;width:100%;min-width:0;padding:6px 10px 8px;color:var(--dsw-alias-label-primary);font-family:inherit;contain:layout style}
      .mqx-top {display:flex;align-items:center;justify-content:space-between;min-height:24px;gap:8px;font-size:11px;line-height:16px}
      .mqx-updated {font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary)}
      .dsh-sidebar .mqx-refresh,.mqx-panel .mqx-refresh {display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;min-width:0;padding:0;margin:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
      .mqx-refresh:hover:not(:disabled) {background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
      .mqx-refresh:disabled {opacity:.5;cursor:progress}
      .mqx-gauges {display:flex;justify-content:space-between;align-items:flex-start;gap:6px;width:100%;min-width:0}
      .mqx-gauge {display:flex;flex:1 1 0;flex-direction:column;align-items:center;min-width:0;max-width:112px;padding:0}
      .mqx-dial {position:relative;display:grid;place-items:center;flex:none;width:80px;height:80px;margin:0;padding:0;border:0;border-radius:50%;background:transparent;color:var(--dsw-alias-label-primary);font-family:inherit}
      .mqx-dial svg {display:block;position:absolute;inset:0}
      .mqx-arc {stroke:var(--dsw-alias-state-success-primary,#22c55e);transition:stroke .2s ease}
      .mqx-arc.mqx-warn {stroke:var(--dsw-alias-state-warn-primary,#f59e0b)}
      .mqx-arc.mqx-danger {stroke:var(--dsw-alias-state-error-primary,#ef4444)}
      .mqx-arc.mqx-muted {stroke:var(--dsw-alias-label-tertiary,#64748b);opacity:.55}
      @media (prefers-reduced-motion: reduce) {.mqx-arc {transition:none}}
      .mqx-refresh:focus-visible {outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
      .mqx-dialText {position:relative;display:flex;align-items:center;flex-direction:column;gap:3px;pointer-events:none}
      .mqx-dialText strong {font-size:19px;font-weight:650;line-height:22px;letter-spacing:-.03em;font-variant-numeric:tabular-nums;white-space:nowrap}
      .mqx-weekly .mqx-dialText strong {font-size:15px}
      .mqx-dialText small {font-size:10px;line-height:12px;white-space:nowrap;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
      .mqx-error {font-size:10px;line-height:15px;color:var(--dsw-alias-state-error-primary);margin:4px 0 0;white-space:normal;overflow-wrap:anywhere}
      .mqx-holder {display:grid;place-items:center;min-height:80px;font-size:11px;color:var(--dsw-alias-label-secondary)}
    `;
    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, copy), 'minimax-quota-panel: translations');
        ctx.effect(() => {
          const el = document.createElement('style');
          el.dataset.minimaxQuotaPanel = NS;
          el.textContent = css;
          document.head.append(el);
          return () => el.remove();
        }, 'minimax-quota-panel: styles');
        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name:'sidebar.footer.action', id:NS, order:60,
        }, function QuotaFooter({ wide }) {
          if (!wide) return null;
          const localeId = ctx.locale.getLocale().active;
          return h(Panel, { t:copy[lang(localeId)], localeId });
        }));
      },
    };
  },
});
