import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { resetAllCaches } from '../src/catalog.mjs'
import { GALLERY_CSP_RESOURCE_DOMAINS, GALLERY_RESOURCE_URI } from '../src/gallery.mjs'
import { createBrioiHttpApp } from '../src/http-server.mjs'
import { detectMimeFromBuffer } from '../src/media-store.mjs'
import { OAuthStore } from '../src/oauth.mjs'

const VALID_PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(120, 0x42),
])

const VALID_MP4 = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypisom', 'ascii'),
  Buffer.from([0x00, 0x00, 0x02, 0x00]),
  Buffer.from('isommp41', 'ascii'),
  Buffer.alloc(80, 0x11),
])

const VALID_HEIC = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypheic', 'ascii'),
  Buffer.from([0x00, 0x00, 0x00, 0x00]),
  Buffer.from('mif1heic', 'ascii'),
  Buffer.alloc(40, 0x00),
])

const VALID_AVIF = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypavif', 'ascii'),
  Buffer.from([0x00, 0x00, 0x00, 0x00]),
  Buffer.from('mif1avif', 'ascii'),
  Buffer.alloc(40, 0x00),
])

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

async function issueOAuthTokens(origin, apiKey, clientName = 'ChatGPT Test') {
  const dcr = await fetch(`${origin}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: clientName, redirect_uris: ['http://127.0.0.1:4321/cb'] }),
  }).then((r) => r.json())
  const verifier = `verifier-${clientName.replace(/\s+/g, '-')}-entropy-1234567890abcdef`
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const authRes = await fetch(
    `${origin}/oauth/authorize?client_id=${encodeURIComponent(dcr.client_id)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:4321/cb')}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&state=s`,
    { redirect: 'manual' },
  )
  const tx = new URL(authRes.headers.get('location')).searchParams.get('tx')
  const completed = await fetch(`${origin}/oauth/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://vip.brioi.com' },
    body: JSON.stringify({ tx, api_key: apiKey, token_name: clientName }),
  }).then((r) => r.json())
  const code = new URL(completed.redirect_to).searchParams.get('code')
  const tokens = await fetch(`${origin}/oauth/token`, {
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
  return { clientId: dcr.client_id, ...tokens }
}

function makeUploadMockEnv() {
  const objects = new Map() // publicUrl -> { bytes, etag, contentType }
  const presignCalls = []
  const storageVerifyCalls = []
  const generationCalls = []
  const chatDownloads = new Map()
  let seq = 0

  const fetchImpl = async (url, init = {}) => {
    const s = String(url)
    const method = String(init.method || 'GET').toUpperCase()

    if (s.includes('/pricing/data.json')) {
      return new Response(JSON.stringify({
        asOfDate: '2027-01-01',
        usdExchangeRate: 6.6667,
        models: [
          { id: 'gpt-image-2', name: 'GPT Image 2', vendor: 'OpenAI', category: 'image', billing: 'per_call', perCallUsd: 0.04, perCallCny: 0.27 },
          { id: 'nano-banana-3', name: 'Nano Banana 3', vendor: 'Google', category: 'image', billing: 'per_call', perCallUsd: { '1K': 0.03, '8K': 0.3 }, perCallCny: { '1K': 0.2, '8K': 2.0 } },
          { id: 'seedance-2-5-flash', name: 'Seedance 2.5 Flash', vendor: 'ByteDance', category: 'video', billing: 'per_second', perSecondUsd: { '720p': 0.05 }, perSecondCny: { '720p': 0.33 } },
          { id: 'happywan', name: 'HappyWan', vendor: 'Alibaba', category: 'video', billing: 'per_second', perSecondUsd: { '720p': 0.04 }, perSecondCny: { '720p': 0.27 } },
          { id: 'seed-audio-1.5', name: 'Seed Audio 1.5', vendor: 'ByteDance', category: 'audio', billing: 'per_second', perSecondUsd: { '*': 0.01 }, perSecondCny: { '*': 0.07 } },
        ],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }

    if (s.includes('/v1/media/upload')) {
      seq += 1
      const body = JSON.parse(String(init.body || '{}'))
      const xRealIp = init.headers?.['X-Real-IP'] || init.headers?.['x-real-ip'] || ''
      presignCalls.push({ body, xRealIp, auth: init.headers?.Authorization || '' })
      const nowSec = Math.floor(Date.now() / 1000)
      const putHost = xRealIp === '114.114.114.114' ? 'https://up.brioi.com' : 'https://brioi-upload-hk.oss-cn-hongkong.aliyuncs.com'
      const objectKey = `direct-upload/2027/01/01/obj-${seq}`
      const uploadUrl = `${putHost}/${objectKey}?x-oss-signature=sig-${seq}`
      const publicUrl = `https://media.brioi.com/${objectKey}?Expires=${nowSec + 72000}&Signature=get-${seq}`
      return new Response(JSON.stringify({
        success: true,
        data: {
          upload_url: uploadUrl,
          upload_method: 'PUT',
          upload_headers: { 'Content-Type': body.content_type },
          upload_expires_at: nowSec + 300,
          upload_expires_in: 300,
          url: publicUrl,
          expires_at: nowSec + 72000,
          expires_in: 72000,
          object_key: objectKey,
          media_type: String(body.content_type || '').split('/')[0],
          content_type: body.content_type,
          size: body.size,
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }

    if (s.startsWith('https://up.brioi.com/direct-upload/') || s.startsWith('https://brioi-upload-hk.oss-cn-hongkong.aliyuncs.com/direct-upload/')) {
      assert.equal(method, 'PUT')
      const objKey = new URL(s).pathname.replace(/^\/+/, '')
      const bytes = Buffer.isBuffer(init.body) ? init.body : Buffer.from(init.body || '')
      const publicKey = Array.from(objects.keys()).find((k) => k.includes(objKey))
      const etag = `"${createHash('md5').update(bytes).digest('hex')}"`
      const urlKey = publicKey || `https://media.brioi.com/${objKey}`
      objects.set(urlKey, { bytes, etag, contentType: init.headers?.['Content-Type'] || 'application/octet-stream' })
      return new Response('', { status: 200, headers: { ETag: etag } })
    }

    if (s.startsWith('https://media.brioi.com/direct-upload/')) {
      storageVerifyCalls.push({ url: s, method, range: init.headers?.Range || init.headers?.range || '' })
      // Aliyun OSS V1 signed GET URL MUST reject HEAD with 403 SignatureDoesNotMatch
      if (method === 'HEAD') {
        return new Response('<Error><Code>SignatureDoesNotMatch</Code></Error>', { status: 403 })
      }
      const objKey = new URL(s).pathname.replace(/^\/+/, '')
      const found = objects.get(s) || objects.get(`https://media.brioi.com/${objKey}`)
      if (!found) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 })
      const rangeHeader = String(init.headers?.Range || init.headers?.range || '')
      const m = /^bytes=(\d+)-(\d+)$/i.exec(rangeHeader)
      if (m) {
        const start = Number(m[1])
        const end = Math.min(found.bytes.length - 1, Number(m[2]))
        const slice = found.bytes.subarray(start, end + 1)
        return new Response(slice, {
          status: 206,
          headers: {
            'Content-Type': found.contentType,
            'Content-Range': `bytes ${start}-${end}/${found.bytes.length}`,
            'Content-Length': String(slice.length),
            ETag: found.etag,
          },
        })
      }
      return new Response(found.bytes, {
        status: 200,
        headers: {
          'Content-Type': found.contentType,
          'Content-Length': String(found.bytes.length),
          ETag: found.etag,
        },
      })
    }

    if (chatDownloads.has(s)) {
      const handler = chatDownloads.get(s)
      return typeof handler === 'function' ? handler(s, init) : handler
    }

    if (s.includes('/v1/images/async/edits') || s.includes('/v1/images/async/generations')) {
      const body = JSON.parse(String(init.body || '{}'))
      generationCalls.push({ endpoint: new URL(s).pathname, body })
      return new Response(JSON.stringify({ task_id: 'task_img_1', status: 'IN_PROGRESS' }), { status: 200 })
    }

    if (s.includes('/v1/videos')) {
      const body = JSON.parse(String(init.body || '{}'))
      generationCalls.push({ endpoint: new URL(s).pathname, body })
      return new Response(JSON.stringify({ id: 'task_vid_1', status: 'queued' }), { status: 200 })
    }

    if (s.includes('/v1/audios/generations')) {
      const body = JSON.parse(String(init.body || '{}'))
      generationCalls.push({ endpoint: new URL(s).pathname, body })
      return new Response(JSON.stringify({ id: 'task_aud_1', status: 'queued' }), { status: 200 })
    }

    return new Response('not found', { status: 404 })
  }

  return { fetchImpl, objects, presignCalls, storageVerifyCalls, generationCalls, chatDownloads }
}

test('detectMimeFromBuffer distinguishes HEIC and AVIF from video/mp4', () => {
  assert.equal(detectMimeFromBuffer(VALID_PNG), 'image/png')
  assert.equal(detectMimeFromBuffer(VALID_MP4), 'video/mp4')
  assert.equal(detectMimeFromBuffer(VALID_HEIC), 'image/heic')
  assert.equal(detectMimeFromBuffer(VALID_HEIC, 'photo.heic'), 'image/heic')
  assert.equal(detectMimeFromBuffer(VALID_AVIF), 'image/avif')
})

test('OAuthStore migrates legacy oauth_tokens table missing grant_id, preserves grant_id on refresh, and revokes whole grant', () => {
  const dir = mkdtempSync(join(tmpdir(), 'brioi-grant-mig-'))
  const dbPath = join(dir, 'oauth.db')
  try {
    const legacy = new DatabaseSync(dbPath)
    legacy.exec(`
      CREATE TABLE oauth_tokens (
        access_hash TEXT PRIMARY KEY,
        refresh_hash TEXT UNIQUE NOT NULL,
        client_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        resource TEXT,
        encrypted_api_key TEXT NOT NULL,
        token_name TEXT,
        username TEXT,
        access_expires_at INTEGER NOT NULL,
        refresh_expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0
      );
    `)
    legacy.close()

    const store = new OAuthStore({ dbPath, secret: 'grant-migration-secret-32-bytes-ok' })
    try {
      const cli = store.registerClient({ client_name: 'Test', redirect_uris: ['http://127.0.0.1:9999/cb'] })
      const verifier = 'pkce-verifier-with-plenty-of-entropy-1234567890'
      const challenge = createHash('sha256').update(verifier).digest('base64url')
      const tx = store.createAuthorizeTx({
        client_id: cli.client_id,
        redirect_uri: 'http://127.0.0.1:9999/cb',
        code_challenge: challenge,
      })
      const comp = store.completeTx({ tx_id: tx.tx_id, api_key: 'sk-brioi-grant-lineage-test-key' })
      const code = new URL(comp.redirect_to).searchParams.get('code')
      const t1 = store.exchangeAuthorizationCode({
        code,
        code_verifier: verifier,
        redirect_uri: 'http://127.0.0.1:9999/cb',
        client_id: cli.client_id,
      })
      const r1 = store.resolveAccessToken(t1.access_token)
      assert.ok(r1.grantId.startsWith('grt_'))
      assert.equal(store.resolveActiveGrantApiKey(r1.grantId), 'sk-brioi-grant-lineage-test-key')

      // Refresh rotates token pair while preserving exact grantId
      const t2 = store.exchangeRefreshToken({ refresh_token: t1.refresh_token, client_id: cli.client_id })
      const r2 = store.resolveAccessToken(t2.access_token)
      assert.equal(r2.grantId, r1.grantId)
      assert.equal(store.resolveActiveGrantApiKey(r1.grantId), 'sk-brioi-grant-lineage-test-key')

      // Revoking kills grant immediately
      store.revokeToken(t2.access_token)
      assert.equal(store.resolveActiveGrantApiKey(r1.grantId), null)
    } finally {
      store.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Gallery resource declares _meta.ui.csp.resourceDomains for Brioi media hosts', async () => {
  resetAllCaches()
  const mock = makeUploadMockEnv()
  const { server, store } = createBrioiHttpApp({
    publicOrigin: 'http://127.0.0.1:0',
    fetchImpl: mock.fetchImpl,
    verifyKeyOnline: false,
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${server.address().port}`
  try {
    const readRes = await rpc(`${origin}/mcp`, 'resources/read', { uri: GALLERY_RESOURCE_URI }, {
      Authorization: 'Bearer sk-gallery-csp-test-key',
    })
    assert.equal(readRes.status, 200)
    const content = readRes.json.result.contents[0]
    assert.deepEqual(content._meta?.ui?.csp?.resourceDomains, [...GALLERY_CSP_RESOURCE_DOMAINS])
  } finally {
    server.close()
    store.close()
  }
})

test('Browser upload page E2E: non-burning GET/peek -> atomic exchange cookie -> clientIp presign -> Range GET verify (no HEAD) -> OAuth refresh survival -> anti-downgrade & TOCTOU ETag guard -> revoke invalidation', async () => {
  resetAllCaches()
  const mock = makeUploadMockEnv()
  const { server, store } = createBrioiHttpApp({
    publicOrigin: 'http://127.0.0.1:0',
    fetchImpl: mock.fetchImpl,
    verifyKeyOnline: false,
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${server.address().port}`

  try {
    const userA = await issueOAuthTokens(origin, 'sk-user-a-upload-secret-key-111', 'Claude Web')
    const userB = await issueOAuthTokens(origin, 'sk-user-b-upload-secret-key-222', 'ChatGPT Web')
    const authA = { Authorization: `Bearer ${userA.access_token}` }
    const authB = { Authorization: `Bearer ${userB.access_token}` }

    // 1. start_reference_upload narrows allowed kinds for image model
    const started = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'start_reference_upload',
      arguments: { purpose: 'Edit product shot', model: 'gpt-image-2', max_files: 4 },
    }, authA)
    assert.equal(started.status, 200)
    assert.equal(started.json.result.isError, undefined)
    const startData = started.json.result.structuredContent
    assert.equal(startData.charged, false)
    assert.deepEqual(startData.limits.allowedKinds, ['image'])
    const token = new URL(startData.upload_url).hash.replace(/^#t=/, '')
    assert.ok(token.length >= 32)

    // 1b. TTS-only models (both Flash and Flash Lite) reject reference media uploads at $0
    for (const ttsModel of ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts']) {
      const ttsUpload = await rpc(`${origin}/mcp`, 'tools/call', {
        name: 'start_reference_upload',
        arguments: { purpose: 'voice clone', model: ttsModel },
      }, authA)
      assert.equal(ttsUpload.json.result.isError, true)
      assert.match(ttsUpload.json.result.content[0].text, /text-to-speech only/i)
    }

    // 2. Calling generate_image with unverified/empty reference_set_id MUST fail at $0 (no silent text-to-image!)
    const emptyGen = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'generate_image',
      arguments: { prompt: 'make studio photo', model: 'gpt-image-2', reference_set_id: startData.reference_set_id },
    }, authA)
    assert.equal(emptyGen.json.result.isError, true)
    assert.match(emptyGen.json.result.content[0].text, /no verified files yet/i)
    assert.equal(mock.generationCalls.length, 0)

    // 3. GET /upload serves hardened HTML and does NOT consume the token
    const pageRes = await fetch(`${origin}/upload`)
    assert.equal(pageRes.status, 200)
    assert.match(pageRes.headers.get('cache-control') || '', /no-store/)
    assert.equal(pageRes.headers.get('referrer-policy'), 'no-referrer')
    assert.match(pageRes.headers.get('content-security-policy') || '', /default-src 'none'/)
    assert.match(await pageRes.text(), /Brioi MCP/)

    // 4. POST /upload-api/peek is read-only and rejects foreign Origin
    const badPeek = await fetch(`${origin}/upload-api/peek`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ token }),
    })
    assert.equal(badPeek.status, 403)

    const peekOk = await fetch(`${origin}/upload-api/peek`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ token }),
    }).then((r) => r.json())
    assert.equal(peekOk.valid, true)
    assert.equal(peekOk.purpose, 'Edit product shot')

    // 5. Atomic POST /upload-api/exchange requires Origin + intent header, sets HttpOnly cookie, burns token
    const exNoIntent = await fetch(`${origin}/upload-api/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ token }),
    })
    assert.equal(exNoIntent.status, 400)

    const exRes = await fetch(`${origin}/upload-api/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, 'X-Brioi-Upload-Intent': '1' },
      body: JSON.stringify({ token }),
    })
    assert.equal(exRes.status, 200)
    const setCookie = exRes.headers.get('set-cookie') || ''
    assert.match(setCookie, /brioi_up=bups_/)
    assert.match(setCookie, /HttpOnly/)
    assert.match(setCookie, /SameSite=Strict/)
    const cookiePair = setCookie.split(';')[0]
    const exBody = await exRes.json()
    assert.ok(exBody.csrfToken.startsWith('csrf_'))

    // Reusing burned token MUST fail
    const replayEx = await fetch(`${origin}/upload-api/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, 'X-Brioi-Upload-Intent': '1' },
      body: JSON.stringify({ token }),
    })
    assert.equal(replayEx.status, 401)

    // 6. Presign requires CSRF, rejects disallowed kind (video in image-only session) & forwards browser X-Real-IP
    const noCsrf = await fetch(`${origin}/upload-api/presign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookiePair },
      body: JSON.stringify({ content_type: 'image/png', size: VALID_PNG.length, filename: 'mug.png' }),
    })
    assert.equal(noCsrf.status, 403)

    const badKind = await fetch(`${origin}/upload-api/presign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookiePair, 'X-Brioi-Csrf': exBody.csrfToken },
      body: JSON.stringify({ content_type: 'video/mp4', size: VALID_MP4.length, filename: 'clip.mp4' }),
    })
    assert.equal(badKind.status, 400)

    const presignRes = await fetch(`${origin}/upload-api/presign`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: origin,
        Cookie: cookiePair,
        'X-Brioi-Csrf': exBody.csrfToken,
        'X-Real-IP': '114.114.114.114',
      },
      body: JSON.stringify({ content_type: 'image/png', size: VALID_PNG.length, filename: 'mug.png' }),
    })
    assert.equal(presignRes.status, 200)
    const presign = await presignRes.json()
    assert.ok(presign.assetId.startsWith('ast_'))
    assert.equal(presign.publicUrl, undefined) // NEVER expose signed GET URL to browser
    assert.match(presign.uploadUrl, /^https:\/\/up\.brioi\.com\/direct-upload\//)
    assert.equal(mock.presignCalls.at(-1).xRealIp, '114.114.114.114')

    // 7. Browser PUTs raw bytes to uploadUrl, then /complete verifies via Range GET (NEVER HEAD!)
    await mock.fetchImpl(presign.uploadUrl, {
      method: 'PUT',
      headers: presign.uploadHeaders,
      body: VALID_PNG,
    })
    const compRes = await fetch(`${origin}/upload-api/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookiePair, 'X-Brioi-Csrf': exBody.csrfToken },
      body: JSON.stringify({ asset_id: presign.assetId, width: 1920, height: 1080 }),
    })
    assert.equal(compRes.status, 200)
    const compBody = await compRes.json()
    assert.equal(compBody.session.status, 'ready')
    assert.equal(compBody.session.readyCount, 1)
    assert.ok(mock.storageVerifyCalls.length >= 1)
    assert.equal(mock.storageVerifyCalls.some((c) => c.method === 'HEAD'), false)
    assert.equal(mock.storageVerifyCalls.at(-1).method, 'GET')
    assert.equal(mock.storageVerifyCalls.at(-1).range, 'bytes=0-63')

    // 8. Refreshing OAuth token preserves access to upload session & reference_set_id
    const refreshedA = await fetch(`${origin}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: userA.refresh_token,
        client_id: userA.clientId,
      }),
    }).then((r) => r.json())
    const authA2 = { Authorization: `Bearer ${refreshedA.access_token}` }

    const fetched = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'get_reference_upload',
      arguments: { upload_session_id: startData.upload_session_id },
    }, authA2)
    assert.equal(fetched.json.result.isError, undefined)
    const readyData = fetched.json.result.structuredContent
    assert.equal(readyData.status, 'ready')
    assert.equal(readyData.assets.length, 1)
    assert.equal(readyData.assets[0].width, 1920)
    assert.equal(readyData.assets[0].height, 1080)
    assert.equal(readyData.assets[0].publicUrl, undefined) // NEVER leak raw signed GET URL to LLM

    // 9. Tenant isolation: User B cannot inspect or use User A's session/set/asset
    const stolenGet = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'get_reference_upload',
      arguments: { upload_session_id: startData.upload_session_id },
    }, authB)
    assert.equal(stolenGet.json.result.isError, true)

    const stolenGen = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'generate_image',
      arguments: { prompt: 'steal', model: 'gpt-image-2', reference_set_id: readyData.reference_set_id },
    }, authB)
    assert.equal(stolenGen.json.result.isError, true)
    assert.equal(mock.generationCalls.length, 0)

    // 10. Mixing reference_set_id and source_urls is rejected before charging
    const mixedGen = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'generate_image',
      arguments: {
        prompt: 'mix',
        model: 'gpt-image-2',
        reference_set_id: readyData.reference_set_id,
        source_urls: ['https://example.com/a.png'],
      },
    }, authA2)
    assert.equal(mixedGen.json.result.isError, true)
    assert.match(mixedGen.json.result.content[0].text, /Do not mix reference_set_id/)

    // 11. Valid generate_image with reference_set_id calls /v1/images/async/edits with decrypted Brioi URL
    const editRes = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'generate_image',
      arguments: { prompt: 'studio lighting', model: 'gpt-image-2', reference_set_id: readyData.reference_set_id },
    }, authA2)
    assert.equal(editRes.json.result.isError, false)
    assert.equal(mock.generationCalls.length, 1)
    assert.equal(mock.generationCalls[0].endpoint, '/v1/images/async/edits')
    assert.match(mock.generationCalls[0].body.images[0], /^https:\/\/media\.brioi\.com\/direct-upload\//)

    // 12. TOCTOU overwrite protection: if someone overwrites the same PUT URL with same-size different bytes
    //     while put_expires_at is still valid, ETag mismatch aborts paid submission!
    const overwrittenBytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(120, 0x99),
    ])
    await mock.fetchImpl(presign.uploadUrl, {
      method: 'PUT',
      headers: presign.uploadHeaders,
      body: overwrittenBytes,
    })
    const tamperedGen = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'generate_image',
      arguments: { prompt: 'after overwrite', model: 'gpt-image-2', reference_set_id: readyData.reference_set_id },
    }, authA2)
    assert.equal(tamperedGen.json.result.isError, true)
    assert.match(tamperedGen.json.result.content[0].text, /ETag mismatch/i)
    assert.equal(mock.generationCalls.length, 1) // Blocked before calling upstream!

    // 13. Revoking OAuth grant immediately blocks browser presign & status!
    await fetch(`${origin}/oauth/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: refreshedA.access_token }),
    })
    const afterRevokeStatus = await fetch(`${origin}/upload-api/status`, {
      headers: { Cookie: cookiePair },
    })
    assert.equal(afterRevokeStatus.status, 401)
  } finally {
    server.close()
    store.close()
  }
})

