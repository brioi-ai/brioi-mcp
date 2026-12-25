import assert from 'node:assert/strict'
import test from 'node:test'
import { BalanceCache } from '../src/balance-cache.mjs'
import { resetAllCaches } from '../src/catalog.mjs'
import { createBrioiHttpApp, extractTrustedClientIp } from '../src/http-server.mjs'

async function rpc(url, method, params = {}, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  return { status: res.status, headers: res.headers, json: await res.json() }
}

test('BalanceCache: fresh TTL, low-balance short TTL, single-flight dedupe, stale-on-429, and 401 eviction', async () => {
  let clock = 1_700_000_000_000
  const cache = new BalanceCache({
    freshTtlMs: 30_000,
    lowBalanceTtlMs: 5_000,
    staleMaxAgeMs: 600_000,
    maxEntries: 2,
    now: () => clock,
  })

  let fetches = 0
  const healthy = { keyName: 'Healthy', accountBalanceUsd: 12.5, tokenRemainingUsd: 10, unlimitedQuota: false }

  // 1. Concurrent single-flight calls only trigger 1 upstream fetch
  const [r1, r2, r3] = await Promise.all([
    cache.getOrFetch({
      apiKey: 'sk-user-a',
      baseUrl: 'http://172.27.143.230:3000',
      fetcher: async () => {
        fetches += 1
        await new Promise((r) => setTimeout(r, 15))
        return healthy
      },
    }),
    cache.getOrFetch({
      apiKey: 'sk-user-a',
      baseUrl: 'http://172.27.143.230:3000',
      fetcher: async () => {
        fetches += 1
        return healthy
      },
    }),
    cache.getOrFetch({
      apiKey: 'sk-user-a',
      baseUrl: 'http://172.27.143.230:3000',
      fetcher: async () => {
        fetches += 1
        return healthy
      },
    }),
  ])
  assert.equal(fetches, 1)
  assert.equal(r1.accountBalanceUsd, 12.5)
  assert.equal(r2.accountBalanceUsd, 12.5)
  assert.equal(r3.accountBalanceUsd, 12.5)
  // Mutating returned object must not pollute cached copy
  r1.zeroBalanceGuidance = 'mutated'

  // 2. Within 30s fresh TTL returns cached copy without upstream call
  clock += 12_000
  const hit = await cache.getOrFetch({
    apiKey: 'sk-user-a',
    baseUrl: 'http://172.27.143.230:3000',
    fetcher: async () => {
      fetches += 1
      return healthy
    },
  })
  assert.equal(fetches, 1)
  assert.equal(hit.cached, true)
  assert.equal(hit.cacheAgeSeconds, 12)
  assert.equal(hit.zeroBalanceGuidance, undefined)

  // 3. After 30s TTL expires and upstream returns 429, serves graceful stale snapshot
  clock += 25_000 // total 37s since fetch
  const stale = await cache.getOrFetch({
    apiKey: 'sk-user-a',
    baseUrl: 'http://172.27.143.230:3000',
    fetcher: async () => {
      fetches += 1
      const err = new Error('rate-limited')
      err.status = 429
      err.retryAfterSeconds = 42
      throw err
    },
  })
  assert.equal(fetches, 2)
  assert.equal(stale.cached, true)
  assert.equal(stale.staleBecauseRateLimited, true)
  assert.equal(stale.retryAfterSeconds, 42)
  assert.equal(stale.accountBalanceUsd, 12.5)

  // 4. Past staleMaxAgeMs (10 min), 429 rethrows
  clock += 600_000
  await assert.rejects(
    cache.getOrFetch({
      apiKey: 'sk-user-a',
      baseUrl: 'http://172.27.143.230:3000',
      fetcher: async () => {
        const err = new Error('rate-limited')
        err.status = 429
        throw err
      },
    }),
    /rate-limited/,
  )

  // 5. Low/zero balance uses short 5s TTL so top-ups appear quickly
  let zeroCalls = 0
  await cache.getOrFetch({
    apiKey: 'sk-zero',
    baseUrl: 'http://172.27.143.230:3000',
    fetcher: async () => {
      zeroCalls += 1
      return { keyName: 'Zero', accountBalanceUsd: 0, tokenRemainingUsd: 5, unlimitedQuota: false }
    },
  })
  clock += 3_000
  const zeroHit = await cache.getOrFetch({
    apiKey: 'sk-zero',
    baseUrl: 'http://172.27.143.230:3000',
    fetcher: async () => {
      zeroCalls += 1
      return { keyName: 'Zero', accountBalanceUsd: 10, tokenRemainingUsd: 5, unlimitedQuota: false }
    },
  })
  assert.equal(zeroCalls, 1)
  assert.equal(zeroHit.accountBalanceUsd, 0)

  clock += 3_000 // 6s > 5s lowBalanceTtlMs
  const toppedUp = await cache.getOrFetch({
    apiKey: 'sk-zero',
    baseUrl: 'http://172.27.143.230:3000',
    fetcher: async () => {
      zeroCalls += 1
      return { keyName: 'Zero', accountBalanceUsd: 10, tokenRemainingUsd: 5, unlimitedQuota: false }
    },
  })
  assert.equal(zeroCalls, 2)
  assert.equal(toppedUp.accountBalanceUsd, 10)

  // 6. 401 immediately evicts cached entry (never serves stale for revoked keys)
  clock += 35_000
  await assert.rejects(
    cache.getOrFetch({
      apiKey: 'sk-zero',
      baseUrl: 'http://172.27.143.230:3000',
      fetcher: async () => {
        const err = new Error('HTTP 401 revoked')
        err.status = 401
        throw err
      },
    }),
    /401/,
  )
  await assert.rejects(
    cache.getOrFetch({
      apiKey: 'sk-zero',
      baseUrl: 'http://172.27.143.230:3000',
      fetcher: async () => {
        const err = new Error('rate-limited')
        err.status = 429
        throw err
      },
    }),
    /rate-limited/,
  )

  // 7. LRU maxEntries cap
  await cache.getOrFetch({ apiKey: 'sk-1', baseUrl: 'u', fetcher: async () => healthy })
  await cache.getOrFetch({ apiKey: 'sk-2', baseUrl: 'u', fetcher: async () => healthy })
  await cache.getOrFetch({ apiKey: 'sk-3', baseUrl: 'u', fetcher: async () => healthy })
  assert.equal(cache.entries.size, 2)
})

