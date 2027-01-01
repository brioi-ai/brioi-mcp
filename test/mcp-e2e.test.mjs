import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { resetAllCaches } from '../src/catalog.mjs'
import { createBrioiHttpApp } from '../src/http-server.mjs'

function makeMockFetch(uploadedBodies = []) {
  let uploadCount = 0
  return async (url, init) => {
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
          { id: 'gemini-3.8-flash-tts', billing: 'per_million_tokens', inputPer1MTokensUsd: 0.59, outputPer1MTokensUsd: 10.62 },
          { id: 'gemini-3.8-flash-lite-tts', billing: 'per_million_tokens', inputPer1MTokensUsd: 0.59, outputPer1MTokensUsd: 7.08 },
          {
            id: 'nano-banana-3',
            name: 'Nano Banana 3',
            vendor: 'Google',
            category: 'image',
            billing: 'per_call',
            perCallUsd: { '1K': 0.03, '2K': 0.06, '4K': 0.12 },
            perCallCny: { '1K': 0.2, '2K': 0.4, '4K': 0.8 },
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
          user_quota: { total_available: 25_000_000, total_used: 1_000_000 },
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (s.includes('/v1/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'seedance-2-6' }, { id: 'nano-banana-3' }] }), { status: 200 })
    }
    if (s.includes('/v1/media/upload')) {
      uploadCount += 1
      return new Response(JSON.stringify({
        data: {
          upload_url: `https://up.brioi.com/presigned-put-${uploadCount}`,
          upload_method: 'PUT',
          upload_headers: { 'Content-Type': 'application/octet-stream' },
          url: `https://media.brioi.com/tmp/upload-${uploadCount}.bin`,
          expires_in: 72000,
        },
      }), { status: 200 })
    }
    if (s.startsWith('https://up.brioi.com/presigned-put-')) {
      assert.equal(init?.method, 'PUT')
      uploadedBodies.push(Buffer.isBuffer(init?.body) ? init.body : Buffer.from(init?.body || ''))
      return new Response('', { status: 200 })
    }
    if (s.includes('/v1beta/models/nano-banana-3:generateContent')) {
      const fakeBigPng = Buffer.alloc(1024, 0x89).toString('base64')
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: fakeBigPng } }] } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (s.includes('/v1beta/models/gemini-3.8-flash-tts:generateContent')) {
      const fakePcm = Buffer.alloc(480, 0).toString('base64')
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: fakePcm } }] } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (s.includes('/v1beta/models/gemini-3.8-flash-lite-tts:generateContent')) {
      const wav = Buffer.alloc(44 + 480, 0)
      wav.write('RIFF', 0, 'ascii')
      wav.writeUInt32LE(36 + 480, 4)
      wav.write('WAVE', 8, 'ascii')
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: wav.toString('base64') } }] } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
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
  const uploadedBodies = []
  const { server, store } = createBrioiHttpApp({
    publicOrigin: 'http://127.0.0.1:0',
    consentUrl: 'https://vip.brioi.com/oauth/mcp',
    dbPath: ':memory:',
    oauthSecret: 'e2e-secret-32-bytes-minimum-length',
    baseUrl: 'https://vip.brioi.com',
    fetchImpl: makeMockFetch(uploadedBodies),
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

    // Strict Origin enforcement on /oauth/complete (empty Origin & foreign Origin must be 403)
    const noOriginResp = await fetch(`${origin}/oauth/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tx, api_key: 'sk-verified-live-token-abc123' }),
    })
    assert.equal(noOriginResp.status, 403)

    const completeResp = await fetch(`${origin}/oauth/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://vip.brioi.com' },
      body: JSON.stringify({ tx, api_key: 'sk-verified-live-token-abc123', token_name: 'MCP · Cursor' }),
    }).then((r) => r.json())
    const code = new URL(completeResp.redirect_to).searchParams.get('code')

    // Token exchange supports HTTP Basic Auth client_id (RFC 6749 client_secret_basic style)
    const basicAuth = Buffer.from(`${dcr.client_id}:`).toString('base64')
    const tokenResp = await fetch(`${origin}/oauth/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${basicAuth}`,
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: 'http://127.0.0.1:4321/cb',
      }),
    }).then((r) => r.json())
    assert.ok(tokenResp.access_token.startsWith('brioi_at_'))

    // 4b. Consent Cancel /oauth/deny flow returns error=access_denied
    const denyAuth = await fetch(
      `${origin}/oauth/authorize?client_id=${encodeURIComponent(dcr.client_id)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:4321/cb')}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&state=cancel-s1`,
      { redirect: 'manual' },
    )
    const denyTxId = new URL(denyAuth.headers.get('location')).searchParams.get('tx')
    const denyNoOrigin = await fetch(`${origin}/oauth/deny`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tx: denyTxId }),
    })
    assert.equal(denyNoOrigin.status, 403)
    const denyOk = await fetch(`${origin}/oauth/deny`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://vip.brioi.com' },
      body: JSON.stringify({ tx: denyTxId }),
    }).then((r) => r.json())
    const denyTarget = new URL(denyOk.redirect_to)
    assert.equal(denyTarget.searchParams.get('error'), 'access_denied')
    assert.equal(denyTarget.searchParams.get('state'), 'cancel-s1')

    // 5. Authenticated /mcp exposes all 16 remote tools (incl. reference upload & ChatGPT file import)
    const authHeaders = { Authorization: `Bearer ${tokenResp.access_token}` }
    const mcpList = await rpc(`${origin}/mcp`, 'tools/list', {}, authHeaders)
    assert.equal(mcpList.status, 200)
    assert.equal(mcpList.json.result.tools.length, 16)
    const toolNames = mcpList.json.result.tools.map((t) => t.name)
    assert.ok(toolNames.includes('start_reference_upload'))
    assert.ok(toolNames.includes('get_reference_upload'))
    assert.ok(toolNames.includes('import_chat_file'))

    const bal = await rpc(`${origin}/mcp`, 'tools/call', { name: 'get_balance', arguments: {} }, authHeaders)
    const balObj = JSON.parse(bal.json.result.content[0].text)
    assert.equal(balObj.tokenRemainingUsd, 9)
    assert.equal(balObj.accountBalanceUsd, 50)
    assert.equal(balObj.accountUsedUsd, 2)

    const dry = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'generate_video',
      arguments: { prompt: 'ocean waves', model: 'seedance-2-6', duration: 5, dry_run: true },
    }, authHeaders)
    const dryObj = JSON.parse(dry.json.result.content[0].text)
    assert.equal(dryObj.dryRun, true)
    assert.equal(dryObj.model, 'seedance-2-6')
    assert.equal(dryObj.protocol, 'video_v1_ref')
    assert.equal(dryObj.charged, false)

    // 5b. Remote inline image (nano-banana-3) is auto-uploaded to media.brioi.com HTTPS URL
    const imgRes = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'generate_image',
      arguments: { prompt: 'ceramic mug', model: 'nano-banana-3', size: '2K' },
    }, authHeaders)
    const imgText = imgRes.json.result.content[0].text
    const imgStruct = imgRes.json.result.structuredContent
    assert.equal(imgStruct.status, 'completed')
    assert.equal(imgStruct.urls.length, 1)
    assert.match(imgStruct.urls[0], /^https:\/\/media\.brioi\.com\/tmp\/upload-/)
    assert.match(imgText, /Direct URL: https:\/\/media\.brioi\.com\/tmp\/upload-/)

    // 5b2. Remote 8K reference URL SSRF attempt is blocked before outbound fetch
    const ssrfRes = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'generate_image',
      arguments: {
        prompt: 'edit test',
        model: 'nano-banana-3',
        size: '8K',
        source_urls: ['http://127.0.0.1:18120/healthz'],
        confirm_high_cost: true,
      },
    }, authHeaders)
    assert.equal(ssrfRes.json.result.isError, true)
    assert.match(ssrfRes.json.result.content[0].text, /Only public HTTPS URLs/)

    // 5c. Remote inline Gemini TTS audio (PCM L16) wraps WAV and uploads to media.brioi.com HTTPS URL
    const ttsRes = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'generate_audio',
      arguments: { prompt: 'Hello Brioi', model: 'gemini-3.8-flash-tts', voice: 'Kore' },
    }, authHeaders)
    const ttsObj = JSON.parse(ttsRes.json.result.content[0].text)
    assert.equal(ttsObj.status, 'completed')
    assert.equal(ttsObj.urls.length, 1)
    assert.match(ttsObj.urls[0], /^https:\/\/media\.brioi\.com\/tmp\/upload-/)

    // 5c2. gemini-3.8-flash-lite-tts is accepted by generate_audio (dry_run and RIFF/WAVE passthrough upload)
    const ttsLiteDry = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'generate_audio',
      arguments: { prompt: 'Hello Brioi Lite', model: 'gemini-3.8-flash-lite-tts', voice: 'Leda', dry_run: true },
    }, authHeaders)
    assert.equal(ttsLiteDry.json.result.isError, undefined)
    const ttsLiteObj = JSON.parse(ttsLiteDry.json.result.content[0].text)
    assert.equal(ttsLiteObj.dryRun, true)
    assert.equal(ttsLiteObj.model, 'gemini-3.8-flash-lite-tts')

    const ttsLiteLive = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'generate_audio',
      arguments: { prompt: 'Hello Brioi Lite', model: 'gemini-3.8-flash-lite-tts', voice: 'Leda' },
    }, authHeaders)
    assert.equal(ttsLiteLive.json.result.isError, undefined)
    const ttsLiteLiveObj = JSON.parse(ttsLiteLive.json.result.content[0].text)
    assert.equal(ttsLiteLiveObj.status, 'completed')
    assert.equal(ttsLiteLiveObj.urls.length, 1)
    // Verify RIFF/WAVE payload was NOT double-wrapped with an extra 44-byte WAV header
    const lastAudio = uploadedBodies[uploadedBodies.length - 1]
    assert.equal(lastAudio.length, 44 + 480)
    assert.equal(lastAudio.subarray(0, 4).toString('ascii'), 'RIFF')
    assert.equal(lastAudio.subarray(8, 12).toString('ascii'), 'WAVE')

    // 6. Direct Bearer sk- passthrough also works and returns curlCommand + absolute timestamps
    const directUp = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'prepare_upload',
      arguments: { content_type: 'image/png', size: 12345, filename: 'ref.png' },
    }, { Authorization: 'Bearer sk-direct-api-key-test' })
    const upObj = JSON.parse(directUp.json.result.content[0].text)
    assert.match(upObj.publicUrl, /^https:\/\/media\.brioi\.com\/tmp\/upload-/)
    assert.match(upObj.curlCommand, /^curl -fsS -X PUT /)
    assert.ok(upObj.uploadExpiresAt > 0)
    assert.ok(upObj.publicExpiresAt > 0)
  } finally {
    server.close()
    store.close()
  }
})
