import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { getSyncImageTimeoutMs, submitAndPollImage } from '../src/brioi-client.mjs'
import { getBundledMediaCatalog, resetAllCaches } from '../src/catalog.mjs'
import { createBrioiHttpApp } from '../src/http-server.mjs'
import { imageBatch } from '../src/jobs.mjs'
import { SyncJobManager } from '../src/sync-jobs.mjs'

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082',
  'hex',
)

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

async function rpc(url, method, params = {}, headers = {}, signal) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: Math.floor(Math.random() * 1e6), method, params }),
    signal,
  })
  return { status: res.status, json: await res.json() }
}

test('default sync image timeout is 300s (5 minutes)', () => {
  assert.equal(getSyncImageTimeoutMs(), 300_000)
})

test('hosted sync jobs return pending mcp_sync IDs past wait window, isolate tenants, and deliver via get_task', async () => {
  resetAllCaches()
  const catalog = getBundledMediaCatalog()
  let genCalls = 0
  let uploadCalls = 0

  const mockFetch = async (url, init) => {
    const s = String(url)
    if (s.includes('/pricing/data.json')) return Response.json(pricingFixture)
    if (s.includes('media-catalog.json')) return Response.json(catalog)
    if (s.includes('/v1beta/models/nano-banana-3:generateContent')) {
      genCalls += 1
      assert.equal(init?.headers?.['Accept-Encoding'], 'identity')
      await sleep(160)
      return Response.json({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: TINY_PNG.toString('base64') } }] } }],
      })
    }
    if (s.includes('/v1/media/upload')) {
      uploadCalls += 1
      return Response.json({
        data: {
          upload_url: `https://up.brioi.com/put-${uploadCalls}`,
          upload_method: 'PUT',
          upload_headers: { 'Content-Type': 'image/png' },
          url: `https://media.brioi.com/tmp/sync-${uploadCalls}.png`,
          expires_in: 72000,
        },
      })
    }
    if (s.startsWith('https://up.brioi.com/put-')) {
      return new Response('', { status: 200 })
    }
    return new Response('not found', { status: 404 })
  }

  const { server, store } = createBrioiHttpApp({
    publicOrigin: 'http://127.0.0.1:0',
    dbPath: ':memory:',
    oauthSecret: 'sync-job-test-secret-32-bytes-ok!!',
    baseUrl: 'https://vip.brioi.com',
    fetchImpl: mockFetch,
    verifyKeyOnline: false,
    syncWaitMs: 50,
    syncTimeoutMs: 10_000,
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${server.address().port}`
  const ownerAuth = { Authorization: 'Bearer sk-owner-secret-key-111111' }
  const otherAuth = { Authorization: 'Bearer sk-other-secret-key-222222' }

  try {
    const res = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'generate_image',
      arguments: { prompt: 'sunset mountain', model: 'nano-banana-3', size: '1K', count: 2 },
    }, ownerAuth)
    assert.equal(res.status, 200)
    assert.equal(res.json.result.isError, false)
    const sc = res.json.result.structuredContent
    assert.equal(sc.status, 'pending')
    assert.equal(sc.pendingTaskIds.length, 2)
    assert.ok(sc.pendingTaskIds.every((id) => id.startsWith('mcp_sync:')))

    // Different API key MUST NOT read another tenant's job
    const forbidden = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'get_task',
      arguments: { task_id: sc.pendingTaskIds[0], wait_seconds: 1 },
    }, otherAuth)
    assert.equal(forbidden.json.result.isError, true)
    assert.match(forbidden.json.result.content[0].text, /not found or expired/i)

    // Owner retrieves both finished URLs via get_task without regenerating
    const [r1, r2] = await Promise.all(sc.pendingTaskIds.map((id) =>
      rpc(`${origin}/mcp`, 'tools/call', {
        name: 'get_task',
        arguments: { task_id: id, wait_seconds: 5 },
      }, ownerAuth),
    ))
    assert.equal(r1.json.result.isError, undefined)
    assert.equal(r1.json.result.structuredContent.status, 'completed')
    assert.match(r1.json.result.structuredContent.urls[0], /^https:\/\/media\.brioi\.com\/tmp\/sync-/)
    assert.equal(r2.json.result.structuredContent.status, 'completed')
    assert.match(r2.json.result.structuredContent.urls[0], /^https:\/\/media\.brioi\.com\/tmp\/sync-/)
    assert.equal(genCalls, 2)

    // Repeated get_task call returns same completed URL idempotently
    const again = await rpc(`${origin}/mcp`, 'tools/call', {
      name: 'get_task',
      arguments: { task_id: sc.pendingTaskIds[0] },
    }, ownerAuth)
    assert.deepEqual(again.json.result.structuredContent.urls, r1.json.result.structuredContent.urls)
  } finally {
    server.close()
    store.close()
  }
})

test('client HTTP disconnect does NOT abort an in-flight hosted sync image job', async () => {
  resetAllCaches()
  const catalog = getBundledMediaCatalog()
  let upstreamCompleted = false

  const mockFetch = async (url) => {
    const s = String(url)
    if (s.includes('/pricing/data.json')) return Response.json(pricingFixture)
    if (s.includes('media-catalog.json')) return Response.json(catalog)
    if (s.includes('/v1beta/models/nano-banana-3:generateContent')) {
      await sleep(160)
      upstreamCompleted = true
      return Response.json({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: TINY_PNG.toString('base64') } }] } }],
      })
    }
    if (s.includes('/v1/media/upload')) {
      return Response.json({
        data: {
          upload_url: 'https://up.brioi.com/put-detached',
          upload_method: 'PUT',
          upload_headers: { 'Content-Type': 'image/png' },
          url: 'https://media.brioi.com/tmp/detached.png',
          expires_in: 72000,
        },
      })
    }
    if (s === 'https://up.brioi.com/put-detached') return new Response('', { status: 200 })
    return new Response('not found', { status: 404 })
  }

  const { server, store } = createBrioiHttpApp({
    publicOrigin: 'http://127.0.0.1:0',
    dbPath: ':memory:',
    oauthSecret: 'detached-test-secret-32-bytes-ok!',
    baseUrl: 'https://vip.brioi.com',
    fetchImpl: mockFetch,
    verifyKeyOnline: false,
    syncWaitMs: 5000,
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${server.address().port}`

  try {
    // Client aborts connection at 40ms while render needs 160ms
    await assert.rejects(() => rpc(`${origin}/mcp`, 'tools/call', {
      name: 'generate_image',
      arguments: { prompt: 'forest cabin', model: 'nano-banana-3', size: '1K' },
    }, { Authorization: 'Bearer sk-detached-key-123456' }, AbortSignal.timeout(40)))

    await sleep(240)
    assert.equal(upstreamCompleted, true)
    const row = store.db.prepare("SELECT status, urls_json FROM sync_jobs LIMIT 1").get()
    assert.equal(row.status, 'completed')
    assert.deepEqual(JSON.parse(row.urls_json), ['https://media.brioi.com/tmp/detached.png'])
  } finally {
    server.close()
    store.close()
  }
})