test('extractTrustedClientIp trusts X-Real-IP only from loopback proxy and rejects spoofed/invalid IPs', () => {
  assert.equal(extractTrustedClientIp({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-real-ip': '203.0.113.10' } }), '203.0.113.10')
  assert.equal(extractTrustedClientIp({ socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: { 'x-real-ip': '::ffff:198.51.100.7' } }), '198.51.100.7')
  assert.equal(extractTrustedClientIp({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-real-ip': '127.0.0.1' } }), '')
  assert.equal(extractTrustedClientIp({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-real-ip': 'not-an-ip' } }), '')
  // Direct non-loopback peer must ignore client-forged X-Real-IP
  assert.equal(extractTrustedClientIp({ socket: { remoteAddress: '198.51.100.55' }, headers: { 'x-real-ip': '203.0.113.99' } }), '198.51.100.55')
})

test('HTTP E2E: per-user IP forwarding isolates get_balance & /oauth/complete and caches repeat polls with stale-on-429', async () => {
  resetAllCaches()
  let clock = 1_700_000_000_000
  const usageCalls = []
  const rateLimitedIps = new Set()

  const mockFetch = async (url, init) => {
    const s = String(url)
    if (s.includes('/pricing/data.json')) {
      return Response.json({ asOfDate: '2026-12-25', usdExchangeRate: 6.6667, models: [] })
    }
    if (s.includes('/api/usage/token/')) {
      const headers = init?.headers || {}
      const fwdIp = headers['X-Forwarded-For'] || headers['x-forwarded-for'] || ''
      const realIp = headers['X-Real-IP'] || headers['x-real-ip'] || ''
      const auth = headers.Authorization || ''
      usageCalls.push({ fwdIp, realIp, auth })

      if (rateLimitedIps.has(fwdIp)) {
        // Simulates my-api writeRateLimited(): empty body 429 + Retry-After header
        return new Response('', { status: 429, headers: { 'Retry-After': '90' } })
      }
      const isUserA = auth.includes('sk-user-a')
      return Response.json({
        success: true,
        data: {
          name: isUserA ? 'MCP · User A' : 'MCP · User B',
          total_granted: 5_000_000,
          total_used: 500_000,
          total_available: 4_500_000,
          unlimited_quota: false,
          user_quota: { total_available: isUserA ? 10_000_000 : 25_000_000, total_used: 0 },
        },
      })
    }
    return new Response('not found', { status: 404 })
  }

  const { server, store } = createBrioiHttpApp({
    publicOrigin: 'http://127.0.0.1:0',
    consentUrl: 'https://vip.brioi.com/oauth/mcp',
    dbPath: ':memory:',
    oauthSecret: 'balance-e2e-secret-32-bytes-minimum',
    baseUrl: 'http://172.27.143.230:3000',
    fetchImpl: mockFetch,
    verifyKeyOnline: true,
    balanceCacheOptions: { freshTtlMs: 30_000, lowBalanceTtlMs: 5_000, staleMaxAgeMs: 600_000, now: () => clock },
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`

  try {
    // 1. User A polls get_balance 3 times within 30s -> only 1 upstream call, with User A's IP forwarded
    for (let i = 0; i < 3; i++) {
      const res = await rpc(`${origin}/mcp`, 'tools/call', { name: 'get_balance', arguments: {} }, {
        Authorization: 'Bearer sk-user-a-valid',
        'X-Real-IP': '203.0.113.10',
      })
      assert.equal(res.status, 200)
      assert.equal(res.json.result.isError, undefined)
      const body = JSON.parse(res.json.result.content[0].text)
      assert.equal(body.accountBalanceUsd, 20)
      if (i > 0) assert.equal(body.cached, true)
    }
    assert.equal(usageCalls.length, 1)
    assert.equal(usageCalls[0].fwdIp, '203.0.113.10')
    assert.equal(usageCalls[0].realIp, '203.0.113.10')

    // 2. Simulate User A's IP hitting upstream 429 after cache TTL expires
    rateLimitedIps.add('203.0.113.10')
    clock += 35_000

    // User A gets graceful stale snapshot instead of error
    const staleA = await rpc(`${origin}/mcp`, 'tools/call', { name: 'get_balance', arguments: {} }, {
      Authorization: 'Bearer sk-user-a-valid',
      'X-Real-IP': '203.0.113.10',
    })
    assert.equal(staleA.status, 200)
    assert.equal(staleA.json.result.isError, undefined)
    const staleBody = JSON.parse(staleA.json.result.content[0].text)
    assert.equal(staleBody.staleBecauseRateLimited, true)
    assert.equal(staleBody.retryAfterSeconds, 90)
    assert.equal(staleBody.accountBalanceUsd, 20)

    // 3. Meanwhile User B on a separate IP is completely unaffected (isolated per-IP bucket!)
    const freshB = await rpc(`${origin}/mcp`, 'tools/call', { name: 'get_balance', arguments: {} }, {
      Authorization: 'Bearer sk-user-b-valid',
      'X-Real-IP': '198.51.100.20',
    })
    assert.equal(freshB.status, 200)
    assert.equal(freshB.json.result.isError, undefined)
    const bodyB = JSON.parse(freshB.json.result.content[0].text)
    assert.equal(bodyB.accountBalanceUsd, 50)
    assert.equal(bodyB.cached, undefined)
    assert.equal(usageCalls.at(-1).fwdIp, '198.51.100.20')

    // 4. A brand-new key on the rate-limited IP with no cached snapshot surfaces clean Retry-After error
    const errNew = await rpc(`${origin}/mcp`, 'tools/call', { name: 'get_balance', arguments: {} }, {
      Authorization: 'Bearer sk-brand-new-on-limited-ip',
      'X-Real-IP': '203.0.113.10',
    })
    assert.equal(errNew.status, 200)
    assert.equal(errNew.json.result.isError, true)
    assert.match(errNew.json.result.content[0].text, /HTTP 429/)
    assert.match(errNew.json.result.content[0].text, /Retry after 90s/)

    // 5. /oauth/complete forwards User B's real IP and succeeds even while User A's IP is 429'd
    const reg = await fetch(`${origin}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }),
    }).then((r) => r.json())
    const authResp = await fetch(`${origin}/oauth/authorize?client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent('https://claude.ai/api/mcp/auth_callback')}&code_challenge=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&code_challenge_method=S256&response_type=code`, {
      redirect: 'manual',
    })
    const txId = new URL(authResp.headers.get('location')).searchParams.get('tx')
    const completeB = await fetch(`${origin}/oauth/complete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://vip.brioi.com',
        'X-Real-IP': '198.51.100.20',
      },
      body: JSON.stringify({ tx: txId, api_key: 'sk-user-b-valid-token-123456', token_name: 'MCP · User B', username: 'userb' }),
    })
    assert.equal(completeB.status, 200)
    assert.equal(usageCalls.at(-1).fwdIp, '198.51.100.20')

    // 6. /skill/device/complete also forwards end-user IP independently
    const devStart = await fetch(`${origin}/skill/device/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientName: 'Test Skill', target: 'workbuddy' }),
    }).then((r) => r.json())
    const devComplete = await fetch(`${origin}/skill/device/complete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://vip.brioi.com',
        'X-Real-IP': '198.51.100.21',
      },
      body: JSON.stringify({ code: devStart.userCode, api_key: 'sk-user-b-valid-token-123456', token_name: 'Skill · User B', username: 'userb' }),
    })
    assert.equal(devComplete.status, 200)
    assert.equal(usageCalls.at(-1).fwdIp, '198.51.100.21')
  } finally {
    await new Promise((resolve) => server.close(resolve))
    store.close()
  }
})
