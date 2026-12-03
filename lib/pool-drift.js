/**
 * Detects silent fallback when `billingPool === 'vibe'` is configured
 * (injecting `metadata.call_source = "vibe_code"`) yet upstream bills `api_budget`.
 */

const EPS_API_INCREASE = 0.0001;
const EPS_VIBE_UNCHANGED = 0.00005;

function poolUsedUsd(pool) {
  if (!pool || typeof pool !== 'object') return null;
  const total = Number(pool.initial_budget);
  const pct = Number(pool.usage_percentage);
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(pct) || pct < 0) return null;
  return Math.round((total * pct / 100) * 1e6) / 1e6;
}

export class PoolDriftDetector {
  #vibeSuccess = 0;
  #apiSuccess = 0;
  #baseline = null;
  #alert = null;

  /** Record a completed 2xx proxy request attributed by gateway config. */
  recordSuccess(billingPool) {
    if (billingPool === 'api') this.#apiSuccess += 1;
    else if (billingPool === 'vibe') this.#vibeSuccess += 1;
  }

  /** Clear any active alert and reset the baseline snapshot. */
  reset() {
    this.#baseline = null;
    this.#alert = null;
  }

  /** Return the current drift alert object or null. */
  status() {
    return this.#alert ? { ...this.#alert } : null;
  }

  #setBaseline(accountId, apiUsed, vibeUsed) {
    this.#baseline = {
      at: Date.now(),
      accountId,
      apiUsed,
      vibeUsed,
      vibeSuccess: this.#vibeSuccess,
      apiSuccess: this.#apiSuccess,
    };
  }

  /** Compare a freshly fetched upstream budget against the stored baseline. */
  observe({ accountId, billingPool, budget }) {
    if (billingPool !== 'vibe') {
      this.reset();
      return null;
    }

    const apiUsed = poolUsedUsd(budget?.api_budget);
    const vibeUsed = poolUsedUsd(budget?.vibe_budget);
    if (apiUsed === null || vibeUsed === null) {
      return this.status();
    }

    if (!this.#baseline || this.#baseline.accountId !== accountId) {
      this.#setBaseline(accountId, apiUsed, vibeUsed);
      this.#alert = null;
      return null;
    }

    // Budget cycle reset (e.g. monthly rollover)
    if (apiUsed + EPS_API_INCREASE < this.#baseline.apiUsed || vibeUsed + EPS_VIBE_UNCHANGED < this.#baseline.vibeUsed) {
      this.#setBaseline(accountId, apiUsed, vibeUsed);
      this.#alert = null;
      return null;
    }

    const deltaApi = Math.round((apiUsed - this.#baseline.apiUsed) * 1e6) / 1e6;
    const deltaVibe = Math.round((vibeUsed - this.#baseline.vibeUsed) * 1e6) / 1e6;
    const vibeReqs = this.#vibeSuccess - this.#baseline.vibeSuccess;
    const apiReqs = this.#apiSuccess - this.#baseline.apiSuccess;

    // Vibe budget actually grew -> call_source is working; clear alert and roll baseline forward.
    if (deltaVibe > EPS_VIBE_UNCHANGED) {
      this.#alert = null;
      this.#setBaseline(accountId, apiUsed, vibeUsed);
      return null;
    }

    // Requests intentionally went to api pool during this window -> roll baseline to avoid false positive.
    if (apiReqs > 0) {
      this.#setBaseline(accountId, apiUsed, vibeUsed);
      return this.status();
    }

    // Configured for vibe, >=1 vibe requests completed, zero api requests sent,
    // yet api_budget increased while vibe_budget stayed flat -> silent fallback detected.
    if (vibeReqs >= 1 && deltaApi >= EPS_API_INCREASE) {
      this.#alert = {
        detected: true,
        detectedAt: new Date().toISOString(),
        vibeReqs,
        deltaApi,
        apiUsed,
        vibeUsed,
      };
      return this.status();
    }

    return this.status();
  }
}
