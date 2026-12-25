import { createHash } from 'node:crypto'

const DEFAULT_FRESH_TTL_MS = 30_000
const DEFAULT_LOW_BALANCE_TTL_MS = 5_000
const DEFAULT_STALE_MAX_AGE_MS = 10 * 60_000
const DEFAULT_MAX_ENTRIES = 2_000

function isLowBalance(usage) {
  if (!usage || typeof usage !== 'object') return false
  if (typeof usage.accountBalanceUsd === 'number' && usage.accountBalanceUsd <= 0.05) return true
  if (!usage.unlimitedQuota && typeof usage.tokenRemainingUsd === 'number' && usage.tokenRemainingUsd <= 0.05) return true
  return false
}

export class BalanceCache {
  constructor({
    freshTtlMs = DEFAULT_FRESH_TTL_MS,
    lowBalanceTtlMs = DEFAULT_LOW_BALANCE_TTL_MS,
    staleMaxAgeMs = DEFAULT_STALE_MAX_AGE_MS,
    maxEntries = DEFAULT_MAX_ENTRIES,
    now = () => Date.now(),
  } = {}) {
    this.freshTtlMs = Math.max(0, Number(freshTtlMs) || 0)
    this.lowBalanceTtlMs = Math.max(0, Number(lowBalanceTtlMs) || 0)
    this.staleMaxAgeMs = Math.max(0, Number(staleMaxAgeMs) || 0)
    this.maxEntries = Math.max(1, Number(maxEntries) || DEFAULT_MAX_ENTRIES)
    this.now = now
    this.entries = new Map()
    this.inFlight = new Map()
  }

  _key(baseUrl, apiKey) {
    return createHash('sha256').update(`${String(baseUrl || '')}\0${String(apiKey || '')}`).digest('hex')
  }

  _set(key, value, fetchedAt) {
    const ttl = isLowBalance(value) ? this.lowBalanceTtlMs : this.freshTtlMs
    if (this.entries.has(key)) this.entries.delete(key)
    this.entries.set(key, {
      value: { ...value },
      fetchedAt,
      freshUntil: fetchedAt + ttl,
    })
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.entries.delete(oldestKey)
    }
  }

  async getOrFetch({ apiKey, baseUrl = '', fetcher, bypassCache = false }) {
    const key = this._key(baseUrl, apiKey)
    const ts = this.now()

    if (!bypassCache) {
      const cached = this.entries.get(key)
      if (cached && ts < cached.freshUntil) {
        return {
          ...cached.value,
          cached: true,
          cacheAgeSeconds: Math.max(0, Math.floor((ts - cached.fetchedAt) / 1000)),
        }
      }
      if (this.inFlight.has(key)) {
        const shared = await this.inFlight.get(key)
        return { ...shared }
      }
    }

    const promise = (async () => {
      try {
        const fresh = await fetcher()
        this._set(key, fresh, this.now())
        return { ...fresh }
      } catch (err) {
        if (err?.status === 401 || err?.status === 403) {
          this.entries.delete(key)
        }
        if (!bypassCache && err?.status === 429) {
          const stale = this.entries.get(key)
          const nowTs = this.now()
          if (stale && nowTs - stale.fetchedAt <= this.staleMaxAgeMs) {
            return {
              ...stale.value,
              cached: true,
              staleBecauseRateLimited: true,
              cachedAt: new Date(stale.fetchedAt).toISOString(),
              cacheAgeSeconds: Math.max(0, Math.floor((nowTs - stale.fetchedAt) / 1000)),
              ...(err.retryAfterSeconds ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
            }
          }
        }
        throw err
      } finally {
        if (!bypassCache && this.inFlight.get(key) === promise) {
          this.inFlight.delete(key)
        }
      }
    })()

    if (!bypassCache) {
      this.inFlight.set(key, promise)
    }

    const result = await promise
    return { ...result }
  }

  invalidate({ apiKey, baseUrl = '' }) {
    this.entries.delete(this._key(baseUrl, apiKey))
  }

  cleanupExpired() {
    const cutoff = this.now() - this.staleMaxAgeMs
    for (const [key, entry] of this.entries) {
      if (entry.fetchedAt < cutoff) {
        this.entries.delete(key)
      }
    }
  }

  clear() {
    this.entries.clear()
    this.inFlight.clear()
  }
}