test('Browser upload rejects spoofed MIME/HTML error payloads and auto-wires video duration + asset:<id> frames', async () => {
  resetAllCaches()
  const mock = makeUploadMockEnv()
  const { server, store } = createBrioiHttpApp({
    publicOrigin: 'http://127.0.0.1:0',
    fetchImpl: mock.fetchImpl,
    verifyKeyOnline: false,
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${server.address().port}`

  try {
    const auth = { Authorization: 'Bearer sk-direct-video-user-key-999' }
    const start = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'start_reference_upload',
      arguments: { purpose: 'Video clip refs', model: 'happywan' },
    }, auth)
    const token = new URL(start.json.result.structuredContent.upload_url).hash.replace(/^#t=/, '')
    const ex = await fetch(`${origin}/upload-api/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, 'X-Brioi-Upload-Intent': '1' },
      body: JSON.stringify({ token }),
    })
    const cookie = (ex.headers.get('set-cookie') || '').split(';')[0]
    const { csrfToken } = await ex.json()

    // Upload a fake "PNG" containing HEIC magic bytes -> must be rejected by server Range GET magic check
    const badPresign = await fetch(`${origin}/upload-api/presign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie, 'X-Brioi-Csrf': csrfToken },
      body: JSON.stringify({ content_type: 'image/png', size: VALID_HEIC.length, filename: 'renamed.png' }),
    }).then((r) => r.json())
    await mock.fetchImpl(badPresign.uploadUrl, { method: 'PUT', headers: badPresign.uploadHeaders, body: VALID_HEIC })
    const badComp = await fetch(`${origin}/upload-api/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie, 'X-Brioi-Csrf': csrfToken },
      body: JSON.stringify({ asset_id: badPresign.assetId }),
    })
    assert.equal(badComp.status, 400)

    // Upload 1 valid PNG + 1 valid MP4 with probed duration_sec = 4.5
    const imgP = await fetch(`${origin}/upload-api/presign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie, 'X-Brioi-Csrf': csrfToken },
      body: JSON.stringify({ content_type: 'image/png', size: VALID_PNG.length, filename: 'frame1.png' }),
    }).then((r) => r.json())
    await mock.fetchImpl(imgP.uploadUrl, { method: 'PUT', headers: imgP.uploadHeaders, body: VALID_PNG })
    await fetch(`${origin}/upload-api/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie, 'X-Brioi-Csrf': csrfToken },
      body: JSON.stringify({ asset_id: imgP.assetId, width: 1280, height: 720 }),
    })

    const vidP = await fetch(`${origin}/upload-api/presign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie, 'X-Brioi-Csrf': csrfToken },
      body: JSON.stringify({ content_type: 'video/mp4', size: VALID_MP4.length, filename: 'motion.mp4' }),
    }).then((r) => r.json())
    await mock.fetchImpl(vidP.uploadUrl, { method: 'PUT', headers: vidP.uploadHeaders, body: VALID_MP4 })
    await fetch(`${origin}/upload-api/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie, 'X-Brioi-Csrf': csrfToken },
      body: JSON.stringify({ asset_id: vidP.assetId, duration_sec: 4.5 }),
    })

    const sessionInfo = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'get_reference_upload',
      arguments: { upload_session_id: start.json.result.structuredContent.upload_session_id },
    }, auth)
    const assets = sessionInfo.json.result.structuredContent.assets
    assert.equal(assets.length, 2)

    // HappyWan dry_run using reference_set_id auto-computes reference_video_seconds = 4.5!
    const dryVid = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'generate_video',
      arguments: {
        prompt: 'cinematic pan',
        model: 'happywan',
        duration: 5,
        reference_set_id: sessionInfo.json.result.structuredContent.reference_set_id,
        dry_run: true,
      },
    }, auth)
    assert.equal(dryVid.json.result.isError, undefined)
    const dryPayload = JSON.parse(dryVid.json.result.content[0].text)
    assert.equal(dryPayload.estimate.referenceVideoSeconds, 4.5)

    // Also test explicit asset:<id> handle in first_frame on seedance-2-5-flash
    const submitVid = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'generate_video',
      arguments: {
        prompt: 'animate frame',
        model: 'seedance-2-5-flash',
        duration: 5,
        first_frame: assets[0].asset_ref,
      },
    }, auth)
    assert.equal(submitVid.json.result.isError, undefined)
    assert.equal(mock.generationCalls.length, 1)
    assert.equal(mock.generationCalls[0].body.ref[0].role, 'first_frame')
    assert.match(mock.generationCalls[0].body.ref[0].url, /^https:\/\/media\.brioi\.com\/direct-upload\//)
  } finally {
    server.close()
    store.close()
  }
})

