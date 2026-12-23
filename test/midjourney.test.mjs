import assert from 'node:assert/strict'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { buildImageSubmission, queryMediaTask, submitAndPollImage } from '../src/brioi-client.mjs'
import { createBrioiMcpServer } from '../src/server.mjs'
import { getBundledMediaCatalog, resetAllCaches } from '../src/catalog.mjs'

const imagine = getBundledMediaCatalog().models.find(m => m.id === 'mj_imagine')
const imageUrl = 'https://vip.brioi.com/mj/image/b_123'
const customId = 'MJ::JOB::upsample::2::opaque-id'
const grid = { id: 'b_123', status: 'SUCCESS', imageUrl, buttons: [
  { label: 'U2', customId }, { label: 'U3', customId: 'MJ::JOB::variation::3::wrong' },
] }
const prices = { models: ['mj_imagine', 'mj_upscale'].map((id, i) => ({
  id, category: 'image', billing: 'per_call', perCallCny: i ? 0.195 : 0.39, supportedProtocols: ['openai'],
})) }

test('Imagine preserves explicit flags, handles the V9 alias, prepends references and never adds /v1', () => {
  const build = prompt => buildImageSubmission(imagine, { prompt, model: 'MJ-v9', aspect_ratio: '3:2' },
    { baseUrl: 'https://example.org', refUrls: ['https://example.org/a.jpg'] })
  assert.equal(build('sea').url, 'https://example.org/mj/submit/imagine')
  assert.deepEqual(build('sea').body, { botType: 'MID_JOURNEY', prompt: 'https://example.org/a.jpg sea --ar 3:2 --v 9' })
  for (const prompt of ['sea --ar 4:5 --niji 8', 'sea --aspect 1:1 --version 7']) {
    assert.equal(build(prompt).body.prompt, 'https://example.org/a.jpg ' + prompt)
  }
  assert.equal(buildImageSubmission(imagine, { prompt: 'sea' }).body.prompt, 'sea')
})

test('accept only native receipts and preserve the task through queue, failure and incomplete delivery', async () => {
  const opts = payload => ({ apiKey: 'fixture', fetchImpl: async () => Response.json(payload) })
  for (const code of [1, '21', 22]) {
    const res = await submitAndPollImage(imagine, { prompt: 'sea' }, opts({ code, result: '1798000000000001' }))
    assert.equal(res.status, 'pending')
    assert.equal(res.taskId, 'mj:1798000000000001')
  }
  const failure = await submitAndPollImage(imagine, { prompt: 'sea' }, opts({ code: 23, result: 'unused', description: 'Queue full' }))
  assert.equal(failure.status, 'failed')
  assert.equal(failure.taskId, null)
  assert.match(failure.error, /Queue full/)
  await assert.rejects(submitAndPollImage(imagine, { prompt: 'sea' }, opts({ code: 1 })), /task ID/)
  await assert.rejects(queryMediaTask('mj:../escape', opts(grid)), /task ID/)
  await assert.rejects(queryMediaTask('mj:other', opts(grid)), /Mismatched/)
  for (const status of ['', 'NOT_START', 'SUBMITTED', 'IN_PROGRESS']) {
    const res = await queryMediaTask('mj:ref', opts({ status, progress: '25%', imageUrl }))
    assert.equal(res.status, 'pending')
    assert.equal(res.progress, '25%')
    assert.equal(res.items.length, 0)
  }
  for (const status of ['CANCEL', 'FAILURE']) {
    const res = await queryMediaTask('mj:ref', opts({ status, failReason: 'failed sk-secret012345' }))
    assert.equal(res.status, 'failed')
    assert.equal(res.taskId, 'mj:ref')
    assert.equal(res.error, 'failed sk-***')
  }
  assert.equal((await queryMediaTask('mj:ref', opts({ status: 'MODAL' }))).status, 'action_required')
  assert.equal((await queryMediaTask('mj:ref', opts({ status: 'SUCCESS' }))).status, 'delivery_failed')
  await assert.rejects(queryMediaTask('mj:ref', opts({ code: 4, description: 'task_no_found' })), /task_no_found/)
})