test('SyncJobManager marks stale pending jobs failed on process restart', () => {
  const db = new DatabaseSync(':memory:')
  const m1 = new SyncJobManager(db)
  const now = Math.floor(Date.now() / 1000)
  db.prepare(`
    INSERT INTO sync_jobs (job_id, owner_hash, model, kind, status, urls_json, created_at, updated_at, expires_at)
    VALUES ('mcp_sync:orphaned1', 'abc', 'nano-banana-3', 'image', 'pending', '[]', ?, ?, ?)
  `).run(now, now, now + 3600)
  m1.close()

  const m2 = new SyncJobManager(db)
  const row = db.prepare("SELECT status, error FROM sync_jobs WHERE job_id = 'mcp_sync:orphaned1'").get()
  assert.equal(row.status, 'failed')
  assert.match(row.error, /restarted/i)
  m2.close()
  db.close()
})

test('local stdio gemini_sync uploads 1K-4K local refs via /v1/media/upload (with inline fallback) and keeps 8K inline', async () => {
  const catalog = getBundledMediaCatalog()
  const nb3 = catalog.models.find((m) => m.id === 'nano-banana-3')
  const workDir = await mkdtemp(join(tmpdir(), 'brioi-mcp-ref-'))
  const localImg = join(workDir, 'ref.png')
  await writeFile(localImg, TINY_PNG)

  try {
    // 1. 1K/2K uploads via /v1/media/upload -> sends fileData, NOT inlineData
    let seenBody = null
    let putCount = 0
    const uploadFetch = async (url, init) => {
      const s = String(url)
      if (s.includes('/v1/media/upload')) {
        return Response.json({
          data: {
            upload_url: 'https://up.brioi.com/put-ref',
            upload_method: 'PUT',
            upload_headers: { 'Content-Type': 'image/png' },
            url: 'https://media.brioi.com/tmp/ref.png',
            content_type: 'image/png',
          },
        })
      }
      if (s === 'https://up.brioi.com/put-ref') {
        putCount += 1
        return new Response('', { status: 200 })
      }
      if (s.includes(':generateContent')) {
        seenBody = JSON.parse(init.body)
        return Response.json({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: TINY_PNG.toString('base64') } }] } }],
        })
      }
      return new Response('not found', { status: 404 })
    }

    await submitAndPollImage(nb3, { prompt: 'edit mug', size: '2K', source_paths: [localImg] }, {
      apiKey: 'sk-test-123456',
      baseUrl: 'https://vip.brioi.com',
      fetchImpl: uploadFetch,
      allowLocalFiles: true,
    })
    assert.equal(putCount, 1)
    assert.equal(seenBody.contents[0].parts[1].fileData.fileUri, 'https://media.brioi.com/tmp/ref.png')
    assert.equal(seenBody.contents[0].parts[1].inlineData, undefined)

    // 2. 8K MUST stay inlineData (never calls /v1/media/upload)
    let seen8k = null
    let upload8kCalled = false
    await submitAndPollImage(nb3, { prompt: 'edit 8k', size: '8K', source_paths: [localImg] }, {
      apiKey: 'sk-test-123456',
      baseUrl: 'https://vip.brioi.com',
      fetchImpl: async (url, init) => {
        if (String(url).includes('/v1/media/upload')) {
          upload8kCalled = true
          return new Response('err', { status: 500 })
        }
        seen8k = JSON.parse(init.body)
        return Response.json({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: TINY_PNG.toString('base64') } }] } }],
        })
      },
      allowLocalFiles: true,
    })
    assert.equal(upload8kCalled, false)
    assert.equal(seen8k.contents[0].parts[1].inlineData.data, TINY_PNG.toString('base64'))

    // 3. Fallback to inlineData if /v1/media/upload fails transiently on 1K
    let fallbackBody = null
    await submitAndPollImage(nb3, { prompt: 'edit fallback', size: '1K', source_paths: [localImg] }, {
      apiKey: 'sk-test-123456',
      baseUrl: 'https://vip.brioi.com',
      fetchImpl: async (url, init) => {
        if (String(url).includes('/v1/media/upload')) return new Response('down', { status: 500 })
        fallbackBody = JSON.parse(init.body)
        return Response.json({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: TINY_PNG.toString('base64') } }] } }],
        })
      },
      allowLocalFiles: true,
    })
    assert.equal(fallbackBody.contents[0].parts[1].inlineData.data, TINY_PNG.toString('base64'))
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
})

