import test from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createBrioiMcpServer } from '../src/server.mjs'
import { createBrioiHttpApp } from '../src/http-server.mjs'
import { getBundledMediaCatalog, resetAllCaches, resolveQuote, searchPricingModels, loadDocMarkdown } from '../src/catalog.mjs'
import { checkWalletGuardrail, quoteForRequest } from '../src/estimator.mjs'
import { buildImageSubmission, referenceType, queryMediaTask, prepareMediaUpload } from '../src/brioi-client.mjs'
import { saveAudioBytes, saveVideoBytes } from '../src/media-store.mjs'

const catalog = getBundledMediaCatalog()
const kling = { id: 'kling-4.5-preview', billing: 'per_second', perSecondCny: { '480p': 0.198, '1080p': 0.738 },
  officialRates: { group: 'Kling | Official', perSecondCny: { '480p': 0.286, '1080p': 1.066 } } }
const banana = { id: 'nano-banana-3', billing: 'per_call', perCallCny: 0.11, perCallUsd: 0.0165,
  perCallTiersCny: [{ label: '1K（默认）', priceCny: 0.11 }, { label: '8K', priceCny: 1.13 }],
  perCallTiersUsd: [{ label: '1K（默认）', priceUsd: 0.0165 }, { label: '8K', priceUsd: 0.1695 }] }
const audio = { id: 'seed-audio-1.5', billing: 'per_second', perSecondCny: { '含视频参考/翻配': 0.1, '音频分轨': 0.015, '文生/多模态配音': 0.025 } }
const pricing = { models: [kling, banana, audio, { id: 'gpt-image-2', billing: 'per_call', perCallCny: 0.05 },
  { id: 'minimax-h3-max-turbo', billing: 'per_second', perSecondCny: { '480p': 0.165, '768p': 0.265 } }] }
