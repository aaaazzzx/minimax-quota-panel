/** Normalize the official CLI's quota response into display data only. */
export function extractQuota(payload) {
  if (payload?.base_resp?.status_code !== 0) {
    throw new Error('MMX_STATUS');
  }
  if (!Array.isArray(payload.model_remains)) throw new Error('MMX_FORMAT');
  const pool = payload.model_remains.find(row => row?.model_name === 'general');
  if (!pool) throw new Error('MMX_POOL');

  const read = (remaining, reset, status) => {
    if (!Number.isFinite(remaining) || remaining < 0 || remaining > 100) {
      throw new Error('MMX_PERCENT');
    }
    if (!Number.isFinite(reset) || reset < 1_000_000_000_000) {
      throw new Error('MMX_RESET');
    }
    return {
      remaining: Math.round(remaining * 10) / 10,
      resetAt: reset,
      // Keep an explicitly reported limit distinct from "no such window".
      status: status === 3 ? 'unlimited' : remaining === 0 || status === 2 ? 'exhausted' : 'active',
    };
  };

  return {
    hourly: read(pool.current_interval_remaining_percent, pool.end_time, pool.current_interval_status),
    weekly: read(pool.current_weekly_remaining_percent, pool.weekly_end_time, pool.current_weekly_status),
  };
}