test('gemini_sync imageBatch runs multiple slots concurrently with independent timeouts', async () => {
  const catalog = getBundledMediaCatalog()
  const nb3 = catalog.models.find((m) => m.id === 'nano-banana-3')
  let inFlight = 0
  let maxInFlight = 0

  const started = Date.now()
  const batch = await imageBatch(nb3, { prompt: 'trio', size: '1K', count: 3 }, {
    apiKey: 'sk-test-123456',
    baseUrl: 'https://vip.brioi.com',
    syncTimeoutMs: 5_000,
    fetchImpl: async () => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await sleep(80)
      inFlight -= 1
      return Response.json({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: TINY_PNG.toString('base64') } }] } }],
      })
    },
  })
  const elapsed = Date.now() - started
  assert.equal(maxInFlight, 3)
  assert.equal(batch.items.length, 3)
  assert.equal(batch.unsubmitted.length, 0)
  assert.ok(elapsed < 220, `expected concurrent batch (<220ms), took ${elapsed}ms`)
})

test('install scripts configure Codex with tool_timeout_sec = 300', async () => {
  const sh = await readFile(new URL('../public/install.sh', import.meta.url), 'utf8')
  const ps1 = await readFile(new URL('../public/install.ps1', import.meta.url), 'utf8')
  assert.match(sh, /tool_timeout_sec = 300/)
  assert.match(ps1, /tool_timeout_sec = 300/)
})