test('import_chat_file: openai/fileParams schema, allowlisted import + dedup, SSRF/redirect/HEIC/oversize blocks, and chat_upload instant fallback link', async () => {
  resetAllCaches()
  const mock = makeUploadMockEnv()
  const pngUrl = 'https://files.oaiusercontent.com/file-abc123?sig=ok'
  const heicUrl = 'https://files.oaiusercontent.com/file-heic?sig=ok'
  const redirUrl = 'https://files.oaiusercontent.com/file-redir?sig=ok'
  const hugeUrl = 'https://files.oaiusercontent.com/file-huge?sig=ok'

  let pngDownloads = 0
  mock.chatDownloads.set(pngUrl, () => {
    pngDownloads += 1
    return new Response(VALID_PNG, { status: 200, headers: { 'Content-Type': 'image/png', 'Content-Length': String(VALID_PNG.length) } })
  })
  mock.chatDownloads.set(heicUrl, () => new Response(VALID_HEIC, { status: 200, headers: { 'Content-Type': 'image/heic' } }))
  mock.chatDownloads.set(redirUrl, () => new Response('', { status: 302, headers: { Location: 'https://127.0.0.1/secret' } }))
  mock.chatDownloads.set(hugeUrl, () => new Response('x', { status: 200, headers: { 'Content-Length': String(25 * 1024 * 1024) } }))

  const { server, store } = createBrioiHttpApp({
    publicOrigin: 'http://127.0.0.1:0',
    fetchImpl: mock.fetchImpl,
    lookupImpl: async () => [{ address: '104.18.32.47', family: 4 }],
    verifyKeyOnline: false,
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${server.address().port}`

  try {
    const auth = { Authorization: 'Bearer sk-chatgpt-import-test-key' }

    // 1. Verify exact OpenAI fileParams metadata in tools/list
    const list = await rpc(`${origin}/mcp`, 'tools/list', {}, auth)
    const tool = list.json.result.tools.find((t) => t.name === 'import_chat_file')
    assert.ok(tool)
    assert.deepEqual(tool._meta?.['openai/fileParams'], ['files'])
    assert.equal(tool.inputSchema.properties.files.type, 'array')
    assert.deepEqual(tool.inputSchema.properties.files.items.required, ['download_url', 'file_id'])

    // 2. Valid ChatGPT attachment import succeeds and dedups on repeat file_id
    const imp1 = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'import_chat_file',
      arguments: { files: [{ file_id: 'file-abc123', download_url: pngUrl, file_name: 'photo.png' }] },
    }, auth)
    assert.equal(imp1.json.result.isError, undefined)
    const d1 = imp1.json.result.structuredContent
    assert.equal(d1.status, 'ready')
    assert.ok(d1.reference_set_id.startsWith('refs_'))
    assert.equal(d1.assets.length, 1)
    assert.equal(pngDownloads, 1)

    const imp2 = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'import_chat_file',
      arguments: { files: [{ file_id: 'file-abc123', download_url: pngUrl, file_name: 'photo.png' }] },
    }, auth)
    assert.equal(imp2.json.result.isError, undefined)
    assert.equal(pngDownloads, 1) // Deduped without hitting ChatGPT or /v1/media/upload again!

    // 3. Mobile "chat_upload" placeholder returns isError: true WITH ready-to-click fallback upload link
    const ph = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'import_chat_file',
      arguments: { files: [{ file_id: 'chat_upload', download_url: 'chat_upload://image_0' }] },
    }, auth)
    assert.equal(ph.json.result.isError, true)
    assert.equal(ph.json.result.structuredContent.status, 'fallback_required')
    assert.match(ph.json.result.structuredContent.fallback_upload.upload_url, /\/upload#t=/)

    // 4. Non-allowlisted host, redirect, HEIC, and oversized (>20 MiB) all blocked with fallback link
    for (const [fid, badUrl] of [
      ['bad-host', 'https://evil.example.com/a.png'],
      ['bad-redir', redirUrl],
      ['bad-heic', heicUrl],
      ['bad-huge', hugeUrl],
    ]) {
      const r = await rpc(`${origin}/mcp`, 'tools/call', {
        name: 'import_chat_file',
        arguments: { files: [{ file_id: fid, download_url: badUrl }] },
      }, auth)
      assert.equal(r.json.result.isError, true, `expected error for ${fid}`)
      assert.equal(r.json.result.structuredContent.charged, false)
    }
  } finally {
    server.close()
    store.close()
  }
})

test('Per-owner upload quotas protect shared gateway rate limit and feature flags disable routes/tools cleanly', async () => {
  resetAllCaches()
  const mock = makeUploadMockEnv()
  const { server, store } = createBrioiHttpApp({
    publicOrigin: 'http://127.0.0.1:0',
    fetchImpl: mock.fetchImpl,
    verifyKeyOnline: false,
    uploadSessionOptions: {
      maxActiveSessionsPerOwner: 2,
      maxMintsPerMinute: 2,
      maxConcurrentUploadsPerSession: 1,
    },
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${server.address().port}`

  try {
    const auth = { Authorization: 'Bearer sk-quota-test-key-777' }
    const s1 = await rpc(`${origin}/mcp`, 'tools/call', { name: 'start_reference_upload', arguments: {} }, auth)
    const s2 = await rpc(`${origin}/mcp`, 'tools/call', { name: 'start_reference_upload', arguments: {} }, auth)
    assert.equal(s1.json.result.isError, undefined)
    assert.equal(s2.json.result.isError, undefined)
    const s3 = await rpc(`${origin}/mcp`, 'tools/call', { name: 'start_reference_upload', arguments: {} }, auth)
    assert.equal(s3.json.result.isError, true)
    assert.match(s3.json.result.content[0].text, /Too many active upload links/i)

    // Test concurrency cap (1) on session 1
    const tok = new URL(s1.json.result.structuredContent.upload_url).hash.replace(/^#t=/, '')
    const ex = await fetch(`${origin}/upload-api/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, 'X-Brioi-Upload-Intent': '1' },
      body: JSON.stringify({ token: tok }),
    })
    const cookie = (ex.headers.get('set-cookie') || '').split(';')[0]
    const { csrfToken } = await ex.json()

    const p1 = await fetch(`${origin}/upload-api/presign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie, 'X-Brioi-Csrf': csrfToken },
      body: JSON.stringify({ content_type: 'image/png', size: VALID_PNG.length, filename: 'a.png' }),
    })
    assert.equal(p1.status, 200)
    const p1Body = await p1.json()
    const p2 = await fetch(`${origin}/upload-api/presign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie, 'X-Brioi-Csrf': csrfToken },
      body: JSON.stringify({ content_type: 'image/png', size: VALID_PNG.length, filename: 'b.png' }),
    })
    assert.equal(p2.status, 429) // Blocked by maxConcurrentUploadsPerSession=1!

    // Deleting the failed/abandoned slot releases concurrency slot immediately
    const delRes = await fetch(`${origin}/upload-api/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie, 'X-Brioi-Csrf': csrfToken },
      body: JSON.stringify({ asset_id: p1Body.assetId }),
    })
    assert.equal(delRes.status, 200)
    const p3 = await fetch(`${origin}/upload-api/presign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie, 'X-Brioi-Csrf': csrfToken },
      body: JSON.stringify({ content_type: 'image/png', size: VALID_PNG.length, filename: 'c.png' }),
    })
    assert.equal(p3.status, 200)

    // OPTIONS on /upload-api/* must never emit Access-Control-Allow-Origin: *
    const optRes = await fetch(`${origin}/upload-api/presign`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    })
    assert.equal(optRes.status, 204)
    assert.equal(optRes.headers.get('access-control-allow-origin'), null)

    // Revoke clears session cookie and invalidates session immediately
    const revRes = await fetch(`${origin}/upload-api/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie, 'X-Brioi-Csrf': csrfToken },
      body: '{}',
    })
    assert.equal(revRes.status, 200)
    assert.match(revRes.headers.get('set-cookie') || '', /Max-Age=0/)
    const statusAfterRevoke = await fetch(`${origin}/upload-api/status`, { headers: { Cookie: cookie } })
    assert.equal(statusAfterRevoke.status, 401)
  } finally {
    server.close()
    store.close()
  }

  // Stdio bundle must stay Node 20 compatible (never import node:sqlite)
  const bundlePath = new URL('../dist/brioi-mcp-stdio.mjs', import.meta.url)
  const bundleSrc = readFileSync(bundlePath, 'utf8')
  assert.equal(bundleSrc.includes('node:sqlite'), false)

  // Feature flags off -> 13 tools and /upload returns 404
  const disabled = createBrioiHttpApp({
    publicOrigin: 'http://127.0.0.1:0',
    fetchImpl: mock.fetchImpl,
    verifyKeyOnline: false,
    uploadPageEnabled: false,
    chatFileImportEnabled: false,
  })
  await new Promise((r) => disabled.server.listen(0, '127.0.0.1', r))
  const offOrigin = `http://127.0.0.1:${disabled.server.address().port}`
  try {
    const list = await rpc(`${offOrigin}/mcp`, 'tools/list', {}, { Authorization: 'Bearer sk-flag-off-test' })
    assert.equal(list.json.result.tools.length, 13)
    const upPage = await fetch(`${offOrigin}/upload`)
    assert.equal(upPage.status, 404)
  } finally {
    disabled.server.close()
    disabled.store.close()
  }
})
