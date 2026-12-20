import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { resetAllCaches } from '../src/catalog.mjs'
import { createBrioiHttpApp } from '../src/http-server.mjs'

function makeMockFetch() {
  return async (url) => {
    const s = String(url)
    if (s.includes('/pricing/data.json')) {
      return new Response(JSON.stringify({
        asOfDate: '2026-12-20',
        usdExchangeRate: 6.6667,
        models: [
          {
            id: 'seedance-2-6',
            name: 'Seedance 2.6',
            vendor: 'ByteDance',
            category: 'video',
            billing: 'per_second',
            perSecondUsd: { '*': 0.109 },
            perSecondCny: { '*': 0.7248 },
            displayEn: '$0.109 / sec',
            displayZh: '¥0.7248/秒',
            supportedProtocols: ['openai-video'],
          },
          {
            id: 'nano-banana-3',
            name: 'Nano Banana 3',
            vendor: 'Google',
            category: 'image',
            billing: 'per_call',
            perCallUsd: { '1K': 0.03, '4K': 0.12 },
            perCallCny: { '1K': 0.2, '4K': 0.8 },
            displayEn: 'From $0.03 / img',
          },
        ],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (s.includes('/docs/search-index.json')) {
      return new Response(JSON.stringify([
        { s: 'quickstart', t: 'Quickstart', c: 'Getting Started', u: '/en/docs/', d: 'Unified AI API guide', h: ['Auth'], k: 'bearer v1' },
      ]), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (s.includes('/docs/quickstart.md')) {
      return new Response('# Quickstart\nUse https://vip.brioi.com/v1', { status: 200 })
    }
    if (s.includes('/vip-status/summary.json')) {
      return new Response(JSON.stringify({
        updated_at: '2026-12-20T23:00:00+08:00',
        overall_status: 'operational',
        tracked_models: 85,
        degraded_models: [],
        active_incidents: [],
        models_24h_availability_pct: { 'claude-sonnet-5-5': 100.0 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (s.includes('/api/usage/token/')) {
      return new Response(JSON.stringify({
        success: true,
        data: {
          name: 'MCP · Test',
          total_granted: 5_000_000,
          total_used: 500_000,
          total_available: 4_500_000,
          unlimited_quota: false,
          expires_at: 0,
          user_quota: 25_000_000,
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (s.includes('/v1/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'seedance-2-6' }, { id: 'nano-banana-3' }] }), { status: 200 })
    }
    if (s.includes('/v1/media/upload')) {
      return new Response(JSON.stringify({
        data: {
          upload_url: 'https://up.brioi.com/presigned-put',
          upload_method: 'PUT',
          upload_headers: { 'Content-Type': 'image/png' },
          url: 'https://media.brioi.com/tmp/test.png',
          expires_in: 72000,
        },
      }), { status: 200 })
    }
    return new Response('not found', { status: 404 })
  }
}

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

test('HTTP E2E: /public zero-auth, /mcp 401 RFC9728, OAuth PKCE flow, Bearer sk- & tools/call', async () => {
  resetAllCaches()
  const { server, store } = createBrioiHttpApp({
    publicOrigin: 'http://127.0.0.1:0',
    consentUrl: 'https://vip.brioi.com/oauth/mcp',
    dbPath: ':memory:',
    oauthSecret: 'e2e-secret-32-bytes-minimum-length',
    baseUrl: 'https://vip.brioi.com',
    fetchImpl: makeMockFetch(),
    verifyKeyOnline: true,
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const origin = `http://127.0.0.1:${port}`

  try {
    // 1. /healthz & install.sh
    const hz = await fetch(`${origin}/healthz`).then((r) => r.json())
    assert.equal(hz.ok, true)
    const sh = await fetch(`${origin}/install.sh`)
    assert.equal(sh.status, 200)
    assert.match(await sh.text(), /mcp\.brioi\.com\/mcp/)

    // 2. /public zero-auth returns 6 public tools and works with no token
    const pubList = await rpc(`${origin}/public`, 'tools/list')
    assert.equal(pubList.status, 200)
    assert.equal(pubList.json.result.tools.length, 6)

    const est = await rpc(`${origin}/public`, 'tools/call', {
      name: 'estimate_cost',
      arguments: { model: 'seedance-2-6', duration: 5 },
    })
    assert.equal(est.status, 200)
    const estPayload = JSON.parse(est.json.result.content[0].text)
    assert.equal(estPayload.estimatedUsd, 0.545)

    // 3. /mcp unauthenticated returns 401 with RFC 9728 WWW-Authenticate
    const unauth = await rpc(`${origin}/mcp`, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0' },
    })
    assert.equal(unauth.status, 401)
    assert.match(unauth.headers.get('www-authenticate') || '', /resource_metadata=.*oauth-protected-resource/)

    // 4. Full OAuth 2.1 flow over HTTP
    const dcr = await fetch(`${origin}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Cursor Test', redirect_uris: ['http://127.0.0.1:4321/cb'] }),
    }).then((r) => r.json())

    const verifier = 'test-verifier-with-sufficient-entropy-for-pkce-s256'
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const authResp = await fetch(
      `${origin}/oauth/authorize?client_id=${encodeURIComponent(dcr.client_id)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:4321/cb')}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&state=s1`,
      { redirect: 'manual' },
    )
    assert.equal(authResp.status, 302)
    const consentLoc = new URL(authResp.headers.get('location'))
    const tx = consentLoc.searchParams.get('tx')
    assert.ok(tx)

    const completeResp = await fetch(`${origin}/oauth/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://vip.brioi.com' },
      body: JSON.stringify({ tx, api_key: 'sk-verified-live-token-abc123', token_name: 'MCP · Cursor' }),
    }).then((r) => r.json())
    const code = new URL(completeResp.redirect_to).searchParams.get('code')

    const tokenResp = await fetch(`${origin}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: 'http://127.0.0.1:4321/cb',
        client_id: dcr.client_id,
      }),
    }).then((r) => r.json())
    assert.ok(tokenResp.access_token.startsWith('brioi_at_'))

    // 5. Authenticated /mcp exposes all 13 tools and executes get_balance + dry_run + prepare_upload
    const authHeaders = { Authorization: `Bearer ${tokenResp.access_token}` }
    const mcpList = await rpc(`${origin}/mcp`, 'tools/list', {}, authHeaders)
    assert.equal(mcpList.status, 200)
    assert.equal(mcpList.json.result.tools.length, 13)

    const bal = await rpc(`${origin}/mcp`, 'tools/call', { name: 'get_balance', arguments: {} }, authHeaders)
    const balObj = JSON.parse(bal.json.result.content[0].text)
    assert.equal(balObj.tokenRemainingUsd, 9)
    assert.equal(balObj.accountBalanceUsd, 50)

    const dry = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'generate_video',
      arguments: { prompt: 'ocean waves', model: 'seedance-2-6', duration: 5, dry_run: true },
    }, authHeaders)
    const dryObj = JSON.parse(dry.json.result.content[0].text)
    assert.equal(dryObj.dryRun, true)
    assert.equal(dryObj.charged, false)

    // 6. Direct Bearer sk- passthrough also works
    const directUp = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'prepare_upload',
      arguments: { content_type: 'image/png', size: 12345, filename: 'ref.png' },
    }, { Authorization: 'Bearer sk-direct-api-key-test' })
    const upObj = JSON.parse(directUp.json.result.content[0].text)
    assert.equal(upObj.publicUrl, 'https://media.brioi.com/tmp/test.png')
  } finally {
    server.close()
    store.close()
  }
})