async function connect(t) {
  resetAllCaches()
  const posts = []
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/media-catalog.json')) return Response.json({ revision: 4, models: [{ id: 'gpt-image-2', kind: 'image' }] })
    if (url.endsWith('/pricing/data.json')) return Response.json(prices)
    if (url.endsWith('/v1/models')) return Response.json({ data: prices.models })
    assert.equal(init.headers.Authorization, 'Bearer fixture')
    if (url.endsWith('/mj/task/b_123/fetch')) return Response.json(grid)
    if (url.endsWith('/mj/task/pending/fetch')) return Response.json({ status: 'IN_PROGRESS', progress: '20%' })
    assert.equal(init.method, 'POST')
    posts.push([new URL(url).pathname, JSON.parse(init.body)])
    return Response.json({ code: 1, result: posts.length === 1 ? 'b_123' : 'child' })
  }
  const server = createBrioiMcpServer({ apiKey: 'fixture', fetchImpl })
  const client = new Client({ name: 'fixture', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
  t.after(async () => { await client.close(); await server.close() })
  return { posts, call: (name, args) => client.callTool({ name, arguments: args }) }
}

test('MCP discovery, validation, budget and dry runs work with a stale site catalog and no submissions', async t => {
  const { posts, call } = await connect(t)
  const data = res => JSON.parse(res.content[0].text)
  const found = data(await call('search_models', { query: 'mj-v9' }))
  assert.deepEqual(found.models[0].protocols, ['midjourney'])
  for (const model of ['midjourney', 'mj', 'mj-imagine', 'mj-v9', 'mj_imagine', 'Midjourney V9']) {
    const spec = data(await call('get_model', { model })).mediaParameters
    assert.equal(spec.id, 'mj_imagine')
    const dry = data(await call('generate_image', { model, prompt: 'sea', dry_run: true, count: 2 }))
    assert.equal(dry.estimate.estimatedCny, 0.78)
    assert.equal(dry.charged, false)
  }
  const upscale = { model: 'mj_upscale', parent_task_id: 'mj:b_123', button: 'U2' }
  assert.equal(data(await call('generate_image', { ...upscale, dry_run: true })).estimate.estimatedCny, 0.195)
  for (const args of [
    { model: 'mj_imagine', prompt: 'sea', max_cost_usd: 0.01 },
    { model: 'mj', prompt: 'sea', aspect_ratio: 'auto' },
    { model: 'mj', prompt: 'sea', source_urls: ['file:///etc/example'] },
    { model: 'mj', prompt: 'sea', button: 'U2' }, { model: 'mj' },
    { ...upscale, count: 2 }, { ...upscale, max_cost_usd: 0.01 }, { ...upscale, button: 'U3' },
    { ...upscale, parent_task_id: 'vid:other' }, { ...upscale, parent_task_id: 'mj:pending' },
  ]) assert.ok((await call('generate_image', args)).isError)
  assert.equal(posts.length, 0)
})

test('MCP submits a grid once, fetches its image and uses the exact server button for one billed child', async t => {
  const { posts, call } = await connect(t)
  const accepted = await call('generate_image', { model: 'mj-v9', prompt: 'sea', source_urls: [{ url: 'https://example.org/a.png', mimeType: 'image/png' }] })
  assert.deepEqual(accepted.structuredContent.pendingTaskIds, ['mj:b_123'])
  const done = (await call('get_task', { task_id: 'mj:b_123' })).structuredContent
  assert.deepEqual(done.urls, [imageUrl])
  assert.deepEqual(done.upscale.buttons, ['U2'])
  const child = await call('generate_image', { model: 'mj_upscale', parent_task_id: done.taskId, button: 'U2' })
  assert.deepEqual(child.structuredContent.pendingTaskIds, ['mj:child'])
  assert.deepEqual(posts, [
    ['/mj/submit/imagine', { botType: 'MID_JOURNEY', prompt: 'https://example.org/a.png sea --v 9' }],
    ['/mj/submit/action', { taskId: 'b_123', customId, enableRemix: false }],
  ])
})