function fixtures(handler) {
  return async (url, init) => {
    if (url.endsWith('/pricing/data.json')) return Response.json(pricing)
    if (url.endsWith('media-catalog.json')) return Response.json(catalog)
    return handler(url, init)
  }
}
async function tool(t, handler) {
  resetAllCaches()
  const server = createBrioiMcpServer({ apiKey: 'fixture', fetchImpl: fixtures(handler), pollIntervalMs: 2 })
  const client = new Client({ name: 'test', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
  t.after(async () => { await client.close(); await server.close() })
  return (name, args) => client.callTool({ name, arguments: args })
}
test('finalize requires a current eligible draft, official price, budget and approval', async t => {
  let posts = 0
  const draft = { finalizable: true, finalize_before: Math.floor(Date.now() / 1000) + 180 }
  const call = await tool(t, (url, init) => {
    if (init.method === 'GET') return Response.json({ status: 'completed', seconds: '5', model: kling.id, metadata: { draft } })
    posts++
    assert.ok(url.endsWith('/draft/finalize'))
    return Response.json({ id: 'final' })
  })
  const run = options => call('generate_video', { finalize_task_id: 'vid:draft', ...options })
  const preview = (await run({ dry_run: true })).structuredContent
  assert.equal(preview.estimate.estimatedCny, 5.33)
  assert.equal(preview.charged, false)
  assert.ok((await run({})).isError)
  assert.ok((await run({ confirm_high_cost: true, max_cost_usd: 0.6 })).isError)
  draft.finalizable = false
  assert.ok((await run({ confirm_high_cost: true })).isError)
  draft.finalizable = true
  draft.finalize_before = 1
  assert.ok((await run({ confirm_high_cost: true })).isError)
  assert.equal(posts, 0)
  draft.finalize_before = Math.floor(Date.now() / 1000) + 180
  assert.equal((await run({ confirm_high_cost: true, max_cost_usd: 1 })).structuredContent.taskId, 'vid:final')
  assert.equal(posts, 1)
})

test('tiers, count, default resolution, reference counts and missing price protections', () => {
  const quote = (model, params) => quoteForRequest(pricing, model, catalog.models.find(m => m.id === model.id), params)
  const k = quote(kling, { count: 4, duration: 5, resolution: '480p' })
  assert.equal(k.estimatedCny, 3.96)
  assert.equal(k.officialEstimate.cny, 5.72)
  assert.equal(quote(audio, { resolution: 'dubbing_video', duration: 10 }).estimatedCny, 1)
  assert.equal(quote(audio, { mode: 'separate_audio', duration: 10 }).estimatedCny, 0.15)
  assert.equal(quote(banana, { size: '8k', count: 2 }).estimatedCny, 2.26)
  const seedream = { id: 'seedream-5.5', billing: 'per_call', perCallTiersCny: [{ label: '2K·1图', priceCny: 0.196 }] }
  assert.equal(quote(seedream, { reference_count: 1 }).estimatedCny, 0.196)
  for (const estimate of [null, quote(banana, { size: '4K' }), quoteForRequest({ stale: true }, banana, null, {})]) {
    assert.equal(checkWalletGuardrail({ params: { max_cost_usd: 1, confirm_high_cost: true }, estimate }).blocked, true)
  }
})
test('blocked tiers and unquoted models make no generation requests', async t => {
  let requests = 0
  const call = await tool(t, () => { requests++; return Response.json({}) })
  for (const [model, size] of [['nano-banana-3', '8K'], ['gemini-3.1-flash-image', '1K']]) {
    const response = await call('generate_image', { prompt: 'test', model, size, max_cost_usd: 0.03, confirm_high_cost: true })
    assert.ok(response.isError)
    assert.match(response.content[0].text, /max_cost_usd/)
  }
  assert.equal(requests, 0)
})
test('consistent IDs, video filters, docs routes and typed references', async () => {
  const price = { models: catalog.models.map(m => ({ id: m.id, category: 'audio', name: m.title })) }
  for (const q of ['seedance-2-6', 'Seedance 2.6']) {
    const { model, spec } = resolveQuote(price, catalog, q)
    assert.equal(model.id, 'seedance-2-6')
    assert.equal(spec.id, model.id)
  }
  assert.equal(searchPricingModels(price, { category: 'video', query: 'omni' }, catalog).total, 2)
  assert.equal(searchPricingModels(price, { category: 'audio' }, catalog).total, 0)
  for (const lang of ['en', 'zh']) {
    const doc = await loadDocMarkdown('quickstart', lang, { fetchImpl: async () => new Response('# Start') })
    assert.equal(doc.url, 'https://brioi.com/' + (lang === 'en' ? 'en/' : '') + 'docs/')
  }
  const spec = catalog.models.find(m => m.id === banana.id)
  const { body } = buildImageSubmission(spec, { prompt: 'test' }, { refUrls: ['https://example.org/a.jpg?x=1', 'https://example.org/b.webp'] })
  assert.deepEqual(body.contents[0].parts.slice(1).map(p => p.fileData.mimeType), ['image/jpeg', 'image/webp'])
  assert.equal(referenceType({ url: 'https://example.org/download', type: 'video' }), 'video')
  assert.throws(() => referenceType('https://example.org/download'), /unknown/)
})
test('dry run and submission agree on duration and resolution', async t => {
  const sent = []
  const call = await tool(t, (_, init) => { sent.push(JSON.parse(init.body)); return Response.json({ id: 'accepted' }) })
  const args = { prompt: 'clouds', model: 'minimax-h3-max-turbo', duration: 12, resolution: '768p' }
  const preview = JSON.parse((await call('generate_video', { ...args, dry_run: true })).content[0].text)
  assert.equal(preview.estimate.estimatedCny, 3.18)
  assert.ok((await call('generate_video', { ...args, duration: 16, dry_run: true })).isError)
  assert.equal(sent.length, 0)
  await call('generate_video', { ...args, confirm_high_cost: true })
  assert.equal(sent[0].duration, preview.duration)
  assert.equal(sent[0].resolution.toLowerCase(), preview.resolution.toLowerCase())
})
test('Seed Audio dubbing passes a typed video and target language without a text prompt', async t => {
  const sent = []
  const call = await tool(t, (_, init) => { sent.push(JSON.parse(init.body)); return Response.json({ id: 'accepted' }) })
  const input = { mode: 'dubbing_video', video_url: 'https://example.org/v.mp4', duration: 10 }
  assert.ok((await call('generate_audio', input)).isError)
  const args = { ...input, dubbing_config: { target_language: 'en' } }
  assert.ok((await call('generate_audio', { ...args, max_cost_usd: 0.01 })).isError)
  assert.equal(sent.length, 0)
  await call('generate_audio', args)
  assert.deepEqual(sent[0].content, [{ type: 'video_url', role: 'dubbing_video', video_url: { url: input.video_url } }])
  assert.deepEqual(sent[0].dubbing_config, args.dubbing_config)
})
test('single async receipt is immediate and partial batches retain completed and unsent slots', async t => {
  let posts = 0, polls = 0
  const call = await tool(t, (_, init) => {
    if (init.method === 'POST') return ++posts === 3 ? new Response(null, { status: 503 }) : Response.json({ id: 'async' + posts })
    polls++
    return Response.json({ status: 'SUCCESS', images: ['https://example.org/1.png'] })
  })
  const args = { model: 'gpt-image-2', prompt: 'stars' }
  const single = (await call('generate_image', args)).structuredContent
  assert.deepEqual(single.pendingTaskIds, ['img_gen:async1'])
  assert.equal(polls, 0)
  const batch = (await call('generate_image', { ...args, count: 3 })).structuredContent
  assert.equal(batch.status, 'partial')
  assert.deepEqual(batch.slots.map(s => s.status), ['completed', 'unknown'])
  assert.deepEqual(batch.unsubmitted, [3])
  assert.deepEqual(batch.urls, ['https://example.org/1.png'])
  assert.equal(posts, 3)
})
test('cancellation in a separate HTTP POST stops the second submission', async t => {
  resetAllCaches()
  let accepted, posts = 0
  const ready = new Promise(r => { accepted = r })
  const { server, store } = createBrioiHttpApp({ fetchImpl: fixtures(() => {
    posts++
    accepted()
    return Response.json({ id: 'accepted' })
  }) })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  t.after(() => { server.close(); store.close() })
  const send = data => fetch('http://127.0.0.1:' + server.address().port + '/mcp', {
    method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', ...data }),
    headers: { Authorization: 'Bearer sk-direct-api-key-test', Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
  })
  const batch = send({ id: 7, method: 'tools/call', params: { name: 'generate_image', arguments: { model: 'gpt-image-2', prompt: 'sea', count: 2 } } })
  await Promise.race([ready, batch.then(() => assert.fail('batch finished before cancellation'))])
  assert.equal((await send({ method: 'notifications/cancelled', params: { requestId: 7 } })).status, 202)
  const receipt = (await (await batch).json()).result.structuredContent
  assert.deepEqual(receipt.unsubmitted, [2])
  assert.deepEqual(receipt.pendingTaskIds, ['img_gen:accepted'])
  assert.equal(posts, 1)
})
test('delivery errors preserve task IDs, invalid media is rejected and upload expirations differ', async t => {
  const call = await tool(t, url => url.endsWith('generateContent')
    ? Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'A'.repeat(1610000) } }] } }] })
    : new Response(null, { status: 503 }))
  const image = await call('generate_image', { prompt: 'rain', model: banana.id })
  assert.equal(image.structuredContent.status, 'delivery_failed')
  for (const id of ['aud:A', 'img_gen:B', 'vid_volc:C']) {
    const task = await queryMediaTask(id, { apiKey: 'test', fetchImpl: async () => Response.json({ status: 'succeeded' }) })
    assert.equal(task.status, 'delivery_failed')
    assert.equal(task.taskId, id)
  }
  const html = Buffer.from('<html>temporary error</html>')
  await assert.rejects(saveVideoBytes(html, { mimeHint: 'video/mp4' }), /recognizable/)
  await assert.rejects(saveAudioBytes(html, { mimeHint: 'audio/mpeg' }), /recognizable/)
  const res = await prepareMediaUpload({ apiKey: 'test', size: 20, contentType: 'video/mp4', fetchImpl: async () =>
    Response.json({ upload_url: 'https://example.org/put', url: 'https://example.org/out', upload_expires_in: 1800, expires_in: 72000 }) })
  assert.equal(res.uploadExpiresInSeconds, 1800)
  assert.equal(res.publicExpiresInSeconds, 72000)
})

test('zero balance guidance surfaces wallet top-up and $1 trial chat on get_balance and HTTP 403', async t => {
  const call = await tool(t, (url) => {
    if (url.includes('/api/usage/token/')) {
      return Response.json({
        success: true,
        data: { name: 'MCP · Claude', unlimited_quota: false, total_available: 5000000, total_used: 0, total_granted: 5000000, user_quota: { total_available: 0, total_used: 0 } },
      })
    }
    return new Response(JSON.stringify({ error: { message: 'Insufficient user quota' } }), { status: 403 })
  })
  const bal = JSON.parse((await call('get_balance', {})).content[0].text)
  assert.equal(bal.accountBalanceUsd, 0)
  assert.match(bal.zeroBalanceGuidance, /vip\.brioi\.com\/wallet/)
  assert.match(bal.zeroBalanceGuidance, /\$1 new-user trial credit/)
  const denied = await call('generate_image', { prompt: 'ceramic kettle', model: banana.id })
  assert.equal(denied.isError, true)
  assert.match(denied.content[0].text, /vip\.brioi\.com\/wallet/)
  assert.match(denied.content[0].text, /\$1 new-user trial credit/)
})
