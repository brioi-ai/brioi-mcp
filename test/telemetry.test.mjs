import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { getBundledMediaCatalog, resetAllCaches } from '../src/catalog.mjs'
import { createBrioiHttpApp } from '../src/http-server.mjs'
import { normalizeClientUa } from '../src/telemetry.mjs'

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082',
  'hex',
)

function makeFetchMock({ slowMs = 0 } = {}) {
  const catalog = getBundledMediaCatalog()
  const pricingFixture = {
    asOfDate: '2026-12-21',
    usdExchangeRate: 6.6667,
    models: [
      {
        id: 'nano-banana-3',
        name: 'Nano Banana 3',
        vendor: 'Google',
        category: 'image',
        billing: 'per_call',
        perCallUsd: { '1K': 0.0165, '2K': 0.0255, '4K': 0.057, '8K': 0.1695 },
        perCallCny: { '1K': 0.11, '2K': 0.17, '4K': 0.38, '8K': 1.13 },
      },
    ],
  }
  return async (url) => {
    const s = String(url)
    if (s.includes('media-catalog.json')) {
      return new Response(JSON.stringify(catalog), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (s.includes('/pricing/data.json')) {
      return new Response(JSON.stringify(pricingFixture), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (s.includes('/v1/media/upload')) {
      return new Response(JSON.stringify({
        data: {
          upload_url: 'https://up.brioi.com/put-telemetry',
          upload_method: 'PUT',
          upload_headers: { 'Content-Type': 'image/png' },
          url: 'https://media.brioi.com/tmp/mock-telemetry-img.png',
          expires_in: 72000,
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (s.startsWith('https://up.brioi.com/put-telemetry')) {
      return new Response('', { status: 200 })
    }
    if (s.includes(':generateContent')) {
      if (slowMs > 0) await new Promise((r) => setTimeout(r, slowMs))
      return new Response(JSON.stringify({
        candidates: [{
          content: {
            parts: [{ inlineData: { mimeType: 'image/png', data: TINY_PNG.toString('base64') } }],
          },
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
}

test('normalizeClientUa maps common MCP clients and bots cleanly', () => {
  assert.equal(normalizeClientUa('openai-mcp/1.0.0 (Codex)'), 'Codex')
  assert.equal(normalizeClientUa('Claude-Code/2.1'), 'Claude Code')
  assert.equal(normalizeClientUa('Cursor/0.50'), 'Cursor')
  assert.equal(normalizeClientUa('WellknownBot/0.1 (+https://wellknown.network/bot)'), 'bot')
  assert.equal(normalizeClientUa(''), 'unknown')
})

test('HTTP telemetry tracks public/remote tool calls, OAuth funnel, sync handoffs, 401s, and never stores secrets', async () => {
  resetAllCaches()
  const secretKey = 'sk-super-secret-telemetry-test-key-9999'
  const secretPrompt = 'CONFIDENTIAL_PROMPT_MUST_NOT_APPEAR_IN_DB'
  const app = createBrioiHttpApp({
    dbPath: ':memory:',
    oauthSecret: 'test-telemetry-secret-32-bytes-long!!',
    fetchImpl: makeFetchMock({ slowMs: 120 }),
    verifyKeyOnline: false,
    syncWaitMs: 30,
    syncTimeoutMs: 5000,
  })
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  const port = app.server.address().port
  const base = `http://127.0.0.1:${port}`

  try {
    // 1. Unauthorized /mcp -> http_401
    const unauth = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'mcpbeat/0.1' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    assert.equal(unauth.status, 401)

    // 2. Public tool call
    const pub = await fetch(`${base}/public`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'User-Agent': 'openai-mcp/1.0.0 (Codex)',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'search_models', arguments: { query: 'nano-banana-3' } },
      }),
    })
    assert.equal(pub.status, 200)

    // 3. Remote generate_image triggers sync_handoff -> background sync_complete
    const gen = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${secretKey}`,
        'User-Agent': 'openai-mcp/1.0.0 (Codex)',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'generate_image',
          arguments: { model: 'nano-banana-3', prompt: secretPrompt, resolution: '1K' },
        },
      }),
    })
    assert.equal(gen.status, 200)
    const genBody = await gen.json()
    assert.equal(genBody.result?.structuredContent?.status, 'pending')

    // Wait for background sync job to complete
    await new Promise((r) => setTimeout(r, 200))

    // 4. OAuth funnel: register -> authorize -> complete -> token
    const reg = await (await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Codex Test', redirect_uris: ['http://127.0.0.1:9999/cb'] }),
    })).json()
    const verifier = 'v'.repeat(48)
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const authRes = await fetch(
      `${base}/oauth/authorize?client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:9999/cb')}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&state=s1`,
      { redirect: 'manual' },
    )
    assert.equal(authRes.status, 302)
    const tx = new URL(authRes.headers.get('location')).searchParams.get('tx')
    const comp = await (await fetch(`${base}/oauth/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://vip.brioi.com' },
      body: JSON.stringify({ tx, api_key: secretKey, token_name: 'MCP Test' }),
    })).json()
    const code = new URL(comp.redirect_to).searchParams.get('code')
    const tokRes = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: 'http://127.0.0.1:9999/cb',
        client_id: reg.client_id,
      }),
    })
    assert.equal(tokRes.status, 200)

    const summary = app.telemetry.summarize({ days: 7 })
    assert.equal(summary.totals.http401, 1)
    assert.equal(summary.totals.publicCalls, 1)
    assert.equal(summary.totals.remoteCalls, 1)
    assert.equal(summary.totals.toolCalls, 2)
    assert.equal(summary.totals.toolPending, 1)
    assert.equal(summary.totals.activeOwners, 1)
    assert.equal(summary.oauthFunnel.authorize, 1)
    assert.equal(summary.oauthFunnel.complete, 1)
    assert.equal(summary.oauthFunnel.tokenExchange, 1)
    assert.equal(summary.syncJobs.handoffs, 1)
    assert.equal(summary.syncJobs.completed, 1)
    assert.equal(summary.byClient.find((c) => c.client === 'Codex')?.total, 2)
    assert.equal(summary.byModel.find((m) => m.model === 'nano-banana-3')?.pending, 1)

    // Privacy invariant: raw secret key & prompt must never be stored in mcp_events
    const dump = JSON.stringify(app.store.db.prepare('SELECT * FROM mcp_events').all())
    assert.equal(dump.includes(secretKey), false)
    assert.equal(dump.includes(secretPrompt), false)
  } finally {
    await new Promise((resolve) => app.server.close(resolve))
    app.store.close()
  }
})
